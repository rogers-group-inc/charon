/**
 * tests/integration/maintenanceSchedules.test.ts
 *
 * Endpoint maintenance (business rule 22(k), ported from polaris's
 * maintenanceSchedules / alertMaintenanceHold suites) against charon_test:
 *
 *  - an ad-hoc now-starting schedule opens a window before create returns,
 *    writes maintenance.entered, and leaves the endpoint's status alone;
 *    deleting it closes the window ("deleted") and writes maintenance.exited;
 *  - criteria resolve over the endpoint vocabulary, never match a revoked
 *    endpoint, and refuse a `status` rule;
 *  - an operator release holds for the rest of the occurrence and deletes the
 *    spent ad-hoc schedule; disabling closes the window ("disabled");
 *  - holds: opened inline, released on reattach ("released"), self-healed on
 *    expiry ("expired"), never taken on a revoked endpoint; revocation closes
 *    every window ("revoked");
 *  - the engine: an in-window endpoint never fires; its live DOWN alert is
 *    retired as planned (clearedBy system:maintenance), a non-down alert is
 *    frozen and recovers only on evidence from inside the window;
 *  - the event tail suppresses an Event stamped inside a window that has
 *    already closed (the agent-upgrade hold is seconds wide);
 *  - ownership: at write a caller manages only their own schedules or
 *    endpoints they enrolled, and never a criteria filter.
 *
 * Every row carries the HOST / NAME prefix and is wiped before each test.
 * Hostnames are synthetic (rule 7: no real data in this public repo).
 */

import { afterAll, beforeEach, expect, it } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { engineTick, withEngineLock } from "./_engineTick.js";
import { runEventTail } from "../../src/services/notifications/eventTail.js";
import { clearSuppressedAlerts } from "../../src/services/notificationService.js";
import type { DbRule } from "../../src/services/notifications/ruleModel.js";
import {
  createSchedule,
  updateSchedule,
  deleteSchedule,
  previewTargets,
  operatorReleaseAsset,
  openMaintenanceHold,
  releaseAgentHoldsOnReattach,
  reconcileMaintenance,
  maintenanceStateFor,
  assertScheduleInScope,
  scheduleCanEditMap,
  getAssetMaintenanceInfo,
} from "../../src/services/maintenanceScheduleService.js";

const d = dbDescribe;
const HOST = "maint-it";
const NAME = "maint-it";
const SCOPE = { condition: { op: "and", children: [{ field: "hostname", operator: "startsWith", value: HOST }] } };
const OFFLINE = { type: "asset_state", field: "status", operator: "==", value: "offline" };
const NONCOMPLIANT = { type: "asset_state", field: "postureState", operator: "==", value: "noncompliant" };

