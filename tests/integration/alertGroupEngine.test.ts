/**
 * tests/integration/alertGroupEngine.test.ts
 *
 * Grouped alerts through the engine (Polaris business rule 75 and its 75(a) /
 * 193 refinements, ported under Charon business rule 22). Adapted from
 * Polaris's alertGroupFirstSendHold / alertGroupAutomationFold /
 * alertGroupFailingPercent / alertGroupDelivery suites: Polaris folded PoE
 * ports on switches; Charon folds offline ENDPOINTS under an automation group.
 *
 *  - opening a grouped alert sends nothing and stamps when the first send is due;
 *  - an endpoint joining during the hold is in the one first message;
 *  - the release sends once, to the GROUP's recipients;
 *  - an alert that ends while held sends nothing at all;
 *  - the alert ends only when its last member does;
 *  - a percent threshold holds the opening until enough of the fold fails.
 *
 * Synthetic hostnames and example.test addresses only (rule 7).
 */

import { afterAll, beforeEach, expect, it } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe, dbReachable } from "./_helpers.js";
import { engineTick } from "./_engineTick.js";

const d = dbDescribe;
const HOST = "group-engine-it";
const NAME = "group-engine-it";

let channelId = "";

async function wipe(): Promise<void> {
  const rules = await prisma.notificationRule.findMany({ where: { name: { startsWith: NAME } }, select: { id: true } });
  const ids = rules.map((r) => r.id);
  if (ids.length) {
    await prisma.notificationRuleState.deleteMany({ where: { ruleId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { ruleId: { in: ids } } });
    await prisma.notificationRule.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.alertGroup.deleteMany({ where: { name: { startsWith: NAME } } });
  await prisma.notificationChannel.deleteMany({ where: { name: { startsWith: NAME } } });
  await prisma.endpoint.deleteMany({ where: { hostname: { startsWith: HOST } } });
}

async function seedEndpoint(name: string, status: "online" | "offline" = "offline"): Promise<string> {
  const ep = await prisma.endpoint.create({ data: { hostname: `${HOST}-${name}`, status, osPlatform: "linux" }, select: { id: true } });
  return ep.id;
}

const notify = (address: string) => ({ type: "notify", channelId, addresses: [address] });

async function seedGroupAndMember(over: Record<string, unknown> = {}): Promise<{ groupId: string; ruleId: string }> {
  const g = await prisma.alertGroup.create({
    data: {
      name: `${NAME} group`, enabled: true, requireAckNote: false, foldBy: "automation",
      actions: [notify("group@example.test")], resetActions: [notify("group-reset@example.test")], ...over,
    } as never,
    select: { id: true },
  });
  const r = await prisma.notificationRule.create({
    data: {
      name: `${NAME} offline`, enabled: false, severity: "serious",
      trigger: { type: "asset_state", field: "status", operator: "==", value: "offline" },
      scope: { condition: { op: "and", children: [{ field: "hostname", operator: "startsWith", value: HOST }] } },
      reset: { mode: "auto" }, actions: [], channels: ["in_app"], alertGroupId: g.id,
    } as never,
    select: { id: true },
  });
  return { groupId: g.id, ruleId: r.id };
}

async function targetsOf(ruleId: string): Promise<string[]> {
  const rows = await prisma.notificationDelivery.findMany({ where: { notification: { ruleId } }, select: { target: true } });
  return rows.map((r) => r.target).sort();
}

/** End the hold now, as the clock would one polling interval later. */
async function expireHolds(ruleId: string): Promise<void> {
  await prisma.notification.updateMany({
    where: { ruleId, cleared: false, firstSentAt: null },
    data: { firstSendDueAt: new Date(Date.now() - 1000) },
  });
}

d("grouped alerts through the engine (business rule 22)", () => {
  beforeEach(async () => {
    await wipe();
    const ch = await prisma.notificationChannel.create({
      data: { name: `${NAME} smtp`, type: "smtp", enabled: true, config: {} },
      select: { id: true },
    });
    channelId = ch.id;
  });

  afterAll(async () => {
    if (dbReachable) await wipe();
  });

  it("opens the alert in the app but sends nothing until the hold ends, then sends once to the group", async () => {
    await seedEndpoint("a");
    const { ruleId, groupId } = await seedGroupAndMember();
    const before = Date.now();
    await engineTick(NAME);

    const [alert] = await prisma.notification.findMany({ where: { ruleId, cleared: false } });
    expect(alert).toBeTruthy();
    expect(alert!.alertGroupId).toBe(groupId);
    expect(alert!.firstSentAt).toBeNull();
    expect(alert!.firstSendDueAt!.getTime()).toBeGreaterThan(before);
    expect(await targetsOf(ruleId)).toEqual([]);

    await engineTick(NAME);
    expect(await targetsOf(ruleId)).toEqual([]);

    await expireHolds(ruleId);
    await engineTick(NAME);
    expect(await targetsOf(ruleId)).toEqual(["group@example.test"]);
    const sent = await prisma.notification.findUniqueOrThrow({ where: { id: alert!.id } });
    expect(sent.firstSentAt).toBeTruthy();

    // Released once: a later pass sends nothing more.
    await engineTick(NAME);
    expect(await targetsOf(ruleId)).toEqual(["group@example.test"]);
  });

  it("an endpoint that joins during the hold is in the one first message", async () => {
    await seedEndpoint("a");
    const late = await seedEndpoint("b", "online");
    const { ruleId } = await seedGroupAndMember();
    await engineTick(NAME);

    await prisma.endpoint.update({ where: { id: late }, data: { status: "offline" } });
    await engineTick(NAME);
    expect(await targetsOf(ruleId)).toEqual([]);

    await expireHolds(ruleId);
    await engineTick(NAME);
    const alerts = await prisma.notification.findMany({ where: { ruleId, cleared: false } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.message).toContain("2 endpoints");
    expect(await targetsOf(ruleId)).toEqual(["group@example.test"]);
  });

  it("an alert that ends while held sends nothing, not even its reset actions", async () => {
    const a = await seedEndpoint("a");
    const { ruleId } = await seedGroupAndMember();
    await engineTick(NAME);

    await prisma.endpoint.update({ where: { id: a }, data: { status: "online" } });
    await engineTick(NAME);

    expect(await prisma.notification.count({ where: { ruleId, cleared: false } })).toBe(0);
    expect(await targetsOf(ruleId)).toEqual([]);
  });

  it("the alert ends only when its last member does", async () => {
    const a = await seedEndpoint("a");
    const b = await seedEndpoint("b");
    const { ruleId } = await seedGroupAndMember();
    await engineTick(NAME);
    expect(await prisma.notification.count({ where: { ruleId, cleared: false } })).toBe(1);

    await prisma.endpoint.update({ where: { id: a }, data: { status: "online" } });
    await engineTick(NAME);
    expect(await prisma.notification.count({ where: { ruleId, cleared: false } })).toBe(1);

    await prisma.endpoint.update({ where: { id: b }, data: { status: "online" } });
    await engineTick(NAME);
    expect(await prisma.notification.count({ where: { ruleId, cleared: false } })).toBe(0);
  });

  it("a percent threshold holds the opening until enough of the fold fails", async () => {
    await seedEndpoint("a");
    const b = await seedEndpoint("b", "online");
    await seedEndpoint("c", "online");
    await seedEndpoint("d", "online");
    const { ruleId } = await seedGroupAndMember({ minFailingPercent: 50 });

    // 1 of 4 reporting endpoints failing: under 50% — no alert.
    await engineTick(NAME);
    expect(await prisma.notification.count({ where: { ruleId, cleared: false } })).toBe(0);

    // 2 of 4: the threshold is met and the alert opens.
    await prisma.endpoint.update({ where: { id: b }, data: { status: "offline" } });
    await engineTick(NAME);
    expect(await prisma.notification.count({ where: { ruleId, cleared: false } })).toBe(1);
  });
});
