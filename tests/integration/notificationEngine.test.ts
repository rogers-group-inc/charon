/**
 * tests/integration/notificationEngine.test.ts
 *
 * The notification engine end to end against charon_test (business rule 22,
 * ported from Polaris's notificationEngine / notificationPollHolds /
 * notificationEngineHysteresis / notificationEngineComposite /
 * notificationResetConditions / notificationEventTail suites, which drove a
 * host_metric rule through an in-memory prisma; Charon has no host metrics, so
 * these drive real Endpoint rows through the real database instead):
 *
 *  - an asset_state rule fires once per endpoint, stays quiet while firing, and
 *    recovers under an auto reset;
 *  - a poll-counted hold fires on its Nth evaluation (Charon's "poll" is one
 *    engine tick — readings are stamped with the tick);
 *  - hysteresis: a clearThreshold holds the alert through the dead band;
 *  - sustainPolls: recovery must hold for N ticks;
 *  - a revoked endpoint never triggers (assetCanTrigger);
 *  - an endpoint leaving the scope clears its alert as out_of_scope;
 *  - a composite (AND) fires once per endpoint at dimensionKey "";
 *  - a condition reset tree is the sole recovery authority;
 *  - the event tail fires a change rule on an endpoint Event, honouring the
 *    rule-106 guard, and a timed reset clears it;
 *  - the builder preview reports the same matches the engine would.
 *
 * Every row carries the HOST / NAME prefix and is wiped before each test.
 * Hostnames are synthetic (rule 7: no real data in this public repo).
 */

import { afterAll, beforeEach, expect, it } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { previewRule } from "../../src/services/notificationEngine.js";
import { engineTick, withEngineLock } from "./_engineTick.js";
import { runEventTail, runEventRuleTimedClear } from "../../src/services/notifications/eventTail.js";
import type { DbRule } from "../../src/services/notifications/ruleModel.js";

const d = dbDescribe;
const HOST = "engine-it";
const NAME = "engine-it";

/** Scope every rule to this suite's endpoints so parallel suites can't collide. */
const SCOPE = { condition: { op: "and", children: [{ field: "hostname", operator: "startsWith", value: HOST }] } };

