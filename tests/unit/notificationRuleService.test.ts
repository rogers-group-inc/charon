/**
 * tests/unit/notificationRuleService.test.ts — notificationRuleService's own
 * suite (ported from Polaris, adapted to Charon's endpoints).
 *
 * Complements, rather than repeats:
 *   - metricSeverityTiers.test.ts / rulesMatchingAssetCarveOut.test.ts (tier
 *     ladder, carve-out).
 *
 * What this adds: assertActionRefs' save-time gates for notify (channelId must
 * lead channelIds, no channel twice, every channel must exist, broadcast only
 * with a Web Push channel) and api_call (unparseable URL, the SSRF host guard)
 * — and that a clean rule reads nothing; createRule's legacy mirror, defaults
 * and audit; updateRule's identity-change and regroup clears, the nullable-Json
 * "absent keeps / null clears" rule, and the 404; the quiet-time cache bump on
 * every rule write (rule 22(j), polaris 92); the change-subscription
 * cache (read once, invalidated by every rule write); listRecipientCatalog's
 * fallback; listScopeOptions' endpoint-fact folding; and listRules' v2 fill.
 * Polaris's script / region / forecast / down-detection cases are
 * gone with those features.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

vi.mock("../../src/services/eventService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";

const h = vi.hoisted(() => ({
  bumpQuietTimeCache: vi.fn(),
}));
vi.mock("../../src/services/quietTimeHoldService.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  bumpQuietTimeCache: h.bumpQuietTimeCache,
}));

import {
  assertActionRefs,
  createRule,
  updateRule,
  deleteRule,
  listRules,
  isChangeActionSubscribed,
  listRecipientCatalog,
  listScopeOptions,
} from "../../src/services/notificationRuleService.js";
import { ruleInputSchema, type RuleInput } from "../../src/services/notificationTypes.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { CHANGE_TYPE_ACTIONS } from "../../src/services/notificationTypes/triggers.js";

const notify = (over: Record<string, unknown> = {}) => ({ type: "notify", channelId: "c-mail", ...over });
const carrier = (actions: unknown[], extra: Record<string, unknown> = {}) => ({ actions, ...extra }) as never;

const baseInput = (over: Record<string, unknown> = {}): RuleInput =>
  ruleInputSchema.parse({
    name: "Enforcement drift",
    severity: "warning",
    trigger: { type: "asset_metric", metric: "enforcementDriftCount", aggregation: "latest", windowSec: 60, operator: ">=", threshold: 5 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    ...over,
  });

const stored = (over: Record<string, unknown> = {}) => ({
  id: "r1", name: "Enforcement drift", description: null, enabled: true, severity: "warning",
  trigger: { type: "asset_metric", metric: "enforcementDriftCount", aggregation: "latest", windowSec: 60, operator: ">=", threshold: 5 },
  scope: { allAssets: true }, reset: { mode: "auto" }, actions: [], groupByAsset: false,
  clearBehavior: "auto", clearAfterSec: null, cooldownSec: null, messageTemplate: null, channels: ["in_app"], targets: [],
  emailComposition: null, escalation: null, severityBands: null, bandNotify: null, alertGroup: null,
  ...over,
});

beforeEach(() => {
  resetDbStub();
  h.bumpQuietTimeCache.mockClear();
  resetEventLogStub();
  stubbed(prisma.notificationChannel.findMany).mockResolvedValue([
    { id: "c-mail", type: "smtp" },
    { id: "c-push", type: "web_push" },
  ]);
  stubbed(prisma.notification.updateMany).mockResolvedValue({ count: 0 });
  stubbed(prisma.notificationRuleState.deleteMany).mockResolvedValue({ count: 0 });
  stubbed(prisma.notificationRule.findMany).mockResolvedValue([]);
});

// ─── assertActionRefs ───────────────────────────────────────────────────────

describe("assertActionRefs — notify", () => {
  it("passes a rule with no references without reading anything", async () => {
    await assertActionRefs(carrier([{ type: "event" }]));
    expect(prisma.notificationChannel.findMany).not.toHaveBeenCalled();
  });

  it("passes existing channels, reading them once for every action", async () => {
    await assertActionRefs(carrier([notify(), notify({ channelId: "c-push", channelIds: ["c-push", "c-mail"] })]));
    expect(prisma.notificationChannel.findMany).toHaveBeenCalledTimes(1);
    expect(stubbed(prisma.notificationChannel.findMany).mock.calls[0][0].where.id.in.sort()).toEqual(["c-mail", "c-push"]);
  });

  it("refuses a channelId that is not the first of channelIds", async () => {
    await expect(assertActionRefs(carrier([notify({ channelIds: ["c-push", "c-mail"] })])))
      .rejects.toMatchObject({ httpStatus: 400, message: "Action 1: channelId must be the first entry of channelIds" });
  });

  it("refuses the same channel listed twice", async () => {
    await expect(assertActionRefs(carrier([notify({ channelIds: ["c-mail", "c-mail"] })])))
      .rejects.toMatchObject({ message: "Action 1: the same delivery channel is listed twice" });
  });

  it("refuses a deleted channel, naming where it is", async () => {
    await expect(assertActionRefs(carrier([notify()], { resetActions: [notify({ channelId: "gone" })] })))
      .rejects.toMatchObject({ message: "Reset action 1: references a delivery channel that no longer exists" });
  });

  it("refuses an all-users broadcast with no Web Push channel, allows it beside one", async () => {
    await expect(assertActionRefs(carrier([notify({ recipientAllUsers: true })])))
      .rejects.toMatchObject({ httpStatus: 400 });
    await expect(assertActionRefs(carrier([notify({ channelId: "c-mail", channelIds: ["c-mail", "c-push"], recipientAllUsers: true })])))
      .resolves.toBeUndefined();
  });
});

describe("assertActionRefs — api_call", () => {
  it("refuses an unparseable URL and a blocked host (SSRF guard)", async () => {
    await expect(assertActionRefs(carrier([{ type: "api_call", url: "not a url" }])))
      .rejects.toMatchObject({ message: "Action 1: api_call URL is not a valid URL" });
    await expect(assertActionRefs(carrier([{ type: "api_call", url: "http://169.254.169.254/latest/meta-data" }])))
      .rejects.toMatchObject({ httpStatus: 400, message: expect.stringContaining('api_call host "169.254.169.254" is blocked') });
    await expect(assertActionRefs(carrier([{ type: "api_call", url: "http://127.0.0.1:8080/x" }])))
      .rejects.toMatchObject({ httpStatus: 400 });
  });

  it("passes a routable api_call host", async () => {
    await expect(assertActionRefs(carrier([{ type: "api_call", url: "https://hooks.example.com/x" }]))).resolves.toBeUndefined();
  });
});

// ─── createRule ─────────────────────────────────────────────────────────────

describe("createRule", () => {
  beforeEach(() => {
    stubbed(prisma.notificationRule.create).mockImplementation(async (args: { data: Record<string, unknown> }) => ({ id: "new", ...args.data }));
  });

  it("stores the input with its legacy mirror and boolean defaults, bumps the quiet-time cache and audits", async () => {
    await createRule(baseInput(), "operator");
    const data = stubbed(prisma.notificationRule.create).mock.calls[0][0].data;
    expect(data).toMatchObject({
      name: "Enforcement drift", description: null, severity: "warning", clearBehavior: "auto",
      cooldownSec: null, messageTemplate: null, requireAckNote: false, groupByAsset: false,
      createdBy: "operator",
    });
    expect(h.bumpQuietTimeCache).toHaveBeenCalledTimes(1);
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({
      action: "notification_rule.created", resourceId: "new", actor: "operator",
      message: 'Automation "Enforcement drift" created (asset_metric)', details: { triggerType: "asset_metric", severity: "warning" },
    });
  });

  it("refuses a bad action reference before writing anything", async () => {
    const input = baseInput();
    (input as { actions: unknown[] }).actions = [notify({ channelId: "gone" })];
    await expect(createRule(input)).rejects.toMatchObject({ httpStatus: 400 });
    expect(prisma.notificationRule.create).not.toHaveBeenCalled();
  });
});

// ─── updateRule / deleteRule ────────────────────────────────────────────────

describe("updateRule", () => {
  beforeEach(() => {
    stubbed(prisma.notificationRule.findUnique).mockResolvedValue(stored());
    stubbed(prisma.notificationRule.update).mockImplementation(async (args: { data: Record<string, unknown> }) => ({ id: "r1", ...args.data }));
  });

  it("is a 404 for a rule that does not exist", async () => {
    stubbed(prisma.notificationRule.findUnique).mockResolvedValue(null);
    await expect(updateRule("nope", baseInput())).rejects.toMatchObject({ httpStatus: 404 });
    expect(prisma.notificationRule.update).not.toHaveBeenCalled();
  });

  it("a changed trigger IDENTITY clears the rule's alerts as rule-edited and drops its state rows", async () => {
    const input = baseInput({ trigger: { type: "asset_metric", metric: "tagCount", aggregation: "latest", windowSec: 60, operator: ">=", threshold: 5 } });
    await updateRule("r1", input, "op");
    const clear = stubbed(prisma.notification.updateMany).mock.calls[0][0];
    expect(clear.where).toEqual({ ruleId: "r1", cleared: false });
    expect(clear.data.clearedBy).toBe("system:rule-edited");
    expect(prisma.notificationRuleState.deleteMany).toHaveBeenCalledWith({ where: { ruleId: "r1" } });
    expect(eventLog.logEvent.mock.calls[0][0].details).toMatchObject({ triggerIdentityChanged: true });
  });

  it("a threshold edit keeps the identity and clears nothing", async () => {
    await updateRule("r1", baseInput({ trigger: { type: "asset_metric", metric: "enforcementDriftCount", aggregation: "latest", windowSec: 60, operator: ">", threshold: 50 } }));
    expect(prisma.notification.updateMany).not.toHaveBeenCalled();
    expect(eventLog.logEvent.mock.calls[0][0].details).not.toHaveProperty("triggerIdentityChanged");
  });

  it("turning the per-endpoint fold off reshapes the alerts: cleared as rule-regrouped (Polaris rule 75)", async () => {
    stubbed(prisma.notificationRule.findUnique).mockResolvedValue(stored({ groupByAsset: true }));
    await updateRule("r1", baseInput());
    expect(stubbed(prisma.notification.updateMany).mock.calls[0][0].data.clearedBy).toBe("system:rule-regrouped");
  });

  it("an absent nullable-Json field is left alone; an explicit null clears it", async () => {
    const input = baseInput() as unknown as Record<string, unknown>;
    input.escalation = null;
    delete input.emailComposition;
    await updateRule("r1", input as unknown as RuleInput);
    const data = stubbed(prisma.notificationRule.update).mock.calls[0][0].data;
    expect(data.escalation).toBe(Prisma.DbNull);
    expect(data.emailComposition).toBeUndefined();
    expect(h.bumpQuietTimeCache).toHaveBeenCalled();
  });
});

describe("deleteRule", () => {
  it("is a 404 for a rule that does not exist, and deletes nothing", async () => {
    stubbed(prisma.notificationRule.findUnique).mockResolvedValue(null);
    await expect(deleteRule("nope")).rejects.toMatchObject({ httpStatus: 404 });
    expect(prisma.notificationRule.delete).not.toHaveBeenCalled();
  });

  it("audits the deletion by name and bumps the quiet-time cache", async () => {
    stubbed(prisma.notificationRule.findUnique).mockResolvedValue(stored());
    await deleteRule("r1", "op");
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ action: "notification_rule.deleted", resourceId: "r1", resourceName: "Enforcement drift", actor: "op" });
    expect(h.bumpQuietTimeCache).toHaveBeenCalled();
  });
});

// ─── change-subscription cache ──────────────────────────────────────────────

describe("isChangeActionSubscribed", () => {
  it("reads the enabled change rules once, then answers from cache until a rule write", async () => {
    stubbed(prisma.notificationRule.findUnique).mockResolvedValue(stored());
    stubbed(prisma.notificationRule.delete).mockResolvedValue({});
    // Start from a clean cache whatever ran before.
    await deleteRule("r1");
    stubbed(prisma.notificationRule.findMany).mockReset();
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([
      { trigger: { type: "change", changeType: "endpoint_enrolled" } },
      { trigger: { type: "asset_metric", metric: "tagCount" } },
    ]);

    expect(await isChangeActionSubscribed(CHANGE_TYPE_ACTIONS.endpoint_enrolled)).toBe(true);
    expect(await isChangeActionSubscribed(CHANGE_TYPE_ACTIONS.endpoint_revoked)).toBe(false);
    expect(prisma.notificationRule.findMany).toHaveBeenCalledTimes(1);
    expect(stubbed(prisma.notificationRule.findMany).mock.calls[0][0]).toEqual({ where: { enabled: true }, select: { trigger: true } });

    // A rule write invalidates: the next ask reads again.
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([{ trigger: { type: "change", changeType: "endpoint_revoked" } }]);
    await deleteRule("r1");
    expect(await isChangeActionSubscribed(CHANGE_TYPE_ACTIONS.endpoint_revoked)).toBe(true);
    expect(prisma.notificationRule.findMany).toHaveBeenCalledTimes(2);
  });
});

// ─── catalogues ─────────────────────────────────────────────────────────────

describe("listRecipientCatalog", () => {
  it("returns the roles by id", async () => {
    stubbed(prisma.role.findMany).mockResolvedValue([{ id: "r", name: "Administrator" }]);
    expect(await listRecipientCatalog()).toEqual({ roles: [{ id: "r", name: "Administrator" }] });
  });

  it("degrades to an empty list rather than failing the picker", async () => {
    stubbed(prisma.role.findMany).mockRejectedValue(new Error("x"));
    expect(await listRecipientCatalog()).toEqual({ roles: [] });
  });
});

describe("listScopeOptions", () => {
  beforeEach(() => {
    stubbed(prisma.role.findMany).mockResolvedValue([{ id: "r", name: "Operator" }]);
    stubbed(prisma.tag.findMany).mockResolvedValue([{ name: "finance" }, { name: "" }, { name: "admins" }]);
  });

  it("folds the non-revoked fleet's facts into sorted, non-blank pickers", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([
      { osPlatform: "windows", deviceFacts: { kind: "workstation", domain: "corp.example.com", managedBy: ["intune"] } },
      { osPlatform: "linux", deviceFacts: { kind: "server", domain: " ", managedBy: [] } },
      { osPlatform: "windows", deviceFacts: null },
    ]);
    const out = await listScopeOptions();
    expect(stubbed(prisma.endpoint.findMany).mock.calls[0][0].where).toEqual({ status: { not: "revoked" } });
    expect(out.assetTypes).toEqual(["server", "workstation"]);
    expect(out.osPlatforms).toEqual(["linux", "windows"]);
    expect(out.domains).toEqual(["corp.example.com"]);
    expect(out.managedBy).toEqual(expect.arrayContaining(["intune", "ad"]));
    expect(out.tags).toEqual(["admins", "finance"]);
    expect(out.roles).toEqual([{ id: "r", name: "Operator" }]);
  });

  it("offers both agent-reported kinds before any endpoint enrolls", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([]);
    const out = await listScopeOptions();
    expect(out.assetTypes).toEqual(["server", "workstation"]);
    expect(out.osPlatforms).toEqual([]);
  });
});

describe("listRules", () => {
  it("fills a pre-v2 row's NULL reset / actions from the normalizer, newest first", async () => {
    stubbed(prisma.notificationRule.findMany).mockResolvedValue([
      stored({ id: "v2" }),
      stored({ id: "old", reset: null, actions: null }),
    ]);
    const rows = await listRules();
    expect(stubbed(prisma.notificationRule.findMany).mock.calls[0][0].orderBy).toEqual({ createdAt: "desc" });
    expect(rows[0]).toBe((await stubbed(prisma.notificationRule.findMany).mock.results[0].value)[0]);
    expect(rows[1].reset).toBeTruthy();
    expect(Array.isArray(rows[1].actions)).toBe(true);
  });
});
