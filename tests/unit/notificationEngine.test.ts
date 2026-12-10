/**
 * tests/unit/notificationEngine.test.ts
 *
 * Pure-function coverage for the notification rules engine (ported from
 * Polaris's suite of the same name, Charon business rule 22): comparators, glob
 * matching, reading/recovery decisions, the device-identifier filters, and the
 * Charon-specific pieces — the endpoint scope row, the revocation gate, the
 * worst-sync-status fold and the Event → endpoint mapping. The DB-bound
 * evaluation path is covered by tests/integration/notificationEngine.test.ts.
 */

import { describe, it, expect } from "vitest";
import { compareNum, compareValue, engineSustainPolls } from "../../src/services/notifications/ruleModel.js";
import { globToRegExp, eventEndpointId, ENDPOINT_RESOURCE_TYPE } from "../../src/services/notifications/eventTail.js";
import { readingMeets, recoveredMeets, engineSustainSec, applyDeviceFilters, worstSyncStatus, resolveHostMetricReading } from "../../src/services/notifications/readings.js";
import { assetCanTrigger, isSuppressedForNotifications, regionSnapshot, scopeRowFromEndpoint } from "../../src/services/notifications/scope.js";
import { evaluationOrder } from "../../src/services/notifications/evaluation.js";
import { applicableTemplateTokens } from "../../src/services/notifications/preview.js";

describe("compareNum", () => {
  it("evaluates every operator", () => {
    expect(compareNum(90, ">", 80)).toBe(true);
    expect(compareNum(80, ">", 80)).toBe(false);
    expect(compareNum(80, ">=", 80)).toBe(true);
    expect(compareNum(70, "<", 80)).toBe(true);
    expect(compareNum(80, "<=", 80)).toBe(true);
    expect(compareNum(80, "==", 80)).toBe(true);
    expect(compareNum(80, "!=", 81)).toBe(true);
    expect(compareNum(80, "??", 80)).toBe(false);
  });
});

describe("compareValue", () => {
  it("compares strings case-insensitively on equality", () => {
    expect(compareValue("OFFLINE", "==", "offline")).toBe(true);
    expect(compareValue("online", "!=", "offline")).toBe(true);
  });
  it("compares booleans via stringification", () => {
    expect(compareValue(true, "==", "true")).toBe(true);
    expect(compareValue(false, "==", "true")).toBe(false);
  });
  it("falls back to numeric comparison when both coerce to numbers", () => {
    expect(compareValue(3, ">=", 3)).toBe(true);
    expect(compareValue("5", ">", "3")).toBe(true);
  });
  it("a blank string is no reading, not 0", () => {
    expect(compareValue("", ">=", 0)).toBe(false);
  });
  it("returns false for null/undefined", () => {
    expect(compareValue(null, "==", "x")).toBe(false);
    expect(compareValue(undefined as never, "==", "x")).toBe(false);
  });
});

describe("globToRegExp", () => {
  it("matches exact action strings", () => {
    expect(globToRegExp("endpoint.revoked").test("endpoint.revoked")).toBe(true);
    expect(globToRegExp("endpoint.revoked").test("endpoint.enrolled")).toBe(false);
  });
  it("treats * as a wildcard and anchors the pattern", () => {
    const re = globToRegExp("integration.test.*");
    expect(re.test("integration.test.failed")).toBe(true);
    expect(re.test("integration.test.recovered")).toBe(true);
    expect(re.test("integration.discovery.failed")).toBe(false);
    expect(globToRegExp("endpoint.enrolled").test("endpoint.enrolled.extra")).toBe(false);
  });
  it("is case-insensitive", () => {
    expect(globToRegExp("Endpoint.*").test("endpoint.revoked")).toBe(true);
  });
});

const METRIC = { type: "asset_metric", metric: "minutesSinceSeen", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 30, forDurationSec: 0 } as never;
const STATE = { type: "asset_state", field: "status", operator: "==", value: "offline", forDurationSec: 0 } as never;

