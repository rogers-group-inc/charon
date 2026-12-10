/**
 * tests/unit/maintenanceScheduleService.test.ts — the pure halves of endpoint
 * maintenance (business rule 22(k), ported from polaris): the criteria
 * vocabulary and matcher, the hold caps, the engine's freeze / event-time
 * gates and the down-detection test that decides which live alerts a window
 * retires. The reconcile itself runs against a real database in
 * tests/integration/maintenanceSchedules.test.ts.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const svc = await import("../../src/services/maintenanceScheduleService.js");
const scope = await import("../../src/services/notifications/scope.js");
const { suppressedAtEventTime } = await import("../../src/services/notifications/eventTail.js");
const { isDownDetectionTrigger } = await import("../../src/services/notificationTypes.js");

const asset = (over: Record<string, unknown> = {}) => ({
  id: "e1", hostname: "maint-unit-web01", os: "linux", osVersion: "9.4", assetType: "server",
  tags: ["prod-web"], ipAddress: "192.0.2.15", macAddress: null, status: "online", boundUser: "jdoe",
  managedBy: ["intune"], domain: "corp.example.test", agentVersion: "0.4.0", postureState: "compliant",
  ...over,
}) as never;

describe("normalizeMaintenanceCriteria", () => {
  it("null / empty rules are no criteria", () => {
    expect(svc.normalizeMaintenanceCriteria(null)).toBeNull();
    expect(svc.normalizeMaintenanceCriteria({ rules: [{ field: "hostname", values: [" "] }] })).toBeNull();
  });

  it("normalizes string and subnet rules", () => {
    expect(svc.normalizeMaintenanceCriteria({
      rules: [{ field: "hostname", op: "contains", values: ["web", "web", " db "] }, { field: "subnet", cidrs: ["192.0.2.0/24"] }],
    })).toEqual({
      version: 1, match: "all",
      rules: [{ field: "hostname", op: "contains", values: ["web", "db"] }, { field: "subnet", op: "inCidr", cidrs: ["192.0.2.0/24"] }],
    });
  });

  it("refuses status, an unknown field, a bad operator and a bad CIDR", () => {
    expect(() => svc.normalizeMaintenanceCriteria({ rules: [{ field: "status", values: ["online"] }] })).toThrow(/status/);
    expect(() => svc.normalizeMaintenanceCriteria({ rules: [{ field: "manufacturer", values: ["x"] }] })).toThrow(/Unknown criteria field/);
    expect(() => svc.normalizeMaintenanceCriteria({ rules: [{ field: "os", op: "regex", values: ["x"] }] })).toThrow(/Unknown operator/);
    expect(() => svc.normalizeMaintenanceCriteria({ rules: [{ field: "subnet", cidrs: ["not-a-cidr"] }] })).toThrow(/Invalid CIDR/);
  });
});

describe("buildCriteriaMatcher", () => {
  const match = (rules: unknown[], a = asset()) => svc.buildCriteriaMatcher(svc.normalizeMaintenanceCriteria({ rules })!)(a);

  it("ANDs rules; contains / exact / pattern are case-insensitive", () => {
    expect(match([{ field: "hostname", op: "contains", values: ["WEB"] }])).toBe(true);
    expect(match([{ field: "os", op: "exact", values: ["Linux"] }, { field: "assetType", op: "exact", values: ["server"] }])).toBe(true);
    expect(match([{ field: "os", op: "exact", values: ["linux"] }, { field: "assetType", op: "exact", values: ["workstation"] }])).toBe(false);
    expect(match([{ field: "hostname", op: "pattern", values: ["maint-*-web??"] }])).toBe(true);
  });

  it("multi-valued fields match when any value does", () => {
    expect(match([{ field: "tag", op: "exact", values: ["prod-web"] }])).toBe(true);
    expect(match([{ field: "managedBy", op: "exact", values: ["intune"] }])).toBe(true);
    expect(match([{ field: "tag", op: "exact", values: ["other"] }])).toBe(false);
  });

  it("subnet matches the current IP; no IP never matches", () => {
    expect(match([{ field: "subnet", cidrs: ["192.0.2.0/28"] }])).toBe(true);
    expect(match([{ field: "subnet", cidrs: ["198.51.100.0/24"] }])).toBe(false);
    expect(match([{ field: "subnet", cidrs: ["192.0.2.0/24"] }], asset({ ipAddress: null }))).toBe(false);
  });
});

describe("hold caps", () => {
  it("pins each kind's TTL and label", () => {
    expect(svc.holdTtlMinutes("agent-upgrade")).toBe(20);
    expect(svc.holdTtlMinutes("agent-reinstall")).toBe(30);
    expect(svc.holdTtlMinutes("agent-uninstall")).toBe(20);
    expect(Object.keys(svc.MAINTENANCE_HOLD_KINDS).sort()).toEqual(["agent-reinstall", "agent-uninstall", "agent-upgrade"]);
  });
});

describe("engine gates", () => {
  const t0 = new Date("2026-12-10T10:00:00Z");
  const later = new Date("2026-12-10T10:05:00Z");

  it("isSuppressedForNotifications: revoked or in a window", () => {
    expect(scope.isSuppressedForNotifications({ status: "online" })).toBe(false);
    expect(scope.isSuppressedForNotifications({ status: "revoked" })).toBe(true);
    expect(scope.isSuppressedForNotifications({ status: "online", inMaintenance: true })).toBe(true);
    expect(scope.assetCanTrigger({ status: "offline", inMaintenance: true })).toBe(false);
  });

  it("maintenanceFields takes the earliest open window", () => {
    expect(scope.maintenanceFields([])).toEqual({ inMaintenance: false, maintenanceSince: null });
    expect(scope.maintenanceFields([{ startedAt: later }, { startedAt: t0 }])).toEqual({ inMaintenance: true, maintenanceSince: t0 });
  });

  it("frozenReadingIsFresh: only evidence from strictly after the window opened", () => {
    expect(scope.frozenReadingIsFresh(later, true, t0)).toBe(true);
    expect(scope.frozenReadingIsFresh(t0, true, t0)).toBe(false);
    expect(scope.frozenReadingIsFresh(null, true, t0)).toBe(false);
    expect(scope.frozenReadingIsFresh(later, true, null)).toBe(false);
    expect(scope.frozenReadingIsFresh(t0, false, null)).toBe(true);
  });

  it("suppressedAtEventTime: inclusive bounds, open windows, no grace", () => {
    const spans = new Map([["e1", [{ startedAt: t0, endedAt: later }]], ["e2", [{ startedAt: t0, endedAt: null }]]]);
    expect(suppressedAtEventTime(spans, "e1", t0)).toBe(true);
    expect(suppressedAtEventTime(spans, "e1", later)).toBe(true);
    expect(suppressedAtEventTime(spans, "e1", new Date(later.getTime() + 1))).toBe(false);
    expect(suppressedAtEventTime(spans, "e2", new Date("2027-01-01T00:00:00Z"))).toBe(true);
    expect(suppressedAtEventTime(spans, null, t0)).toBe(false);
    expect(suppressedAtEventTime(spans, "e3", t0)).toBe(false);
  });

  it("isDownDetectionTrigger: offline / not-online / not-seen, nothing else", () => {
    expect(isDownDetectionTrigger({ type: "asset_state", field: "status", operator: "==", value: "offline" } as never)).toBe(true);
    expect(isDownDetectionTrigger({ type: "asset_state", field: "status", operator: "!=", value: "online" } as never)).toBe(true);
    expect(isDownDetectionTrigger({ type: "asset_metric", metric: "minutesSinceSeen", operator: ">=", threshold: 30 } as never)).toBe(true);
    expect(isDownDetectionTrigger({ type: "asset_state", field: "postureState", operator: "==", value: "noncompliant" } as never)).toBe(false);
    expect(isDownDetectionTrigger({ type: "asset_metric", metric: "minutesSinceSeen", operator: "<", threshold: 5 } as never)).toBe(false);
    expect(isDownDetectionTrigger({ type: "event", actionPattern: "agent.*" } as never)).toBe(false);
  });
});
