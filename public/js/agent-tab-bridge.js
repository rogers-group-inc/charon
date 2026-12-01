/**
 * public/js/agent-tab-bridge.js — the port-layer surface the agent cards need,
 * on a Charon-layer page.
 *
 * agent-build.js, agent-cards.js, agent-ssh-onboarding.js and
 * pinned-tls-certs.js were ported against polaris's client layer (Charon's
 * copy: settings-api.js + settings-ui.js). They render on Integrations →
 * Agents, which loads Charon's api.js instead, and the two layers never load
 * on one page (charon-ui-canon). This file supplies exactly the globals those
 * modules call — nothing more:
 *
 *   api.serverSettings.*   the agent / pin routes, over window.api (CSRF-threaded,
 *                          401 → login, err.status set — same contract)
 *   api.agentDeployments.* per-host actions of the Installed agents slide-in
 *   permAtLeast(key, lvl)  → Charon.can
 *   showToast(msg, kind)   → Charon.toast
 *   showConfirm(message)   Promise<boolean>; settings-ui.js's dialog markup
 *   escapeHtml(s)          → Charon.escapeHtml
 *   formatBytes(n)         settings-api.js's formatter
 *   revealOverlay / wireSlideoverEscape / raiseSlideover / buildSlideover
 *                          slide-over helpers (settings-ui.js; buildSlideover
 *                          is polaris app-panels.js's, verbatim)
 *
 * formatDateTime and timeAgo come from display-time.js (loaded in <head>).
 * Load order: after api.js + app.js, before the modules.
 */