describe("readingMeets", () => {
  it("asset_metric compares numerically and never meets on a non-number", () => {
    expect(readingMeets(METRIC, 45)).toBe(true);
    expect(readingMeets(METRIC, 10)).toBe(false);
    expect(readingMeets(METRIC, null)).toBe(false);
    expect(readingMeets(METRIC, "45")).toBe(false);
  });
  it("asset_state compares the field value", () => {
    expect(readingMeets(STATE, "offline")).toBe(true);
    expect(readingMeets(STATE, "online")).toBe(false);
  });
  it("event / change triggers have no reading", () => {
    expect(readingMeets({ type: "event", actionPattern: "*" } as never, "x")).toBe(false);
  });
});

describe("recoveredMeets (hysteresis)", () => {
  it("is !meets without a clear threshold", () => {
    expect(recoveredMeets(METRIC, { mode: "auto" } as never, 10)).toBe(true);
    expect(recoveredMeets(METRIC, { mode: "auto" } as never, 45)).toBe(false);
  });
  it("needs the value past the clear threshold — the dead band is neither", () => {
    const reset = { mode: "auto", clearThreshold: 10 } as never;
    expect(recoveredMeets(METRIC, reset, 20)).toBe(false); // dead band
    expect(readingMeets(METRIC, 20)).toBe(false);
    expect(recoveredMeets(METRIC, reset, 5)).toBe(true);
  });
  it("ignores the clear threshold for a state trigger and for a non-auto reset", () => {
    expect(recoveredMeets(STATE, { mode: "auto", clearThreshold: 1 } as never, "online")).toBe(true);
    expect(recoveredMeets(METRIC, { mode: "manual", clearThreshold: 10 } as never, 20)).toBe(true);
  });
  it("counts an absent reading as recovered", () => {
    expect(recoveredMeets(METRIC, { mode: "auto", clearThreshold: 10 } as never, null)).toBe(true);
  });
});

describe("engine sustain", () => {
  it("is the reset's own sustain — Charon has no monitor state machine to consume it", () => {
    expect(engineSustainSec({ trigger: STATE, reset: { mode: "auto", sustainSec: 120 } as never })).toBe(120);
    expect(engineSustainSec({ trigger: STATE, reset: { mode: "auto" } as never })).toBe(0);
    expect(engineSustainPolls({ trigger: STATE, reset: { mode: "auto", sustainPolls: 3 } as never })).toBe(3);
  });
});

describe("applyDeviceFilters", () => {
  const fleet = [
    { id: "1", hostname: "WS-ACCT-01", ipAddress: "198.51.100.12", macAddress: "aa:bb:cc:00:00:01" },
    { id: "2", hostname: "srv-db-2", ipAddress: "203.0.113.5", macAddress: "00:50:56:aa:bb:02" },
    { id: "3", hostname: null, ipAddress: null, macAddress: null },
  ];
  const ids = (df: Record<string, string>) => applyDeviceFilters(fleet, df).map((a) => a.id);

  it("narrows by each identifier dimension", () => {
    expect(ids({ hostnamePattern: "acct" })).toEqual(["1"]);
    expect(ids({ ipPattern: "198.51" })).toEqual(["1"]);
    expect(ids({ ipPattern: "198.51.100.0/24" })).toEqual(["1"]);
    expect(ids({ macPattern: "00-50-56" })).toEqual(["2"]); // separator-insensitive
  });
  it("dimensions AND together, and a device missing the field never matches", () => {
    expect(ids({ hostnamePattern: "acct", ipPattern: "203.0." })).toEqual([]);
    expect(ids({ hostnamePattern: "x" })).toEqual([]);
  });
  it("no identifier pattern set passes the set through untouched", () => {
    expect(applyDeviceFilters(fleet, {})).toBe(fleet);
    expect(applyDeviceFilters(fleet, null as never)).toBe(fleet);
    expect(applyDeviceFilters(fleet, undefined)).toBe(fleet);
  });
});

