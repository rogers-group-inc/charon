/**
 * public/js/maintenance-bridge.js — the port-layer surface the Maintenance
 * modal needs, on the Endpoints page (a Charon-layer page).
 *
 * assets-maintenance.js was ported from polaris against polaris's client
 * layer (Charon's copy: settings-api.js + settings-ui.js), which never loads on
 * the same page as Charon's api.js (charon-ui-canon). Like agent-tab-bridge.js,
 * this file supplies exactly the globals that module calls — nothing more:
 *
 *   api.maintenanceSchedules.*  the routes in routes/maintenanceSchedules.ts,
 *                               over window.api (CSRF-threaded, 401 → login)
 *   openModal / closeModal      settings-ui.js's shared #modal-overlay, minus
 *                               its drag / panel-lock extras
 *   tabbedBodyHTML / wireModalTabs   automations-ui.js's, verbatim
 *   collectTagCriteria          settings-api.js's DOM → criteria walker
 *   showToast / showConfirm / escapeHtml / permAtLeast   → window.Charon
 *   loadAssets                  repaints the Endpoints table (endpoints.js
 *                               listens for "charon:endpoints-changed")
 *
 * Business rule 22(k). Load order: after api.js + app.js, before
 * recurrence-editor.js and assets-maintenance.js.
 */
