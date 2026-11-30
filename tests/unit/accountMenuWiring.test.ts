/**
 * The user badge (top right) is the account menu's trigger, as in polaris:
 * app.js renders it on every app page and opens it with row-menu.js's
 * showRowMenu. A page that loads app.js without row-menu.js gets a badge whose
 * click silently falls back to navigating to My Account — so every app page
 * carries both, and Logout lives in the menu, not the sidebar.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const APP_SCRIPT = '<script src="/js/app.js"></script>';
const appPages = readdirSync(PUBLIC)
  .filter((f) => f.endsWith(".html"))
  .filter((f) => readFileSync(join(PUBLIC, f), "utf-8").includes(APP_SCRIPT));
const appJs = readFileSync(join(PUBLIC, "js", "app.js"), "utf-8");

describe("account menu wiring", () => {
  for (const page of appPages) {
    it(`${page} loads row-menu.js for the account menu`, () => {
      expect(readFileSync(join(PUBLIC, page), "utf-8")).toContain('<script src="/js/row-menu.js"></script>');
    });
    // The Timezone row's formatters: in <head>, so the first table already
    // renders in the account's zone, whichever client layer the page runs.
    it(`${page} loads display-time.js in <head>`, () => {
      const html = readFileSync(join(PUBLIC, page), "utf-8");
      expect(html.slice(0, html.indexOf("</head>"))).toContain('<script src="/js/display-time.js"></script>');
    });
  }

  it("renders the badge as a menu trigger, with Logout in the menu", () => {
    expect(appJs).toContain('badge.className = "user-badge user-menu-trigger"');
    expect(appJs).toContain('badge.setAttribute("aria-haspopup", "menu")');
    expect(appJs).toMatch(/label: "Logout", icon: ICONS\.logout, danger: true/);
    expect(appJs).not.toContain("btn-logout");
  });

  it("keeps credential setup off the menu (it lives on My Account)", () => {
    const start = appJs.indexOf("function openUserMenu(");
    const menu = appJs.slice(start, appJs.indexOf("\n  }\n", start));
    const labels = [...menu.matchAll(/label: "([^"]+)"/g)].map((m) => m[1]);
    expect(labels).toContain("Logout");
    for (const l of labels) expect(l).not.toMatch(/password|two-factor|passkey/i);
  });

  it("has no menu entry ending in an ellipsis", () => {
    const labels = [...appJs.matchAll(/label: "([^"]+)"/g)].map((m) => m[1]);
    for (const l of labels) expect(l.endsWith("…") || l.endsWith("...")).toBe(false);
  });
});
