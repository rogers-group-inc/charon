/**
 * tests/unit/themePrefDom.test.ts — business rule 21 in the browser (ported
 * from polaris, its rule 216): the account's theme layer in theme-core.js and
 * the Themes dialog (theme-picker.js).
 *
 * Pinned, because none of it has a server to catch it:
 *  - each preference paints the right data-theme id and set marker, and a
 *    custom theme's five grounds and text ladder go inline on <html> and come
 *    off again when the set changes;
 *  - a PREVIEW (applyThemePref without persist) leaves nothing behind in
 *    localStorage, so the next page's first paint is the saved theme;
 *  - the dialog paints every pick live, and Cancel / × / Escape / a click off
 *    the dialog put back what was showing; only Save calls PUT /me/theme and
 *    remembers the choice;
 *  - the band's time-of-day ids stay the only ones a bare saved
 *    `charon-theme` can name — the plain ids need a preference;
 *  - theme-init.js paints the remembered theme before first paint.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CORE_JS = readFileSync(join(process.cwd(), "public", "js", "theme-core.js"), "utf-8");
const PICKER_JS = readFileSync(join(process.cwd(), "public", "js", "theme-picker.js"), "utf-8");
const INIT_JS = readFileSync(join(process.cwd(), "public", "js", "theme-init.js"), "utf-8");
const APP_JS = readFileSync(join(process.cwd(), "public", "js", "app.js"), "utf-8");

const NAMES = [
  "normalizeThemePref", "themeIdForPref", "themeSetOf", "themeBannerLabel", "themeCustomVars",
  "applyThemePref", "applyRememberedThemePref", "adoptAccountTheme", "readThemePref", "writeThemePref",
  "isLightTheme", "_themeExists", "_applySavedTheme", "THEME_PLAIN_GROUNDS", "themeTextFor", "themeContrast",
  "_noteThemeBandStep",
];

type Core = Record<string, any>;

function loadCore(): Core {
  // Evaluated as globals, the way the page loads it: app.js and
  // theme-picker.js read these by bare name.
  (0, eval)(CORE_JS);
  const out: Core = {};
  for (const n of NAMES) out[n] = (globalThis as any)[n];
  return out;
}

const CUSTOM = {
  set: "custom",
  base: "dark",
  colors: { "bg-secondary": "#110011", "bg-tertiary": "#220022", "bg-primary": "#330033", surface: "#440044", "bg-elevated": "#550055" },
};

let core: Core;
const root = () => document.documentElement;
const fetchMock = vi.fn();

beforeEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  document.body.innerHTML = "";
  root().removeAttribute("data-theme");
  root().removeAttribute("data-theme-set");
  root().removeAttribute("style");
  delete (window as any).__charonThemeEngine;
  delete (window as any).CharonThemePicker;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: string, init: { body: string }) => ({
    ok: true,
    json: async () => ({ theme: JSON.parse(init.body).theme }),
  }));
  (globalThis as any).fetch = fetchMock;
  (window as any).Charon = { toast: vi.fn(), escapeHtml: (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`) };
  core = loadCore();
});

describe("theme-core: the account's theme", () => {
  it("maps each preference to its data-theme id and set", () => {
    expect(core.themeIdForPref({ set: "default", variant: "dark" })).toBe("default-dark");
    expect(core.themeIdForPref({ set: "default", variant: "light" })).toBe("default-light");
    expect(core.themeIdForPref({ set: "erdtree", hour: "noon" })).toBe("noon");
    expect(core.themeIdForPref(CUSTOM)).toBe("default-dark");
    expect(core.themeIdForPref(null, "morning")).toBe("morning");
    expect(core.themeSetOf(null)).toBe("erdtree");
    expect(core.themeSetOf(CUSTOM)).toBe("custom");
  });

  it("names the banner, and leaves the time-of-day set to the band", () => {
    expect(core.themeBannerLabel({ set: "default", variant: "dark" })).toBe("Dark Theme");
    expect(core.themeBannerLabel({ set: "default", variant: "light" })).toBe("Light Theme");
    expect(core.themeBannerLabel(CUSTOM)).toBe("Custom Theme");
    expect(core.themeBannerLabel({ set: "erdtree", hour: "noon" })).toBeNull();
    expect(core.themeBannerLabel(null)).toBeNull();
  });

  it("counts the plain pair in the right families", () => {
    expect(core.isLightTheme("default-light")).toBe(true);
    expect(core.isLightTheme("default-dark")).toBe(false);
  });

  it("never accepts a plain id as a bare saved theme", () => {
    expect(core._themeExists("default-dark")).toBe(false);
    localStorage.setItem("charon-theme", "default-light");
    expect(core._applySavedTheme()).not.toBe("default-light");
  });

  it("puts a custom theme's grounds inline, and takes them off again", () => {
    core.applyThemePref(CUSTOM);
    expect(root().getAttribute("data-theme")).toBe("default-dark");
    expect(root().getAttribute("data-theme-set")).toBe("custom");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe("#330033");
    expect(root().style.getPropertyValue("--color-bg-secondary")).toBe("#110011");

    core.applyThemePref({ set: "default", variant: "light" });
    expect(root().getAttribute("data-theme")).toBe("default-light");
    expect(root().getAttribute("data-theme-set")).toBe("default");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe("");
  });

  it("picks light text on dark panels and dark text on light ones, unless a text colour is chosen", () => {
    expect(core.themeTextFor(CUSTOM)).toBe("#e6e6e6"); // panels #330033
    const light = { ...CUSTOM, colors: { ...CUSTOM.colors, "bg-primary": "#f5f0e0" } };
    expect(core.themeTextFor(light)).toBe("#1f1f1f");
    expect(core.themeTextFor({ ...CUSTOM, colors: { ...CUSTOM.colors, text: "#FFCC00" } })).toBe("#ffcc00");
    expect(core.normalizeThemePref({ ...CUSTOM, colors: { ...CUSTOM.colors, text: "yellow" } })).toBeNull();
    expect(core.themeContrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
  });

  it("paints the text ladder inline and takes it off with the set", () => {
    core.applyThemePref({ ...CUSTOM, colors: { ...CUSTOM.colors, "bg-primary": "#f5f0e0" } });
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#1f1f1f");
    expect(root().style.getPropertyValue("--color-text-secondary")).toContain("color-mix");
    core.applyThemePref({ set: "default", variant: "dark" });
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("");
    expect(root().style.getPropertyValue("--color-text-tertiary")).toBe("");
  });

  it("leaves nothing behind for a preview, and remembers on persist", () => {
    core.writeThemePref({ set: "default", variant: "dark" });
    localStorage.setItem("charon-theme", "default-dark");
    core.applyThemePref(CUSTOM); // a preview
    expect(core.readThemePref()).toEqual({ set: "default", variant: "dark" });
    expect(localStorage.getItem("charon-theme-vars")).toBeNull();
    expect(localStorage.getItem("charon-theme")).toBe("default-dark");

    core.applyThemePref({ set: "default", variant: "light" }); // a preview of another id
    expect(localStorage.getItem("charon-theme")).toBe("default-dark");

    core.applyThemePref(CUSTOM, { persist: true });
    expect(core.readThemePref()).toEqual(CUSTOM);
    expect(JSON.parse(localStorage.getItem("charon-theme-vars") || "{}")["--color-bg-primary"]).toBe("#330033");
  });

  it("drives the engine as a preference, never as a band click", () => {
    const set = vi.fn();
    (window as any).__charonThemeEngine = { set };
    core.applyThemePref({ set: "erdtree", hour: "noon" }, { persist: true });
    expect(set).toHaveBeenCalledWith("noon");
    expect(localStorage.getItem("charon-theme")).toBe("noon");
  });

  it("adopts /auth/me's theme only when it differs, and fires themesetchange", () => {
    const seen: string[] = [];
    const on = (e: any) => seen.push(e.detail.set);
    document.addEventListener("themesetchange", on);
    expect(core.adoptAccountTheme({ set: "default", variant: "light" })).toBe(true);
    expect(root().getAttribute("data-theme")).toBe("default-light");
    expect(core.adoptAccountTheme({ set: "default", variant: "light" })).toBe(false);
    document.removeEventListener("themesetchange", on);
    expect(seen).toEqual(["default"]);
  });

  it("paints the remembered theme on the next page", () => {
    core.applyThemePref(CUSTOM, { persist: true });
    root().removeAttribute("style");
    root().setAttribute("data-theme", "nightfall");
    expect(core.applyRememberedThemePref()).toBe("default-dark");
    expect(root().getAttribute("data-theme-set")).toBe("custom");
    expect(root().style.getPropertyValue("--color-surface")).toBe("#440044");
  });

  it("a band step on the time-of-day set is remembered and saved to the account, once, after a pause", () => {
    vi.useFakeTimers();
    root().setAttribute("data-theme-set", "erdtree");
    core._noteThemeBandStep({ id: "noon", family: "light" });
    core._noteThemeBandStep({ id: "afternoon", family: "light", transit: true }); // a waypoint: never saved
    core._noteThemeBandStep({ id: "nightfall", family: "dark" });
    expect(core.readThemePref()).toEqual({ set: "erdtree", hour: "nightfall" });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/v1/me/theme");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ theme: { set: "erdtree", hour: "nightfall" } });
  });

  it("a band step is not the account's choice while another set is showing", () => {
    vi.useFakeTimers();
    root().setAttribute("data-theme-set", "default");
    core._noteThemeBandStep({ id: "noon", family: "light" });
    vi.advanceTimersByTime(1100);
    expect(core.readThemePref()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("theme-init: the first paint", () => {
  it("paints the remembered custom theme, its set and its tokens", () => {
    core.applyThemePref(CUSTOM, { persist: true });
    root().removeAttribute("style");
    root().removeAttribute("data-theme");
    root().removeAttribute("data-theme-set");
    (0, eval)(INIT_JS);
    expect(root().getAttribute("data-theme")).toBe("default-dark");
    expect(root().getAttribute("data-theme-set")).toBe("custom");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe("#330033");
  });

  it("refuses a bare plain id without a preference, and an untrusted token value", () => {
    localStorage.setItem("charon-theme", "default-light");
    localStorage.setItem("charon-theme-pref", JSON.stringify({ set: "custom" }));
    localStorage.setItem("charon-theme-vars", JSON.stringify({ "--color-surface": "url(javascript:x)" }));
    (0, eval)(INIT_JS);
    expect(["morning", "nightfall", "default-dark", "default-light"]).toContain(root().getAttribute("data-theme"));
    expect(root().style.getPropertyValue("--color-surface")).toBe("");
  });
});

describe("theme-picker: the Themes dialog", () => {
  let overlay: () => HTMLElement;

  function open() {
    (window as any).CharonThemePicker.open();
  }

  beforeEach(() => {
    (0, eval)(PICKER_JS);
    overlay = () => document.querySelector(".modal-overlay") as HTMLElement;
    core.applyThemePref({ set: "default", variant: "dark" }, { persist: true });
  });

  const click = (sel: string) => (overlay().querySelector(sel) as HTMLElement).click();
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  it("paints a pick at once and puts the saved theme back on Cancel", () => {
    open();
    click('[data-theme-variant="light"]');
    expect(root().getAttribute("data-theme")).toBe("default-light");
    click("[data-theme-cancel]");
    expect(root().getAttribute("data-theme")).toBe("default-dark");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(core.readThemePref()).toEqual({ set: "default", variant: "dark" });
  });

  it("reverts on every other way out too (×, Escape, a click off the dialog)", () => {
    for (const way of ["x", "escape", "backdrop"]) {
      open();
      click('[data-theme-set-pick="custom"]');
      expect(root().getAttribute("data-theme-set")).toBe("custom");
      const ov = overlay();
      if (way === "x") (ov.querySelector(".modal-close") as HTMLElement).click();
      else if (way === "escape") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      else ov.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(root().getAttribute("data-theme-set"), way).toBe("default");
      expect(root().style.getPropertyValue("--color-bg-primary"), way).toBe("");
      ov.remove();
    }
  });

  it("edits a custom colour live without redrawing the picker", () => {
    open();
    click('[data-theme-set-pick="custom"]');
    const input = overlay().querySelector('[data-theme-ground="surface"]') as HTMLInputElement;
    input.value = "#123456";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root().style.getPropertyValue("--color-surface")).toBe("#123456");
    expect(overlay().querySelector('[data-theme-ground="surface"]')).toBe(input);
    expect(overlay().querySelector('[data-theme-hex="surface"]')!.textContent).toBe("#123456");
  });

  it("Text is automatic until a colour is picked, warns when hard to read, and Automatic puts it back", () => {
    open();
    click('[data-theme-set-pick="custom"]');
    const box = () => overlay().querySelector("[data-theme-text-auto]") as HTMLInputElement;
    const warn = () => overlay().querySelector("[data-theme-text-warn]") as HTMLElement;
    expect(box().checked).toBe(true);
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#e6e6e6");

    const panels = overlay().querySelector('[data-theme-ground="bg-primary"]') as HTMLInputElement;
    panels.value = "#fafafa";
    panels.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#1f1f1f");
    expect(overlay().querySelector('[data-theme-hex="text"]')!.textContent).toBe("#1f1f1f");

    const text = overlay().querySelector("[data-theme-text]") as HTMLInputElement;
    text.value = "#eeeeee";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect(box().checked).toBe(false);
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#eeeeee");
    expect(warn().hidden).toBe(false);
    expect(overlay().querySelector("[data-theme-text]")).toBe(text);

    box().checked = true;
    box().dispatchEvent(new Event("change", { bubbles: true }));
    expect(root().style.getPropertyValue("--color-text-primary")).toBe("#1f1f1f");
    expect(warn().hidden).toBe(true);
  });

  it("saves a chosen text colour with the theme", async () => {
    open();
    click('[data-theme-set-pick="custom"]');
    const text = overlay().querySelector("[data-theme-text]") as HTMLInputElement;
    text.value = "#ffcc00";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    click("[data-theme-save]");
    await flush();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).theme.colors.text).toBe("#ffcc00");
  });

  it("switching base resets the five colours to that base's grounds", () => {
    open();
    click('[data-theme-set-pick="custom"]');
    click('[data-theme-base="light"]');
    expect(root().getAttribute("data-theme")).toBe("default-light");
    expect(root().style.getPropertyValue("--color-bg-primary")).toBe(core.THEME_PLAIN_GROUNDS.light["bg-primary"]);
  });

  it("saves to the account on Save and keeps the theme", async () => {
    open();
    click('[data-theme-set-pick="erdtree"]');
    click('[data-theme-hour="noon"]');
    click("[data-theme-save]");
    await flush();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ theme: { set: "erdtree", hour: "noon" } });
    expect(root().getAttribute("data-theme")).toBe("noon");
    expect(core.readThemePref()).toEqual({ set: "erdtree", hour: "noon" });
    expect((window as any).Charon.toast).toHaveBeenCalledWith("Theme saved", "success");
  });

  it("keeps the dialog open and the preview showing when the save fails", async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, json: async () => ({ error: "Not a valid theme" }) }));
    open();
    click('[data-theme-variant="light"]');
    click("[data-theme-save]");
    await flush();
    expect((window as any).Charon.toast).toHaveBeenCalledWith("Not a valid theme", "error");
    expect(core.readThemePref()).toEqual({ set: "default", variant: "dark" });
    expect(root().getAttribute("data-theme")).toBe("default-light");
  });
});

describe("app.js: the sidebar's theme slot and the account menu", () => {
  beforeEach(() => {
    document.body.innerHTML = '<aside id="sidebar"></aside>';
    localStorage.setItem("charon-user", JSON.stringify({ username: "alice", role: "Administrator", permissions: {} }));
  });

  it("shows the band on the time-of-day set and the theme's name otherwise, redrawing on a set change", () => {
    (0, eval)(APP_JS);
    const slot = () => document.getElementById("theme-banner-slot")!;
    expect(slot().querySelector(".theme-band")).not.toBeNull();

    core.applyThemePref({ set: "default", variant: "light" }, { persist: true });
    expect(slot().querySelector(".theme-band")).toBeNull();
    expect(slot().querySelector(".theme-banner")!.textContent).toBe("Light Theme");

    core.applyThemePref(CUSTOM, { persist: true });
    expect(slot().querySelector(".theme-banner")!.textContent).toBe("Custom Theme");

    core.applyThemePref({ set: "erdtree", hour: "noon" }, { persist: true });
    expect(slot().querySelector(".theme-band")).not.toBeNull();
    expect(root().getAttribute("data-theme")).toBe("noon");
  });

  it("adopting a preference never counts as a band step (no save to the account)", () => {
    vi.useFakeTimers();
    (0, eval)(APP_JS);
    core.applyThemePref({ set: "erdtree", hour: "morning" }); // a preview through the engine
    vi.advanceTimersByTime(1100);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a band click on the time-of-day set saves the hour to the account", () => {
    vi.useFakeTimers();
    (0, eval)(APP_JS);
    (document.querySelector(".theme-band") as HTMLElement).click();
    vi.advanceTimersByTime(5000);
    expect(core.readThemePref()?.set).toBe("erdtree");
    const bodies = fetchMock.mock.calls.filter((c) => c[0] === "/api/v1/me/theme").map((c) => JSON.parse(c[1].body));
    expect(bodies.length).toBe(1);
    expect(bodies[0].theme.set).toBe("erdtree");
  });
});
