/**
 * tests/unit/integrationsDeepLinkDom.test.ts — `/integrations.html?id=<id>`
 * opens THAT integration (rule 22: the link a conflict row, an alert or an
 * alert email carries). The card is marked and scrolled to, an `integrations`
 * write caller lands in its edit modal, a read-only caller does not, an id
 * nobody can see changes nothing, and the query string is dropped so a reload
 * does not reopen it.
 *
 * public/js/integrations.js is a plain browser script, so it is evaluated into
 * a happy-dom Window with window.Charon / window.api stubbed.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const SRC = readFileSync(resolve(__dirname, "../../public/js/integrations.js"), "utf8");

let win: Window;
let gets: string[];

async function boot(url: string, canWrite: boolean) {
  win = new Window({ url });
  const w = win as unknown as Record<string, any>;
  win.document.body.innerHTML =
    '<button id="btn-add-integration" style="display:none"></button>' +
    '<div id="integration-tabs"></div><div id="integrations-health"></div><div id="integrations-list"></div>';
  gets = [];
  w.Charon = {
    init: () => Promise.resolve(),
    can: (_k: string, level: string) => canWrite || level === "read",
    escapeHtml: (s: string) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    toast: () => {},
  };
  w.api = {
    get: async (path: string) => {
      gets.push(path);
      if (path === "/integrations") {
        return { integrations: [
          { id: "i1", name: "Directory", type: "activedirectory", enabled: true, lastTestOk: true, config: {} },
          { id: "i2", name: "Firewall", type: "fortigate", enabled: true, lastTestOk: true, enforcementMode: "dry_run", config: {} },
        ] };
      }
      if (path === "/integrations/discoveries") return { runs: [] };
      if (path === "/integrations/health-summary") return {};
      if (path.startsWith("/integrations/i")) return { id: path.split("/").pop(), name: "x", type: "fortigate", config: {} };
      return {};
    },
    post: async () => ({}), patch: async () => ({}), del: async () => ({}),
  };
  w.scrollTo = () => {};
  w.timeZoneOpts = () => ({}); // display-time.js, loaded before this script on the page
  (win as any).eval(SRC);
  win.document.dispatchEvent(new win.Event("DOMContentLoaded"));
  // Let init → loadIntegrations → openLinkedIntegration settle.
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

function card(id: string): Element | null {
  return win.document.querySelector(`.integration-card[data-card-id="${id}"]`) as unknown as Element | null;
}

afterEach(() => { win?.happyDOM?.abort(); win?.close(); });

describe("integrations.html?id= deep link", () => {
  beforeEach(() => { gets = []; });

  it("marks the linked card, opens its editor for a write caller and drops the query", async () => {
    await boot("https://charon.example.test/integrations.html?id=i2", true);
    expect(card("i2")?.classList.contains("integration-card--linked")).toBe(true);
    expect(card("i1")?.classList.contains("integration-card--linked")).toBe(false);
    expect(gets).toContain("/integrations/i2");
    expect(win.location.search).toBe("");
  });

  it("a read-only caller gets the marked card, not the editor", async () => {
    await boot("https://charon.example.test/integrations.html?id=i2", false);
    expect(card("i2")?.classList.contains("integration-card--linked")).toBe(true);
    expect(gets).not.toContain("/integrations/i2");
  });

  it("an id the list does not hold changes nothing", async () => {
    await boot("https://charon.example.test/integrations.html?id=gone", true);
    expect(win.document.querySelectorAll(".integration-card--linked").length).toBe(0);
    expect(gets.some((g) => g === "/integrations/gone")).toBe(false);
    expect(win.location.search).toBe("?id=gone");
  });

  it("no ?id= opens nothing", async () => {
    await boot("https://charon.example.test/integrations.html", true);
    expect(win.document.querySelectorAll(".integration-card--linked").length).toBe(0);
  });
});
