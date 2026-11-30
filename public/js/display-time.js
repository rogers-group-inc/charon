/**
 * public/js/display-time.js — the account's display timezone and the shared
 * datetime formatters (polaris api.js's "Shared display helpers").
 *
 * Loaded in <head>, right after theme-init.js, on EVERY app page — both the
 * Charon pages (api.js) and the polaris-port pages (settings-api.js) — so a
 * timestamp renders the same way whichever client layer a page runs. Plain
 * globals, like the polaris originals; it has no dependencies.
 */

// ─── Display timezone ───────────────────────────────────────────────────────
// The account's chosen IANA zone, or "auto" (the default) meaning "let the
// browser use its own" — which is what every formatter did before the
// preference existed, so an untouched account renders identically.
//
// Cached in localStorage and read SYNCHRONOUSLY at load, because the first
// table can paint before /auth/me comes back. Without the cache a returning
// operator would see one frame of browser-zone times and then a jump. app.js
// calls setDisplayTimeZone() from the /auth/me response, which corrects the
// cache for the next load if the account's choice changed on another device.
//
// Per-browser storage of a per-ACCOUNT setting is deliberate and safe in one
// direction only: it is a render hint that the server's answer always
// overwrites, never the source of truth (User.timezone is).
var CHARON_TZ_KEY = "charon-timezone";
var _displayTimeZone = "auto";
try {
  _displayTimeZone = localStorage.getItem(CHARON_TZ_KEY) || "auto";
} catch (_) {
  // Private mode / blocked site data — "auto" is the correct fallback.
}

/** The stored preference verbatim: "auto" or an IANA zone name. */
function displayTimeZone() { return _displayTimeZone; }
window.displayTimeZone = displayTimeZone;

/**
 * Adopt the account's zone (from /auth/me) and remember it for the next boot.
 * Idempotent; a falsy value resets to "auto" rather than leaving a stale zone
 * on a browser someone else has since signed into.
 */
function setDisplayTimeZone(tz) {
  _displayTimeZone = tz || "auto";
  try { localStorage.setItem(CHARON_TZ_KEY, _displayTimeZone); } catch (_) {}
}
window.setDisplayTimeZone = setDisplayTimeZone;

/**
 * The `timeZone` option to spread into a toLocale* call — EMPTY on "auto", so
 * the platform keeps using the browser's own zone rather than us resolving one
 * for it. Spreading nothing is not the same as passing the browser's zone
 * explicitly: it is what the call did before, byte for byte.
 *
 * Every absolute-time formatter in the app should spread this (or call
 * formatDateTime). One that doesn't renders in the browser's zone regardless
 * of the preference, which is only correct while the two agree.
 */
function timeZoneOpts() {
  return _displayTimeZone && _displayTimeZone !== "auto" ? { timeZone: _displayTimeZone } : {};
}
window.timeZoneOpts = timeZoneOpts;

// Compact relative time ("5s ago" / "5m ago" / "3h ago" / "2d ago").
function timeAgo(dateStr) {
  var diff = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (diff < 0) return "just now";
  if (diff < 60) return diff + "s ago";
  if (diff < 3600) return Math.floor(diff / 60) + "m ago";
  if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
  return Math.floor(diff / 86400) + "d ago";
}
window.timeAgo = timeAgo;

// Absolute datetime formatters — BROWSER locale (no hardcoded en-US; the same
// event renders in the viewer's own conventions). formatDateTime carries the
// year + seconds (detail panes, tables); formatShortDateTime drops the year
// (dense tables of recent rows). Accepts Date | ISO string | epoch ms; "" on
// falsy/invalid.
function formatDateTime(value) {
  if (!value) return "";
  var d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return "";
  var tz = timeZoneOpts();
  try {
    return d.toLocaleDateString(undefined, Object.assign({ month: "short", day: "numeric", year: "numeric" }, tz)) +
      " " + d.toLocaleTimeString(undefined, Object.assign({ hour: "2-digit", minute: "2-digit", second: "2-digit" }, tz));
  } catch (_) {
    // A stored zone this browser's ICU can't apply — render in the browser's
    // own rather than showing nothing.
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) +
      " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
}
window.formatDateTime = formatDateTime;

function formatShortDateTime(value) {
  if (!value) return "";
  var d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return "";
  var tz = timeZoneOpts();
  try {
    return d.toLocaleDateString(undefined, Object.assign({ month: "short", day: "numeric" }, tz)) +
      " " + d.toLocaleTimeString(undefined, Object.assign({ hour: "2-digit", minute: "2-digit", second: "2-digit" }, tz));
  } catch (_) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
      " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
}
window.formatShortDateTime = formatShortDateTime;
