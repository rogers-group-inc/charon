/**
 * Users › Authentication › Browser Registration (business rule 20,
 * users-device-registration.js). Admin-equivalent accounts only; a value the
 * server's .env sets is drawn locked with the variable's name; turning the
 * gate on can be refused (409 gate_enable_refused) and then nothing saves.
 *
 * Charon's port drops polaris's tag approvers, the Discovered-networks scope
 * and its condition builder: the server has none of them.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const read = (p: string) => readFileSync(join(PUBLIC, p), "utf-8");
const JS = read("js/users-device-registration.js");

function load(perms: Record<string, string>, apiDevices: Record<string, any> = {}) {
  const rank: Record<string, number> = { none: 0, read: 1, write: 2, fullwrite: 3 };
  const listeners: Record<string, any> = {};
  const overlays: string[] = [];
  const sandbox: any = {
    escapeHtml: (s: any) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"),
    permAtLeast: (k: string, l: string) => (rank[perms[k] || "none"] || 0) >= rank[l],
    api: { devices: apiDevices },
    buildOverlay: (_z: number, title: string, _b: string, _f: string, onClose: () => void) => {
      overlays.push(title);
      setTimeout(onClose, 0);
      return { overlay: { querySelector: () => ({ addEventListener() {} }) }, close() {} };
    },
    document: {
      getElementById: (id: string) => id === "tab-browser-registration"
        ? { addEventListener: (t: string, f: any) => { listeners[t] = f; }, querySelectorAll: () => [] }
        : null,
    },
    setTimeout, clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(JS + "\n;this.M = CharonDeviceRegistrationSettings;", sandbox);
  return { M: sandbox.M, listeners, overlays };
}

const ADMIN = { users: "fullwrite", roles: "fullwrite" };
const settings = {
  settings: { enabled: false, lifetimeDays: 90, graceSeconds: 60, pendingMax: 3, enrollCodeMinutes: 30, maxActive: 5, selfRegistration: false, autoRegister: { enabled: true, scope: "rfc1918", cidrs: [] }, selfApproval: "off" },
  locked: [{ field: "enabled", envVar: "CHARON_DEVICE_GATE" }],
  retired: [], limits: { lifetimeDays: [1, 3650] }, yourIp: "10.1.2.3", enableChecks: {}, emailAvailable: false,
};
const approvers = {
  gate: false,
  config: { admins: true, roleIds: [], userIds: [] },
  summary: { approvers: 2, withoutEmail: 0 },
  roles: [{ id: "r1", name: "Operator <ops>", color: "#000", members: 3, adminEquivalent: false }, { id: "r0", name: "Administrator", members: 1, adminEquivalent: true }],
  accounts: [{ id: "u1", username: "alice", displayName: "", email: "a@example.test", role: "Operator" }],
};

describe("Browser Registration tab", () => {
  it("is for admin-equivalent accounts only (users AND roles at fullwrite)", () => {
    expect(load(ADMIN).M.canSee()).toBe(true);
    expect(load({ users: "fullwrite", roles: "write" }).M.canSee()).toBe(false);
    expect(load({ users: "write", roles: "fullwrite" }).M.canSee()).toBe(false);
  });

  it("draws a .env-set field locked with its variable, and escapes role names", () => {
    const html = load(ADMIN).M.tabHtml(settings, approvers);
    expect(html).toMatch(/id="dr-enabled"[^>]*disabled/);
    expect(html).toContain("<code>CHARON_DEVICE_GATE</code>");
    expect(html).toContain("restart Charon");
    expect(html).toContain("Operator &lt;ops&gt;");
    expect(html).not.toContain("Polaris");
  });

  it("has no tag approvers, no Discovered networks, no condition builder", () => {
    const html = load(ADMIN).M.tabHtml(settings, approvers);
    expect(html).not.toContain("Choose tags");
    expect(JS).not.toMatch(/discovered|ConditionBuilder|networkFilter|previewNetworks|tagCatalog/i);
  });

  it("says when Self-Registration cannot email anyone", () => {
    const off = load(ADMIN).M.tabHtml(settings, approvers);
    expect(off).toContain("Outbound email isn&#39;t set up on this server");
    const on = load(ADMIN).M.tabHtml({ ...settings, emailAvailable: true }, approvers);
    expect(on).not.toContain("Outbound email isn&#39;t set up");
  });

  it("says it could not load when either read failed", () => {
    expect(load(ADMIN).M.tabHtml(null, approvers)).toContain("Could not load");
    expect(load(ADMIN).M.tabHtml(settings, null)).toContain("Could not load");
  });

  it("validates typed Custom ranges before the server does", () => {
    const { M } = load(ADMIN);
    expect(M._entryProblem("10.20.0.0/16")).toBeNull();
    expect(M._entryProblem("10.20.4.10-10.20.4.50")).toBeNull();
    expect(M._entryProblem("10.20.4.10-50")).toBeNull();
    expect(M._entryProblem("0.0.0.0/0")).toMatch(/every address/);
    expect(M._entryProblem("0.0.0.0-255.255.255.255")).toMatch(/every address/);
    expect(M._entryProblem("10.0.0.300")).toBeTruthy();
    expect(M._entryProblem("hello")).toBeTruthy();
    expect(M._inEntry("10.20.4.17", "10.20.0.0/16")).toBe(true);
    expect(M._inEntry("10.21.4.17", "10.20.0.0/16")).toBe(false);
  });

  it("holds Save while nobody on the list has an email address", () => {
    const { M } = load(ADMIN);
    M.tabHtml(settings, { ...approvers, summary: { approvers: 2, withoutEmail: 2 } });
    expect(M.blocked()).toBe(true);
    M.tabHtml(settings, approvers);
    expect(M.blocked()).toBe(false);
  });

  it("a refused gate-enable explains why, saves nothing else and resolves to cancelled", async () => {
    const calls: string[] = [];
    const { M, listeners, overlays } = load(ADMIN, {
      saveSettings: async () => { calls.push("settings"); throw Object.assign(new Error("refused"), { status: 409, data: { code: "gate_enable_refused", checks: { thisBrowserRegistered: false, approvers: 1, approversWithBrowser: 0 } } }); },
      saveApprovers: async () => { calls.push("approvers"); return {}; },
      previewApprovers: async () => approvers.summary,
    });
    M.tabHtml({ ...settings, locked: [] }, approvers);
    M.wire(() => {});
    listeners.change({ target: { id: "dr-enabled", checked: true, getAttribute: () => null } });
    listeners.change({ target: { id: "dr-admins", checked: false, getAttribute: () => null } });
    expect(M.isDirty()).toBe(true);
    await expect(M.save()).resolves.toBe("cancelled");
    expect(calls).toEqual(["settings"]);
    expect(overlays).toEqual(["Can't turn the gate on yet"]);
  });

  it("saves the gate settings then the approvers, in the contract's shape", async () => {
    const bodies: any[] = [];
    const { M, listeners } = load(ADMIN, {
      saveSettings: async (b: any) => { bodies.push(b); return {}; },
      saveApprovers: async (b: any) => { bodies.push(b); return { config: b }; },
      previewApprovers: async () => approvers.summary,
    });
    M.tabHtml({ ...settings, locked: [] }, approvers);
    M.wire(() => {});
    listeners.change({ target: { name: "dr-scope", value: "custom", getAttribute: () => null } });
    listeners.change({ target: { id: "dr-x", getAttribute: (a: string) => (a === "data-dr-role" ? "r1" : null), checked: true } });
    await expect(M.save()).resolves.toBe(true);
    expect(bodies[0].settings.autoRegister).toEqual({ enabled: true, scope: "custom", cidrs: [] });
    expect(Object.keys(bodies[1]).sort()).toEqual(["admins", "roleIds", "userIds"]);
    expect(bodies[1].roleIds).toEqual(["r1"]);
    await expect(M.save()).resolves.toBe(false);
  });
});

describe("Authentication modal wiring (users.js)", () => {
  const usersJs = read("js/users.js");
  it("adds the tab only for canSee(), opens it from ?settings=browser-registration, and saves it first", () => {
    expect(usersJs).toContain('data-tab="browser-registration">Browser Registration</button>');
    expect(usersJs).toContain('tab === "browser-registration" && CharonDeviceRegistrationSettings.canSee()');
    const save = usersJs.slice(usersJs.indexOf('getElementById("btn-save-auth").addEventListener'));
    expect(save.indexOf("CharonDeviceRegistrationSettings.save()")).toBeLessThan(save.indexOf("for (var i = 0; i < sections.length"));
    expect(usersJs).toContain('return tab !== "settings" && tab !== "browser-registration";');
  });

  it("users.html loads the tab module before users.js", () => {
    const order = [...read("users.html").matchAll(/<script src="\/js\/([^"]+)"><\/script>/g)].map((m) => m[1]);
    expect(order.indexOf("users-device-registration.js")).toBeGreaterThan(order.indexOf("settings-ui.js"));
    expect(order.indexOf("users-device-registration.js")).toBeLessThan(order.indexOf("users.js"));
  });

  it("settings-api.js has the device client the port layer calls", () => {
    const sa = read("js/settings-api.js");
    for (const p of ['"/devices/settings"', '"/devices/approvers"', '"/devices/approvers/preview"', '"/devices/pending-count"', '"/auth/device"', '"/auth/devices"']) {
      expect(sa).toContain(p);
    }
  });
});
