/* public/js/alert-members-modal.js — PolarisAlertMembers: the components one
 * GROUPED alert is made of (rule 22(e) (polaris 75)), in a modal.
 *
 * A grouped alert names many problems on one device — eight PoE ports, two
 * SD-WAN members, a temperature and a fan from two automations of one Alert
 * Group — and every list surface shows it as ONE row whose message carries a
 * capped summary. This dialog is the way back to the parts: each contribution,
 * which automation raised it, its own severity and reading, when it joined,
 * and — for the ones that have recovered — when they left.
 *
 * Charon: opened from a grouped alert's card in the Events page's Alerts
 * slide-in (events.js). Ported from polaris (business rule 22), where the
 * Active Alerts widget and the asset slide-over's Alerts tab opened it.
 *
 * What it reads, and what it must not:
 *   • `members` is the alert's RENDER SNAPSHOT, not the live truth (the engine
 *     counts NotificationRuleState rows to decide whether the alert is over).
 *     That is exactly what a reader wants here — what this alert covered and
 *     who has left it — and it is why a recovered member is shown, not hidden:
 *     the snapshot keeps departures on purpose.
 *   • A caller that already HOLDS the row (the Alerts panel's feed carries
 *     every scalar column) passes it, and nothing is fetched. A caller holding
 *     only an id passes the id, and the dialog reads GET /alerts/:id, gated
 *     alerts:read.
 */

