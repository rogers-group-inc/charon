/**
 * public/js/theme-core.js — the theme catalogue and the account's theme.
 *
 * Ported from polaris public/js/theme-core.js: its catalogue and lookups, and
 * its whole "account's theme" section (polaris business rule 216, Charon
 * business rule 21). Polaris's file also holds the band's engine, shared by
 * three surfaces (desktop, wallboard, phone); Charon has one surface, so its
 * engine stays in app.js and reads the catalogue from here. app.js registers
 * the engine as window.__charonThemeEngine ({ set(id) }), which is how a
 * preference moves data-theme with the crossfade.
 *
 * Loaded on every page that loads app.js, BEFORE it (and after theme-init.js
 * in <head>, which applies the remembered theme before first paint without
 * this file — login, setup and signed-out load only theme-init.js).
 * tests/unit/themeSystem.test.ts pins the wiring.
 *
 * Classic script, no dependencies; every name below is a global that app.js,
 * theme-picker.js, server-settings-customization.js and the unit tests read.
 */

// ─── The catalogue ───────────────────────────────────────────────────────────
//
// Three SELECTABLE themes in two families: `nightfall` is dark, `morning`/
// `noon` share the daylight overrides in styles.css. Listed in day order,
// which is the order the band steps through them. The retired `dark`/`light`
// ids are not recognized anywhere any more — a browser holding one falls
// through to DEFAULT_THEME.
//
// Adding a theme = one entry here, one position in app.js's THEME_BAND_POS,
// one token block in styles.css (i.e. in polaris first), one id in
// theme-init.js's KNOWN list.
var THEMES = [
  { id: "morning",   label: "Morning",   family: "light" },
  { id: "noon",      label: "Noon",      family: "light" },
  { id: "nightfall", label: "Nightfall", family: "dark" },
];

// Transit palettes: real token blocks that NOTHING can select. The band fades
// THROUGH each one that lies on the way, so noon → nightfall crosses the
// golden hour. Not in THEMES, and never persisted.
var TRANSIT_THEMES = [
  { id: "afternoon", label: "Afternoon", family: "light", transit: true },
];

// The plain pair (business rule 21): Default Dark / Default Light, neutral
// grays with no glow and no band. Real token blocks in styles.css, chosen only
// through the account's theme preference (the Themes dialog) — never by the
// band, so not in THEMES, and not acceptable as a bare saved `charon-theme`
// either (_themeExists): with no preference the browser is on the time-of-day
// set, as it always was. A CUSTOM theme paints on one of these two ids with
// its grounds replaced inline (themeCustomVars).
var PLAIN_THEMES = [
  { id: "default-dark",  label: "Dark",  family: "dark",  plain: true },
  { id: "default-light", label: "Light", family: "light", plain: true },
];

// The fallback for an unknown or retired saved value. Deliberately NOT
// THEMES[0]: display order and the default move independently.
var DEFAULT_THEME = "nightfall";

// This browser's last-painted data-theme id (theme-init.js reads it too).
var THEME_STORAGE_KEY = "charon-theme";

// ─── Lookups ─────────────────────────────────────────────────────────────────

// SELECTABLE ids only — a saved "afternoon" or a bare plain id is rejected the
// same way a retired "dark" is, and the browser lands on a real theme.
function _themeExists(id) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return true;
  return false;
}

/**
 * The theme record for `id`, or DEFAULT_THEME's when it names nothing.
 * Resolves selectable, transit and plain ids — the engine has to be able to
 * apply a waypoint, and isLightTheme has to answer for every id that paints.
 */
function _getTheme(id) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i];
  for (var j = 0; j < TRANSIT_THEMES.length; j++) if (TRANSIT_THEMES[j].id === id) return TRANSIT_THEMES[j];
  for (var p = 0; p < PLAIN_THEMES.length; p++) if (PLAIN_THEMES[p].id === id) return PLAIN_THEMES[p];
  for (var k = 0; k < THEMES.length; k++) if (THEMES[k].id === DEFAULT_THEME) return THEMES[k];
  return THEMES[0];
}

function _getCurrentTheme() {
  return document.documentElement.getAttribute("data-theme") || DEFAULT_THEME;
}

// True for the daylight family. Use this instead of comparing against a theme
// id anywhere a surface picks an image or a chart palette by brightness.
function isLightTheme(id) {
  return _getTheme(id || _getCurrentTheme()).family === "light";
}
window.isLightTheme = isLightTheme;

