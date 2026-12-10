/**
 * tests/unit/deviceGateSettingsService.test.ts — rule 20(d): the Browser
 * Registration tab's save. Which changes are reported (they save without
 * asking, email every approver and write a warning Event); that turning
 * the gate on is refused unless this browser and an approver are registered;
 * that a field the environment sets keeps its value; Custom ranges
 * validation; the Self-approval setting (rule 20(e)); and that an unreadable
 * settings row fails closed. Ported from polaris; Charon has no Discovered
 * networks scope, so those cases are dropped.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  stored: undefined as unknown,
  readFails: false,
  saved: [] as unknown[],
  events: [] as Array<Record<string, unknown>>,
  reported: [] as unknown[],
  env: {} as Record<string, string>,
  myBrowser: 1,
  approvers: [{ id: "a1" }],
  approversWithBrowser: 1,
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: async () => {
        if (h.readFails) throw new Error("db down");
        return h.stored === undefined ? null : { value: h.stored };
      },
      upsert: async ({ create }: { create: { value: unknown } }) => {
        h.saved.push(create.value);
        h.stored = create.value;
      },
    },
    userDevice: { count: async () => h.myBrowser },
    user: { count: async () => h.approversWithBrowser },
  },
}));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: async (e: Record<string, unknown>) => void h.events.push(e) }));
vi.mock("../../src/services/deviceApproverService.js", () => ({ resolveDeviceApprovers: async () => h.approvers }));
vi.mock("../../src/services/deviceRegistrationNotifyService.js", () => ({
  notifyGateSettingsChanged: async (changes: unknown) => void h.reported.push(changes),
}));

import { DEVICE_GATE_DEFAULTS, resetDeviceGateEnvForTests, type DeviceGateSettings } from "../../src/utils/deviceGateConfig.js";
import {
  GateEnableRefused,
  deviceGateConfig,
  getDeviceGateSettingsView,
  resetDeviceGateSettingsForTests,
  rangesWithin,
  resetEnvLockedStoredFields,
  saveDeviceGateSettings,
  validateDeviceGateInput,
  reportedChanges,
  withEnvFieldsDefaulted,
} from "../../src/services/deviceGateSettingsService.js";

const ON: DeviceGateSettings = { ...DEVICE_GATE_DEFAULTS, enabled: true };
const ctx = { actor: "admin", userId: "u1", sessionDeviceId: "d1", ip: "10.0.0.5" };
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("CHARON_DEVICE_")) delete process.env[k];
  resetDeviceGateEnvForTests();
  resetDeviceGateSettingsForTests();
  Object.assign(h, { stored: undefined, readFails: false, saved: [], events: [], reported: [], myBrowser: 1, approvers: [{ id: "a1" }], approversWithBrowser: 1 });
});

describe("reportedChanges", () => {
  it("turning the gate off, Self-Registration on, a longer expiry and a higher limit are reported", () => {
    const after = { ...ON, enabled: false, selfRegistration: true, lifetimeDays: 60, maxActive: 8 };
    expect(reportedChanges(ON, after).map((c) => c.label)).toEqual([
      "Require Browser Registration", "Self-Registration", "Expire a browser not seen for", "Registered browsers per person",
    ]);
    expect(reportedChanges(ON, after)[2]).toEqual({ label: "Expire a browser not seen for", from: "30 days", to: "60 days" });
  });

  it("letting fewer in is not reported", () => {
    expect(reportedChanges({ ...ON, selfRegistration: true, lifetimeDays: 60, maxActive: 8 }, ON)).toEqual([]);
    expect(reportedChanges({ ...ON, enabled: false }, ON)).toEqual([]);
  });

  it("Auto-Registration: on, Custom → RFC 1918, or an added range is reported; a removed or narrower range does not", () => {
    const custom = (cidrs: string[]) => ({ ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs } });
    expect(reportedChanges(ON, { ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [] } })).toHaveLength(1);
    expect(reportedChanges(custom(["10.1.0.0/16"]), { ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [] } })).toHaveLength(1);
    expect(reportedChanges(custom(["10.1.0.0/16"]), custom(["10.1.0.0/16", "10.2.0.0/16"]))).toHaveLength(1);
    expect(reportedChanges(custom(["10.1.0.0/16", "10.2.0.0/16"]), custom(["10.1.0.0/16"]))).toEqual([]);
    expect(reportedChanges(custom(["10.0.0.0/8"]), custom(["10.1.0.0/16"]))).toEqual([]);
    expect(reportedChanges({ ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [] } }, custom(["10.1.0.0/16"]))).toEqual([]);
  });
});

describe("validateDeviceGateInput", () => {
  it("refuses a range covering everything, or Custom with nothing listed; drops duplicates", () => {
    const bad = (cidrs: string[]) => ({ ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs } });
    expect(() => validateDeviceGateInput(bad(["0.0.0.0/0"]))).toThrow(/every address/);
    expect(() => validateDeviceGateInput(bad(["::/0"]))).toThrow(/every address/);
    expect(() => validateDeviceGateInput(bad([]))).toThrow(/no range/);
    expect(validateDeviceGateInput(bad(["10.1.0.0/16", " 10.1.0.0/16 ", "10.2.0.0/16"])).autoRegister.cidrs).toEqual(["10.1.0.0/16", "10.2.0.0/16"]);
  });

  it("Private ranges keeps no Custom list, so a leftover one never trips the cap or a range check", () => {
    const leftover = Array.from({ length: 300 }, (_, i) => "10." + (i % 256) + "." + Math.floor(i / 256) + ".0/24").concat(["0.0.0.0/0"]);
    const out = validateDeviceGateInput({ ...ON, autoRegister: { enabled: true, scope: "rfc1918", cidrs: leftover } });
    expect(out.autoRegister).toEqual({ enabled: true, scope: "rfc1918", cidrs: [] });
  });

  it("Custom takes single addresses and IPv4 ranges; a range covering everything is refused", () => {
    const custom = (cidrs: string[]) => ({ ...ON, autoRegister: { enabled: true, scope: "custom" as const, cidrs } });
    expect(validateDeviceGateInput(custom(["10.60.4.25", "10.41.0.10-10.41.0.60", "10.42.0.10-60"])).autoRegister.cidrs)
      .toEqual(["10.60.4.25", "10.41.0.10-10.41.0.60", "10.42.0.10-60"]);
    expect(() => validateDeviceGateInput(custom(["0.0.0.0-255.255.255.255"]))).toThrow(/every address/);
    expect(() => validateDeviceGateInput(custom(["10.0.0.9-10.0.0.1"]))).toThrow(/not a CIDR/);
    expect(() => validateDeviceGateInput(custom(["plant"]))).toThrow(/not a CIDR/);
  });
});

describe("rangesWithin", () => {
  it("compares CIDRs, addresses and ranges by the addresses they cover", () => {
    expect(rangesWithin(["10.1.0.10-10.1.0.20"], ["10.1.0.0/24"])).toBe(true);
    expect(rangesWithin(["10.1.0.0/24"], ["10.1.0.0-10.1.0.127", "10.1.0.128-10.1.0.255"])).toBe(true);
    expect(rangesWithin(["10.1.0.0/23"], ["10.1.0.0/24"])).toBe(false);
    expect(rangesWithin(["10.9.9.9"], ["10.0.0.0/8"])).toBe(true);
  });
});

describe("reported changes: Self-approval (rule 20(e))", () => {
  it("allowing more people to approve their own browsers is reported; fewer does not", () => {
    expect(reportedChanges(ON, { ...ON, selfApproval: "admins" })).toEqual([{ label: "Approving their own browsers", from: "Nobody", to: "Administrators" }]);
    expect(reportedChanges({ ...ON, selfApproval: "admins" }, { ...ON, selfApproval: "approvers" })).toHaveLength(1);
    expect(reportedChanges({ ...ON, selfApproval: "approvers" }, ON)).toEqual([]);
  });
});

describe("saveDeviceGateSettings", () => {
  it("a reported change saves without asking, warns in Events and emails the approvers", async () => {
    h.stored = ON;
    const after = { ...ON, selfRegistration: true };
    const r = await saveDeviceGateSettings(after, ctx);
    await flush();
    expect(r.reported).toEqual([{ label: "Self-Registration", from: "Off", to: "On" }]);
    expect(h.saved).toHaveLength(1);
    expect(h.events.at(-1)).toMatchObject({ action: "settings.device_gate.updated", level: "warning", actor: "admin" });
    expect(h.reported).toHaveLength(1);
  });

  it("a change that lets fewer in logs info and emails nobody", async () => {
    h.stored = { ...ON, lifetimeDays: 60 };
    await saveDeviceGateSettings(ON, ctx);
    await flush();
    expect(h.events.at(-1)).toMatchObject({ level: "info" });
    expect(h.reported).toEqual([]);
  });

  it("turning the gate on is refused unless this browser and at least one approver are registered", async () => {
    h.myBrowser = 0;
    const e = await saveDeviceGateSettings(ON, ctx).catch((x) => x);
    expect(e).toBeInstanceOf(GateEnableRefused);
    expect(e.checks).toMatchObject({ ok: false, thisBrowserRegistered: false, approversWithBrowser: 1 });
    h.myBrowser = 1;
    h.approversWithBrowser = 0;
    await expect(saveDeviceGateSettings(ON, ctx)).rejects.toBeInstanceOf(GateEnableRefused);
    h.approversWithBrowser = 1;
    await expect(saveDeviceGateSettings(ON, ctx)).resolves.toBeTruthy();
    expect((await deviceGateConfig()).enabled).toBe(true);
  });

  it("a field the environment sets keeps the environment's value and is reported locked", async () => {
    process.env.CHARON_DEVICE_TOKEN_LIFETIME_DAYS = "90";
    resetDeviceGateEnvForTests();
    h.stored = { ...DEVICE_GATE_DEFAULTS, lifetimeDays: 20 };
    await saveDeviceGateSettings({ ...DEVICE_GATE_DEFAULTS, lifetimeDays: 10 }, ctx);
    // The stored row holds the DEFAULT for the locked field (not 20, not 10)…
    expect((h.saved[0] as DeviceGateSettings).lifetimeDays).toBe(DEVICE_GATE_DEFAULTS.lifetimeDays);
    // …and the effective value is the environment's.
    const view = await getDeviceGateSettingsView();
    expect(view.settings.lifetimeDays).toBe(90);
    expect(view.locked).toEqual([{ field: "lifetimeDays", envVar: "CHARON_DEVICE_TOKEN_LIFETIME_DAYS" }]);
  });

  it("removing every .env line puts each setting back to its default: the gate off, never a value stored earlier", async () => {
    process.env.CHARON_DEVICE_GATE = "on";
    process.env.CHARON_DEVICE_TOKEN_LIFETIME_DAYS = "90";
    resetDeviceGateEnvForTests();
    // A row saved before the .env took these over: gate on, 45 days.
    h.stored = { ...DEVICE_GATE_DEFAULTS, enabled: true, lifetimeDays: 45, maxActive: 8 };
    // Boot clears the stored values the .env now sets; others stay.
    expect((await resetEnvLockedStoredFields()).sort()).toEqual(["enabled", "lifetimeDays"]);
    expect(h.stored).toMatchObject({ enabled: false, lifetimeDays: DEVICE_GATE_DEFAULTS.lifetimeDays, maxActive: 8 });
    // A second boot writes nothing.
    h.saved = [];
    expect(await resetEnvLockedStoredFields()).toEqual([]);
    expect(h.saved).toEqual([]);
    // Lines removed, restart: defaults, gate off.
    for (const k of Object.keys(process.env)) if (k.startsWith("CHARON_DEVICE_")) delete process.env[k];
    resetDeviceGateEnvForTests();
    resetDeviceGateSettingsForTests();
    const view = await getDeviceGateSettingsView();
    expect(view.locked).toEqual([]);
    expect(view.settings.enabled).toBe(false);
    expect(view.settings.lifetimeDays).toBe(DEVICE_GATE_DEFAULTS.lifetimeDays);
    expect(view.settings.maxActive).toBe(8);
  });

  it("boot never replaces an unreadable row (the fail-closed fallback is not saved)", async () => {
    process.env.CHARON_DEVICE_GATE = "on";
    resetDeviceGateEnvForTests();
    h.readFails = true;
    expect(await resetEnvLockedStoredFields()).toEqual([]);
    expect(h.saved).toEqual([]);
  });

  it("withEnvFieldsDefaulted resets only the locked fields, Auto-Registration included", () => {
    const s: DeviceGateSettings = { ...DEVICE_GATE_DEFAULTS, enabled: true, maxActive: 9, autoRegister: { enabled: true, scope: "custom", cidrs: ["10.1.0.0/16"] } };
    const out = withEnvFieldsDefaulted(s, ["enabled", "autoRegister"]);
    expect(out).toMatchObject({ enabled: false, maxActive: 9, autoRegister: { enabled: false, scope: "rfc1918", cidrs: [] } });
    expect(s.autoRegister.cidrs).toEqual(["10.1.0.0/16"]); // the input is untouched
  });
});

describe("reading", () => {
  it("an unreadable settings row fails closed (gate on), unless the environment says otherwise", async () => {
    h.readFails = true;
    expect((await deviceGateConfig()).enabled).toBe(true);
    process.env.CHARON_DEVICE_GATE = "off";
    resetDeviceGateEnvForTests();
    resetDeviceGateSettingsForTests();
    expect((await deviceGateConfig()).enabled).toBe(false);
  });

  it("an unreadable row after a good read keeps the last good value", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h.stored = { ...DEVICE_GATE_DEFAULTS, enabled: false, lifetimeDays: 12 };
      expect((await deviceGateConfig()).lifetimeMs).toBe(12 * 86_400_000);
      // Past the cache, the row cannot be read: the last good value stands.
      vi.setSystemTime(Date.now() + 11_000);
      h.readFails = true;
      const cfg = await deviceGateConfig();
      expect(cfg.enabled).toBe(false);
      expect(cfg.lifetimeMs).toBe(12 * 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
