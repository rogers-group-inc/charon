/**
 * Business rule 19 in the browser (ported from polaris rule 214):
 *   - public/js/dashboard.js: an account on the built-in Restricted role gets a
 *     contact-your-administrator notice instead of tiles, and makes no further
 *     request; any other role gets the normal dashboard.
 *   - public/js/app.js: the shell never asks a route the session cannot reach
 *     (no 403 on every page load for a Restricted user).
 *
 * No DOM library in this repo: dashboard.js runs in a node:vm context against
 * a fake document holding just the elements it reads.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const DASHBOARD_JS = readFileSync(join(PUBLIC, "js", "dashboard.js"), "utf-8");
const APP_JS = readFileSync(join(PUBLIC, "js", "app.js"), "utf-8");
const INDEX_HTML = readFileSync(join(PUBLIC, "index.html"), "utf-8");

interface FakeEl { id: string; hidden: boolean; innerHTML: string; textContent: string }

function el(id: string, hidden = false): FakeEl {
  return { id, hidden, innerHTML: "", textContent: "" };
}

async function boot(role: string, username = "newcomer<x>") {
  const els: Record<string, FakeEl> = {
    "dashboard-tiles": el("dashboard-tiles"),
    "dashboard-intro": el("dashboard-intro"),
    "dashboard-empty-state": el("dashboard-empty-state", true),
    mLeader: el("mLeader"),
  };
  const fetched: string[] = [];
  let onReady: (() => void) | null = null;
  const user = { username, role };
  const ctx = {
    document: {
      addEventListener: (ev: string, fn: () => void) => { if (ev === "DOMContentLoaded") onReady = fn; },
      getElementById: (id: string) => els[id] ?? null,
    },
    fetch: (url: string) => { fetched.push(url); return Promise.resolve({ json: () => Promise.resolve({ role: "leader" }) }); },
    window: {} as Record<string, unknown>,
  };
  ctx.window.Charon = {
    init: () => Promise.resolve(user),
    isRestrictedRole: () => user.role === "Restricted",
    escapeHtml: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  };
  vm.runInNewContext(DASHBOARD_JS, ctx);
  expect(onReady).not.toBeNull();
  onReady!();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  return { els, fetched };
}

describe("dashboard — Restricted role notice (rule 19)", () => {
  it("index.html carries the slots dashboard.js reads, the notice slot hidden by default", () => {
    expect(INDEX_HTML).toContain('id="dashboard-tiles"');
    expect(INDEX_HTML).toContain('id="dashboard-intro"');
    expect(INDEX_HTML).toMatch(/<div id="dashboard-empty-state" class="dashboard-empty" hidden><\/div>/);
  });

  it("replaces the tiles with a contact-your-administrator notice and fetches nothing", async () => {
    const { els, fetched } = await boot("Restricted");
    const slot = els["dashboard-empty-state"];
    expect(slot.hidden).toBe(false);
    expect(slot.innerHTML).toContain('class="dashboard-restricted" role="status"');
    expect(slot.innerHTML).toContain("<strong>Restricted</strong> role");
    expect(slot.innerHTML).toContain("Contact your Charon administrator");
    // The username is escaped, never injected.
    expect(slot.innerHTML).toContain("newcomer&lt;x&gt;");
    expect(slot.innerHTML).not.toContain("newcomer<x>");
    expect(els["dashboard-tiles"].hidden).toBe(true);
    expect(els["dashboard-intro"].hidden).toBe(true);
    expect(fetched).toEqual([]);
  });

  it.each(["Administrator", "Operator", "Read-Only", "Help Desk"])("draws the normal dashboard for %s", async (role) => {
    const { els, fetched } = await boot(role);
    expect(els["dashboard-empty-state"].hidden).toBe(true);
    expect(els["dashboard-empty-state"].innerHTML).toBe("");
    expect(els["dashboard-tiles"].hidden).toBe(false);
    expect(fetched).toEqual(["/health"]);
    expect(els.mLeader.textContent).toBe("leader");
  });
});

describe("app.js — no 403 for a role that cannot read it (rule 19)", () => {
  it("asks for the version stamp only with serverSettingsSystem:read", () => {
    expect(APP_JS).toMatch(/if \(can\("serverSettingsSystem", "read"\)\) fetch\("\/api\/v1\/server-settings\/identification"/);
  });

  it("exposes Charon.isRestrictedRole, keyed on the reserved built-in name", () => {
    expect(APP_JS).toContain('currentUser.role === "Restricted"');
    expect(APP_JS).toContain("isRestrictedRole: isRestrictedRole,");
  });
});