// The saved time-of-day theme, or — with nothing saved — the OS's: "morning"
// for a light preference, DEFAULT_THEME otherwise. Mirrors theme-init.js.
// Writes data-theme and returns the id; deliberately does not persist.
function _applySavedTheme() {
  var saved = null;
  try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch (e) {}
  if (saved && !_themeExists(saved)) saved = null;
  if (!saved) saved = _prefersLight() ? "morning" : DEFAULT_THEME;
  document.documentElement.setAttribute("data-theme", saved);
  return saved;
}

// ─── The account's theme (business rule 21) ──────────────────────────────────
//
// What the Themes dialog chooses, stored on the account (GET/PUT /me/theme,
// and the resolved value on /auth/me) so every browser the account signs in
// on paints the same theme:
//
//   { set: "default", variant: "dark" | "light" | "auto" }   ("auto": server default only)
//   { set: "erdtree", hour: "morning" | "noon" | "nightfall" }
//   { set: "custom",  base: "dark" | "light", colors: { five #rrggbb, optional text } }
//
// null = nothing chosen and no server default: the time-of-day set, with the
// hour this browser last showed — exactly the behaviour before rule 21.
//
// This browser keeps three things so the first paint is right before
// /auth/me answers: `charon-theme` (the data-theme id), `charon-theme-pref`
// (the preference) and `charon-theme-vars` (a custom theme's inline tokens).
// theme-init.js applies them in <head> without knowing what the tokens mean.

var THEME_PREF_KEY = "charon-theme-pref";
var THEME_VARS_KEY = "charon-theme-vars";

// The five grounds a custom theme replaces, ground → raised, as the CSS
// custom properties without `--color-`. Mirrors CUSTOM_COLOR_KEYS in
// src/services/userThemeService.ts.
var THEME_CUSTOM_KEYS = ["bg-secondary", "bg-tertiary", "bg-primary", "surface", "bg-elevated"];

// Default Dark / Light's grounds — the custom editor starts from these and
// "Reset to base" returns to them. Mirror the token blocks in styles.css.
var THEME_PLAIN_GROUNDS = {
  dark:  { "bg-secondary": "#121212", "bg-tertiary": "#181818", "bg-primary": "#1e1e1e", "surface": "#272727", "bg-elevated": "#303030" },
  light: { "bg-secondary": "#ebebeb", "bg-tertiary": "#f4f4f4", "bg-primary": "#ffffff", "surface": "#ffffff", "bg-elevated": "#f0f0f0" },
};

// Every inline property a custom theme may set, so switching away clears them
// all — a leftover one would tint a plain or time-of-day theme. (Polaris adds
// its phone's Material tokens here; Charon has no phone app.)
var THEME_INLINE_PROPS = THEME_CUSTOM_KEYS.map(function (k) { return "--color-" + k; }).concat([
  "--color-text-primary", "--color-text-secondary", "--color-text-tertiary",
]);

// The two text colours the automatic choice picks between: Default Dark's and
// Default Light's primary text.
var THEME_AUTO_TEXT = { light: "#e6e6e6", dark: "#1f1f1f" };

// True while applyThemePref is moving the engine, so the band-step save in
// app.js → applyTheme does not mistake a preview or an adopted preference for
// a click.
var _themePreviewing = false;

function _validHex(c) { return typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c); }

/** The preference as a clean object, or null when it is not one. Mirrors normalizeThemePreference. */
function normalizeThemePref(p) {
  if (!p || typeof p !== "object") return null;
  if (p.set === "default" && (p.variant === "dark" || p.variant === "light" || p.variant === "auto")) {
    return { set: "default", variant: p.variant };
  }
  if (p.set === "erdtree" && _themeExists(p.hour)) return { set: "erdtree", hour: p.hour };
  if (p.set === "custom" && (p.base === "dark" || p.base === "light") && p.colors) {
    var colors = {};
    for (var i = 0; i < THEME_CUSTOM_KEYS.length; i++) {
      var c = p.colors[THEME_CUSTOM_KEYS[i]];
      if (!_validHex(c)) return null;
      colors[THEME_CUSTOM_KEYS[i]] = c.toLowerCase();
    }
    // Optional text colour; absent = automatic (themeTextFor).
    var t = p.colors.text;
    if (t !== undefined && t !== null) {
      if (!_validHex(t)) return null;
      colors.text = t.toLowerCase();
    }
    return { set: "custom", base: p.base, colors: colors };
  }
  return null;
}

function _prefersLight() {
  try { return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches); } catch (e) { return false; }
}

/** The data-theme id a preference paints on. `fallback` answers for null (the time-of-day set's saved hour). */
function themeIdForPref(p, fallback) {
  p = normalizeThemePref(p);
  if (!p) return fallback;
  if (p.set === "erdtree") return p.hour;
  if (p.set === "custom") return "default-" + p.base;
  var v = p.variant === "auto" ? (_prefersLight() ? "light" : "dark") : p.variant;
  return "default-" + v;
}

