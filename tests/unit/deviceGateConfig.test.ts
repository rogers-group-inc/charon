/**
 * tests/unit/deviceGateConfig.test.ts — rules 20(b) and 20(d): the browser
 * registration settings' environment overrides (a set variable wins and is
 * locked), the stored Setting's parser (never throws, defaults filled), the
 * merge, and the effective config. Ported from polaris; Charon has no
 * "discovered" Auto-Registration scope and no retired variables.
 */

import { describe, it, expect } from "vitest";
import {
  DEVICE_GATE_DEFAULTS,
  autoRegisterCidrProblem,
  autoRegisterRanges,
  coversEverything,
  mergeDeviceGateSettings,
  parseDeviceGateEnv,
  parseStoredDeviceGateSettings,
  toDeviceGateConfig,
} from "../../src/utils/deviceGateConfig.js";

const DAY = 86_400_000;

describe("parseDeviceGateEnv", () => {
  it("with nothing set, overrides and locks nothing", () => {
    expect(parseDeviceGateEnv({})).toEqual({ overrides: {}, locked: [], retired: [] });
    expect(parseDeviceGateEnv({ CHARON_DEVICE_GATE: "  " }).locked).toEqual([]);
  });

  it("reads on/off and the numbers, and locks each field it sets", () => {
    const r = parseDeviceGateEnv({
      CHARON_DEVICE_GATE: "on",
      CHARON_DEVICE_TOKEN_LIFETIME_DAYS: "90",
      CHARON_DEVICE_TOKEN_GRACE_SECONDS: "120",
      CHARON_DEVICE_PENDING_MAX: "5",
      CHARON_DEVICE_ENROLL_CODE_MINUTES: "30",
    });
    expect(r.overrides).toEqual({ enabled: true, lifetimeDays: 90, graceSeconds: 120, pendingMax: 5, enrollCodeMinutes: 30 });
    expect(r.locked).toEqual(["enabled", "lifetimeDays", "graceSeconds", "pendingMax", "enrollCodeMinutes"]);
    expect(parseDeviceGateEnv({ CHARON_DEVICE_GATE: "off" }).overrides.enabled).toBe(false);
  });

  it("ignores the polaris variable names", () => {
    expect(parseDeviceGateEnv({ POLARIS_DEVICE_GATE: "on" })).toEqual({ overrides: {}, locked: [], retired: [] });
  });

  it("refuses a value it does not understand (a typo stops the boot)", () => {
    expect(() => parseDeviceGateEnv({ CHARON_DEVICE_GATE: "maybe" })).toThrow(/CHARON_DEVICE_GATE/);
    expect(() => parseDeviceGateEnv({ CHARON_DEVICE_TOKEN_LIFETIME_DAYS: "0" })).toThrow(/1 to 400/);
    expect(() => parseDeviceGateEnv({ CHARON_DEVICE_TOKEN_LIFETIME_DAYS: "12.5" })).toThrow();
  });

  it("Auto-Registration: rfc1918 or a list; a range covering everything stops the boot", () => {
    expect(parseDeviceGateEnv({ CHARON_DEVICE_GATE_AUTO_REGISTER: "on" }).overrides.autoRegister).toEqual({ enabled: true, scope: "rfc1918", cidrs: [] });
    expect(parseDeviceGateEnv({ CHARON_DEVICE_GATE_AUTO_REGISTER: "on", CHARON_DEVICE_GATE_AUTO_REGISTER_CIDRS: "rfc1918" }).overrides.autoRegister?.scope).toBe("rfc1918");
    const custom = parseDeviceGateEnv({ CHARON_DEVICE_GATE_AUTO_REGISTER: "on", CHARON_DEVICE_GATE_AUTO_REGISTER_CIDRS: "10.20.0.0/16, 192.168.5.0/24" });
    expect(custom.overrides.autoRegister).toEqual({ enabled: true, scope: "custom", cidrs: ["10.20.0.0/16", "192.168.5.0/24"] });
    expect(custom.locked).toEqual(["autoRegister"]);
    expect(() => parseDeviceGateEnv({ CHARON_DEVICE_GATE_AUTO_REGISTER: "on", CHARON_DEVICE_GATE_AUTO_REGISTER_CIDRS: "0.0.0.0/0" })).toThrow(/every address/);
    expect(() => parseDeviceGateEnv({ CHARON_DEVICE_GATE_AUTO_REGISTER: "on", CHARON_DEVICE_GATE_AUTO_REGISTER_CIDRS: "not-a-range" })).toThrow();
  });

  it("refuses the Discovered scope Charon does not have", () => {
    expect(() => parseDeviceGateEnv({ CHARON_DEVICE_GATE_AUTO_REGISTER: "on", CHARON_DEVICE_GATE_AUTO_REGISTER_CIDRS: "discovered" })).toThrow(/not available/);
  });
});