(function () {
  "use strict";

  function esc(s) {
    return typeof window.escapeHtml === "function"
      ? window.escapeHtml(s)
      : String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
      });
  }

  var SEV_RANK = { notice: 0, informational: 1, warning: 2, serious: 3, critical: 4 };
  function rank(sev) {
    if (typeof window._alertSevRank === "function") return window._alertSevRank(sev);
    return SEV_RANK[sev] == null ? -1 : SEV_RANK[sev];
  }

  function when(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString(undefined, Object.assign({ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
      typeof timeZoneOpts === "function" ? timeZoneOpts() : {}));
  }

  function natural(a, b) {
    return String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });
  }

  /**
   * Still-affected first, worst severity first, then by name — the order the
   * alert's own message names them in. Recovered ones after, most recent
   * departure first: the one that just came back is the one being asked about.
   */
  function ordered(members) {
    var active = members.filter(function (m) { return !m.leftAt; });
    var left = members.filter(function (m) { return !!m.leftAt; });
    active.sort(function (a, b) { return (rank(b.severity) - rank(a.severity)) || natural(a.label || a.key, b.label || b.key); });
    left.sort(function (a, b) { return new Date(b.leftAt).getTime() - new Date(a.leftAt).getTime(); });
    return { active: active, left: left };
  }

  /** Several automations only under an Alert Group; one automation folding
   *  its own components needs no Automation column — every row would repeat
   *  the alert's own name. */
  function manyRules(members) {
    var seen = {};
    members.forEach(function (m) { if (m.ruleId) seen[m.ruleId] = true; });
    return Object.keys(seen).length > 1;
  }

  // Cell padding of its own: the global `thead th` / `td` rule pads 1rem a
  // side, which in a dialog this size left the name columns a letter wide.
  // No fixed widths either — the short columns hold to one line (nowrap) and
  // the names take the rest, wrapping between words.
  var TD = "padding:6px 8px;vertical-align:top";
  var TH = TD + ";white-space:nowrap";
  var MONO = ";font-family:var(--font-mono);font-size:0.82rem";

  function rowHTML(m, showRule) {
    var recovered = !!m.leftAt;
    var sev = m.severity || "info";
    var status = recovered
      ? '<span class="badge badge-active">Recovered</span>'
      : '<span class="badge badge-level-' + esc(sev) + '">' + esc(sev.toUpperCase()) + "</span>";
    // The KEY rides the title: the label is what a human reads ("port12 (AP-1)"),
    // the key is what a dimension filter or another surface calls it.
    var name = m.label || m.key || "Whole device";
    var nameTitle = m.key && m.key !== name ? ' title="' + esc(m.key) + '"' : "";
    // One time column: when it joined, and for a recovered one when it left.
    var whenCell = recovered
      ? esc(when(m.joinedAt)) + '<div style="color:var(--color-text-tertiary)">recovered ' + esc(when(m.leftAt)) + "</div>"
      : "since " + esc(when(m.joinedAt));
    return "<tr" + (recovered ? ' style="opacity:0.6"' : "") + ">" +
      '<td style="' + TD + ';white-space:nowrap">' + status + "</td>" +
      '<td style="' + TD + MONO + ';overflow-wrap:break-word"' + nameTitle + ">" + esc(name) + "</td>" +
      (showRule ? '<td style="' + TD + ';overflow-wrap:break-word">' + esc(m.ruleName || "") + "</td>" : "") +
      '<td style="' + TD + MONO + ';white-space:nowrap;text-align:right">' + esc(m.value == null ? "—" : m.value) + "</td>" +
      '<td style="' + TD + MONO + ';white-space:nowrap">' + whenCell + "</td>" +
      "</tr>";
  }

  function bodyHTML(alert) {
    var members = Array.isArray(alert.members) ? alert.members : [];
    var o = ordered(members);
    var showRule = manyRules(members);
    var owner = alert.groupName
      ? "Alert group: " + alert.groupName
      : alert.ruleName ? "Grouped by device — " + alert.ruleName : "Grouped by device";
    var head = '<div style="margin-bottom:0.8rem">' +
      '<div style="color:var(--color-text-secondary);font-size:0.85rem">' + esc(owner) +
        (alert.assetHostname ? " · " + esc(alert.assetHostname) : "") + "</div>" +
      (alert.message ? '<div style="margin-top:0.3rem">' + esc(alert.message) + "</div>" : "") +
      '<div style="color:var(--color-text-tertiary);font-size:0.82rem;margin-top:0.3rem">' +
        o.active.length + " still affected" + (o.left.length ? " · " + o.left.length + " recovered" : "") + "</div>" +
      "</div>";
    if (!members.length) {
      return head + '<p class="empty-state">This alert carries no component list — it was raised before grouping recorded one.</p>';
    }
    var cols = '<th style="' + TH + '">Status</th><th style="' + TH + '">Component</th>' +
      (showRule ? '<th style="' + TH + '">Automation</th>' : "") +
      '<th style="' + TH + ';text-align:right">Value</th><th style="' + TH + '">When</th>';
    var rows = o.active.concat(o.left).map(function (m) { return rowHTML(m, showRule); }).join("");
    return head +
      '<div class="table-wrapper" style="max-height:60vh;overflow:auto">' +
        '<table class="data-table alert-members-table"><thead><tr>' + cols + "</tr></thead><tbody>" + rows + "</tbody></table>" +
      "</div>";
  }

  function footerHTML(opts) {
    return (opts.onOpenDevice ? '<button type="button" class="btn btn-secondary" id="alert-members-device">Open device</button>' : "") +
      '<button type="button" class="btn btn-primary" id="alert-members-close">Close</button>';
  }

  /**
   * The dialog shell. A polaris-port page carries openModal (settings-ui.js);
   * a Charon-layer page (Events) does not, so the dialog brings its own
   * overlay there — the same .modal-overlay / .modal markup, under its own id
   * so it never collides with a page's modal.
   */
  function showDialog(title, body, footer) {
    if (typeof window.openModal === "function" && typeof window.closeModal === "function") {
      // Wide: five columns of names and times do not fit the default dialog.
      window.openModal(title, body, footer, { wide: true });
      return window.closeModal;
    }
    var overlay = document.getElementById("alert-members-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "alert-members-overlay";
      overlay.className = "modal-overlay";
      document.body.appendChild(overlay);
      overlay.addEventListener("click", function (e) { if (e.target === overlay) overlay.classList.remove("open"); });
      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape" && overlay.classList.contains("open")) overlay.classList.remove("open");
      });
    }
    overlay.innerHTML =
      '<div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="alert-members-title" tabindex="-1">' +
        '<div class="modal-header"><h3 id="alert-members-title">' + esc(title) + "</h3>" +
          '<button class="btn-icon modal-close" aria-label="Close dialog">&times;</button></div>' +
        '<div class="modal-body">' + body + "</div>" +
        '<div class="modal-footer">' + footer + "</div>" +
      "</div>";
    var close = function () { overlay.classList.remove("open"); };
    overlay.querySelector(".modal-close").addEventListener("click", close);
    requestAnimationFrame(function () { overlay.classList.add("open"); });
    return close;
  }

  function render(alert, opts) {
    var close = showDialog("Alerts in this group", bodyHTML(alert), footerHTML(opts));
    var closeBtn = document.getElementById("alert-members-close");
    if (closeBtn) closeBtn.addEventListener("click", function () { close(); });
    var dev = document.getElementById("alert-members-device");
    if (dev) dev.addEventListener("click", function () { close(); opts.onOpenDevice(); });
  }

  /**
   * open(alertOrId, opts) — `alertOrId` is a row already holding `members`, or
   * an alert id to read. opts.onOpenDevice adds an "Open device" button.
   */
  function open(alertOrId, opts) {
    opts = opts || {};
    if (alertOrId && typeof alertOrId === "object" && Array.isArray(alertOrId.members)) {
      render(alertOrId, opts);
      return Promise.resolve();
    }
    var id = typeof alertOrId === "object" && alertOrId ? alertOrId.id : alertOrId;
    return window.api.alerts.get(id).then(function (alert) {
      render(alert || {}, opts);
    }).catch(function (err) {
      var msg = (err && err.message) || "Couldn't load this alert's components";
      if (typeof window.showToast === "function") window.showToast(msg, "error");
      else if (window.Charon && window.Charon.toast) window.Charon.toast(msg, "error");
    });
  }

  window.PolarisAlertMembers = { open: open };
})();