async function wipe(): Promise<void> {
  const rules = await prisma.notificationRule.findMany({ where: { name: { startsWith: NAME } }, select: { id: true } });
  const ids = rules.map((r) => r.id);
  if (ids.length) {
    await prisma.notificationRuleState.deleteMany({ where: { ruleId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { ruleId: { in: ids } } });
    await prisma.notificationRule.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.event.deleteMany({ where: { resourceName: { startsWith: HOST } } });
  await prisma.endpoint.deleteMany({ where: { hostname: { startsWith: HOST } } });
}

async function seedEndpoint(name: string, data: Record<string, unknown> = {}): Promise<string> {
  const ep = await prisma.endpoint.create({
    data: { hostname: `${HOST}-${name}`, status: "offline", osPlatform: "linux", currentIp: "192.0.2.10", ...data } as never,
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

const live = (ruleId: string) => prisma.notification.findMany({
  where: { ruleId, cleared: false },
  select: { id: true, assetId: true, dimension: true, severity: true, message: true },
});

const OFFLINE = { type: "asset_state", field: "status", operator: "==", value: "offline" };

d("notification engine (business rule 22)", () => {
  beforeEach(wipe);
  afterAll(async () => {
    if (dbReachable) await wipe();
  });

  it("fires once per endpoint, stays quiet while firing, recovers on auto reset", async () => {
    const a = await seedEndpoint("a");
    const b = await seedEndpoint("b", { status: "online" });
    const ruleId = await seedRule("offline", { trigger: OFFLINE });

    await engineTick(NAME);
    let rows = await live(ruleId);
    expect(rows.map((r) => r.assetId)).toEqual([a]);
    expect(rows[0]!.message).toContain(`${HOST}-a`);
    const st = await prisma.notificationRuleState.findFirst({ where: { ruleId, assetId: a } });
    expect(st).toMatchObject({ state: "firing", dimensionKey: "" });

    // A second tick on the same condition adds nothing.
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);

    await prisma.endpoint.update({ where: { id: a }, data: { status: "online" } });
    await prisma.endpoint.update({ where: { id: b }, data: { status: "online" } });
    await engineTick(NAME);
    rows = await live(ruleId);
    expect(rows).toHaveLength(0);
    const cleared = await prisma.notification.findFirst({ where: { ruleId, assetId: a } });
    expect(cleared?.cleared).toBe(true);
  });

  it("a poll-counted hold fires on the Nth tick, and a non-qualifying tick restarts it", async () => {
    const a = await seedEndpoint("a");
    const ruleId = await seedRule("hold", { trigger: { ...OFFLINE, forPolls: 2, forDurationSec: 120 } });

    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(0);
    expect(await prisma.notificationRuleState.findFirst({ where: { ruleId, assetId: a } })).toMatchObject({ state: "pending", metRun: 1 });

    // Broken run: back online for one tick.
    await prisma.endpoint.update({ where: { id: a }, data: { status: "online" } });
    await engineTick(NAME);
    expect(await prisma.notificationRuleState.findFirst({ where: { ruleId, assetId: a } })).toMatchObject({ state: "clear" });

    await prisma.endpoint.update({ where: { id: a }, data: { status: "offline" } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(0);
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);
  });

  it("hysteresis: minutesSinceSeen fires over the line and clears only under the clear threshold", async () => {
    const minsAgo = (m: number) => new Date(Date.now() - m * 60_000);
    const a = await seedEndpoint("a", { status: "online", lastSeenAt: minsAgo(45) });
    const ruleId = await seedRule("silent", {
      trigger: { type: "asset_metric", metric: "minutesSinceSeen", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 30, forDurationSec: 0 },
      reset: { mode: "auto", clearThreshold: 10 },
    });

    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);

    // Dead band: under the fire line, above the clear line — stays firing.
    await prisma.endpoint.update({ where: { id: a }, data: { lastSeenAt: minsAgo(20) } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);

    await prisma.endpoint.update({ where: { id: a }, data: { lastSeenAt: minsAgo(2) } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(0);
  });

  it("an endpoint that has never been seen produces no minutesSinceSeen reading", async () => {
    await seedEndpoint("never", { status: "enrolled", lastSeenAt: null });
    const ruleId = await seedRule("never", {
      trigger: { type: "asset_metric", metric: "minutesSinceSeen", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 0, forDurationSec: 0 },
    });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(0);
  });

  it("sustainPolls: recovery must hold for N ticks", async () => {
    const a = await seedEndpoint("a");
    const ruleId = await seedRule("sustain", { trigger: OFFLINE, reset: { mode: "auto", sustainPolls: 2, sustainSec: 120 } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);

    await prisma.endpoint.update({ where: { id: a }, data: { status: "online" } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(0);
  });

  it("a revoked endpoint never triggers", async () => {
    await seedEndpoint("rev", { status: "revoked" });
    const ruleId = await seedRule("revoked", { trigger: { type: "asset_state", field: "status", operator: "!=", value: "online" } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(0);
  });

  it("an endpoint leaving the scope clears its alert as out of scope", async () => {
    const a = await seedEndpoint("a");
    const ruleId = await seedRule("scope", { trigger: OFFLINE });
    await engineTick(NAME);
    const [n] = await live(ruleId);
    expect(n).toBeDefined();

    await prisma.endpoint.update({ where: { id: a }, data: { hostname: "renamed-outside-scope" } });
    try {
      await engineTick(NAME);
      const row = await prisma.notification.findUnique({ where: { id: n!.id }, select: { cleared: true, clearedBy: true } });
      expect(row).toEqual({ cleared: true, clearedBy: "system:out-of-scope" });
    } finally {
      await prisma.endpoint.delete({ where: { id: a } }).catch(() => {});
    }
  });

  it("userBound and tag state fields read off the endpoint", async () => {
    await seedEndpoint("unbound", { status: "online", boundUserKey: null });
    await seedEndpoint("bound", { status: "online", boundUserKey: "user-1" });
    const ruleId = await seedRule("unbound", { trigger: { type: "asset_state", field: "userBound", operator: "==", value: "no" } });
    await engineTick(NAME);
    const rows = await live(ruleId);
    expect(rows).toHaveLength(1);
    const ep = await prisma.endpoint.findFirst({ where: { hostname: `${HOST}-unbound` }, select: { id: true } });
    expect(rows[0]!.assetId).toBe(ep!.id);
  });

  it("a composite AND fires once per endpoint at dimensionKey \"\"", async () => {
    const a = await seedEndpoint("a", { postureState: "noncompliant" });
    await seedEndpoint("b", { postureState: "compliant" });
    const ruleId = await seedRule("composite", {
      trigger: {
        type: "composite", kind: "asset", op: "and", forDurationSec: 0,
        children: [
          { type: "asset_state", field: "status", operator: "==", value: "offline" },
          { type: "asset_state", field: "postureState", operator: "==", value: "noncompliant" },
        ],
      },
    });
    await engineTick(NAME);
    const rows = await live(ruleId);
    expect(rows.map((r) => r.assetId)).toEqual([a]);
    expect(rows[0]!.dimension).toBeNull();
  });

  it("a condition reset tree is the sole recovery authority", async () => {
    const a = await seedEndpoint("a", { postureState: "noncompliant" });
    const ruleId = await seedRule("resetTree", {
      trigger: OFFLINE,
      reset: {
        mode: "condition",
        condition: { op: "and", children: [{ type: "asset_state", field: "postureState", operator: "==", value: "compliant" }] },
      },
    });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);

    // The trigger going false is not recovery under a reset tree.
    await prisma.endpoint.update({ where: { id: a }, data: { status: "online" } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(1);

    await prisma.endpoint.update({ where: { id: a }, data: { postureState: "compliant" } });
    await engineTick(NAME);
    expect(await live(ruleId)).toHaveLength(0);
  });

  it("the event tail fires a change rule about the endpoint the Event names, never on notification.email_sent", async () => {
    const a = await seedEndpoint("a", { status: "online" });
    const ruleId = await seedRule("change", { trigger: { type: "change", changeType: "endpoint_revoked" }, reset: { mode: "timed", afterSec: 60 } });
    const eventRule = await seedRule("anyEvent", { trigger: { type: "event", actionPattern: "notification.email_sent" }, scope: { allAssets: true } });
    const rules = (await prisma.notificationRule.findMany({ where: { id: { in: [ruleId, eventRule] } } })).map((r) => ({
      ...r, trigger: r.trigger, scope: r.scope, reset: r.reset, actions: [], escalation: null, severityBands: null, bandNotify: null,
      resetActions: null, repeat: null, emailComposition: null, groupByAsset: false, alertGroupId: null,
    })) as unknown as DbRule[];

    // Pin the cursor just before our events and run the tail under the engine
    // lock, so no other suite's tick moves the cursor past them.
    await withEngineLock(async () => {
      await prisma.setting.upsert({
        where: { key: "notificationEngine.lastEventCursor" },
        create: { key: "notificationEngine.lastEventCursor", value: { lastTimestamp: new Date(Date.now() - 1000).toISOString() } },
        update: { value: { lastTimestamp: new Date(Date.now() - 1000).toISOString() } },
      });
      await prisma.event.create({ data: { action: "endpoint.revoked", resourceType: "endpoint", resourceId: a, resourceName: `${HOST}-a`, message: `Revoked endpoint "${HOST}-a"` } });
      await prisma.event.create({ data: { action: "notification.email_sent", resourceType: "notification", resourceName: `${HOST}-mail`, message: "mail" } });
      await runEventTail(rules);
    });

    const rows = await live(ruleId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.assetId).toBe(a);
    expect(await live(eventRule)).toHaveLength(0);

    // Timed reset: an alert older than afterSec clears.
    const cleared = await runEventRuleTimedClear(rules, new Date(Date.now() + 120_000));
    expect(cleared).toBeGreaterThanOrEqual(1);
    expect(await live(ruleId)).toHaveLength(0);
  });

  it("the preview reports the same matches the engine fires on", async () => {
    const a = await seedEndpoint("a");
    await seedEndpoint("b", { status: "online" });
    const res = await previewRule({
      name: `${NAME} preview`, severity: "serious", trigger: OFFLINE as never, scope: SCOPE as never,
      reset: { mode: "auto" } as never, actions: [],
    } as never);
    expect(res.supported).toBe(true);
    expect(res.totalEvaluated).toBe(2);
    expect(res.meetsCount).toBe(1);
    expect(res.matches.find((m) => m.meets)?.assetId).toBe(a);
  });
});