(function () {
  "use strict";

  var a = window.api;
  function q(s) { return encodeURIComponent(s); }

  a.serverSettings = {
    agentInstalledSummary:     function () { return a.get("/server-settings/agents/installed-summary"); },
    agentInstalledList:        function () { return a.get("/server-settings/agents/installed"); },
    // agent-build.js
    agentBuildInventory:       function () { return a.get("/server-settings/agents/build/inventory"); },
    agentBuildCurrent:         function () { return a.get("/server-settings/agents/build/current"); },
    agentBuildStatus:          function (id) { return a.get("/server-settings/agents/build/" + q(id)); },
    agentBuildStart:           function () { return a.post("/server-settings/agents/build"); },
    agentBuildCancel:          function (id) { return a.del("/server-settings/agents/build/" + q(id)); },
    agentPrune:                function () { return a.post("/server-settings/agents/prune"); },
    agentAutoBuildGet:         function () { return a.get("/server-settings/agents/auto-build"); },
    agentAutoBuildSet:         function (enabled) { return a.put("/server-settings/agents/auto-build", { enabled: enabled }); },
    agentSigningGet:           function () { return a.get("/server-settings/agents/signing"); },
    agentSigningSet:           function (cfg) { return a.put("/server-settings/agents/signing", cfg); },
    agentSigningTest:          function () { return a.post("/server-settings/agents/signing/test"); },
    // Multipart: the file and the password that opens it go up together, so the
    // server can validate the keystore before it replaces the installed one.
    agentSigningUploadKeystore: function (file, password) {
      var form = new FormData();
      form.append("file", file);
      form.append("password", password || "");
      return a.post("/server-settings/agents/signing/keystore", form);
    },
    agentSigningDeleteKeystore: function () { return a.del("/server-settings/agents/signing/keystore"); },
    agentAutoUpgradeSettingGet: function () { return a.get("/server-settings/agents/auto-upgrade-setting"); },
    agentAutoUpgradeSettingSet: function (enabled) { return a.put("/server-settings/agents/auto-upgrade-setting", { enabled: enabled }); },
    // Cert pin rotation pane (routes in settings/webServer.ts; rules 4 / 4a).
    agentCertPinsSummary:      function () { return a.get("/server-settings/agents/cert-pins/summary"); },
    agentCertPinBulkAdd:       function (pin) { return a.post("/server-settings/agents/cert-pins/bulk-add", { pin: pin }); },
    agentCertPinBulkRemove:    function (pin) { return a.post("/server-settings/agents/cert-pins/bulk-remove", { pin: pin }); },
    getHttps:                  function () { return a.get("/server-settings/https"); },
    agentUpgradeAll:           function () { return a.post("/server-settings/agents/upgrade-all"); },
    agentServerUrlGet:         function () { return a.get("/server-settings/agents/server-url"); },
    agentServerUrlSet:         function (url) { return a.put("/server-settings/agents/server-url", { url: url }); },
    agentWindowsSshGet:        function () { return a.get("/server-settings/agents/windows-ssh"); },
    agentWindowsSshSave:       function (cfg) { return a.put("/server-settings/agents/windows-ssh", cfg); },
    agentWindowsSshGenerate:   function () { return a.post("/server-settings/agents/windows-ssh/generate"); },
    agentWindowsSshScript:     function (kind, platform) {
      return a.get("/server-settings/agents/windows-ssh/script?kind=" + q(kind || "remediation") +
        "&platform=" + q(platform || "windows"));
    },
    scriptPublishTargets:      function () { return a.get("/server-settings/agents/script-publish/targets"); },
    scriptPublishIntune:       function (integrationId) {
      return a.post("/server-settings/agents/script-publish/intune", { integrationId: integrationId });
    },
    arcMachines:               function (integrationId) {
      return a.get("/server-settings/agents/script-publish/arc/machines?integrationId=" + q(integrationId));
    },
    arcRun:                    function (integrationId, armIds) {
      return a.post("/server-settings/agents/script-publish/arc", { integrationId: integrationId, armIds: armIds });
    },
    arcRunResult:              function (integrationId, armId) {
      return a.get("/server-settings/agents/script-publish/arc/result?integrationId=" + q(integrationId) +
        "&armId=" + q(armId));
    },
    sshHostKeysList:           function () { return a.get("/server-settings/agents/ssh-host-keys"); },
    sshHostKeyDelete:          function (id) { return a.del("/server-settings/agents/ssh-host-keys/" + q(id)); },
    tlsCertPinsList:           function () { return a.get("/server-settings/agents/tls-cert-pins"); },
    tlsCertPinDelete:          function (id) { return a.del("/server-settings/agents/tls-cert-pins/" + q(id)); },
    // Rule 113(f): trust exactly the changed certificate the operator compared.
    tlsCertPinTrust:           function (id, fingerprint) {
      return a.post("/server-settings/agents/tls-cert-pins/" + q(id) + "/trust", { fingerprint: fingerprint });
    },
  };

  // Per-host actions of the Installed agents slide-in (routes/agentDeploy.ts,
  // each endpoints:fullwrite).
  a.agentDeployments = {
    upgrade:   function (id) { return a.post("/agent-deployments/" + q(id) + "/upgrade"); },
    retry:     function (id) { return a.post("/agent-deployments/" + q(id) + "/retry"); },
    uninstall: function (id) { return a.post("/agent-deployments/" + q(id) + "/uninstall"); },
    remove:    function (id) { return a.del("/agent-deployments/" + q(id)); },
  };

  window.permAtLeast = function (key, level) { return window.Charon.can(key, level); };
  window.showToast = function (msg, kind) { window.Charon.toast(msg, kind || "success"); };
  window.escapeHtml = function (s) { return window.Charon.escapeHtml(s == null ? "" : String(s)); };

  // settings-ui.js showConfirm, minus its focus trap: a standalone overlay that
  // stacks above any open modal; Enter confirms (never on auto-repeat, never
  // when Cancel has focus), Escape cancels.
  window.showConfirm = function (message) {
    return new Promise(function (resolve) {
      var overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.style.zIndex = "1300";
      overlay.innerHTML =
        '<div class="modal" role="dialog" aria-modal="true" aria-label="Confirm" tabindex="-1">' +
          '<div class="modal-header"><h3>Confirm</h3></div>' +
          '<div class="modal-body"><p style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap"></p></div>' +
          '<div class="modal-footer">' +
            '<button class="btn btn-secondary" data-confirm="cancel">Cancel</button>' +
            '<button class="btn btn-danger" data-confirm="ok">Confirm</button>' +
          '</div>' +
        '</div>';
      overlay.querySelector(".modal-body p").textContent = message;
      document.body.appendChild(overlay);
      var dialog = overlay.querySelector(".modal");
      var cancelBtn = overlay.querySelector('[data-confirm="cancel"]');
      var okBtn = overlay.querySelector('[data-confirm="ok"]');
      var prevFocus = document.activeElement;
      var settled = false;
      function done(val) {
        if (settled) return;
        settled = true;
        overlay.classList.remove("open");
        setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
        if (prevFocus && typeof prevFocus.focus === "function") {
          try { prevFocus.focus(); } catch (_) { /* element gone */ }
        }
        resolve(val);
      }
      cancelBtn.onclick = function () { done(false); };
      okBtn.onclick = function () { done(true); };
      dialog.addEventListener("keydown", function (e) {
        if (e.key === "Escape") { e.preventDefault(); done(false); return; }
        if (e.key !== "Enter") return;
        if (e.repeat) { e.preventDefault(); return; }
        if (e.target === cancelBtn) return;
        e.preventDefault();
        done(true);
      });
      // rAF alone never fires in a hidden tab.
      var shown = false;
      var reveal = function () {
        if (shown) return;
        shown = true;
        overlay.classList.add("open");
        try { okBtn.focus(); } catch (_) { /* ignore */ }
      };
      requestAnimationFrame(reveal);
      setTimeout(reveal, 50);
    });
  };

  // settings-api.js formatBytes: base-1024, decimal-KB labels, one decimal.
  window.formatBytes = function (n) {
    if (n == null || isNaN(n)) return "";
    if (n < 1024) return n + " B";
    var units = ["KB", "MB", "GB", "TB", "PB"];
    var v = n;
    for (var i = 0; i < units.length; i++) {
      v = v / 1024;
      if (v < 1024 || i === units.length - 1) return v.toFixed(1) + " " + units[i];
    }
  };

  // settings-ui.js revealOverlay: add `.open` on the next frame, with a timeout
  // floor because requestAnimationFrame does not fire in a hidden tab.
  window.revealOverlay = function (el, after) {
    if (!el) return;
    var opened = false;
    var reveal = function () {
      if (opened) return;
      opened = true;
      el.classList.add("open");
      if (typeof after === "function") after();
    };
    requestAnimationFrame(reveal);
    setTimeout(reveal, 50);
  };

  // Escape closes the topmost open slide-over only.
  window.wireSlideoverEscape = function (overlayEl, close) {
    if (!overlayEl || typeof close !== "function") return;
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      var open = document.querySelectorAll(".slideover-overlay.open");
      if (!open.length || open[open.length - 1] !== overlayEl) return;
      e.stopImmediatePropagation();
      close();
    });
  };

  // Paint a closed slide-over above any opened before it (settings-ui.js).
  window.raiseSlideover = function (overlayEl) {
    if (!overlayEl || overlayEl.parentNode !== document.body) return;
    if (!overlayEl.classList.contains("slideover-overlay") || overlayEl.classList.contains("open")) return;
    var later = overlayEl.nextElementSibling;
    while (later) {
      if (later.classList && later.classList.contains("slideover-overlay")) { document.body.appendChild(overlayEl); return; }
      later = later.nextElementSibling;
    }
  };

  // polaris app-panels.js buildSlideover, verbatim: the one slide-over skeleton
  // (overlay, header with title + close, meta row, body, optional footer) with
  // backdrop / close-button / Escape wiring. opts: id (required), prefix,
  // overlayClass, panelStyle, dialog, title (caller escapes), titleLead,
  // closeTitle, closeLabel, meta, headerActions, headerHTML, bodyHTML,
  // bodyStyle, footer, close, onClose, resizeKey (ignored here — this page has
  // no initSlideoverResize). Ids default to <prefix>-overlay / -title / -close
  // / -meta / -body / -footer; pass xxxId to override one, null to omit it.
  // Returns { overlay, panel, body, footer, open(after), close() }.
  window.buildSlideover = function (opts) {
    opts = opts || {};
    var prefix = opts.prefix || opts.id;
    var idOf = function (key, suffix) {
      var v = opts[key];
      if (v === null) return null;
      return v !== undefined ? v : prefix + "-" + suffix;
    };
    var attr = function (name, value) {
      return value == null ? "" : " " + name + '="' + String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"';
    };
    var titleId = idOf("titleId", "title");
    var bodyId = idOf("bodyId", "body");
    var footerId = idOf("footerId", "footer");
    var closeId = idOf("closeId", "close");

    var overlay = document.createElement("div");
    overlay.id = idOf("overlayId", "overlay");
    overlay.className = "slideover-overlay" + (opts.overlayClass ? " " + opts.overlayClass : "");
    var h3 = "<h3" + attr("id", titleId) + ">" + (opts.title || "") + "</h3>";
    overlay.innerHTML =
      '<div class="slideover"' + attr("id", opts.id) +
        (opts.dialog ? ' role="dialog"' + attr("aria-labelledby", titleId) + ' tabindex="-1"' : "") +
        attr("style", opts.panelStyle) + ">" +
        '<div class="slideover-resize-handle"></div>' +
        '<div class="slideover-header">' +
          '<div class="slideover-header-top">' +
            (opts.titleLead ? '<div class="slideover-header-lead">' + h3 + "</div>" : h3) +
            (opts.headerActions ? '<div class="slideover-header-actions">' + opts.headerActions + "</div>" : "") +
            '<button class="btn-icon"' + attr("id", closeId) +
              attr("title", opts.closeTitle === undefined ? "Close" : opts.closeTitle) +
              attr("aria-label", opts.closeLabel) + ">&times;</button>" +
          "</div>" +
          (opts.meta === false ? "" : '<div class="slideover-meta"' + attr("id", idOf("metaId", "meta")) + "></div>") +
          (opts.headerHTML || "") +
        "</div>" +
        '<div class="slideover-body"' + attr("id", bodyId) + attr("style", opts.bodyStyle) + ">" + (opts.bodyHTML || "") + "</div>" +
        (opts.footer
          ? '<div class="slideover-footer"' + attr("id", footerId) + ">" + (typeof opts.footer === "string" ? opts.footer : "") + "</div>"
          : "") +
      "</div>";
    document.body.appendChild(overlay);

    var panel = overlay.firstChild;
    var close = typeof opts.close === "function" ? opts.close : function () {
      overlay.classList.remove("open");
      if (typeof opts.onClose === "function") opts.onClose();
    };
    overlay.addEventListener("click", function (e) { if (e.target === overlay) close(); });
    var closeBtn = panel.querySelector(".slideover-header-top > .btn-icon");
    if (closeBtn) closeBtn.addEventListener("click", function () { close(); });
    window.wireSlideoverEscape(overlay, close);
    if (opts.resizeKey && typeof window.initSlideoverResize === "function") window.initSlideoverResize(panel, opts.resizeKey);

    return {
      overlay: overlay,
      panel: panel,
      body: panel.querySelector(".slideover-body"),
      footer: panel.querySelector(".slideover-footer"),
      open: function (after) {
        window.raiseSlideover(overlay);
        window.revealOverlay(overlay, after);
      },
      close: close,
    };
  };
})();