(function () {
  "use strict";

  var a = window.api;
  function q(s) { return encodeURIComponent(s); }

  a.maintenanceSchedules = {
    list:      function () { return a.get("/maintenance-schedules"); },
    create:    function (body) { return a.post("/maintenance-schedules", body); },
    update:    function (id, body) { return a.put("/maintenance-schedules/" + q(id), body); },
    delete:    function (id) { return a.del("/maintenance-schedules/" + q(id)); },
    preview:   function (body) { return a.post("/maintenance-schedules/preview", body); },
    occurrences: function (from, to) {
      return a.get("/maintenance-schedules/occurrences?from=" + q(from) + "&to=" + q(to));
    },
    // The server's wall clock + zone — every window is picked in SERVER time.
    serverTime: function () { return a.get("/maintenance-schedules/server-time"); },
    // One endpoint's open windows, and "End maintenance" on it.
    endpointInfo:    function (id) { return a.get("/maintenance-schedules/endpoints/" + q(id)); },
    releaseEndpoint: function (id) { return a.post("/maintenance-schedules/endpoints/" + q(id) + "/release"); },
  };

  if (!window.permAtLeast) window.permAtLeast = function (key, level) { return window.Charon.can(key, level); };
  if (!window.showToast) window.showToast = function (msg, kind) { window.Charon.toast(msg, kind || "success"); };
  if (!window.escapeHtml) window.escapeHtml = function (s) { return window.Charon.escapeHtml(s == null ? "" : String(s)); };

  // Repaint the page behind the modal after a schedule write.
  window.loadAssets = function () { document.dispatchEvent(new CustomEvent("charon:endpoints-changed")); };

  // settings-ui.js showConfirm (agent-tab-bridge.js's copy): a standalone
  // overlay above any open modal; Enter confirms, Escape cancels.
  if (!window.showConfirm) window.showConfirm = function (message) {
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
      var settled = false;
      function done(val) {
        if (settled) return;
        settled = true;
        overlay.classList.remove("open");
        setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
        resolve(val);
      }
      cancelBtn.onclick = function () { done(false); };
      okBtn.onclick = function () { done(true); };
      dialog.addEventListener("keydown", function (e) {
        if (e.key === "Escape") { e.preventDefault(); done(false); return; }
        if (e.key !== "Enter" || e.repeat || e.target === cancelBtn) return;
        e.preventDefault();
        done(true);
      });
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

  // settings-ui.js openModal / closeModal: one shared #modal-overlay whose
  // title, body and footer are replaced per call.
  var escTeardown = null;
  window.openModal = function (title, bodyHTML, footerHTML, options) {
    var overlay = document.getElementById("modal-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "modal-overlay";
      overlay.className = "modal-overlay";
      overlay.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1"><div class="modal-header"><h3 id="modal-title"></h3><button class="btn-icon modal-close" aria-label="Close dialog">&times;</button></div><div class="modal-body"></div><div class="modal-footer"></div></div>';
      document.body.appendChild(overlay);
      overlay.addEventListener("click", function (e) { if (e.target === overlay) window.closeModal(); });
      overlay.querySelector(".modal-close").addEventListener("click", window.closeModal);
    }
    var modal = overlay.querySelector(".modal");
    modal.classList.remove("modal-wide", "modal-large", "modal-xl");
    if (options && options.wide) modal.classList.add("modal-wide");
    if (options && options.large) modal.classList.add("modal-large");
    if (options && options.xl) modal.classList.add("modal-xl");
    overlay.querySelector(".modal-header h3").textContent = title;
    overlay.querySelector(".modal-body").innerHTML = bodyHTML;
    overlay.querySelector(".modal-footer").innerHTML = footerHTML || "";
    if (escTeardown) escTeardown();
    var onKey = function (e) { if (e.key === "Escape") window.closeModal(); };
    document.addEventListener("keydown", onKey);
    escTeardown = function () { document.removeEventListener("keydown", onKey); };
    var opened = false;
    var reveal = function () {
      if (opened) return;
      opened = true;
      overlay.classList.add("open");
    };
    requestAnimationFrame(reveal);
    setTimeout(reveal, 50);
  };
  window.closeModal = function () {
    var overlay = document.getElementById("modal-overlay");
    if (overlay) overlay.classList.remove("open");
    if (escTeardown) { escTeardown(); escTeardown = null; }
  };

  // automations-ui.js, verbatim.
  window.tabbedBodyHTML = function (prefix, tabs) {
    var esc = window.escapeHtml;
    return '<div class="page-tabs" id="' + prefix + '-tabs" style="margin-bottom:1rem">' +
        tabs.map(function (t, i) {
          return '<button type="button" class="page-tab' + (i === 0 ? " active" : "") +
            '" data-tab="' + esc(t.key) + '">' + esc(t.label) + "</button>";
        }).join("") +
      "</div>" +
      tabs.map(function (t, i) {
        return '<div class="page-tab-panel' + (i === 0 ? " active" : "") +
          '" id="' + prefix + "-tab-" + esc(t.key) + '">' + t.html + "</div>";
      }).join("");
  };
  window.wireModalTabs = function (prefix) {
    var tabs = document.querySelectorAll("#" + prefix + "-tabs .page-tab");
    Array.prototype.forEach.call(tabs, function (btn) {
      btn.addEventListener("click", function () {
        Array.prototype.forEach.call(tabs, function (b) { b.classList.remove("active"); });
        Array.prototype.forEach.call(
          document.querySelectorAll('[id^="' + prefix + '-tab-"]'),
          function (p) { p.classList.remove("active"); },
        );
        btn.classList.add("active");
        var panel = document.getElementById(prefix + "-tab-" + btn.getAttribute("data-tab"));
        if (panel) panel.classList.add("active");
      });
    });
  };

  // settings-api.js collectTagCriteria (the integration arm dropped — the
  // endpoint vocabulary has no integration field).
  window.collectTagCriteria = function (cfg) {
    var rules = [];
    document.querySelectorAll(cfg.rowSelector).forEach(function (row) {
      var field = row.querySelector(cfg.fieldSel).value;
      var input = row.querySelector(cfg.inputSel);
      var parts = (input && input.value ? input.value : "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
      if (!parts.length) return;
      if (field === "subnet") {
        rules.push({
          field: "subnet", op: "inCidr",
          cidrs: parts.map(function (p) {
            if (p.indexOf("/") !== -1) return p;
            return p.indexOf(":") !== -1 ? p + "/128" : p + "/32";
          }),
        });
      } else {
        var opSel = row.querySelector(cfg.opSel);
        rules.push({ field: field, op: opSel ? opSel.value : "exact", values: parts });
      }
    });
    return rules.length ? { version: 1, match: "all", rules: rules } : null;
  };
})();
