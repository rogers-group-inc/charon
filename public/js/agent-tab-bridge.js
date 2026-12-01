/**
 * public/js/agent-tab-bridge.js — the port-layer surface the agent cards need,
 * on a Charon-layer page.
 *
 * agent-cards.js, agent-ssh-onboarding.js and pinned-tls-certs.js were ported
 * against the Server Settings page's client layer (settings-api.js +
 * settings-ui.js). They render on Integrations → Agents, which loads Charon's
 * api.js instead, and the two layers never load on one page (charon-ui-canon).
 * This file supplies exactly the globals those three call — nothing more:
 *
 *   api.serverSettings.*   the agent / pin routes, over window.api (CSRF-threaded,
 *                          401 → login, err.status set — same contract)
 *   permAtLeast(key, lvl)  → Charon.can
 *   showToast(msg, kind)   → Charon.toast
 *   showConfirm(message)   Promise<boolean>; settings-ui.js's dialog markup
 *   escapeHtml(s)          → Charon.escapeHtml
 *   wireSlideoverEscape / raiseSlideover   (pinned-tls-certs.js slide-over)
 *
 * formatDateTime comes from display-time.js (loaded in <head>).
 * Load order: after api.js + app.js, before the three modules.
 */
(function () {
  "use strict";

  var a = window.api;
  function q(s) { return encodeURIComponent(s); }

  a.serverSettings = {
    agentInstallers:           function () { return a.get("/server-settings/maintenance/agents"); },
    agentInstallerDownloadUrl: function (file) { return a.base + "/server-settings/maintenance/agents/download/" + q(file); },
    agentInstalledSummary:     function () { return a.get("/server-settings/agents/installed-summary"); },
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
})();