describe("worstSyncStatus", () => {
  it("reports the worst status present: error > drift > pending > dry_run > in_sync", () => {
    expect(worstSyncStatus(new Map([["in_sync", 4], ["drift", 1]]))).toBe("drift");
    expect(worstSyncStatus(new Map([["drift", 2], ["error", 1]]))).toBe("error");
    expect(worstSyncStatus(new Map([["dry_run", 3]]))).toBe("dry_run");
    expect(worstSyncStatus(new Map([["in_sync", 3]]))).toBe("in_sync");
  });
  it("is null when the endpoint has no enforcement objects", () => {
    expect(worstSyncStatus(undefined)).toBeNull();
    expect(worstSyncStatus(new Map([["error", 0]]))).toBeNull();
  });
});

describe("host metrics", () => {
  it("Charon has none, so the host resolver never reads", async () => {
    expect(await resolveHostMetricReading({})).toBeNull();
  });
});

describe("scopeRowFromEndpoint", () => {
  const row = {
    id: "e1", hostname: "ws-01", osPlatform: "windows", osVersion: "11", agentVersion: "1.2",
    status: "online", currentIp: "192.0.2.7", currentMac: "aa:bb:cc:dd:ee:ff",
    boundUserKey: "u-1", boundUserName: "Example User", deviceFacts: { kind: "workstation", managedBy: ["intune"] },
    postureState: "compliant", tags: [{ tag: { name: "staff" } }, { tag: { name: "vpn" } }],
    lastSeenAt: new Date("2026-12-10T00:00:00Z"), postureAt: null, hostEnforcementMode: "monitor",
    hostEnforcementReport: { status: "applied" },
  };
  it("maps the endpoint onto the scope row the engine reads", () => {
    const a = scopeRowFromEndpoint(row as never);
    expect(a).toMatchObject({
      id: "e1", hostname: "ws-01", assetType: "workstation", os: "windows", tags: ["staff", "vpn"],
      ipAddress: "192.0.2.7", macAddress: "aa:bb:cc:dd:ee:ff", status: "online", postureState: "compliant",
      boundUserKey: "u-1", hostEnforcementMode: "monitor", hostEnforcementStatus: "applied",
    });
  });
  it("reads no host-enforcement status before the agent's first report", () => {
    expect(scopeRowFromEndpoint({ ...row, hostEnforcementReport: {} } as never).hostEnforcementStatus).toBeNull();
  });
});

describe("the trigger gate", () => {
  it("a revoked endpoint is suppressed and cannot trigger; every other status can", () => {
    expect(isSuppressedForNotifications({ status: "revoked" })).toBe(true);
    expect(assetCanTrigger({ status: "revoked" })).toBe(false);
    for (const s of ["pending", "enrolled", "online", "offline"]) expect(assetCanTrigger({ status: s })).toBe(true);
  });
  it("Charon carries no region tags", () => {
    expect(regionSnapshot(["region:east", "staff"])).toEqual([]);
  });
});

describe("eventEndpointId", () => {
  it("is the resourceId of an endpoint Event and null for anything else", () => {
    expect(eventEndpointId({ resourceType: ENDPOINT_RESOURCE_TYPE, resourceId: "e1" })).toBe("e1");
    expect(eventEndpointId({ resourceType: "integration", resourceId: "i1" })).toBeNull();
    expect(eventEndpointId({ resourceType: "endpoint", resourceId: null })).toBeNull();
  });
});

describe("evaluationOrder", () => {
  it("keeps the rules' own order (no Polaris per-core handoff)", () => {
    const rules = [{ trigger: { type: "asset_metric" } }, { trigger: { type: "asset_state" } }];
    const out = evaluationOrder(rules);
    expect(out).toEqual(rules);
    expect(out).not.toBe(rules);
  });
});

describe("applicableTemplateTokens", () => {
  it("offers threshold tokens to a metric trigger and event tokens to an event trigger only", () => {
    const metric = applicableTemplateTokens(METRIC);
    const event = applicableTemplateTokens({ type: "event", actionPattern: "*" } as never);
    expect(metric).toContain("{threshold}");
    expect(event).not.toContain("{threshold}");
    expect(event.some((t) => t.startsWith("{event."))).toBe(true);
    expect(metric.some((t) => t.startsWith("{event."))).toBe(false);
  });
});