/** "default" | "erdtree" | "custom" — null is the time-of-day set. */
function themeSetOf(p) {
  p = normalizeThemePref(p);
  return p ? p.set : "erdtree";
}

/** The set painted right now, from <html data-theme-set>. */
function _themeSetShowing() {
  return document.documentElement.getAttribute("data-theme-set") || "erdtree";
}

/** The sidebar banner's words, or null for the time-of-day set (which shows the band). */
function themeBannerLabel(p) {
  p = normalizeThemePref(p);
  if (!p || p.set === "erdtree") return null;
  if (p.set === "custom") return "Custom Theme";
  return _getTheme(themeIdForPref(p)).family === "light" ? "Light Theme" : "Dark Theme";
}

function _mix(a, b, pct) { return "color-mix(in srgb, " + a + " " + pct + "%, " + b + ")"; }

/** WCAG relative luminance of a #rrggbb colour. */
function _luminance(hex) {
  var n = parseInt(hex.slice(1), 16), ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  for (var i = 0; i < 3; i++) {
    var s = ch[i] / 255;
    ch[i] = s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

/** WCAG contrast ratio between two #rrggbb colours (1 – 21). */
function themeContrast(a, b) {
  var la = _luminance(a), lb = _luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Light or dark text, whichever reads better on `bg`. */
function themeAutoText(bg) {
  return themeContrast(THEME_AUTO_TEXT.light, bg) >= themeContrast(THEME_AUTO_TEXT.dark, bg)
    ? THEME_AUTO_TEXT.light : THEME_AUTO_TEXT.dark;
}

/**
 * A custom theme's text colour: the one the account chose, or — automatic —
 * light text on a dark Panels colour and dark text on a light one. Panels
 * (bg-primary) is the ground most text sits on.
 */
function themeTextFor(p) {
  p = normalizeThemePref(p);
  if (!p || p.set !== "custom") return null;
  return p.colors.text || themeAutoText(p.colors["bg-primary"]);
}

/**
 * A custom theme's inline tokens: the five grounds and the text ladder. {}
 * for anything not custom.
 */
function themeCustomVars(p) {
  p = normalizeThemePref(p);
  if (!p || p.set !== "custom") return {};
  var c = p.colors, out = {};
  for (var i = 0; i < THEME_CUSTOM_KEYS.length; i++) out["--color-" + THEME_CUSTOM_KEYS[i]] = c[THEME_CUSTOM_KEYS[i]];
  // Text: the primary colour, and the quieter two mixed toward the Panels
  // colour in the proportions the plain pair uses (secondary ≈ 70 %, tertiary
  // ≈ 58 % of the way from the panel to the text).
  var text = themeTextFor(p);
  out["--color-text-primary"] = text;
  out["--color-text-secondary"] = _mix(text, c["bg-primary"], 70);
  out["--color-text-tertiary"] = _mix(text, c["bg-primary"], 58);
  return out;
}

/** Writes a vars map onto <html>, clearing every custom property not in it. */
function _paintThemeVars(vars) {
  var style = document.documentElement.style;
  for (var i = 0; i < THEME_INLINE_PROPS.length; i++) {
    var prop = THEME_INLINE_PROPS[i];
    if (vars[prop]) style.setProperty(prop, vars[prop]);
    else style.removeProperty(prop);
  }
}

function readThemePref() {
  try { return normalizeThemePref(JSON.parse(localStorage.getItem(THEME_PREF_KEY) || "null")); } catch (e) { return null; }
}

/** Remembers the preference (and a custom theme's tokens) for theme-init.js's first paint. */
function writeThemePref(p) {
  p = normalizeThemePref(p);
  try {
    if (p) localStorage.setItem(THEME_PREF_KEY, JSON.stringify(p));
    else localStorage.removeItem(THEME_PREF_KEY);
    var vars = themeCustomVars(p);
    if (Object.keys(vars).length) localStorage.setItem(THEME_VARS_KEY, JSON.stringify(vars));
    else localStorage.removeItem(THEME_VARS_KEY);
  } catch (e) { /* storage blocked: this page still paints, the next one starts from /auth/me */ }
}

/**
 * Paints a preference: the set marker, a custom theme's inline tokens and the
 * data-theme id (through the engine, so a real change crossfades). Does NOT
 * remember or save it — `opts.persist` remembers it in this browser; saving
 * to the account is the caller's (the dialog's Save, adoptAccountTheme).
 * Fires `themesetchange` so the banner can redraw. A null preference is the
 * time-of-day set at this browser's saved hour.
 */
function applyThemePref(p, opts) {
  p = normalizeThemePref(p);
  opts = opts || {};
  var root = document.documentElement;
  var hourFallback = null;
  try { hourFallback = localStorage.getItem(THEME_STORAGE_KEY); } catch (e) {}
  if (!_themeExists(hourFallback)) hourFallback = _prefersLight() ? "morning" : DEFAULT_THEME;
  var id = themeIdForPref(p, hourFallback);
  var prevSet = _themeSetShowing();
  root.setAttribute("data-theme-set", themeSetOf(p));
  _paintThemeVars(themeCustomVars(p));
  if (opts.persist) writeThemePref(p);
  var engine = window.__charonThemeEngine;
  _themePreviewing = true;
  try {
    if (engine) engine.set(id);
    else root.setAttribute("data-theme", id);
  } finally {
    _themePreviewing = false;
  }
  // The id the next page's first paint starts from: this one when it is
  // remembered, the remembered preference's when it is only a preview. (The
  // engine leaves storage to this function for a preference — app.js →
  // setTheme's fromPref — because under a view transition it applies the id
  // only after this function has returned.)
  var keepId = opts.persist ? id : themeIdForPref(readThemePref(), hourFallback);
  try { localStorage.setItem(THEME_STORAGE_KEY, keepId); } catch (e) {}
  document.dispatchEvent(new CustomEvent("themesetchange", { detail: { pref: p, set: themeSetOf(p), prevSet: prevSet } }));
  return id;
}

/**
 * The page's first paint of the account's theme, from what this browser
 * remembered (before /auth/me). Returns the id painted. theme-init.js has
 * normally done this already in <head>; app.js repeats it so a page that
 * skipped it is still right.
 */
function applyRememberedThemePref() {
  var p = readThemePref();
  if (!p) {
    document.documentElement.setAttribute("data-theme-set", "erdtree");
    _paintThemeVars({});
    return _applySavedTheme();
  }
  var id = themeIdForPref(p, DEFAULT_THEME);
  document.documentElement.setAttribute("data-theme-set", p.set);
  _paintThemeVars(themeCustomVars(p));
  document.documentElement.setAttribute("data-theme", id);
  return id;
}

/**
 * /auth/me's answer: adopt it when it differs from what this browser painted
 * (another browser changed it, an admin set a default). `theme` null keeps the
 * time-of-day set at this browser's hour.
 */
function adoptAccountTheme(theme) {
  var p = normalizeThemePref(theme);
  var had = readThemePref();
  if (JSON.stringify(p) === JSON.stringify(had) && themeSetOf(p) === _themeSetShowing()) return false;
  applyThemePref(p, { persist: true });
  return true;
}

/**
 * PUT /me/theme. Charon has two client layers (api.js and the port pages'
 * settings-api.js), so this needs only fetch and the CSRF cookie and works on
 * both — the precedent is app.js's timezone picker. Resolves the response
 * body; rejects with an Error carrying the server's message.
 */
function saveAccountTheme(p) {
  var headers = { "Content-Type": "application/json" };
  var m = document.cookie.match(/(?:^|; )charon_csrf=([^;]*)/);
  if (m) headers["X-CSRF-Token"] = decodeURIComponent(m[1]);
  return fetch("/api/v1/me/theme", {
    method: "PUT",
    credentials: "same-origin",
    headers: headers,
    body: JSON.stringify({ theme: p }),
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (body) {
      if (!r.ok) throw new Error((body && body.error) || "Couldn't save the theme");
      return body;
    });
  });
}

// Band steps are saved to the account a moment after the last click, so a
// run of clicks through the day is one request rather than one per step.
var _accountThemeSaveTimer = null;
function _queueAccountThemeSave(p) {
  if (_accountThemeSaveTimer) clearTimeout(_accountThemeSaveTimer);
  _accountThemeSaveTimer = setTimeout(function () {
    _accountThemeSaveTimer = null;
    saveAccountTheme(p).catch(function () { /* the next boot's /auth/me puts it right */ });
  }, 1000);
}

/**
 * Called by the engine after it applied `t` (app.js → applyTheme). A step of
 * the band on the time-of-day set is the account's choice of hour (rule 21):
 * remember it, and tell the account so its other browsers follow. Only the
 * band moves the engine onto a THEMES id while the set is erdtree; a preview
 * from the Themes dialog goes through applyThemePref, which does not save.
 */
function _noteThemeBandStep(t) {
  if (t.transit || t.plain || _themeSetShowing() !== "erdtree" || _themePreviewing) return;
  var stepped = { set: "erdtree", hour: t.id };
  writeThemePref(stepped);
  _queueAccountThemeSave(stepped);
}
