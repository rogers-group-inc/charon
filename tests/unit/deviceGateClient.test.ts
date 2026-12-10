/**
 * The client half of the registered-browser gate (business rule 20): app.js
 * wraps window.fetch so ONE refusal — 403 {code:"device_not_registered"} —
 * from any caller, on either client layer, drops the browser's local data
 * (all but the appearance keys) and goes to /device.html. Anything else passes
 * through untouched.
 *
 * The gate block of app.js is run on its own in a vm (it is self-contained:
 * storage, Cache Storage, location, fetch), so the real code is what's tested.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const read = (p: string) => readFileSync(join(PUBLIC, p), "utf-8");
const APP = read("js/app.js");

function gateBlock(): string {
  const start = APP.indexOf("// ─── Registered-browser gate");
  const end = APP.indexOf("// ─── Theme", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return APP.slice(start, end);
}

function storage(init: Record<string, string>) {
  const m = new Map(Object.entries(init));
  return {
    map: m,
    get length() { return m.size; },
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
  };
}

function mount(pathname: string, respond: (url: string) => { status: number; body: string }) {
  const replaced: string[] = [];
  const deletedCaches: string[] = [];
  const sandbox: any = {
    location: { pathname, replace: (u: string) => replaced.push(u) },
    localStorage: storage({ "charon-theme": "noon", "charon-branding": "{}", "charon-layout": "wide", "charon-user": "{}", "charon-timezone": "UTC", "users-prefs": "x" }),
    sessionStorage: storage({ s: "1" }),
    caches: { keys: async () => ["a", "b"], delete: async (n: string) => { deletedCaches.push(n); return true; } },
    fetch: async (url: string) => {
      const r = respond(url);
      const res: any = { status: r.status, ok: r.status < 400, json: async () => JSON.parse(r.body) };
      res.clone = () => res;
      return res;
    },
    Promise,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext("(function(){" + gateBlock() + "})();", sandbox);
  return { sandbox, replaced, deletedCaches };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("registered-browser gate client (app.js)", () => {
  it("on 403 device_not_registered: clears all but the appearance keys, then goes to /device.html", async () => {
    const { sandbox, replaced, deletedCaches } = mount("/endpoints.html", () => ({ status: 403, body: '{"error":"x","code":"device_not_registered"}' }));
    await sandbox.fetch("/api/v1/endpoints");
    await flush(); await flush(); await flush();
    expect([...sandbox.localStorage.map.keys()].sort()).toEqual(["charon-branding", "charon-layout", "charon-theme"]);
    expect(sandbox.sessionStorage.map.size).toBe(0);
    expect(deletedCaches.sort()).toEqual(["a", "b"]);
    expect(replaced).toEqual(["/device.html"]);
  });

  it("passes other 403s and non-JSON answers through", async () => {
    const { sandbox, replaced } = mount("/users.html", (u) => u.includes("html")
      ? { status: 403, body: "<html>" }
      : { status: 403, body: '{"error":"Forbidden"}' });
    const res = await sandbox.fetch("/api/v1/users");
    await sandbox.fetch("/x.html");
    await flush(); await flush();
    expect(res.status).toBe(403);
    expect(replaced).toEqual([]);
    expect(sandbox.localStorage.map.has("charon-user")).toBe(true);
  });

  it("never redirects /device.html to itself, and wraps fetch once", async () => {
    const { sandbox, replaced } = mount("/device.html", () => ({ status: 403, body: '{"code":"device_not_registered"}' }));
    await sandbox.fetch("/api/v1/anything");
    await flush(); await flush();
    expect(replaced).toEqual([]);
    expect(sandbox.__charonDeviceFetchWrapped).toBe(true);
    expect(typeof sandbox.CharonDeviceGate.clearLocalData).toBe("function");
  });

  it("app.js init sends the refusal to the gate, not to the login page", () => {
    const init = APP.slice(APP.indexOf("function init(opts)"), APP.indexOf("window.Charon = {"));
    expect(init).toContain("isDeviceRefusal(403, data)");
    expect(init).toContain("deviceLock()");
    expect(init).toMatch(/if \(err && err\.deviceGate\) return;\s*\n\s*if \(location\.pathname !== "\/login\.html"\)/);
  });

  it("device.js keeps exactly the keys app.js keeps", () => {
    const keys = (src: string, name: string) => {
      const m = new RegExp(name + " = (\\{[^}]*\\})").exec(src);
      expect(m, name).not.toBeNull();
      return Object.keys(JSON.parse(m![1])).sort();
    };
    expect(keys(read("js/device.js"), "KEEP_KEYS")).toEqual(keys(APP, "DEVICE_GATE_KEEP_KEYS"));
    // The keys are the ones the shell actually uses for appearance.
    // The theme key lives in theme-core.js since the account-theme port (rule 21).
    expect(read("js/theme-core.js")).toContain('THEME_STORAGE_KEY = "charon-theme"');
    expect(APP).toContain('LAYOUT_STORAGE_KEY = "charon-layout"');
    expect(APP).toContain('BRAND_CACHE_KEY = "charon-branding"');
  });

  it("the Users nav item carries the browsers-waiting dot, polled only for an approver", () => {
    expect(APP).toContain('n[0] === "/users.html" ? deviceDotHtml() : ""');
    expect(APP).toContain('id="nav-device-dot"');
    const dot = APP.slice(APP.indexOf("function refreshDeviceDot()"), APP.indexOf("function renderNav()"));
    expect(dot).toContain('currentUser.deviceApprover !== true');
    expect(dot).toContain('"/api/v1/devices/pending-count"');
  });
});
