// Runs before CSS loads to apply the user's saved theme and avoid a flash of
// wrong theme on pages like login and setup. Kept as a standalone file so we
// can drop 'unsafe-inline' from the script CSP.
//
// The theme system is polaris's (styles.css is a verbatim copy; the catalogue
// and the account's theme live in theme-core.js, the dial in app.js). With
// nothing saved — a fresh browser, and always the case on the login page of a
// first visit — follow the OS: "morning" for a light preference, and
// "nightfall" for dark or for a browser that expresses no preference. Nothing
// is written to localStorage here: an unsaved preference is what keeps a user
// tracking their system, and the in-app theme band is what opts them out. A
// retired theme id (the old "dark"/"light") fails the KNOWN check and falls
// back the same way as no preference at all.
//
// Business rule 21 (polaris rule 216): an account that chose a theme in the
// Themes dialog has it remembered here by theme-core.js — `charon-theme-pref`
// (which set, for <html data-theme-set>) and `charon-theme-vars` (a custom
// theme's inline tokens). This file applies them without interpreting the
// tokens, so the custom palette has one implementation (theme-core.js →
// themeCustomVars). The plain Default ids are acceptable only with such a
// preference: without one the browser is on the time-of-day set, as it always
// was. Every page loads this file, so the login, signed-out and agent-login
// pages paint the account's last theme too.
(function () {
  // The selectable themes only. "afternoon" is deliberately absent: it is a
  // transit palette the dial fades through, never a saved preference, so a
  // reload mid-turn lands on a real theme instead of a waypoint.
  // MIRRORS theme-core.js → THEMES (tests/unit/themeSystem.test.ts).
  var KNOWN = ["morning", "noon", "nightfall"];
  var PLAIN = ["default-dark", "default-light"];
  var SETS = ["default", "erdtree", "custom"];
  var root = document.documentElement;

  function osLight() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches); } catch (e) { return false; }
  }
  // What this browser remembers, read fresh each time (the Themes dialog may
  // have changed it since the page loaded): the set, whether it follows the
  // device (a Default whose variant is "auto" — only the server default can
  // say so), and the data-theme id to paint.
  function resolve() {
    var pref = null, saved = null;
    try {
      pref = JSON.parse(localStorage.getItem("charon-theme-pref") || "null");
      saved = localStorage.getItem("charon-theme");
    } catch (e) { pref = null; }
    var set = pref && typeof pref === "object" && SETS.indexOf(pref.set) !== -1 ? pref.set : null;
    var follows = set === "default" && pref.variant === "auto";
    var allowed = set && set !== "erdtree" ? PLAIN : KNOWN;
    if (follows || !saved || allowed.indexOf(saved) === -1) saved = null;
    var byOs = set && set !== "erdtree"
      ? (osLight() ? "default-light" : "default-dark")
      : (osLight() ? "morning" : "nightfall");
    return { set: set, follows: follows, saved: saved, id: saved || byOs };
  }

  var r = resolve();
  root.setAttribute("data-theme", r.id);
  root.setAttribute("data-theme-set", r.set || "erdtree");
  if (r.set === "custom") {
    var vars = null;
    try { vars = JSON.parse(localStorage.getItem("charon-theme-vars") || "null"); } catch (e) { vars = null; }
    if (vars && typeof vars === "object") {
      for (var k in vars) {
        // Only custom properties, and only colour-ish values: this is
        // localStorage, so treat it as untrusted.
        if (Object.prototype.hasOwnProperty.call(vars, k) && /^--[a-z-]+$/.test(k) && typeof vars[k] === "string" && /^[#a-z0-9 (),.%-]+$/i.test(vars[k])) {
          root.style.setProperty(k, vars[k]);
        }
      }
    }
  }

  // Keep following the OS while nothing is saved (polaris does this in
  // brand-logo.js, which Charon does not load everywhere), and while the theme
  // is a Default that follows the device. Deliberately does NOT write
  // localStorage; the first use of the band opts the user out for good.
  var mq;
  try { mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)"); } catch (e) { return; }
  if (!mq) return;
  var follow = function () {
    var now = resolve();
    if (now.saved) return;
    // Never repaint across sets: a preview in the Themes dialog paints a set
    // this browser has not remembered yet.
    if ((root.getAttribute("data-theme-set") || "erdtree") !== (now.set || "erdtree")) return;
    root.setAttribute("data-theme", now.id);
  };
  if (mq.addEventListener) mq.addEventListener("change", follow);
  else if (mq.addListener) mq.addListener(follow);
})();
