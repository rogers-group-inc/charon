/**
 * tests/unit/notificationSuppressionSweep.test.ts
 *
 * clearSuppressedAlerts — Charon's adaptation of polaris's suppression sweep
 * (polaris business rule 16). Polaris retired alerts on devices dark behind a
 * DOWN parent; Charon has no dependencies. What it does have is an endpoint
 * that stops being something an alert can be about — revoked or deleted — so
 * the sweep soft-clears those alerts, releases their state rows (the debounce
 * is re-earned if the endpoint ever comes back) and leaves alerts on live
 * endpoints alone. Same handoff contract as polaris: no reset actions run, and
 * one summary Event per sweep.
 *
 * Ahead of that, the maintenance half (business rule 22(k)): an endpoint with
 * an open maintenance window has its DOWN alerts retired (being down is the
 * plan) and every other alert left alone — those freeze in the engine.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

vi.mock("../../src/services/eventService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";

const h = vi.hoisted(() => ({ executeActions: vi.fn() }));
vi.mock("../../src/services/automationActionService.js", () => ({ executeActions: h.executeActions }));

import { clearSuppressedAlerts } from "../../src/services/notificationService.js";

const ALERT = (id: string, assetId: string, hostname = `host-${assetId}`) => ({
  id, assetId, assetHostname: hostname, rule: { name: "Posture non-compliant" },
});

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  h.executeActions.mockReset();
  stubbed(prisma.notification.findMany).mockResolvedValue([]);
  stubbed(prisma.endpoint.findMany).mockResolvedValue([]);
  stubbed(prisma.notification.updateMany).mockResolvedValue({ count: 0 });
  stubbed(prisma.notificationRuleState.updateMany).mockResolvedValue({ count: 0 });
  // No endpoint in maintenance unless a test says so.
  stubbed(prisma.assetMaintenanceWindow.findMany).mockResolvedValue([]);
});

describe("clearSuppressedAlerts", () => {
  it("clears an alert about a REVOKED or DELETED endpoint and releases its state row", async () => {
    stubbed(prisma.notification.findMany).mockResolvedValue([ALERT("n1", "e-revoked"), ALERT("n2", "e-deleted")]);
    // Neither id comes back from the live-endpoint read.
    stubbed(prisma.endpoint.findMany).mockResolvedValue([]);

    expect(await clearSuppressedAlerts()).toBe(2);

    expect(prisma.notification.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ["n1", "n2"] }, cleared: false },
      data: expect.objectContaining({ cleared: true, clearedBy: "system:endpoint-gone" }),
    }));
    // The state machine must let go, or the key sits firing on a dead alert.
    expect(prisma.notificationRuleState.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { notificationId: { in: ["n1", "n2"] } },
      data: expect.objectContaining({ state: "clear", notificationId: null, metRun: 0, clearRun: 0 }),
    }));
  });

  it("leaves alerts on live endpoints alone", async () => {
    stubbed(prisma.notification.findMany).mockResolvedValue([ALERT("n1", "e1"), ALERT("n2", "e2")]);
    stubbed(prisma.endpoint.findMany).mockResolvedValue([{ id: "e1" }]);

    expect(await clearSuppressedAlerts()).toBe(1);
    const upd = stubbed(prisma.notification.updateMany).mock.calls[0][0];
    expect(upd.where.id).toEqual({ in: ["n2"] });
  });

  it("reads only live, non-test alerts that name an endpoint, then only those endpoints, excluding revoked", async () => {
    stubbed(prisma.notification.findMany).mockResolvedValue([ALERT("n1", "e1"), ALERT("n2", "e1")]);
    stubbed(prisma.endpoint.findMany).mockResolvedValue([{ id: "e1" }]);
    await clearSuppressedAlerts();
    const nq = stubbed(prisma.notification.findMany).mock.calls[0][0];
    expect(nq.where).toEqual({ cleared: false, assetId: { not: null }, testRun: false });
    expect(typeof nq.take).toBe("number");
    const eq = stubbed(prisma.endpoint.findMany).mock.calls[0][0];
    // De-duplicated ids — two alerts on one endpoint ask once.
    expect(eq.where).toEqual({ id: { in: ["e1"] }, status: { not: "revoked" } });
  });

  it("with no live alerts it asks nothing about endpoints and writes nothing", async () => {
    expect(await clearSuppressedAlerts()).toBe(0);
    expect(prisma.endpoint.findMany).not.toHaveBeenCalled();
    expect(prisma.notification.updateMany).not.toHaveBeenCalled();
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });

  it("runs no reset actions — nothing recovered", async () => {
    stubbed(prisma.notification.findMany).mockResolvedValue([ALERT("n1", "gone")]);
    await clearSuppressedAlerts();
    expect(h.executeActions).not.toHaveBeenCalled();
  });

  it("audits ONE summary Event per sweep, naming each alert's endpoint", async () => {
    stubbed(prisma.notification.findMany).mockResolvedValue([ALERT("n1", "g1", "laptop-01.example.com"), ALERT("n2", "g2")]);
    await clearSuppressedAlerts();
    expect(eventLog.logEvent).toHaveBeenCalledTimes(1);
    const ev = eventLog.logEvent.mock.calls[0][0] as any;
    expect(ev).toMatchObject({ action: "notification.suppressed", message: "Cleared 2 alerts about revoked or deleted endpoints" });
    expect(ev.details).toMatchObject({ count: 2, reason: "endpoint_gone" });
    expect(ev.details.alerts[0]).toEqual({ id: "n1", assetId: "g1", hostname: "laptop-01.example.com", rule: "Posture non-compliant" });
  });

  it("retires only the DOWN alerts on an endpoint in maintenance, one Event each", async () => {
    stubbed(prisma.assetMaintenanceWindow.findMany).mockResolvedValue([
      { assetId: "m1", asset: { hostname: "laptop-01.example.test" } },
    ]);
    stubbed(prisma.notification.findMany)
      .mockResolvedValueOnce([
        { id: "d1", assetId: "m1", rule: { name: "Offline", trigger: { type: "asset_state", field: "status", operator: "==", value: "offline" } } },
        { id: "p1", assetId: "m1", rule: { name: "Posture", trigger: { type: "asset_state", field: "postureState", operator: "==", value: "noncompliant" } } },
      ])
      .mockResolvedValueOnce([]);

    expect(await clearSuppressedAlerts()).toBe(1);

    expect(prisma.notification.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ["d1"] }, cleared: false },
      data: expect.objectContaining({ cleared: true, clearedBy: "system:maintenance" }),
    }));
    expect(eventLog.logEventsBatch).toHaveBeenCalledTimes(1);
    const evs = eventLog.logEventsBatch.mock.calls[0][0] as any[];
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ action: "notification.suppressed", resourceId: "d1", details: { assetId: "m1", reason: "maintenance" } });
    expect(h.executeActions).not.toHaveBeenCalled();
  });
});
