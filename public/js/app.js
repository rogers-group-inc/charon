/**
 * public/js/app.js — Charon dashboard shell.
 *
 * Emits the SAME sidebar DOM structure polaris uses (`.sidebar-brand`,
 * `.sidebar-nav`, `.sidebar-bottom-link`, `.theme-band`) so the copied polaris
 * `styles.css` themes it identically. Charon nav + permission gating comes from
 * GET /auth/me. Also provides the shared toast, the polaris theme dial,
 * escapeHtml, and `Charon.{init,toast,escapeHtml,can,isRestrictedRole,isLightTheme}` used by
 * every page.
 */
(function () {
  "use strict";

  var currentUser = null;
  var RANK = { none: 0, read: 1, write: 2, fullwrite: 3 };

  // ─── Theme ─────────────────────────────────────────────────────────────────
  //
  // Polaris's theme system, ported from polaris public/js/app.js. styles.css
  // (a verbatim copy) holds the token blocks, the crossfade, the page glows and
  // the .theme-band styles; theme-init.js applies the saved theme before first
  // paint. The view-transition type names stay "polaris-theme*" because the
  // copied stylesheet keys on them.
  //
  // The catalogue (THEMES, TRANSIT_THEMES, PLAIN_THEMES, DEFAULT_THEME,
  // THEME_STORAGE_KEY, _themeExists, _getTheme, isLightTheme) and the
  // account's theme (business rule 21: applyThemePref, adoptAccountTheme, the
  // banner label) are globals of theme-core.js, loaded just before this file.
  // What stays here is the band's engine.
  // Where each palette sits along the strip art, as a fraction of its width
  // (a 24-hour clock unrolled: sun face = noon, moon face = nightfall). Each
  // palette was sampled from its own position, so these must match polaris.
  var THEME_BAND_POS = { noon: 0.056, afternoon: 0.306, nightfall: 0.556, morning: 0.806 };
  var THEME_BAND_ART = "/img/brand/time-strip-desktop.webp";
  // Intrinsic size, written onto each <img> so the band can be measured and
  // seated in the first paint, before the image decodes.
  var THEME_BAND_ART_W = 1676, THEME_BAND_ART_H = 64;

  var getThemeRec = _getTheme;
  var currentThemeId = _getCurrentTheme;

  // The account's theme as this browser remembered it (business rule 21), or —
  // with none — the saved hour of the time-of-day set, or the OS's.
  // theme-init.js already did this in <head>; repeating it here keeps a page
  // that skipped it correct. /auth/me (init) then adopts the account's own
  // answer.
  applyRememberedThemePref();

  // Page layout (polaris): how wide the shell may grow. Two capped columns
  // centred in the window — the sidebar, tables and slide-overs follow the
  // column's edges — and one that fills the window. Stored per BROWSER, like
  // the theme, because the right answer is a property of the monitor, not of
  // the account. The CSS side is --layout-max-width keyed on
  // :root[data-layout] in styles.css. Applied here, before the
  // #polaris-nav-ready marker releases the first paint.
  var LAYOUTS = [
    { id: "16x9", label: "16:9", title: "A 16:9 column centred in the window" },
    { id: "16x10", label: "16:10", title: "A 16:10 column centred in the window" },
    { id: "auto", label: "Auto", title: "Fill the browser window, however wide it is" },
  ];
  var DEFAULT_LAYOUT = "16x9";
  var LAYOUT_STORAGE_KEY = "charon-layout";

  // Unknown, missing or retired values land on the default rather than on a
  // layout the stylesheet does not define (which would silently mean full-bleed).
  function layoutId(v) {
    for (var i = 0; i < LAYOUTS.length; i++) if (LAYOUTS[i].id === v) return v;
    return DEFAULT_LAYOUT;
  }
  function currentLayout() {
    return layoutId(document.documentElement.getAttribute("data-layout"));
  }
  // Applies live: the shell width and the slide-over offset both read the CSS
  // token, so an open panel moves with the column and nothing needs a reload.
  function setLayout(id) {
    id = layoutId(id);
    document.documentElement.setAttribute("data-layout", id);
    try { localStorage.setItem(LAYOUT_STORAGE_KEY, id); } catch (e) {}
  }
  (function () {
    var saved = null;
    try { saved = localStorage.getItem(LAYOUT_STORAGE_KEY); } catch (e) {}
    document.documentElement.setAttribute("data-layout", layoutId(saved));
  })();

  // Where the band is now, in strip widths. May exceed 1 between a leg landing
  // and the seam being normalised away. null until first paint.
  var bandPos = null;
  var bandSeamTimer = null;

  // Writes bandPos to every band on the page. `animate` false parks it with
  // the transition suppressed (first paint, the seam jump, resize).
  function paintThemeBands(animate) {
    var tracks = document.querySelectorAll(".theme-band-track");
    for (var i = 0; i < tracks.length; i++) {
      var track = tracks[i];
      var copy = track.firstElementChild;
      var win = track.parentElement;
      if (!copy || !win) continue;
      // Measured, not assumed: the rendered width depends on the band's height
      // and the pixel ratio. Before the art loads there is nothing to measure,
      // so seat on load; a hidden sidebar is caught by the resize listener.
      var stripW = copy.getBoundingClientRect().width;
      if (!stripW) {
        if (!copy.complete) copy.addEventListener("load", function () { paintThemeBands(false); }, { once: true });
        continue;
      }
      // Anchored one strip width left: copy two sits under the centre and
      // copies one and three cover the window either side.
      var x = win.getBoundingClientRect().width / 2 - (bandPos + 1) * stripW;
      if (animate) {
        track.style.transform = "translateX(" + x + "px)";
      } else {
        var prev = track.style.transition;
        track.style.transition = "none";
        track.style.transform = "translateX(" + x + "px)";
        void track.offsetWidth;
        track.style.transition = prev;
      }
    }
  }

  // Parks every band at the current position (or the current theme's) with no
  // animation. renderNav rebuilds the rail, so every render calls this.
  function seatThemeBands() {
    if (bandPos === null) bandPos = THEME_BAND_POS[currentThemeId()];
    if (bandPos === undefined) bandPos = THEME_BAND_POS[DEFAULT_THEME];
    paintThemeBands(false);
  }

  // Travels to `id`'s position, always forward (leftward); a target "behind"
  // is reached by running into the next identical copy of the strip.
  function advanceThemeBands(id, prevId) {
    var target = THEME_BAND_POS[id];
    if (target === undefined) return;
    if (bandSeamTimer) {
      // A seam normalisation still owed from the previous leg: settle it first.
      clearTimeout(bandSeamTimer);
      bandSeamTimer = null;
      if (bandPos !== null && bandPos >= 1) { bandPos -= 1; paintThemeBands(false); }
    }
    if (bandPos === null) {
      var seat = THEME_BAND_POS[prevId];
      bandPos = seat === undefined ? target : seat;
      paintThemeBands(false);
      if (seat === undefined) return;
    }
    var forward = target - bandPos;
    while (forward <= 0) forward += 1;
    bandPos += forward;
    paintThemeBands(true);
    if (bandPos >= 1) {
      // Exactly one strip width can be subtracted unseen once the leg lands —
      // never mid-transition.
      bandSeamTimer = setTimeout(function () {
        bandSeamTimer = null;
        bandPos -= 1;
        paintThemeBands(false);
      }, themeLegMs(id));
    }
  }

  if (!window.__charonBandResize) {
    window.__charonBandResize = true;
    window.addEventListener("resize", function () { if (bandPos !== null) paintThemeBands(false); });
  }

  // Matches the crossfade duration in styles.css (the data-theme-fading block).
  var THEME_FADE_MS = 800;
  // Steps longer than THEME_FADE_MS, by destination (styles.css carries the
  // same 1.6 s on [data-theme="morning"]).
  var THEME_LEG_MS = { morning: 1600 };
  function themeLegMs(id) { return THEME_LEG_MS[id] || THEME_FADE_MS; }
  var themeFadeTimer = null;

  // The page glows run on their own 2 s clock (styles.css); data-glow-turn
  // names the turn ("morning-noon") for that long.
  var GLOW_MS = 2000;
  var glowTurnTimer = null;
  function markGlowTurn(fromId, toId) {
    var root = document.documentElement;
    root.setAttribute("data-glow-turn", fromId + "-" + toId);
    if (glowTurnTimer) clearTimeout(glowTurnTimer);
    glowTurnTimer = setTimeout(function () {
      root.removeAttribute("data-glow-turn");
      glowTurnTimer = null;
    }, GLOW_MS + 80);
  }

  function prefersReducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) { return false; }
  }

  // A same-document view transition WITH types crossfades the page as one
  // picture; anything else takes the per-element crossfade (data-theme-xfade).
  function themeViewTransitions() {
    try {
      return typeof document.startViewTransition === "function" &&
        typeof ViewTransition !== "undefined" && "types" in ViewTransition.prototype;
    } catch (e) { return false; }
  }

  // Arms the palette crossfade for one change, before data-theme moves.
  function beginThemeFade(phase, ms, viaViewTransition) {
    if (prefersReducedMotion()) return;
    var root = document.documentElement;
    root.setAttribute("data-theme-fading", phase || "solo");
    if (viaViewTransition) root.removeAttribute("data-theme-xfade");
    else root.setAttribute("data-theme-xfade", "");
    if (themeFadeTimer) clearTimeout(themeFadeTimer);
    themeFadeTimer = setTimeout(function () {
      root.removeAttribute("data-theme-fading");
      root.removeAttribute("data-theme-xfade");
      themeFadeTimer = null;
    }, (ms || THEME_FADE_MS) + 80);
  }

  // Applies a theme. `phase` positions it within a multi-leg turn: "solo",
  // "in", "mid", "out" (the data-theme-fading block in styles.css).
  // `fromPref` marks a change made by theme-core.js → applyThemePref (a
  // Themes-dialog preview, or adopting the account's theme): it is not a band
  // click, so applyTheme neither remembers the id nor saves an hour —
  // applyThemePref does its own remembering. A flag rather than polaris's
  // _themePreviewing alone, because a view transition runs applyTheme LATER,
  // after applyThemePref has returned and cleared that flag.
  function setTheme(theme, phase, fromPref) {
    var t = getThemeRec(theme);
    var prevId = currentThemeId();
    var change = t.id !== prevId;
    var legMs = themeLegMs(t.id);
    var viaVT = change && !prefersReducedMotion() && themeViewTransitions();
    if (change) { beginThemeFade(phase, legMs, viaVT); markGlowTurn(prevId, t.id); }
    if (viaVT) {
      document.startViewTransition({
        update: function () { applyTheme(t, prevId, fromPref); },
        types: ["polaris-theme", "polaris-theme-" + (phase || "solo"),
                legMs > THEME_FADE_MS ? "polaris-theme-slow" : "polaris-theme-std"],
      });
    } else {
      applyTheme(t, prevId, fromPref);
    }
  }

  // The DOM half of setTheme, split out so a view transition can run it as its
  // update callback.
  var applyingTheme = false;
  function applyTheme(t, prevId, fromPref) {
    applyingTheme = true;
    document.documentElement.setAttribute("data-theme", t.id);
    applyingTheme = false;
    if (!fromPref) {
      // Waypoints are never saved: a reload mid-turn must land on a real theme.
      if (!t.transit) { try { localStorage.setItem(THEME_STORAGE_KEY, t.id); } catch (e) {} }
      // A band step on the time-of-day set is the account's choice of hour
      // (rule 21): theme-core.js remembers it and saves it to the account.
      _noteThemeBandStep(t);
    }
    // The band is TRANSFORMED, never rebuilt — re-rendering would snap it.
    advanceThemeBands(t.id, prevId);
    // The aria-label is the ONLY place the theme is named; keep it current.
    var bands = document.querySelectorAll(".theme-band");
    for (var i = 0; i < bands.length; i++) {
      bands[i].setAttribute("aria-label", "Time of day: " + t.label + ". Move through the day.");
    }
    // Anything that cached colors at render time listens for this.
    document.dispatchEvent(new CustomEvent("themechange", { detail: { theme: t.id, family: t.family } }));
  }

  // A theme set by other means — theme-init.js following the OS, for a user
  // with nothing saved — moves no band of its own: re-seat it, unanimated.
  try {
    new MutationObserver(function () {
      if (applyingTheme || themeChainTimer || document.documentElement.hasAttribute("data-theme-fading")) return;
      // A plain id (theme-init.js following the device for a "follow the
      // device" default) has no band position, but colours still moved.
      var pos = THEME_BAND_POS[currentThemeId()];
      if (pos !== undefined) {
        bandPos = pos;
        paintThemeBands(false);
      }
      var t = getThemeRec(currentThemeId());
      document.dispatchEvent(new CustomEvent("themechange", { detail: { theme: t.id, family: t.family } }));
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  } catch (e) { /* no MutationObserver — the band catches up on the next render */ }

  // Forward distance from `a` to `b` in the band's direction of travel, 0–1.
  function bandForwardGap(a, b) { return ((b - a) % 1 + 1) % 1; }

  // Where the band is headed: a click mid-sweep steps on from the DESTINATION,
  // not from the waypoint currently painted.
  var themeDest = null;
  var themeChainTimer = null;

  // One click, one step — landing only on THEMES entries, fading through any
  // TRANSIT_THEMES position on the way as one continuous sweep.
  function advanceTheme() {
    if (themeChainTimer) { clearTimeout(themeChainTimer); themeChainTimer = null; }
    var from = themeDest || currentThemeId();
    var i = THEMES.indexOf(getThemeRec(from));
    var dest = THEMES[(i + 1) % THEMES.length].id;

    var a = THEME_BAND_POS[from] || 0;
    var span = bandForwardGap(a, THEME_BAND_POS[dest] || 0) || 1;
    var stops = TRANSIT_THEMES
      .filter(function (t) {
        var d = bandForwardGap(a, THEME_BAND_POS[t.id] || 0);
        return d > 0 && d < span;
      })
      .sort(function (x, y) {
        return bandForwardGap(a, THEME_BAND_POS[x.id] || 0) - bandForwardGap(a, THEME_BAND_POS[y.id] || 0);
      })
      .map(function (t) { return t.id; });

    themeDest = dest;
    var queue = stops.concat([dest]);
    var legs = queue.length;
    var n = 0;
    (function step() {
      var phase = legs === 1 ? "solo" : (n === 0 ? "in" : (n === legs - 1 ? "out" : "mid"));
      n++;
      var leg = queue.shift();
      setTheme(leg, phase);
      if (!queue.length) { themeDest = null; themeChainTimer = null; return; }
      themeChainTimer = setTimeout(step, themeLegMs(leg));
    })();
  }

  // Delegated, so a band rendered by any renderNav travels without being wired
  // up. Never add a direct listener to a .theme-band too, or one click
  // advances two steps.
  if (!document.documentElement.hasAttribute("data-theme-band-wired")) {
    document.documentElement.setAttribute("data-theme-band-wired", "");
    document.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest(".theme-band")) advanceTheme();
    });
  }

  // The engine as theme-core.js → applyThemePref drives it (business rule 21):
  // a preference's id, crossfaded like a band step but never saved as one.
  window.__charonThemeEngine = { set: function (id) { setTheme(id, "solo", true); } };

  // ─── The sidebar's theme banner (business rule 21) ─────────────────────────
  //
  // On the time-of-day (Erdtree) set the bottom of the sidebar is the band, as
  // it always was: a click steps the hour. On Default or Custom it is the
  // theme's NAME — "Dark Theme", "Light Theme", "Custom Theme" — and a click
  // opens the Themes dialog. The slot redraws itself when the set changes
  // (`themesetchange`), so adopting /auth/me's answer or saving the dialog
  // never needs a renderNav.
  //
  // The band: no caption and no marker — the art under the centre is the
  // answer, which is why the aria-label is the only place the theme is named.
  // The art is repeated THREE times on purpose (see paintThemeBands). The track
  // carries no position here; seatThemeBands() places it after insertion.
  function themeBannerHtml() {
    var label = themeBannerLabel(readThemePref());
    if (label) {
      return '<button type="button" class="theme-banner" aria-label="' + escapeHtml(label) + '. Open Themes.">' + escapeHtml(label) + "</button>";
    }
    var img = '<img src="' + THEME_BAND_ART + '" width="' + THEME_BAND_ART_W + '" height="' + THEME_BAND_ART_H + '" decoding="sync" alt="" draggable="false">';
    return '<button type="button" id="btn-theme-band" class="theme-band" aria-label="Time of day: ' +
      escapeHtml(getThemeRec(currentThemeId()).label) + '. Move through the day.">' +
      '<span class="theme-band-window"><span class="theme-band-track" id="theme-band-track">' + img + img + img + "</span></span></button>";
  }

  document.addEventListener("themesetchange", function (ev) {
    var slot = document.getElementById("theme-banner-slot");
    if (!slot) return;
    // Within the time-of-day set the band travels on its own; rebuilding it
    // would snap it to the new hour instead.
    var bandShowing = !!slot.querySelector(".theme-band");
    var wantBand = !themeBannerLabel(readThemePref());
    if (bandShowing && wantBand && ev.detail && ev.detail.prevSet === "erdtree") return;
    slot.innerHTML = themeBannerHtml();
    if (wantBand) { bandPos = null; seatThemeBands(); }
  });

  // The Themes dialog lives in its own file, fetched on first use — the
  // account menu and the banner are on every page, the dialog is opened rarely.
  var themePickerLoading = null;
  function openThemesDialog() {
    var go = function () { if (window.CharonThemePicker) window.CharonThemePicker.open(); };
    if (window.CharonThemePicker) return go();
    if (!themePickerLoading) {
      themePickerLoading = new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = "/js/theme-picker.js";
        s.onload = resolve;
        s.onerror = function () { themePickerLoading = null; reject(new Error("load failed")); };
        document.head.appendChild(s);
      });
    }
    themePickerLoading.then(go, function () { toast("Couldn't open Themes", "error"); });
  }

  if (!document.documentElement.hasAttribute("data-theme-banner-wired")) {
    document.documentElement.setAttribute("data-theme-banner-wired", "");
    document.addEventListener("click", function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest(".theme-banner")) openThemesDialog();
    });
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function csrfHeaders(extra) {
    var h = extra || {};
    var c = readCookie("charon_csrf");
    if (c) h["X-CSRF-Token"] = c;
    return h;
  }

  // ─── Toast (polaris .toast-container / .toast) ───────────────────────────────
  function toast(msg, kind) {
    var c = document.querySelector(".toast-container");
    if (!c) { c = document.createElement("div"); c.className = "toast-container"; document.body.appendChild(c); }
    var t = document.createElement("div");
    t.className = "toast " + (kind === "error" ? "toast-error" : kind === "success" ? "toast-success" : "");
    t.textContent = msg;
    c.appendChild(t);
    setTimeout(function () { t.remove(); }, 4000);
  }

  // ─── User badge (top-right of the page header) ───────────────────────────────
  function getInitials(name) {
    if (!name) return "?";
    var parts = name.replace(/[._@-]/g, " ").trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return name.substring(0, 2).toUpperCase();
  }
  function initialsColor(name) {
    var hash = 0;
    for (var i = 0; i < (name || "").length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
    var colors = ["#4a9eff", "#34d399", "#f59e0b", "#f472b6", "#a78bfa", "#fb923c", "#38bdf8", "#4ade80"];
    return colors[Math.abs(hash) % colors.length];
  }
  // Short label + pill color per built-in role (matches the seeded role colors).
  var ROLE_LABEL = { Administrator: "Admin", Operator: "Operator", "Read-Only": "Read-Only", Restricted: "Restricted" };
  var ROLE_COLOR = { Administrator: "#dc2626", Operator: "#2563eb", "Read-Only": "#6b7280", Restricted: "#8d6e63" };

  function renderUserBadge() {
    if (!currentUser) return;
    var header = document.querySelector(".page-header-actions");
    if (!header) {
      var ph = document.querySelector(".page-header");
      if (!ph) return;
      header = document.createElement("div");
      header.className = "page-header-actions";
      ph.appendChild(header);
    }
    var existing = header.querySelectorAll(".user-badge");
    for (var i = 0; i < existing.length; i++) {
      // An open account menu is body-mounted and fixed, so it would outlive the
      // badge it hangs off — close it with the badge it belongs to (polaris).
      if (typeof closeRowMenu === "function" && existing[i].getAttribute("aria-expanded") === "true") closeRowMenu({ silent: true });
      existing[i].remove();
    }

    var name = currentUser.displayName || currentUser.username || "";
    var role = currentUser.role || "";
    var label = ROLE_LABEL[role] || role;
    // A polaris .hue-pill takes only --hue: styles.css derives the fill and
    // clamps the label per theme, so a red pill stays legible on daylight.
    var pillColor = currentUser.roleColor || ROLE_COLOR[role] || "#6b7280";
    // The badge is the account menu's trigger (polaris): the account's own
    // credentials and Logout hang off the account identity, not the sidebar.
    var badge = document.createElement("button");
    badge.type = "button";
    badge.className = "user-badge user-menu-trigger";
    badge.setAttribute("aria-haspopup", "menu");
    badge.setAttribute("aria-expanded", "false");
    badge.title = name + (label ? " (" + label + ")" : "");
    badge.innerHTML =
      '<div class="user-badge-avatar" style="background:' + initialsColor(name) + '">' + escapeHtml(getInitials(name)) + "</div>" +
      '<span class="user-badge-name">' + escapeHtml(name) + "</span>" +
      (label ? '<span class="badge hue-pill" style="font-size:0.7rem;padding:1px 6px;--hue:' + pillColor + '">' + escapeHtml(label) + "</span>" : "") +
      '<svg class="user-badge-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    badge.addEventListener("click", function () { openUserMenu(badge); });
    header.appendChild(badge);
  }

  // ─── Account menu (polaris openUserMenu) ────────────────────────────────────
  // Display preferences first (timezone, layout, themes), then My Account,
  // then Logout. Deliberately shorter than polaris's: password, two-factor and
  // passkey setup live on My Account only.
  function openUserMenu(anchor) {
    if (typeof showRowMenu !== "function") { location.href = "/account.html"; return; }
    showRowMenu(anchor, [
      timezoneMenuItem(),
      layoutMenuItem(anchor),
      // Business rule 21: every signed-in user, every auth provider.
      themesMenuItem(),
      { label: "My account", icon: ICONS.users, onSelect: function () { location.href = "/account.html"; } },
      { separator: true },
      { label: "Logout", icon: ICONS.logout, danger: true, onSelect: function () { logout(); } },
    ], { label: "Account menu", align: "end" });
  }

  // The Themes row (business rule 21): labelled with the set in force. No
  // permission gate, like the route behind it (/me/theme).
  function themesMenuItem() {
    var set = themeSetOf(readThemePref());
    var word = set === "custom" ? "Custom" : set === "erdtree" ? "Erdtree"
      : (isLightTheme() ? "Light" : "Dark");
    return { label: "Themes: " + word, icon: ICONS.palette, onSelect: function () { openThemesDialog(); } };
  }

  // The layout row. No permission gate and no async state: a display
  // preference held in this browser, labelled with the layout in force.
  function layoutMenuItem(anchor) {
    var cur = currentLayout();
    var label = cur;
    for (var i = 0; i < LAYOUTS.length; i++) if (LAYOUTS[i].id === cur) label = LAYOUTS[i].label;
    return { label: "Layout: " + label, icon: ICONS.monitor, onSelect: function () { openLayoutMenu(anchor); } };
  }

  // The three-way chooser, opened on the same anchor once the account menu has
  // closed (showRowMenu closes before it runs a handler).
  function openLayoutMenu(anchor) {
    var cur = currentLayout();
    showRowMenu(anchor, LAYOUTS.map(function (l) {
      return { label: l.label + (l.id === cur ? "  ✓" : ""), title: l.title, onSelect: function () { setLayout(l.id); } };
    }), { label: "Page layout", align: "end" });
  }

  // The timezone row. NO permission gate: what zone a timestamp is drawn in
  // changes nothing about which data an account can reach — it matches the
  // /me/timezone route, which is authenticated only. Labelled with the stored
  // choice ("Automatic" = this browser's zone).
  function timezoneMenuItem() {
    var tz = (currentUser && currentUser.timezone) || "auto";
    return {
      label: "Timezone: " + (tz === "auto" ? "Automatic" : tz),
      icon: ICONS.clock,
      onSelect: openTimezoneModal,
    };
  }

  function reportDetectedTimezone() {
    var tz = null;
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { /* no Intl zone */ }
    if (!tz || (currentUser && currentUser.detectedTimezone === tz)) return;
    fetch("/api/v1/me/timezone/detected", {
      method: "POST",
      credentials: "same-origin",
      headers: Object.assign({ "Content-Type": "application/json" }, csrfHeaders()),
      body: JSON.stringify({ timezone: tz }),
    }).catch(function () { /* best-effort */ });
  }

  // The zone picker: a modal with a native <select> rather than a row-menu
  // chooser — the whole tz database is far too long for a menu, and a native
  // select scrolls and finds a zone by type-ahead. Its own overlay (id
  // tz-modal), so it never collides with a page's modal; works on both client
  // layers because it needs only fetch + csrfHeaders.
  var tzOptions = null;
  function openTimezoneModal() {
    var overlay = document.getElementById("tz-modal");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "tz-modal";
      overlay.className = "modal-overlay";
      overlay.innerHTML =
        '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="tz-modal-title" tabindex="-1">' +
          '<div class="modal-header"><h3 id="tz-modal-title">Display timezone</h3>' +
            '<button class="btn-icon modal-close" aria-label="Close dialog">&times;</button></div>' +
          '<div class="modal-body">' +
            '<div class="form-group"><label for="tz-select">Show times in</label><select id="tz-select" disabled></select></div>' +
            '<p id="tz-hint" style="font-size:0.85rem;color:var(--color-text-secondary);margin:0.5rem 0 0"></p>' +
          '</div>' +
          '<div class="modal-footer"><button class="btn btn-secondary" id="tz-cancel">Cancel</button>' +
            '<button class="btn btn-primary" id="tz-save">Save</button></div>' +
        '</div>';
      document.body.appendChild(overlay);
      var close = function () { overlay.classList.remove("open"); };
      overlay.addEventListener("click", function (e) { if (e.target === overlay) close(); });
      overlay.querySelector(".modal-close").addEventListener("click", close);
      overlay.querySelector("#tz-cancel").addEventListener("click", close);
      document.addEventListener("keydown", function (e) { if (e.key === "Escape" && overlay.classList.contains("open")) close(); });
      overlay.querySelector("#tz-save").addEventListener("click", function () {
        var sel = document.getElementById("tz-select");
        if (sel.disabled) return;
        saveTimezone(sel.value).then(function (ok) { if (ok) close(); });
      });
    }
    var cur = (currentUser && currentUser.timezone) || "auto";
    var hint = document.getElementById("tz-hint");
    var server = currentUser && currentUser.serverTimezone;
    hint.textContent = "Automatic follows this browser." + (server ? " The server's own zone is " + server + "." : "");
    var fill = function (zones) {
      tzOptions = zones;
      var sel = document.getElementById("tz-select");
      var opts = ['<option value="auto">Automatic (this browser)</option>'];
      for (var i = 0; i < zones.length; i++) opts.push('<option value="' + escapeHtml(zones[i]) + '">' + escapeHtml(zones[i]) + "</option>");
      sel.innerHTML = opts.join("");
      sel.value = cur;
      // A stored zone this build no longer lists would otherwise leave the
      // select on its first entry, so Save would silently change the setting.
      if (sel.value !== cur) {
        sel.insertAdjacentHTML("afterbegin", '<option value="' + escapeHtml(cur) + '">' + escapeHtml(cur) + " (current)</option>");
        sel.value = cur;
      }
      sel.disabled = false;
    };
    if (tzOptions) fill(tzOptions);
    else fetch("/api/v1/me/timezone", { credentials: "same-origin" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { fill((d && d.options) || []); })
      .catch(function () { fill([]); });
    requestAnimationFrame(function () { overlay.classList.add("open"); });
  }

  // Applies on the next render of each timestamp; a reload redraws the page
  // in the new zone, so offer one rather than chase every table.
  function saveTimezone(tz) {
    return fetch("/api/v1/me/timezone", {
      method: "PUT",
      credentials: "same-origin",
      headers: Object.assign({ "Content-Type": "application/json" }, csrfHeaders()),
      body: JSON.stringify({ timezone: tz }),
    })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
      .then(function (res) {
        if (!res.ok) { toast((res.body && res.body.error) || "Could not save the timezone", "error"); return false; }
        currentUser.timezone = res.body.timezone;
        saveUserCache();
        if (typeof setDisplayTimeZone === "function") setDisplayTimeZone(res.body.timezone);
        toast("Times now show in " + (res.body.timezone === "auto" ? "this browser's zone" : res.body.timezone) + ". Reload to redraw this page.", "success");
        return true;
      })
      .catch(function () { toast("Could not save the timezone", "error"); return false; });
  }

  // ─── Permissions ─────────────────────────────────────────────────────────────
  function can(key, level) {
    if (!key) return true;
    var perms = currentUser && currentUser.permissions;
    return RANK[(perms && perms[key]) || "none"] >= RANK[level || "read"];
  }
  // Business rule 19: the built-in no-access role a first-time SSO / LDAP user
  // lands on. Identity, not capability — it decides whether the dashboard says
  // "ask your administrator" instead of drawing tiles that can never fill. The
  // name is reserved (roleService RESERVED_NAMES_LC), so no custom role
  // can answer to it. Never use this to gate a control: use can(key, level).
  function isRestrictedRole() {
    return !!currentUser && currentUser.role === "Restricted";
  }

  // ─── Nav ───────────────────────────────────────────────────────────────────
  var ICONS = {
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
    monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
    layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>',
    plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a6 6 0 01-12 0V8h12z"/></svg>',
    activity: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>',
    logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    palette: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3a9 9 0 100 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h2.4A4.6 4.6 0 0021 9.8C21 5.9 17 3 12 3z"/><circle class="ac" cx="7.5" cy="11.5" r="1.5"/><circle cx="10.5" cy="7.5" r="1.5"/><circle cx="15.5" cy="8.5" r="1.5"/></svg>',
  };

  // href, label, icon, permKey — a key, or an array of keys any one of which
  // (at read) shows the item.
  var NAV_ITEMS = [
    ["/index.html", "Dashboard", "grid", null],
    ["/endpoints.html", "Endpoints", "monitor", "endpoints"],
    ["/tags.html", "Tags & Policies", "layers", "tags"],
    ["/groups.html", "Groups", "box", "groups"],
    ["/integrations.html", "Integrations", "plug", "integrations"],
    ["/events.html", "Events", "activity", "events"],
    // Accounts / roles need users:read; the Authentication modal needs authentication:read.
    ["/users.html", "Users", "users", ["users", "authentication"]],
  ];

  // ─── Branding (Server Settings → Customization) ──────────────────────────────
  // GET /server-settings/branding, cached in localStorage like polaris so the
  // sidebar paints the saved name/logo on first render without a flash.
  var BRAND_CACHE_KEY = "charon-branding";
  var branding = (function () {
    try { return JSON.parse(localStorage.getItem(BRAND_CACHE_KEY) || "null"); } catch (e) { return null; }
  })();
  function setBranding(b) {
    if (!b || typeof b !== "object") return;
    branding = b;
    try { localStorage.setItem(BRAND_CACHE_KEY, JSON.stringify(b)); } catch (e) { /* storage blocked */ }
    renderNav();
    applyFavicon();
  }
  // The mark itself is brand-logo.js's call (custom upload → shipped
  // theme-paired art → none); this only lays the block out.
  function brandHtml() {
    var b = branding || {};
    var name = typeof b.appName === "string" ? b.appName : "Charon";
    var sub = typeof b.subtitle === "string" ? b.subtitle : "Zero Trust Network Access";
    // Only our own fixed upload names (server: brandingService.hasCustomLogo).
    var safe = b.logoUrl && !/^\/uploads\/custom-logo\.(png|jpg|webp)$/.test(b.logoUrl) ? Object.assign({}, b, { logoUrl: "" }) : b;
    var r = window.CharonBrandLogo
      ? window.CharonBrandLogo.resolve(safe, "sidebar")
      : { src: null, custom: false, showName: true };
    var mark = r.src && !r.custom ? " brand-mark brand-mark-sidebar" : "";
    return (r.src ? '<img class="sidebar-logo' + mark + '" src="' + escapeHtml(r.src) + '" alt="' + escapeHtml(r.custom ? name : "Charon") + '">' : "") +
      (name && r.showName ? '<h1 style="font-size:1.15rem;font-weight:700;margin:0.5rem 0 0;color:var(--color-text-primary);text-align:center;letter-spacing:1px;text-transform:uppercase">' + escapeHtml(name) + "</h1>" : "") +
      (sub ? '<p style="font-size:0.72rem;color:var(--color-text-tertiary);margin:0.15rem 0 0;text-align:center;letter-spacing:0.5px">' + escapeHtml(sub) + "</p>" : "");
  }

  // Theme-paired art follows a family flip by swapping the <img> only — never a
  // renderNav, which would rebuild the band mid-travel and snap it. A custom
  // upload is not theme-paired, so applyTo leaves its src unchanged.
  if (window.CharonBrandLogo) {
    window.CharonBrandLogo.onThemeChange(function () {
      var img = document.querySelector(".sidebar-brand img.sidebar-logo");
      if (img) window.CharonBrandLogo.applyTo(img, branding || {}, "sidebar");
    });
  }
  // An uploaded logo stands in as the favicon too (polaris applyBranding).
  function applyFavicon() {
    if (window.CharonBrandLogo && branding && window.CharonBrandLogo.isCustom(branding)) {
      window.CharonBrandLogo.setFavicon(window.CharonBrandLogo.resolve(Object.assign({}, branding, { logoOnSidebar: true }), "sidebar").src);
    }
  }

  function renderNav() {
    var sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    var current = window.location.pathname;
    if (current === "/") current = "/index.html";

    var items = NAV_ITEMS.filter(function (n) {
      return Array.isArray(n[3]) ? n[3].some(function (k) { return can(k, "read"); }) : can(n[3], "read");
    }).map(function (n) {
      var active = current === n[0] ? " active" : "";
      return '<li><a href="' + n[0] + '" class="' + active.trim() + '">' + ICONS[n[2]] + "<span>" + n[1] + "</span></a></li>";
    }).join("");

    // Any key that unlocks a Server Settings tab (SETTINGS_TAB_PERMS in
    // server-settings.js) earns the link — Credentials and API Tokens included.
    var showSettings = ["serverSettingsSystem", "serverSettingsData", "credentials", "apiTokens"]
      .some(function (k) { return can(k, "read"); });

    sidebar.innerHTML =
      '<div class="sidebar-brand">' + brandHtml() + "</div>" +
      '<ul class="sidebar-nav">' + items + "</ul>" +
      '<div style="margin-top:auto">' +
        (showSettings
          ? '<div style="padding:0.5rem 0.5rem 0;border-top:1px solid var(--color-border-light)"><a href="/server-settings.html" class="sidebar-bottom-link' + (current === "/server-settings.html" ? " active" : "") + '">' + ICONS.settings + "<span>Server Settings</span></a></div>"
          : "") +
        // The theme band, or the banner naming a Default / Custom theme; the
        // padding/border pair depends on whether the Server Settings block
        // above rendered (polaris renderNav).
        '<div id="theme-banner-slot" style="padding:' + (showSettings ? "0.25rem" : "0.5rem") + " 0.5rem 0.25rem;" + (showSettings ? "" : "border-top:1px solid var(--color-border-light);") + '">' + themeBannerHtml() + "</div>" +
        // Logout lives on the user badge's account menu (polaris), not here.
        '<div id="sidebar-version" style="padding:0 0.75rem 0.75rem;text-align:center;font-size:0.7rem;color:var(--color-text-tertiary);letter-spacing:0.02em"></div>' +
      "</div>";

    // Placed after the markup lands: its position is measured against the
    // rendered art, and every render hands it a brand-new, unseated track.
    seatThemeBands();

    var v = document.getElementById("sidebar-version");
    if (v && currentUser && currentUser._version) v.textContent = "v" + currentUser._version;
  }

  // ─── Cached user (the pre-paint rail) ───────────────────────────────────────
  // What the sidebar needs to draw itself before /auth/me answers: the
  // page-change crossfade (page-transitions.css) snapshots the new page's FIRST
  // paint, so a rail drawn empty and filled later would fade to blank and pop
  // back. UX only — every route still checks its own permission. Cleared on
  // logout and on a failed /auth/me.
  var USER_CACHE_KEY = "charon-user";
  function saveUserCache() {
    if (!currentUser) return;
    try {
      localStorage.setItem(USER_CACHE_KEY, JSON.stringify({
        username: currentUser.username, displayName: currentUser.displayName, role: currentUser.role,
        permissions: currentUser.permissions, _version: currentUser._version,
      }));
    } catch (e) { /* storage blocked — the rail waits for /auth/me */ }
  }
  function clearUserCache() {
    try { localStorage.removeItem(USER_CACHE_KEY); } catch (e) { /* storage blocked */ }
  }
  function renderNavFromCache() {
    try {
      var cached = JSON.parse(localStorage.getItem(USER_CACHE_KEY) || "null");
      if (!cached || !cached.username) return false;
      currentUser = cached;
      renderNav();
      return true;
    } catch (e) { return false; }
  }

  // ─── Sign-out ──────────────────────────────────────────────────────────────
  // A SAML session signs out at the IdP too (single logout) when the IdP
  // gave a logout URL; every other session just ends here. The landing is
  // /signed-out.html (no form), so a "skip login page" install does not sign
  // the operator straight back in.
  function logout(reason) {
    clearUserCache();
    var saml = currentUser && currentUser.authProvider === "saml";
    var landing = "/signed-out.html" + (reason ? "?reason=" + encodeURIComponent(reason) : "");
    fetch(saml ? "/api/v1/auth/saml/logout" : "/api/v1/auth/logout", { method: "POST", headers: csrfHeaders() })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (d) { location.href = (d && d.logoutUrl) || landing; });
  }

  // Client half of the idle timeout (Users → Authentication → Settings →
  // Session). The server enforces it on the next request; this signs the
  // page out on time even when it is sitting idle and making no requests.
  var idleTimer = null;
  function armIdleTimer() {
    var minutes = currentUser && currentUser.autoLogoutMinutes;
    if (!minutes || minutes <= 0) return;
    function reset() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(function () { logout("inactivity"); }, minutes * 60000);
    }
    ["pointerdown", "keydown", "wheel", "touchstart"].forEach(function (ev) {
      document.addEventListener(ev, reset, { passive: true, capture: true });
    });
    reset();
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────────
  function init(opts) {
    opts = opts || {};
    return fetch("/api/v1/auth/me", { credentials: "same-origin" })
      .then(function (r) { if (!r.ok) throw new Error("unauth"); return r.json(); })
      .then(function (user) {
        // Keep the cached version stamp until the fresh one lands, so the rail
        // does not blink it out.
        if (currentUser && currentUser._version && !user._version) user._version = currentUser._version;
        currentUser = user;
        saveUserCache();
        // The account's display zone (display-time.js caches it for the next
        // boot), then this browser's own zone, so the server can resolve "auto"
        // where there is no browser to ask. Best-effort; never blocks boot.
        if (typeof setDisplayTimeZone === "function") setDisplayTimeZone(user.timezone);
        reportDetectedTimezone();
        // Business rule 21: paint the account's theme if this browser was
        // showing something else (changed in another browser, or a server
        // default set since). renderNav below draws the matching banner.
        if ("theme" in user) adoptAccountTheme(user.theme);
        renderNav();
        renderUserBadge();
        if (!idleTimer) armIdleTimer();
        // Best-effort version stamp for the sidebar. Its route is gated on
        // serverSettingsSystem:read, so ask only when that answers — a role
        // without it (Restricted, rule 19, or a narrow custom role) would
        // otherwise log a 403 on every page load.
        if (can("serverSettingsSystem", "read")) fetch("/api/v1/server-settings/identification", { credentials: "same-origin" })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) { if (d && d.version) { currentUser._version = d.version; saveUserCache(); var v = document.getElementById("sidebar-version"); if (v) v.textContent = "v" + d.version; } })
          .catch(function () {});
        // Saved branding (name / subtitle / logo) — repaints only if it changed.
        fetch("/api/v1/server-settings/branding", { credentials: "same-origin" })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (b) { if (b && JSON.stringify(b) !== JSON.stringify(branding)) setBranding(b); })
          .catch(function () {});
        if (typeof opts.onUser === "function") opts.onUser(user);
        return user;
      })
      .catch(function () {
        clearUserCache();
        if (location.pathname !== "/login.html") location.href = "/login.html";
      });
  }

  window.Charon = {
    init: init,
    toast: toast,
    escapeHtml: escapeHtml,
    csrfHeaders: csrfHeaders,
    can: function (k, l) { return can(k, l); },
    user: function () { return currentUser; },
    isRestrictedRole: isRestrictedRole,
    logout: logout,
    setBranding: setBranding,
    isLightTheme: isLightTheme,
    advanceTheme: advanceTheme,
    openThemesDialog: openThemesDialog,
  };
  // Polaris's global names, for code ported from it.
  window.isLightTheme = isLightTheme;
  window.advanceTheme = advanceTheme;
  window.openThemesDialog = openThemesDialog;

  // ─── Build the rail before first paint ──────────────────────────────────────
  // app.js loads at the end of <body>, so #sidebar is already in the DOM. Each
  // app page holds its first paint until the parser reaches #polaris-nav-ready,
  // the marker right after this script (<link rel="expect" blocking="render">
  // in its <head>), so the page-change snapshot always has a finished rail.
  if (document.getElementById("sidebar")) renderNavFromCache();
  applyFavicon();
})();
