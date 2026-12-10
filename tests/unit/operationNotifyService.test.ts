/**
 * tests/unit/operationNotifyService.test.ts — the operation-email sender and
 * the install's enforcement-change notification policy (business rule 23,
 * ported from polaris rule 217): the spec is validated when the change is
 * made, resolved again at the send, sent only on enabled EMAIL channels; the
 * policy is OFF on a read failure, fills or refuses a change sent with no
 * recipients, and adds its list only to a send that has readers of its own.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  class FakeAppError extends Error {
    httpStatus: number;
    constructor(status: number, msg: string) { super(msg); this.httpStatus = status; }
  }
  const state = {
    channels: [] as Array<{ id: string; name: string; type: string; enabled: boolean; config: Record<string, unknown>; createdAt: number }>,
    users: [] as Array<{ id: string; email: string | null; roleId?: string; timezone?: string; detectedTimezone?: string | null }>,
    sent: [] as Array<{ via: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string }>,
    failVia: new Set<string>(),
    policyRow: undefined as unknown,
    settingThrows: false,
    events: [] as Array<Record<string, unknown>>,
  };
  return { state, FakeAppError };
});

vi.mock("../../src/utils/errors.js", () => ({ AppError: h.FakeAppError }));
vi.mock("../../src/db.js", () => {
  const match = (c: any, where: any) =>
    (!where.id || where.id.in.includes(c.id)) && (where.enabled === undefined || c.enabled === where.enabled) && (!where.type || where.type.in.includes(c.type));
  const pick = (c: any, select: any) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, c[k]])) : c);
  return {
    prisma: {
      notificationChannel: {
        findMany: vi.fn(async ({ where, select }: any) => h.state.channels.filter((c) => match(c, where)).sort((a, b) => a.createdAt - b.createdAt).map((c) => pick(c, select))),
        findFirst: vi.fn(async ({ where, select }: any) => {
          const c = h.state.channels.filter((x) => match(x, where)).sort((a, b) => a.createdAt - b.createdAt)[0];
          return c ? pick(c, select) : null;
        }),
        count: vi.fn(async ({ where }: any) => h.state.channels.filter((c) => match(c, where)).length),
      },
      setting: {
        findUnique: vi.fn(async () => {
          if (h.state.settingThrows) throw new Error("db down");
          return h.state.policyRow === undefined ? null : { value: h.state.policyRow };
        }),
        upsert: vi.fn(async ({ create }: any) => { h.state.policyRow = create.value; return create; }),
      },
      user: {
        findMany: vi.fn(async ({ where }: any) => h.state.users.filter((u) =>
          where.email.in.map((e: string) => e.toLowerCase()).includes(String(u.email).toLowerCase()))),
        findUnique: vi.fn(async ({ where }: any) => h.state.users.find((u) => u.id === where.id) ?? null),
      },
    },
  };
});
vi.mock("../../src/services/notificationRecipientService.js", () => ({
  resolveRecipientUsersByIds: vi.fn(async (ids?: string[]) => h.state.users.filter((u) => (ids ?? []).includes(u.id))),
  resolveUsersByRoles: vi.fn(async (ids?: string[]) => h.state.users.filter((u) => u.roleId && (ids ?? []).includes(u.roleId))),
  listRecipientUsers: vi.fn(async () => [{ id: "u1", username: "alice", displayName: "Alice", email: "alice@example.com", pushDevices: 2 }]),
}));
vi.mock("../../src/services/notificationRuleService.js", () => ({ listRecipientCatalog: vi.fn(async () => ({ roles: [{ id: "r1", name: "Change board" }] })) }));
vi.mock("../../src/services/notificationChannelService.js", () => ({ openChannelConfig: (c: unknown) => ({ ...(c as object), opened: true }) }));
vi.mock("../../src/services/notificationDeliveryService.js", () => ({
  applyBrandLetterhead: vi.fn(async (m: any) => m),
  sendEmailThroughChannel: vi.fn(async (ch: any, m: any) => {
    const via = ch.config.name || ch.type;
    if (!ch.config.opened) throw new Error("sealed config reached the transport");
    if (h.state.failVia.has(via)) throw new Error("SMTP 550");
    h.state.sent.push({ via, ...m });
  }),
}));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async (e: Record<string, unknown>) => { h.state.events.push(e); }) }));
vi.mock("../../src/services/userTimezoneService.js", () => ({ resolveTimeZone: (tz: string) => tz, serverTimeZone: () => "America/Chicago" }));

import {
  assertNotifyChannels, deliverOperationEmail, emailDeliveryAvailable, enforceRunNotifyPolicy, getOperationNotifyPolicy,
  invalidateOperationNotifyPolicyCache, mergeNotifyTargets, notifyDialogDefaults, parseOperationNotifyPolicy, prepareModeChangeNotify,
  prepareNotify, recipientsNameAnyone, saveOperationNotifyPolicy, targetFor, NO_NOTIFY, defaultNotifyFor, policyRecipients,
} from "../../src/services/operationNotifyService.js";

const render = (zone: string) => ({ subject: `s ${zone}`, text: "t", html: "<p>h</p>" });

beforeEach(() => {
  h.state.channels = [
    { id: "ch-old", name: "Old SMTP", type: "smtp", enabled: true, config: { name: "old" }, createdAt: 1 },
    { id: "ch-m365", name: "M365", type: "oauth_m365", enabled: true, config: { name: "m365" }, createdAt: 2 },
    { id: "ch-slack", name: "Slack", type: "slack", enabled: true, config: { name: "slack" }, createdAt: 0 },
    { id: "ch-off", name: "Off", type: "smtp", enabled: false, config: { name: "off" }, createdAt: 3 },
  ];
  h.state.users = [
    { id: "u1", email: "Alice@Example.com", roleId: "r1", timezone: "Europe/London" },
    { id: "u2", email: "bob@example.com", roleId: "r1", timezone: "Asia/Tokyo" },
    { id: "u3", email: null, roleId: "r2" },
  ];
  h.state.sent = [];
  h.state.failVia = new Set();
  h.state.policyRow = undefined;
  h.state.settingThrows = false;
  h.state.events = [];
  invalidateOperationNotifyPolicyCache();
});

describe("channels", () => {
  it("email is available only with an enabled SMTP / Microsoft 365 channel", async () => {
    expect(await emailDeliveryAvailable()).toBe(true);
    h.state.channels = h.state.channels.filter((c) => c.type === "slack" || !c.enabled);
    expect(await emailDeliveryAvailable()).toBe(false);
  });

  it("a chosen channel must exist, be email, and be enabled", async () => {
    expect(await assertNotifyChannels(["ch-m365", "ch-m365"])).toEqual(["ch-m365"]);
    await expect(assertNotifyChannels(["nope"])).rejects.toMatchObject({ httpStatus: 400 });
    await expect(assertNotifyChannels(["ch-slack"])).rejects.toThrow(/not an email channel/);
    await expect(assertNotifyChannels(["ch-off"])).rejects.toThrow(/disabled/);
  });
});

describe("prepareNotify / targetFor", () => {
  it("resolves users, roles and typed addresses; refuses a To that reaches nobody", async () => {
    const p = await prepareNotify({ to: { recipientRoles: ["r1"], addresses: [" Ops@Example.com "] }, cc: null, bcc: null, channelIds: [] });
    expect(p.notifyEmails.sort()).toEqual(["alice@example.com", "bob@example.com", "ops@example.com"]);
    expect(p.notifyRecipients?.to.addresses).toEqual(["ops@example.com"]);
    await expect(prepareNotify({ to: { recipientUserIds: ["u3"] }, cc: null, bcc: null, channelIds: [] })).rejects.toThrow(/reach nobody/);
  });

  it("resolves afresh at the send, falling back to the To resolved at the change", async () => {
    const p = await prepareNotify({ to: { recipientUserIds: ["u2"] }, cc: { addresses: ["cc@example.com"] }, bcc: null, channelIds: [] });
    expect(await targetFor(p)).toEqual({ to: ["bob@example.com"], cc: ["cc@example.com"], bcc: [], channelIds: [] });
    h.state.users = h.state.users.filter((u) => u.id !== "u2");
    expect((await targetFor(p)).to).toEqual(["bob@example.com"]);
  });
});

describe("deliverOperationEmail", () => {
  it("default channel: the oldest enabled EMAIL channel, one message per To address in its reader's zone, secrets opened", async () => {
    const err = await deliverOperationEmail({ to: ["alice@example.com", "x@example.com"], cc: [], bcc: [], channelIds: [] }, render);
    expect(err).toBeNull();
    expect(h.state.sent.map((s) => [s.via, s.to, s.subject])).toEqual([
      ["old", ["alice@example.com"], "s Europe/London"],
      ["old", ["x@example.com"], "s America/Chicago"],
    ]);
  });

  it("with a Cc, ONE message to the whole To line in the install's zone", async () => {
    await deliverOperationEmail({ to: ["a@example.com", "b@example.com"], cc: ["c@example.com"], bcc: [], channelIds: ["ch-m365"] }, render);
    expect(h.state.sent).toHaveLength(1);
    expect(h.state.sent[0]).toMatchObject({ via: "m365", to: ["a@example.com", "b@example.com"], cc: ["c@example.com"], subject: "s America/Chicago" });
  });

  it("says why when nothing can send, and reports a failed address without throwing", async () => {
    expect(await deliverOperationEmail({ to: [], cc: [], bcc: [], channelIds: [] }, render)).toBeNull();
    h.state.failVia.add("old");
    expect(await deliverOperationEmail({ to: ["a@example.com"], cc: [], bcc: [], channelIds: [] }, render)).toMatch(/a@example.com: SMTP 550/);
    h.state.channels = [];
    expect(await deliverOperationEmail({ to: ["a@example.com"], cc: [], bcc: [], channelIds: [] }, render)).toMatch(/no enabled email channel/);
    expect(await deliverOperationEmail({ to: ["a@example.com"], cc: [], bcc: [], channelIds: ["ch-m365"] }, render)).toMatch(/none of the chosen/);
  });
});

describe("the policy (rule 23)", () => {
  it("parses strictly: only a literal true is on; a list naming nobody is none", () => {
    expect(parseOperationNotifyPolicy(undefined)).toEqual({ required: false, recipients: null });
    expect(parseOperationNotifyPolicy({ required: "true" }).required).toBe(false);
    expect(parseOperationNotifyPolicy({ required: true, recipients: { to: {} } })).toEqual({ required: true, recipients: null });
    expect(parseOperationNotifyPolicy({ required: true, recipients: { to: { bogus: 1 } } }).recipients).toBeNull();
    expect(recipientsNameAnyone({ to: {}, cc: { addresses: ["a@example.com"] } })).toBe(true);
  });

  it("a settings read failure is OFF", async () => {
    h.state.settingThrows = true;
    expect(await getOperationNotifyPolicy()).toEqual({ required: false, recipients: null });
    expect(await enforceRunNotifyPolicy(NO_NOTIFY)).toEqual(NO_NOTIFY);
  });

  it("saves lower-cased, one Event per real change", async () => {
    await saveOperationNotifyPolicy({ required: true, recipients: { to: { addresses: ["Board@Example.com"] } } }, "admin");
    expect(h.state.policyRow).toEqual({ required: true, recipients: { to: { addresses: ["board@example.com"] }, cc: null, bcc: null } });
    await saveOperationNotifyPolicy({ required: true, recipients: { to: { addresses: ["board@example.com"] } } }, "admin");
    expect(h.state.events.map((e) => e.action)).toEqual(["setting.operation_notify_policy_updated"]);
  });

  it("off: a change with no recipients goes as asked", async () => {
    expect(await prepareModeChangeNotify(null)).toEqual(NO_NOTIFY);
  });

  it("on with nobody named: a change with no recipients is refused 400", async () => {
    h.state.policyRow = { required: true, recipients: null };
    await expect(prepareModeChangeNotify(undefined)).rejects.toMatchObject({ httpStatus: 400 });
  });

  it("on with a list: a change with no recipients takes the policy's To (a Cc-only list goes on the To)", async () => {
    h.state.policyRow = { required: true, recipients: { to: { recipientRoles: ["r1"] } } };
    expect((await prepareModeChangeNotify(null)).notifyEmails.sort()).toEqual(["alice@example.com", "bob@example.com"]);
    h.state.policyRow = { required: true, recipients: { to: {}, cc: { addresses: ["cc@example.com"] } } };
    invalidateOperationNotifyPolicyCache();
    expect((await prepareModeChangeNotify(null)).notifyEmails).toEqual(["cc@example.com"]);
    h.state.policyRow = { required: true, recipients: { to: { recipientUserIds: ["u3"] } } };
    invalidateOperationNotifyPolicyCache();
    await expect(prepareModeChangeNotify(null)).rejects.toThrow(/reaches nobody/);
  });

  it("a change with recipients of its own keeps them; the policy's list is merged at the send, one line per address", async () => {
    h.state.policyRow = { required: true, recipients: { to: { addresses: ["bob@example.com"] }, bcc: { addresses: ["audit@example.com", "alice@example.com"] } } };
    const p = await prepareModeChangeNotify({ to: { recipientUserIds: ["u1"] }, cc: null, bcc: null, channelIds: [] });
    expect(p.notifyEmails).toEqual(["alice@example.com"]);
    expect(await targetFor(p)).toEqual({ to: ["alice@example.com", "bob@example.com"], cc: [], bcc: ["audit@example.com"], channelIds: [] });
  });

  it("never adds readers to a send that has none of its own", async () => {
    h.state.policyRow = { required: true, recipients: { to: { addresses: ["board@example.com"] } } };
    expect((await targetFor(NO_NOTIFY)).to).toEqual([]);
    expect(await policyRecipients()).toEqual({ to: ["board@example.com"], cc: [], bcc: [] });
  });

  it("mergeNotifyTargets: To beats Cc beats Bcc, case-blind; channels are the base's", () => {
    expect(mergeNotifyTargets({ to: ["A@x.com"], cc: [], bcc: [], channelIds: ["c"] }, { to: ["a@x.com"], cc: ["b@x.com"], bcc: ["B@x.com", "c@x.com"] }))
      .toEqual({ to: ["A@x.com"], cc: ["b@x.com"], bcc: ["c@x.com"], channelIds: ["c"] });
  });
});

describe("dialog defaults", () => {
  it("pre-fills the caller (when they have an address), the catalogue, the email channels and the policy", async () => {
    expect(await defaultNotifyFor("u3")).toBeNull();
    const d = await notifyDialogDefaults("u1");
    expect(d.notify).toEqual({ to: { recipientUserIds: ["u1"] }, cc: null, bcc: null, channelIds: [] });
    expect(d.channels.map((c) => c.id)).toEqual(["ch-old", "ch-m365"]);
    expect(d.catalog.roles).toHaveLength(1);
    expect(d.policy).toEqual({ required: false, recipients: null });
  });
});
