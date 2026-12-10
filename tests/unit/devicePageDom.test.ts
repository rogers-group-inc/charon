/**
 * /device.html — the browser-registration screen (business rule 20).
 *
 * The page is reached by a browser the gate refuses, so it may make only the
 * allowlisted calls (/auth/device*, /auth/logout, GET /branding) and must not
 * load app.js (whose /auth/me and settings reads the gate refuses). device.js
 * runs here in a vm against a stand-in DOM (elements by id) and a stubbed
 * window.api, to check which state each GET /auth/device answer draws.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const read = (p: string) => readFileSync(join(PUBLIC, p), "utf-8");
const HTML = read("device.html");
const JS = read("js/device.js");

const IDS = [...HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

function mount(status: any) {
  const els: Record<string, any> = {};
  for (const id of IDS) {
    const hiddenAttr = new RegExp(`id="${id}"[^>]*\\shidden[\\s>]`).test(HTML);
    els[id] = {
      id, hidden: hiddenAttr, textContent: "", innerHTML: id === "dg-unreg-msg" ? "static" : "", className: "", value: "",
      disabled: false, listeners: {} as Record<string, any>,
      addEventListener(t: string, f: any) { this.listeners[t] = f; }, focus() {},
    };
  }
  const replaced: string[] = [];
  const gets: string[] = [];
  const posts: string[] = [];
  const sandbox: any = {
    document: { getElementById: (id: string) => els[id] ?? null, querySelectorAll: () => [], hidden: false, title: "" },
    location: { replace: (u: string) => replaced.push(u), href: "" },
    sessionStorage: { clear() {} },
    localStorage: { length: 0, key: () => null, removeItem() {} },
    fetch: async () => ({ ok: false, json: async () => null }),
    setTimeout: () => 0, clearTimeout() {},
    timeAgo: (v: string) => "ago:" + v,
    api: {
      get: async (p: string) => { gets.push(p); return status; },
      post: async (p: string) => { posts.push(p); return {}; },
      csrfHeaders: () => ({}),
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(JS, sandbox);
  return { els, replaced, gets, posts };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const unreg = { gate: true, signedIn: true, username: "alice", https: true, state: "unregistered", selfRegistration: false, emailAvailable: false, hasEmail: false, atLimit: false, maxActive: 5, selfApprove: false };

describe("device.html shell", () => {
  it("loads no app shell and only the scripts it needs", () => {
    const scripts = [...HTML.matchAll(/<script src="\/js\/([^"]+)"><\/script>/g)].map((m) => m[1]);
    expect(scripts).toEqual(["theme-init.js", "display-time.js", "api.js", "brand-logo.js", "device.js"]);
    expect(HTML).not.toContain("page-transitions.css");
    expect(HTML).not.toMatch(/<script>(?!<\/script>)/); // no inline script
    expect(HTML).not.toMatch(/\son[a-z]+="/); // no inline handlers
  });

  it("calls only the allowlisted API paths", () => {
    const paths = [...JS.matchAll(/"(\/(?:api\/v1\/)?(?:auth|branding|devices|users|server-settings)[^"]*)"/g)].map((m) => m[1].replace(/^\/api\/v1/, ""));
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p, p).toMatch(/^\/(auth\/device(\/|$)|auth\/logout$|branding$)/);
  });

  it("puts server text on the page through textContent only", () => {
    const writes = [...JS.matchAll(/\.innerHTML = ([^;]+);/g)].map((m) => m[1].trim());
    expect(writes).toEqual(["UNREG_MSG"]);
  });
});

describe("device.js states", () => {
  it("unregistered: request + enrollment code, no email option when Self-Registration is off", async () => {
    const { els, gets } = mount(unreg);
    await flush();
    expect(gets).toEqual(["/auth/device"]);
    expect(els["dg-unregistered"].hidden).toBe(false);
    expect(els["dg-code"].hidden).toBe(false);
    expect(els["dg-self"].hidden).toBe(true);
    expect(els["dg-no-email"].hidden).toBe(true);
    expect(els["dg-https"].hidden).toBe(true);
    expect(els["dg-request-btn"].textContent).toBe("Request registration");
  });

  it("offers Email me a code only with Self-Registration, mail set up, and an address", async () => {
    const on = mount({ ...unreg, selfRegistration: true, emailAvailable: true, hasEmail: true });
    await flush();
    expect(on.els["dg-self"].hidden).toBe(false);
    const noMail = mount({ ...unreg, selfRegistration: true, emailAvailable: false, hasEmail: true });
    await flush();
    expect(noMail.els["dg-self"].hidden).toBe(true);
    expect(noMail.els["dg-no-email"].hidden).toBe(true);
    const noAddr = mount({ ...unreg, selfRegistration: true, emailAvailable: true, hasEmail: false });
    await flush();
    expect(noAddr.els["dg-self"].hidden).toBe(true);
    expect(noAddr.els["dg-no-email"].hidden).toBe(false);
  });

  it("plain HTTP is a note, never a block", async () => {
    const { els } = mount({ ...unreg, https: false });
    await flush();
    expect(els["dg-https"].hidden).toBe(false);
    expect(els["dg-unregistered"].hidden).toBe(false);
    expect(els["dg-request-btn"].disabled).toBe(false);
  });

  it("pending: shows the thumbprint as text and offers the code", async () => {
    const { els } = mount({ ...unreg, state: "pending", request: { displayName: "<b>x</b>", requestedAt: "t", thumbprint: "a3f9-1c22" } });
    await flush();
    expect(els["dg-pending"].hidden).toBe(false);
    expect(els["dg-pending-thumb"].textContent).toBe("a3f9-1c22");
    expect(els["dg-pending-name"].textContent).toBe("<b>x</b>");
    expect(els["dg-pending-selfapp"].hidden).toBe(true);
    expect(els["dg-code"].hidden).toBe(false);
  });

  it("at the limit: only a request, no code, no self-registration", async () => {
    const { els } = mount({ ...unreg, atLimit: true, selfRegistration: true, emailAvailable: true, hasEmail: true });
    await flush();
    expect(els["dg-code"].hidden).toBe(true);
    expect(els["dg-self"].hidden).toBe(true);
    expect(els["dg-request-btn"].textContent).toBe("Ask an approver");
  });

  it("no gate or already registered goes home; signed out goes to sign-in", async () => {
    const a = mount({ ...unreg, gate: false }); await flush();
    const b = mount({ ...unreg, state: "active" }); await flush();
    const c = mount({ ...unreg, signedIn: false }); await flush();
    expect(a.replaced).toEqual(["/"]);
    expect(b.replaced).toEqual(["/"]);
    expect(c.replaced).toEqual(["/login.html"]);
  });
});
