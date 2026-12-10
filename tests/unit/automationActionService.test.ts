/**
 * tests/unit/automationActionService.test.ts — the own suite for
 * src/services/automationActionService.ts.
 *
 * Complements automationActions.test.ts (notify composition basics, api_call
 * body rendering, the warning Event on a failing action). Adds what it does not
 * reach: the per-call dispatchId, the both-methods preference gate, the
 * escalation / reminder / growth subject prefixes and the escalation
 * per-field merge, the event no-op, and the api_call row's meta (headers
 * sealed at rest). Polaris's quiet-time, reboot, script and contact paths are
 * not part of Charon.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// api_call headers and channel secrets are sealed with crypto.ts; pin a
// synthetic key so a developer .env cannot change the outcome.
process.env.CHARON_DATA_KEY = Buffer.alloc(32, 3).toString("base64");

const h = vi.hoisted(() => ({
  expand: vi.fn(),
  compose: vi.fn(),
}));

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
vi.mock("../../src/services/notificationRecipientService.js", () => ({
  expandDeliveries: h.expand,
  buildComposedEmail: h.compose,
}));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
import { executeActions } from "../../src/services/automationActionService.js";
import { encryptSecret, isEncryptedEnvelope } from "../../src/utils/crypto.js";
import type { AutomationAction } from "../../src/services/notificationTypes.js";

const CTX = { asset: "sw1", severity: "warning", message: "hot" };
const notify = (extra: Record<string, unknown> = {}): AutomationAction => ({ type: "notify", channelId: "c1", ...extra }) as AutomationAction;
const opts = (i = 0) => h.expand.mock.calls[i][2];
const events = () => eventLog.logEvent.mock.calls.map((c) => c[0]);

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  for (const f of Object.values(h)) f.mockReset();
  h.expand.mockResolvedValue(1);
  h.compose.mockImplementation((comp: any) => ({ subject: comp.subjectTemplate ?? "Default subject", text: comp.bodyTextTemplate ?? "t", html: "h" }));
  stubbed(prisma.notification.findUnique).mockResolvedValue({
    ruleId: "r1", assetId: "a1", metric: "minutesSinceSeen", severity: "warning", testRun: false,
  });
  stubbed(prisma.notification.update).mockResolvedValue({});
  stubbed(prisma.notification.updateMany).mockResolvedValue({ count: 1 });
  stubbed(prisma.notificationDelivery.create).mockResolvedValue({});
  stubbed(prisma.notificationDelivery.findMany).mockResolvedValue([]);
  stubbed(prisma.notificationChannel.findMany).mockResolvedValue([]);
});

// ─── fan-out basics ─────────────────────────────────────────────────────────

describe("executeActions — fan-out", () => {
  it("returns zero counts for an empty action list without reading the alert", async () => {
    expect(await executeActions("n1", [], CTX, {})).toEqual({ executed: 0, failed: 0 });
    expect(prisma.notification.findUnique).not.toHaveBeenCalled();
  });

  it("every notify row of one call shares one dispatchId; a second call mints another", async () => {
    await executeActions("n1", [notify(), notify({ channelId: "c2" })], CTX, {});
    await executeActions("n1", [notify()], CTX, {});
    const ids = h.expand.mock.calls.map((c) => c[2].dispatchId);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("a notify that produced no rows is not counted as executed", async () => {
    h.expand.mockResolvedValue(0);
    expect(await executeActions("n1", [notify()], CTX, {})).toEqual({ executed: 0, failed: 0 });
  });

  it("an event action is a no-op and never counts as executed", async () => {
    expect(await executeActions("n1", [{ type: "event" } as AutomationAction], CTX, {})).toEqual({ executed: 0, failed: 0 });
    expect(prisma.notification.findUnique).not.toHaveBeenCalled(); // not people-facing
  });

  it("a failing action writes automation.action_error and the next action still runs", async () => {
    h.expand.mockRejectedValueOnce(new Error("smtp gone"));
    const res = await executeActions("n1", [notify(), notify({ channelId: "c2" })], CTX, {
      ruleId: "r1", ruleName: "CPU", assetId: "a1", escalation: { tier: 2, attempt: 1 },
    });
    expect(res).toEqual({ executed: 1, failed: 1 });
    expect(events()[0]).toMatchObject({
      action: "automation.action_error",
      resourceType: "notification",
      resourceId: "n1",
      resourceName: "CPU",
      actor: "system:automation",
      level: "warning",
      message: "Automation action 1 (notify) failed: smtp gone",
      details: { actionIndex: 0, actionType: "notify", ruleId: "r1", assetId: "a1", escalation: { tier: 2, attempt: 1 }, err: "smtp gone" },
    });
  });

  it("the failure Event uses the exec actor and omits escalation when absent", async () => {
    h.expand.mockRejectedValue(new Error("x"));
    await executeActions("n1", [notify()], CTX, { actor: "alice" });
    expect(events()[0].actor).toBe("alice");
    expect("escalation" in (events()[0].details as object)).toBe(false);
  });

  it("a rejecting logEvent on the failure path does not escape", async () => {
    h.expand.mockRejectedValue(new Error("x"));
    eventLog.logEvent.mockRejectedValue(new Error("log down"));
    await expect(executeActions("n1", [notify()], CTX, {})).resolves.toEqual({ executed: 0, failed: 1 });
  });

  it("passes the escalation and repeat through to expandDeliveries", async () => {
    await executeActions("n1", [notify()], CTX, { escalation: { tier: 1, attempt: 2 } });
    expect(opts()).toMatchObject({ escalation: { tier: 1, attempt: 2 } });
    expect(h.expand.mock.calls[0][1]).toEqual([{ channelId: "c1" }]);
  });

  it("followUp rides only when the context carries a policy sentence", async () => {
    await executeActions("n1", [notify()], CTX, {});
    expect("followUp" in opts(0)).toBe(false);
    await executeActions("n1", [notify()], { ...CTX, "repeat.policy": "Repeats hourly.", "escalation.policy": "Escalates in 1h." }, {});
    expect(opts(1).followUp).toBe("Repeats hourly. Escalates in 1h.");
  });

  it("an all-clear asks for no ack and carries the recovery message", async () => {
    await executeActions("n1", [notify()], { ...CTX, severity: "resolved", message: "back to normal" }, {});
    expect(opts()).toMatchObject({ noAck: true, allClearMessage: "back to normal" });
  });
});

// ─── rule 22(f) (polaris 39): the both-methods gate ─────────────────────────────────────────────────────

describe("executeActions — respectUserPreference (rule 22(f) (polaris 39))", () => {
  it("is absent when the action does not ask", async () => {
    await executeActions("n1", [notify()], CTX, {});
    expect("enforceUserPreference" in opts()).toBe(false);
    expect(prisma.notificationChannel.findMany).not.toHaveBeenCalled();
  });

  it("one channel can never be both methods — false with no query", async () => {
    await executeActions("n1", [notify({ respectUserPreference: true })], CTX, {});
    expect(opts().enforceUserPreference).toBe(false);
    expect(prisma.notificationChannel.findMany).not.toHaveBeenCalled();
  });

  it("an email + web push group enforces the preference", async () => {
    stubbed(prisma.notificationChannel.findMany).mockResolvedValue([{ type: "smtp" }, { type: "web_push" }]);
    await executeActions("n1", [notify({ respectUserPreference: true, channelIds: ["c1", "c2"] })], CTX, {});
    expect(opts().enforceUserPreference).toBe(true);
    expect(stubbed(prisma.notificationChannel.findMany).mock.calls[0][0].where.id.in.sort()).toEqual(["c1", "c2"]);
  });

  it("chat channels do not count as a method", async () => {
    stubbed(prisma.notificationChannel.findMany).mockResolvedValue([{ type: "smtp" }, { type: "slack" }, { type: "oauth_m365" }]);
    await executeActions("n1", [notify({ respectUserPreference: true }), notify({ channelId: "c2" }), notify({ channelId: "c3" })], CTX, {});
    expect(opts().enforceUserPreference).toBe(false);
  });

  it("the answer is read once per group across several asking actions", async () => {
    stubbed(prisma.notificationChannel.findMany).mockResolvedValue([{ type: "smtp" }, { type: "web_push" }]);
    await executeActions("n1", [notify({ respectUserPreference: true }), notify({ channelId: "c2", respectUserPreference: true })], CTX, {});
    expect(prisma.notificationChannel.findMany).toHaveBeenCalledTimes(1);
    expect(opts(1).enforceUserPreference).toBe(true);
  });
});

// ─── composition ────────────────────────────────────────────────────────────

describe("executeActions — composition", () => {
  it("escalation: per-field tier → rule merge; cc/bcc only from the tier; [ESCALATION n] prefix", async () => {
    await executeActions("n1", [notify({ emailComposition: { bodyTextTemplate: "tier body", cc: { addresses: ["c@x.com"] } } })], CTX, {
      escalation: { tier: 3, attempt: 1 },
      ruleEmailComposition: { subjectTemplate: null, bodyTextTemplate: "rule body", bodyHtmlTemplate: "rule html", bcc: { addresses: ["b@x.com"] } },
    });
    expect(h.compose.mock.calls[0][0]).toEqual({
      subjectTemplate: null,
      bodyTextTemplate: "tier body",
      bodyHtmlTemplate: "rule html",
      cc: { addresses: ["c@x.com"] },
      bcc: null,
    });
    expect(opts().composedEmail.subject).toBe("[ESCALATION 3] Default subject");
  });

  it("escalation keeps an operator subject verbatim", async () => {
    await executeActions("n1", [notify()], CTX, { escalation: { tier: 1, attempt: 1 }, ruleEmailComposition: { subjectTemplate: "Mine {asset}" } });
    expect(opts().composedEmail.subject).toBe("Mine {asset}");
  });

  it("reminder: [REMINDER n] prefix, with the age only on the quiet-resumed one", async () => {
    await executeActions("n1", [notify()], CTX, { repeat: { attempt: 4 } });
    await executeActions("n1", [notify()], CTX, { repeat: { attempt: 5, elapsed: "9h 12m" } });
    await executeActions("n1", [notify()], CTX, { repeat: { attempt: 6, elapsed: "9h 12m", quietResumed: true } });
    expect(h.expand.mock.calls.map((c) => c[2].composedEmail.subject)).toEqual([
      "[REMINDER 4] Default subject",
      "[REMINDER 5] Default subject",
      "[REMINDER 6 · ACTIVE 9h 12m] Default subject",
    ]);
  });

  it("reminder uses the action composition wholesale and keeps an operator subject", async () => {
    await executeActions("n1", [notify({ emailComposition: { subjectTemplate: "Act" } })], CTX, { repeat: { attempt: 2 }, ruleEmailComposition: { subjectTemplate: "Rule" } });
    expect(opts().composedEmail.subject).toBe("Act");
  });

  it("growth: [UPDATED · n · change] prefix; bare count without a change", async () => {
    await executeActions("n1", [notify()], CTX, { growth: { count: 9, change: "port7 back" } });
    await executeActions("n1", [notify()], CTX, { growth: { count: 2 } });
    expect(h.expand.mock.calls.map((c) => c[2].composedEmail.subject)).toEqual([
      "[UPDATED · 9 · port7 back] Default subject",
      "[UPDATED · 2] Default subject",
    ]);
  });

  it("escalation wins over repeat / growth when both are set", async () => {
    await executeActions("n1", [notify()], CTX, { escalation: { tier: 2, attempt: 1 }, repeat: { attempt: 3 }, growth: { count: 4 } });
    expect(opts().composedEmail.subject).toBe("[ESCALATION 2] Default subject");
  });

  it("a plain fire with no composition anywhere still composes from {}", async () => {
    await executeActions("n1", [notify()], CTX, {});
    expect(h.compose.mock.calls[0][0]).toEqual({});
    expect(opts().composedEmail.subject).toBe("Default subject");
  });
});

// ─── api_call ─────────────────────────────────────────────

describe("executeActions — api_call", () => {
  const api = (extra: Record<string, unknown> = {}) => ({ type: "api_call", method: "POST", url: "https://hook.example.com/x", timeoutSec: 10, ...extra }) as AutomationAction;

  it("writes one NULL-channel api_call delivery, header values sealed, and counts it", async () => {
    const res = await executeActions("n1", [api({ headers: { Authorization: "Bearer example-token" }, bodyTemplate: "host={asset}" })], CTX, {});
    expect(res).toEqual({ executed: 1, failed: 0 });
    const data = stubbed(prisma.notificationDelivery.create).mock.calls[0][0].data;
    expect(data).toMatchObject({
      notificationId: "n1",
      channelId: null,
      transport: "api_call",
      target: "https://hook.example.com/x",
      meta: { apiCall: true, method: "POST", url: "https://hook.example.com/x", body: "host=sw1", timeoutSec: 10 },
    });
    const sealed = data.meta.headers.Authorization as string;
    expect(isEncryptedEnvelope(sealed)).toBe(true);
    expect(sealed).not.toContain("example-token");
  });

  it("does not seal a header value twice", async () => {
    const once = encryptSecret("Bearer example-token");
    await executeActions("n1", [api({ headers: { Authorization: once } })], CTX, {});
    expect(stubbed(prisma.notificationDelivery.create).mock.calls[0][0].data.meta.headers.Authorization).toBe(once);
  });

  it("omits empty headers and a blank body; stamps escalation", async () => {
    await executeActions("n1", [api({ headers: {}, bodyTemplate: "   " })], CTX, { escalation: { tier: 1, attempt: 2 } });
    const meta = stubbed(prisma.notificationDelivery.create).mock.calls[0][0].data.meta;
    expect(meta).toEqual({ apiCall: true, method: "POST", url: "https://hook.example.com/x", timeoutSec: 10, escalation: { tier: 1, attempt: 2 } });
  });

  it("is not people-facing: alone it never reads the alert row", async () => {
    await executeActions("n1", [api()], CTX, {});
    expect(prisma.notification.findUnique).not.toHaveBeenCalled();
  });
});
