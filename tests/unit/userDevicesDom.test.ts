/**
 * user-devices.js — the Browsers slide-over / My browsers table and row menus
 * (business rule 20), and how the Users page and the account menu reach it.
 *
 * public/ has no build step and no jsdom here, so the module runs in a vm with
 * only what it touches at call time (its own HTTP helper reads document.cookie
 * and calls fetch); the pure renderers are exercised directly.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const read = (p: string) => readFileSync(join(PUBLIC, p), "utf-8");

function load(extra: Record<string, unknown> = {}) {
  const sandbox: any = {
    document: { cookie: "charon_csrf=tok%20en" },
    location: { pathname: "/users.html", href: "" },
    timeAgo: (v: string) => "ago:" + v,
    formatDateTime: (v: string) => "full:" + v,
    ...extra,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("js/user-devices.js"), sandbox);
  return sandbox;
}

const base = {
  id: "d1", displayName: "Work laptop", label: "Chrome on Windows", name: "Work laptop",
  status: "active", signedIn: true, sessionCount: 1, isCurrent: false,
  thumbprint: "a3f9-1c22", lastSeenAt: "2026-12-01T00:00:00Z", lastIp: "10.0.0.5", firstSeenAt: "2026-11-01T00:00:00Z",
};

describe("user-devices.js table", () => {
  const D = load().CharonDevices;

  it("escapes every server string it draws", () => {
    const html = D._tableHTML([{ ...base, id: 'x"y', displayName: '<img src=x onerror="alert(1)">', lastIp: "<b>" }], { showEndpoint: true });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain('data-device-id="x&quot;y"');
    expect(html).toContain("&lt;b&gt;");
  });

  it("draws the Endpoint column (not polaris's Asset) only when the response allows it", () => {
    const withEp = D._tableHTML([{ ...base, endpoint: { id: "ep 1", name: "<host>" } }], { showEndpoint: true });
    expect(withEp).toContain(">Endpoint</th>");
    expect(withEp).not.toContain("Asset");
    expect(withEp).toContain('href="/endpoints.html?id=ep%201"');
    expect(withEp).toContain("&lt;host&gt;");
    const none = D._tableHTML([{ ...base, endpoint: null }], { showEndpoint: true });
    expect(none).toContain("<td>—</td>");
    const hidden = D._tableHTML([{ ...base, endpoint: { id: "e", name: "n" } }], { showEndpoint: false });
    expect(hidden).not.toContain("Endpoint");
    expect(hidden).not.toContain("/endpoints.html");
  });

  it("marks rows for the standard row gestures and greys an expired browser", () => {
    const html = D._tableHTML([{ ...base, lapsedAt: "2026-12-02T00:00:00Z" }], {});
    expect(html).toContain("<tr data-row-menu-row");
    expect(html).toContain('class="pd-lapsed"');
    expect(html).toContain("row-menu-trigger device-menu");
    expect(html).toContain(">Expired</span>");
  });

  it("puts waiting requests first, then expired requests, then the rest, then lapsed", () => {
    const order = D._sortPendingFirst([
      { id: "a", status: "active" },
      { id: "l", status: "active", lapsedAt: "x" },
      { id: "e", status: "pending", expired: true },
      { id: "p", status: "pending" },
    ]).map((d: any) => d.id);
    expect(order).toEqual(["p", "e", "a", "l"]);
  });
});

describe("user-devices.js row menus", () => {
  const D = load().CharonDevices;
  const labels = (items: any[]) => items.filter((i) => !i.separator).map((i) => i.label);
  const ctx = (o: Record<string, unknown> = {}) => ({ admin: true, canWrite: true, canApprove: true, whoText: "alice", whoseText: "alice's", source: {}, reload() {}, ...o });

  it("never offers Sign out or Remove on the browser the caller is using", () => {
    const items = D._menuItems({ ...base, isCurrent: true }, ctx());
    for (const l of ["Sign out", "Remove browser"]) expect(items.find((i: any) => i.label === l).disabled).toBe(true);
  });

  it("offers Approve on a pending request only to an approver, and not once it expired", () => {
    const pending = { ...base, status: "pending" };
    expect(D._menuItems(pending, ctx())[0]).toMatchObject({ label: "Approve", primary: true });
    expect(D._menuItems(pending, ctx({ canApprove: false }))[0]).toMatchObject({ label: "Approve", disabled: true });
    expect(D._menuItems({ ...pending, expired: true }, ctx())[0]).toMatchObject({ label: "Approve", disabled: true });
    const reject = D._menuItems(pending, ctx({ canApprove: false })).find((i: any) => i.label === "Reject");
    expect(reject.disabled).toBe(true);
  });

  it("treats your own pending browser like any other in My browsers", () => {
    expect(labels(D._menuItems({ ...base, status: "pending" }, ctx({ admin: false })))).toContain("Rename");
  });

  it("is read-only without users:write", () => {
    const items = D._menuItems(base, ctx({ canWrite: false }));
    expect(items.find((i: any) => i.label === "Rename").disabled).toBe(true);
    expect(labels(items)).not.toContain("Remove browser");
  });

  it("has no menu label ending in an ellipsis, in code or at run time", () => {
    const src = read("js/user-devices.js");
    for (const m of src.matchAll(/label: "([^"]+)"/g)) expect(m[1].endsWith("…") || m[1].endsWith("...")).toBe(false);
    for (const d of [base, { ...base, status: "pending" }, { ...base, lapsedAt: "x" }, { ...base, isCurrent: true }]) {
      for (const l of labels(D._menuItems(d, ctx()))) expect(/(…|\.\.\.)$/.test(l)).toBe(false);
    }
  });
});

describe("user-devices.js works on either client layer", () => {
  it("sends the charon_csrf token on writes only, and errors carry status + data", async () => {
    const calls: any[] = [];
    const fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      if (url.endsWith("/bad")) return { ok: false, status: 409, text: async () => '{"error":"nope","code":"x"}' };
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    };
    const D = load({ fetch }).CharonDevices;
    await D._http("GET", "/auth/devices");
    await D._http("POST", "/auth/devices/sign-out-others", {});
    expect(calls[0].url).toBe("/api/v1/auth/devices");
    expect(calls[0].init.headers["X-CSRF-Token"]).toBeUndefined();
    expect(calls[1].init.headers["X-CSRF-Token"]).toBe("tok en");
    const err = await D._http("PATCH", "/bad", { name: null }).catch((e: any) => e);
    expect(err.status).toBe(409);
    expect(err.data.code).toBe("x");
    expect(err.message).toBe("nope");
  });

  it("uses the page's helpers when present and needs no port-layer globals", () => {
    const src = read("js/user-devices.js");
    // Every port-layer helper is feature-detected, never called bare.
    for (const fn of ["buildOverlay", "showConfirm", "showToast", "copyTextToClipboard", "buildSlideover", "formatDate"]) {
      expect(src).not.toMatch(new RegExp(`(^|[^.\\w])${fn}\\(`, "m"));
    }
    expect(src).not.toMatch(/(^|[^.\w])api\.(users|auth|devices)\./m);
  });
});

describe("Browsers wiring", () => {
  it("users.html loads the module before users.js, and the table has a Browsers column", () => {
    const html = read("users.html");
    const order = [...html.matchAll(/<script src="\/js\/([^"]+)"><\/script>/g)].map((m) => m[1]);
    expect(order.indexOf("user-devices.js")).toBeGreaterThan(order.indexOf("row-menu.js"));
    expect(order.indexOf("user-devices.js")).toBeLessThan(order.indexOf("users.js"));
    const head = html.slice(html.indexOf('id="users-tbody"') - 2000, html.indexOf('id="users-tbody"'));
    expect(head).toContain(">Browsers</th>");
    const cols = (html.slice(html.indexOf("<thead>"), html.indexOf("</thead>")).match(/<th\b/g) || []).length;
    expect(cols).toBe(8);
    const usersJs = read("js/users.js");
    expect(usersJs).not.toMatch(/colspan="7"/);
    expect(usersJs).toContain("loadUsers().then(openDevicesFromLink)");
    expect(usersJs).toContain('label: "Browsers"');
  });

  it("the account menu opens My browsers by loading the module on demand", () => {
    const app = read("js/app.js");
    expect(app).toMatch(/label: "My browsers", icon: ICONS\.monitor, onSelect: openMyBrowsers/);
    expect(app).toContain('s.src = "/js/user-devices.js"');
  });
});
