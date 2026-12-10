/**
 * /device-approve.html — the page a browser-waiting email links to (business
 * rule 20). The URL carries only the browser's id; the API decides who may
 * approve; loading is a GET and only a button press POSTs.
 *
 * device-approve.js runs in a vm against a stand-in DOM and a stubbed
 * window.api / window.Charon.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const read = (p: string) => readFileSync(join(PUBLIC, p), "utf-8");
const HTML = read("device-approve.html");
const JS = read("js/device-approve.js");

function el(id: string) {
  return {
    id, textContent: "", innerHTML: "", disabled: false, style: { display: "", setProperty() {} }, listeners: {} as Record<string, any>,
    addEventListener(t: string, f: any) { this.listeners[t] = f; }, querySelector: () => null, querySelectorAll: () => [],
  };
}

async function mount(get: (p: string) => Promise<any>, href = "https://charon.example.test/device-approve.html?id=dev1") {
  const els: Record<string, any> = { "da-title": el("da-title"), "da-lead": el("da-lead"), "da-body": el("da-body"), "da-card": el("da-card") };
  const posts: string[] = [];
  let ready: any = null;
  const sandbox: any = {
    document: {
      getElementById: (id: string) => els[id] ?? el(id),
      addEventListener: (t: string, f: any) => { if (t === "DOMContentLoaded") ready = f; },
      cookie: "", title: "",
    },
    location: { href, pathname: "/device-approve.html", search: "?id=dev1", protocol: "https:" },
    URL,
    formatDateTime: (v: string) => "full:" + v,
    api: { get, post: async (p: string) => { posts.push(p); return {}; } },
    Charon: { init: async () => ({ username: "approver" }) },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(JS, sandbox);
  ready();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  return { els, posts, sandbox };
}

const pending = {
  id: "dev1", userId: "u1", username: "alice", userDisplayName: "", displayName: '<script>x</script>', browser: "Chrome on Windows",
  status: "pending", expired: false, thumbprint: "a3f9-1c22", requestedAt: "2026-12-10T00:00:00Z", expiresAt: "2026-12-11T00:00:00Z",
  lastIp: "10.0.0.5", authProvider: "oidc",
};

describe("device-approve.html", () => {
  it("is an app page: app shell, then the page script", () => {
    const scripts = [...HTML.matchAll(/<script src="\/js\/([^"]+)"><\/script>/g)].map((m) => m[1]);
    expect(scripts.indexOf("app.js")).toBeLessThan(scripts.indexOf("device-approve.js"));
    expect(scripts).toContain("row-menu.js");
    expect(scripts).not.toContain("settings-api.js");
  });

  it("only POSTs from button handlers", () => {
    const load = JS.slice(JS.indexOf("function load()"), JS.indexOf("document.addEventListener(\"DOMContentLoaded\""));
    expect(load).not.toContain("api.post");
    expect(load).not.toContain("act(");
  });
});

describe("device-approve.js states", () => {
  it("a waiting request: the thumbprint, escaped facts, Approve and Reject, nothing posted", async () => {
    const gets: string[] = [];
    const { els, posts } = await mount(async (p) => { gets.push(p); return { device: pending }; });
    expect(gets).toEqual(["/devices/dev1"]);
    expect(posts).toEqual([]);
    expect(els["da-title"].textContent).toBe("Approve a browser?");
    const body = els["da-body"].innerHTML;
    expect(body).toContain("a3f9-1c22");
    expect(body).not.toContain("<script>x</script>");
    expect(body).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(body).toContain('id="da-approve"');
    expect(body).toContain('id="da-reject"');
    expect(body).toContain("OIDC");
  });

  it("someone off the approver list is told so, and nothing else", async () => {
    const { els } = await mount(async () => { throw Object.assign(new Error("Forbidden"), { status: 403 }); });
    expect(els["da-title"].textContent).toBe("You're not an approver");
    expect(els["da-body"].innerHTML).not.toContain("da-approve");
  });

  it("a missing request or a missing id", async () => {
    const a = await mount(async () => { throw Object.assign(new Error("x"), { status: 404 }); });
    expect(a.els["da-title"].textContent).toBe("This request is not here any more");
    const b = await mount(async () => ({ device: pending }), "https://charon.example.test/device-approve.html");
    expect(b.els["da-title"].textContent).toBe("This request is not here any more");
  });

  it("at the owner's limit the approval names what it de-registers", async () => {
    const { els } = await mount(async () => ({ device: { ...pending, atLimit: true, ownerBrowsers: [{ id: "o1", displayName: "Old PC", lastSeenAt: "t" }] } }));
    expect(els["da-body"].innerHTML).toContain('name="da-replace" value="o1" checked');
    expect(els["da-body"].innerHTML).toContain("De-register Old PC and approve");
  });

  it("an approved request links to the owner's Browsers slide-over", async () => {
    const { els } = await mount(async () => ({ device: { ...pending, status: "active", approvedBy: "bob", approvedAt: "t" } }));
    expect(els["da-title"].textContent).toBe("Already approved");
    expect(els["da-body"].innerHTML).toContain('href="/users.html?devices=u1"');
  });
});