describe("parseStoredDeviceGateSettings", () => {
  it("a missing row is the defaults: gate off, 30 days, 15-minute codes, 5 browsers each", () => {
    expect(parseStoredDeviceGateSettings(undefined)).toEqual(DEVICE_GATE_DEFAULTS);
    expect(DEVICE_GATE_DEFAULTS).toMatchObject({ enabled: false, lifetimeDays: 30, enrollCodeMinutes: 15, maxActive: 5, pendingMax: 3, graceSeconds: 600, selfApproval: "off" });
  });

  it("never throws: out-of-range numbers fall back, bad ranges are dropped", () => {
    const s = parseStoredDeviceGateSettings({
      enabled: true,
      lifetimeDays: 9999,
      maxActive: 0,
      selfRegistration: "yes",
      autoRegister: { enabled: true, scope: "custom", cidrs: ["10.1.0.0/16", "::/0", 5, "junk"] },
    });
    expect(s).toMatchObject({ enabled: true, lifetimeDays: 30, maxActive: 5, selfRegistration: false });
    expect(s.autoRegister).toEqual({ enabled: true, scope: "custom", cidrs: ["10.1.0.0/16"] });
    expect(() => parseStoredDeviceGateSettings("garbage")).not.toThrow();
  });

  it("a stored polaris 'discovered' scope reads as Private ranges; an unknown self-approval is Nobody", () => {
    const s = parseStoredDeviceGateSettings({ autoRegister: { enabled: true, scope: "discovered" }, selfApproval: "everyone" });
    expect(s.autoRegister).toEqual({ enabled: true, scope: "rfc1918", cidrs: [] });
    expect(s.selfApproval).toBe("off");
    expect(parseStoredDeviceGateSettings({ selfApproval: "admins" }).selfApproval).toBe("admins");
  });
});

describe("merge and effective config", () => {
  it("the environment's values win", () => {
    const stored = { ...DEVICE_GATE_DEFAULTS, enabled: true, lifetimeDays: 10 };
    const merged = mergeDeviceGateSettings(stored, { overrides: { enabled: false } });
    expect(merged).toMatchObject({ enabled: false, lifetimeDays: 10 });
  });

  it("converts to milliseconds and expands the ranges", () => {
    const cfg = toDeviceGateConfig({ ...DEVICE_GATE_DEFAULTS, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [] } });
    expect(cfg.lifetimeMs).toBe(30 * DAY);
    expect(cfg.enrollCodeMs).toBe(15 * 60_000);
    expect(cfg.autoRegister).toBe(true);
    expect(cfg.autoRegisterCidrs).toEqual(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]);
  });

  it("Custom with no ranges registers nobody", () => {
    const cfg = toDeviceGateConfig({ ...DEVICE_GATE_DEFAULTS, autoRegister: { enabled: true, scope: "custom", cidrs: [] } });
    expect(cfg.autoRegister).toBe(false);
    expect(autoRegisterRanges({ enabled: true, scope: "custom", cidrs: ["10.5.0.0/16"] })).toEqual(["10.5.0.0/16"]);
  });

  it("range checks", () => {
    expect(coversEverything("0.0.0.0/0")).toBe(true);
    expect(coversEverything("::/0")).toBe(true);
    expect(coversEverything("10.0.0.0/8")).toBe(false);
    expect(autoRegisterCidrProblem("10.0.0.0/8")).toBeNull();
    expect(autoRegisterCidrProblem("10.1.2.3")).toBeNull();
    expect(autoRegisterCidrProblem("")).toMatch(/empty/);
    expect(autoRegisterCidrProblem("10.1.2.10-10.1.2.50")).toBeNull();
    expect(autoRegisterCidrProblem("10.1.2.10-50")).toBeNull();
    expect(coversEverything("0.0.0.0-255.255.255.255")).toBe(true);
    expect(autoRegisterCidrProblem("10.1.2.50-10.1.2.10")).toMatch(/not a CIDR/);
  });
});