const ADHOC_2H = () => {
  const end = new Date(Date.now() + 2 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return {
    version: 1, kind: "oneshot", startNow: true,
    endAt: `${end.getFullYear()}-${p(end.getMonth() + 1)}-${p(end.getDate())}T${p(end.getHours())}:${p(end.getMinutes())}`,
  };
};

async function wipe(): Promise<void> {
  const rules = await prisma.notificationRule.findMany({ where: { name: { startsWith: NAME } }, select: { id: true } });
  const ids = rules.map((r) => r.id);
  if (ids.length) {
    await prisma.notificationRuleState.deleteMany({ where: { ruleId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { ruleId: { in: ids } } });
    await prisma.notificationRule.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.maintenanceSchedule.deleteMany({ where: { name: { startsWith: NAME } } });
  await prisma.event.deleteMany({ where: { resourceName: { startsWith: HOST } } });
  // Windows and holds cascade with their endpoints.
  await prisma.endpoint.deleteMany({ where: { hostname: { startsWith: HOST } } });
  await prisma.invitationCode.deleteMany({ where: { label: { startsWith: HOST } } });
}

async function seedEndpoint(name: string, data: Record<string, unknown> = {}): Promise<string> {
  const ep = await prisma.endpoint.create({
    data: { hostname: `${HOST}-${name}`, status: "online", osPlatform: "linux", currentIp: "192.0.2.10", ...data } as never,
    select: { id: true },
  });
  return ep.id;
}

async function seedRule(suffix: string, fields: Record<string, unknown>): Promise<string> {
  const r = await prisma.notificationRule.create({
    data: {
      name: `${NAME} ${suffix}`, enabled: false, severity: "serious",
      scope: SCOPE, reset: { mode: "auto" }, actions: [], channels: ["in_app"],
      ...fields,
    } as never,
    select: { id: true },
  });
  return r.id;
}

const openWindows = (assetId: string) => prisma.assetMaintenanceWindow.findMany({ where: { assetId, endedAt: null } });
const lastClosed = (assetId: string) => prisma.assetMaintenanceWindow.findFirst({
  where: { assetId, endedAt: { not: null } }, orderBy: { endedAt: "desc" },
});
const live = (ruleId: string) => prisma.notification.findMany({ where: { ruleId, cleared: false } });

d("endpoint maintenance (business rule 22(k))", () => {
  beforeEach(wipe);
  afterAll(async () => {
    if (dbReachable) await wipe();
  });

  it("an ad-hoc window opens before create returns, leaves status alone, and closes on delete", async () => {
    const a = await seedEndpoint("a");
    const s = await createSchedule({ name: `${NAME} adhoc`, assetIds: [a], schedule: ADHOC_2H() }, "alice");
    expect(await openWindows(a)).toHaveLength(1);
    expect((await maintenanceStateFor([a])).has(a)).toBe(true);
    expect((await prisma.endpoint.findUnique({ where: { id: a } }))?.status).toBe("online");
    expect(await prisma.event.count({ where: { action: "maintenance.entered", resourceId: a } })).toBe(1);
    const info = await getAssetMaintenanceInfo(a);
    expect(info.inMaintenance).toBe(true);
    expect(info.openWindows[0]!.until).not.toBeNull();

    await deleteSchedule(s.id, "alice");
    expect(await openWindows(a)).toHaveLength(0);
    expect((await lastClosed(a))?.endReason).toBe("deleted");
    expect(await prisma.event.count({ where: { action: "maintenance.exited", resourceId: a } })).toBe(1);
  });

  it("criteria match the endpoint vocabulary, skip revoked endpoints, and refuse status", async () => {
    const a = await seedEndpoint("crit-a", { currentIp: "198.51.100.7" });
    await seedEndpoint("crit-rev", { status: "revoked", currentIp: "198.51.100.8" });
    await seedEndpoint("other", { currentIp: "203.0.113.9" });
    const criteria = { rules: [{ field: "hostname", op: "contains", values: [`${HOST}-crit`] }, { field: "subnet", cidrs: ["198.51.100.0/24"] }] };
    const prev = await previewTargets({ criteria });
    expect(prev.assets.map((x) => x.id)).toEqual([a]);

    await createSchedule({ name: `${NAME} crit`, criteria, schedule: ADHOC_2H() });
    expect(await openWindows(a)).toHaveLength(1);
    await expect(createSchedule({ name: `${NAME} bad`, criteria: { rules: [{ field: "status", values: ["online"] }] }, schedule: ADHOC_2H() }))
      .rejects.toMatchObject({ httpStatus: 400 });
    await expect(createSchedule({ name: `${NAME} bad2`, criteria: { rules: [{ field: "model", values: ["x"] }] }, schedule: ADHOC_2H() }))
      .rejects.toMatchObject({ httpStatus: 400 });
  });

  it("an operator release holds for the occurrence; disabling closes the window", async () => {
    const a = await seedEndpoint("rel-a");
    const b = await seedEndpoint("rel-b");
    const adhoc = await createSchedule({ name: `${NAME} rel adhoc`, assetIds: [a], schedule: ADHOC_2H() });
    expect(await operatorReleaseAsset(a, "alice")).toBe(true);
    expect((await lastClosed(a))?.endReason).toBe("operator");
    // The spent ad-hoc deleted itself; nothing re-opens on the next tick.
    expect(await prisma.maintenanceSchedule.findUnique({ where: { id: adhoc.id } })).toBeNull();
    await reconcileMaintenance();
    expect(await openWindows(a)).toHaveLength(0);

    const shared = await createSchedule({ name: `${NAME} rel multi`, assetIds: [a, b], schedule: ADHOC_2H() });
    await operatorReleaseAsset(a);
    await reconcileMaintenance();
    expect(await openWindows(a)).toHaveLength(0); // released for this occurrence
    expect(await openWindows(b)).toHaveLength(1);

    await updateSchedule(shared.id, { name: shared.name, enabled: false, assetIds: [a, b], schedule: shared.schedule });
    expect(await openWindows(b)).toHaveLength(0);
    expect((await lastClosed(b))?.endReason).toBe("disabled");
  });

  it("holds open inline, release on reattach, expire on their own, and skip revoked endpoints", async () => {
    const a = await seedEndpoint("hold-a");
    expect(await openMaintenanceHold({ assetId: a, kind: "agent-upgrade", actor: "alice" })).toBe(true);
    const [w] = await openWindows(a);
    expect(w).toMatchObject({ holdKind: "agent-upgrade", scheduleId: null, scheduleName: "Charon Agent upgrade" });

    expect(await releaseAgentHoldsOnReattach(a)).toBe(true);
    expect(await openWindows(a)).toHaveLength(0);
    expect((await lastClosed(a))?.endReason).toBe("released");
    expect(await releaseAgentHoldsOnReattach(a)).toBe(false); // nothing held — a no-op

    await openMaintenanceHold({ assetId: a, kind: "agent-reinstall" });
    await prisma.maintenanceHold.updateMany({ where: { assetId: a }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await reconcileMaintenance();
    expect(await openWindows(a)).toHaveLength(0);
    expect((await lastClosed(a))?.endReason).toBe("expired");
    expect(await prisma.maintenanceHold.count({ where: { assetId: a } })).toBe(0);

    const rev = await seedEndpoint("hold-rev", { status: "revoked" });
    expect(await openMaintenanceHold({ assetId: rev, kind: "agent-upgrade" })).toBe(false);
  });

  it("revocation closes every window and drops the holds", async () => {
    const a = await seedEndpoint("revk");
    await createSchedule({ name: `${NAME} revk`, assetIds: [a], schedule: ADHOC_2H() });
    await openMaintenanceHold({ assetId: a, kind: "agent-uninstall" });
    expect(await openWindows(a)).toHaveLength(2);
    await prisma.endpoint.update({ where: { id: a }, data: { status: "revoked" } });
    await reconcileMaintenance();
    expect(await openWindows(a)).toHaveLength(0);
    expect((await lastClosed(a))?.endReason).toBe("revoked");
    expect(await prisma.maintenanceHold.count({ where: { assetId: a } })).toBe(0);
  });

  it("the engine: no fire in a window; a down alert is retired as planned, a posture alert freezes", async () => {
    const a = await seedEndpoint("eng-a", { status: "offline", postureState: "noncompliant" });
    const b = await seedEndpoint("eng-b", { status: "offline" });
    const down = await seedRule("down", { trigger: OFFLINE });
    const posture = await seedRule("posture", { trigger: NONCOMPLIANT });

    // b is in maintenance before anything fires: nothing fires for it.
    await createSchedule({ name: `${NAME} eng b`, assetIds: [b], schedule: ADHOC_2H() });
    await engineTick(NAME);
    expect((await live(down)).map((n) => n.assetId)).toEqual([a]);
    expect((await live(posture)).map((n) => n.assetId)).toEqual([a]);

    // a enters maintenance with both alerts live.
    await createSchedule({ name: `${NAME} eng a`, assetIds: [a], schedule: ADHOC_2H() });
    // The evaluation job runs this sweep ahead of the rules; engineTick does not.
    await clearSuppressedAlerts();
    await engineTick(NAME);
    expect(await live(down)).toHaveLength(0);
    const retired = await prisma.notification.findFirst({ where: { ruleId: down, assetId: a } });
    expect(retired?.clearedBy).toBe("system:maintenance");
    expect(await live(posture)).toHaveLength(1); // frozen

    // Compliant again, but the agent last reported BEFORE the window: no recovery.
    await prisma.endpoint.update({ where: { id: a }, data: { postureState: "compliant", lastSeenAt: new Date(Date.now() - 3600_000) } });
    await engineTick(NAME);
    expect(await live(posture)).toHaveLength(1);
    // Heard from during the window: the frozen alert may recover.
    await prisma.endpoint.update({ where: { id: a }, data: { lastSeenAt: new Date(Date.now() + 1000) } });
    await engineTick(NAME);
    expect(await live(posture)).toHaveLength(0);
  });

  it("the event tail suppresses an Event stamped inside a window that has since closed", async () => {
    const a = await seedEndpoint("tail-a");
    const ruleId = await seedRule("agentEvent", { trigger: { type: "event", actionPattern: `${HOST}.disconnected` }, reset: { mode: "timed", afterSec: 60 } });
    const rules = (await prisma.notificationRule.findMany({ where: { id: ruleId } })).map((r) => ({
      ...r, trigger: r.trigger, scope: r.scope, reset: r.reset, actions: [], escalation: null, severityBands: null, bandNotify: null,
      resetActions: null, repeat: null, emailComposition: null, groupByAsset: false, alertGroupId: null,
    })) as unknown as DbRule[];

    // A seconds-wide hold window, already closed by the time the tail runs.
    await openMaintenanceHold({ assetId: a, kind: "agent-upgrade" });
    await new Promise((r) => setTimeout(r, 30));
    await releaseAgentHoldsOnReattach(a);
    const w = await lastClosed(a);
    expect(w?.endReason).toBe("released");
    // Stamped explicitly (the DB clock may differ from this process's): one
    // Event inside the window, one after it.
    const inside = new Date((w!.startedAt.getTime() + w!.endedAt!.getTime()) / 2);
    const after = new Date(w!.endedAt!.getTime() + 1000);
    await withEngineLock(async () => {
      await prisma.setting.upsert({
        where: { key: "notificationEngine.lastEventCursor" },
        create: { key: "notificationEngine.lastEventCursor", value: { lastTimestamp: new Date(w!.startedAt.getTime() - 60_000).toISOString() } },
        update: { value: { lastTimestamp: new Date(w!.startedAt.getTime() - 60_000).toISOString() } },
      });
      await prisma.event.create({ data: { timestamp: inside, action: `${HOST}.disconnected`, resourceType: "endpoint", resourceId: a, resourceName: `${HOST}-a`, message: "inside" } });
      await prisma.event.create({ data: { timestamp: after, action: `${HOST}.disconnected`, resourceType: "endpoint", resourceId: a, resourceName: `${HOST}-a`, message: "after" } });
      await runEventTail(rules);
    });
    const rows = await live(ruleId);
    expect(rows).toHaveLength(1);
  });

  it("ownership: write reaches its own schedules and enrolled endpoints, never a filter", async () => {
    const code = await prisma.invitationCode.create({ data: { label: `${HOST} code`, codeHash: "x".repeat(96), codePrefix: "MAINTIT", createdBy: "bob" } });
    const mine = await seedEndpoint("own-mine", { invitationCodeId: code.id });
    const theirs = await seedEndpoint("own-theirs");
    const bob = { username: "bob", fullwrite: false };

    await expect(assertScheduleInScope(bob, { assetIds: [mine] }, null)).resolves.toBeUndefined();
    await expect(assertScheduleInScope(bob, { assetIds: [mine, theirs] }, null)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(assertScheduleInScope(bob, { criteria: { rules: [{ field: "hostname", values: ["x"] }] } }, null)).rejects.toMatchObject({ httpStatus: 403 });
    // A schedule bob created is his to change, whatever it targets.
    await expect(assertScheduleInScope(bob, null, { createdBy: "bob", criteria: null, assetIds: [theirs] })).resolves.toBeUndefined();
    await expect(assertScheduleInScope({ username: "carol", fullwrite: true }, { assetIds: [theirs] }, null)).resolves.toBeUndefined();

    const rows = [
      { id: "1", createdBy: "bob", criteria: null, assetIds: [theirs] },
      { id: "2", createdBy: "alice", criteria: null, assetIds: [mine] },
      { id: "3", createdBy: "alice", criteria: { rules: [] }, assetIds: [] },
      { id: "4", createdBy: "alice", criteria: null, assetIds: [mine, theirs] },
    ];
    const map = await scheduleCanEditMap(bob, rows);
    expect([...map.entries()]).toEqual([["1", true], ["2", true], ["3", false], ["4", false]]);
  });
});
