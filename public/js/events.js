/**
 * public/js/events.js — Audit log page.
 *
 * Uses the shared TableSF pattern (see the charon-ui-canon skill): per-column inline
 * filtering + sorting via TableSF, and resizable / show-hide "adjustable"
 * columns via setupColumnLayout. Column prefs (widths + hidden) persist in
 * localStorage so a user's layout survives reloads.
 */
(function () {
  "use strict";
  var LEVEL_BADGE = { info: "badge-monitor", warning: "badge-maintenance", error: "badge-conflict" };
  var PREFS_KEY = "charon-events-cols";
  var COL_COUNT = 6;

  var raw = [];      // last-fetched events
  var sf = null;     // TableSF instance
  var layout = null; // setupColumnLayout handle

  document.addEventListener("DOMContentLoaded", function () {
    window.Charon.init().then(function () {
      // TableSF drives sort + inline per-column filters; onChange re-renders
      // from the cached rows (no re-fetch needed).
      sf = new TableSF("eventsBody", render);

      // Adjustable columns: resizable widths + a show/hide chooser button.
      layout = setupColumnLayout(document.getElementById("events-table"), {
        chooserButton: document.getElementById("btn-columns"),
        onChange: savePrefs,
      });
      restorePrefs();

      document.getElementById("btn-refresh").addEventListener("click", load);
      load();
    });
  });

  function load() {
    window.api.get("/events?limit=500").then(function (data) {
      raw = data.events || [];
      render();
    }).catch(function (err) {
      document.getElementById("eventsBody").innerHTML =
        '<tr><td colspan="' + COL_COUNT + '" class="empty-state">' + window.Charon.escapeHtml(err.message) + "</td></tr>";
    });
  }

  // Re-render the tbody from the cached rows through TableSF (filter + sort).
  function render() {
    var rows = sf ? sf.apply(raw) : raw;
    var body = document.getElementById("eventsBody");
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="' + COL_COUNT + '" class="empty-state">No matching events.</td></tr>';
      return;
    }
    var esc = window.Charon.escapeHtml;
    body.innerHTML = rows.map(function (e) {
      // Column order MUST match the <thead> so hide/resize line up.
      return "<tr>" +
        "<td>" + formatDateTime(e.timestamp) + "</td>" +
        '<td><span class="badge ' + (LEVEL_BADGE[e.level] || "") + '">' + e.level + "</span></td>" +
        "<td>" + esc(e.action) + "</td>" +
        "<td>" + esc(e.resourceName || e.resourceType || "") + "</td>" +
        "<td>" + esc(e.actor || "") + "</td>" +
        "<td>" + esc(e.message) + "</td>" +
        "</tr>";
    }).join("");
    if (layout && layout.refresh) layout.refresh();
  }

  function savePrefs() {
    if (!layout) return;
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(layout.getPrefs())); } catch (_) {}
  }
  function restorePrefs() {
    if (!layout) return;
    try {
      var p = JSON.parse(localStorage.getItem(PREFS_KEY) || "null");
      if (p) layout.setPrefs(p);
    } catch (_) {}
  }
})();

/**
 * The Alerts panel (ported from polaris events.js / assets-alerts-events.js).
 *
 * One slide-over, three views:
 *   - Alerts        live (unacknowledged, uncleared) automation alerts —
 *                   Acknowledge (with a note; required when the rule says so),
 *                   Clear, and Components for a grouped alert;
 *   - Acknowledged  who acknowledged what, when, and the note they left;
 *   - Conflicts     computed, not stored: enforcement drift / error rows and
 *                   duplicate endpoints. No status selector — a conflict ends
 *                   when its cause is fixed. Each card links to where it is fixed.
 *
 * The header button's badge sums live alerts and conflicts: RED when a conflict
 * or a serious / critical alert is in it, YELLOW otherwise — the same reading
 * as the sidebar Events dot (app.js refreshConflictDot), which is refreshed
 * alongside so the two never disagree after an operator action.
 */
(function () {
  "use strict";
  var SEV_RANK = { critical: 5, serious: 4, warning: 3, notice: 2, informational: 1 };

  document.addEventListener("DOMContentLoaded", function () {
    window.Charon.init().then(wireAlertsPanel);
  });

  function wireAlertsPanel() {
    var C = window.Charon;
    var esc = C.escapeHtml;
    var api = window.api;
    var overlay = document.getElementById("alerts-overlay");
    var btn = document.getElementById("btn-alerts");
    if (!overlay || !btn) return;
    var body = document.getElementById("alerts-panel-body");
    var countEl = document.getElementById("alerts-panel-count");
    var badge = document.getElementById("alerts-badge");
    var filterSel = document.getElementById("alerts-panel-filter");
    var scopeSel = document.getElementById("alerts-conflict-scope");

    var readAlerts = C.can("alerts", "read");
    var readConflicts = C.can("events", "read");
    if (!readAlerts && !readConflicts) return;
    var mayAck = C.can("alerts", "write");
    var mayClear = C.can("alertClear", "write");

    // Views the account can't read are removed rather than hidden: a hidden
    // <option> stays keyboard-selectable in some browsers.
    if (!readAlerts) {
      ["alerts-filter-alerts", "alerts-filter-acknowledged"].forEach(function (id) {
        var o = document.getElementById(id); if (o) o.remove();
      });
    }
    if (!readConflicts) { var co = document.getElementById("alerts-filter-conflicts"); if (co) co.remove(); }
    btn.style.display = "";

    var counts = { alerts: 0, serious: 0, acknowledged: 0, conflicts: 0 };
    var lastAlerts = [];

    function labelViews() {
      Array.prototype.forEach.call(filterSel.options, function (opt) {
        var label = opt.getAttribute("data-label") || opt.textContent;
        opt.textContent = label + " (" + (counts[opt.value] || 0) + ")";
      });
    }

    function refreshBadge() {
      return Promise.all([
        readConflicts ? api.conflicts.count().catch(function () { return { count: 0 }; }) : Promise.resolve({ count: 0 }),
        readAlerts ? api.alerts.list({ acknowledged: "false", limit: 1 }).catch(function () { return { total: 0 }; }) : Promise.resolve({ total: 0 }),
        readAlerts ? api.alerts.list({ acknowledged: "false", severity: "serious,critical", limit: 1 }).catch(function () { return { total: 0 }; }) : Promise.resolve({ total: 0 }),
        readAlerts ? api.alerts.list({ acknowledged: "true", limit: 1 }).catch(function () { return { total: 0 }; }) : Promise.resolve({ total: 0 }),
      ]).then(function (r) {
        counts.conflicts = (r[0] && r[0].count) || 0;
        if (scopeSel && r[0] && (r[0].scope === "mine" || r[0].scope === "all")) scopeSel.value = r[0].scope;
        counts.alerts = (r[1] && r[1].total) || 0;
        counts.serious = (r[2] && r[2].total) || 0;
        counts.acknowledged = (r[3] && r[3].total) || 0;
        labelViews();
        var n = counts.conflicts + counts.alerts;
        if (n > 0) {
          var danger = counts.conflicts > 0 || counts.serious > 0;
          badge.textContent = n > 99 ? "99+" : String(n);
          badge.classList.toggle("alerts-badge--warning", !danger);
          badge.style.display = "block";
        } else {
          badge.style.display = "none";
        }
        if (typeof window.refreshConflictDot === "function") window.refreshConflictDot();
      }).catch(function () { /* the badge stays as it was */ });
    }
    refreshBadge();
    window.refreshEventsAlertsBadge = refreshBadge;

    // The view the panel opens on: the first one holding something, most
    // urgent first. With nothing anywhere it stays on the operator's last pick.
    function pickView() {
      if (readConflicts && counts.conflicts > 0) return "conflicts";
      if (readAlerts && counts.alerts > 0) return "alerts";
      return null;
    }

    function openPanel() {
      overlay.classList.add("open");
      body.innerHTML = '<div class="empty-state" style="padding:2rem">Loading…</div>';
      refreshBadge().then(function () {
        var view = pickView();
        if (view) filterSel.value = view;
        loadView();
      });
    }
    function closePanel() {
      overlay.classList.remove("open");
      refreshBadge();
    }
    btn.addEventListener("click", openPanel);
    document.getElementById("alerts-panel-close").addEventListener("click", closePanel);
    overlay.addEventListener("click", function (e) { if (e.target === overlay) closePanel(); });
    document.addEventListener("keydown", function (e) {
      // Escape closes it — unless a modal (the ack note, Components) is on top.
      if (e.key !== "Escape" || !overlay.classList.contains("open")) return;
      if (document.querySelector(".modal-overlay.open")) return;
      closePanel();
    });
    filterSel.addEventListener("change", loadView);
    scopeSel.addEventListener("change", function () {
      api.conflicts.setScope(scopeSel.value).catch(function (err) {
        C.toast((err && err.message) || "Couldn't save the conflict scope", "error");
      }).then(function () { return refreshBadge(); }).then(loadView);
    });

    function loadView() {
      var view = filterSel.value;
      scopeSel.style.display = view === "conflicts" ? "" : "none";
      if (view === "conflicts") return loadConflicts();
      return loadAlerts(view === "acknowledged");
    }

    // ── Alerts / Acknowledged ────────────────────────────────────────────────
    function loadAlerts(acknowledged) {
      return api.alerts.list({ acknowledged: acknowledged ? "true" : "false", limit: 200 }).then(function (r) {
        if (filterSel.value !== (acknowledged ? "acknowledged" : "alerts")) return;   // a newer pick won
        var rows = (r && r.notifications) || [];
        if (!acknowledged) {
          rows = rows.slice().sort(function (a, b) {
            var d = (SEV_RANK[b.severity] || 0) - (SEV_RANK[a.severity] || 0);
            return d || String(b.triggeredAt || "").localeCompare(String(a.triggeredAt || ""));
          });
        }
        lastAlerts = rows;
        var total = (r && r.total) || rows.length;
        countEl.textContent = total + (acknowledged ? " acknowledged" : " live") + (total === 1 ? " alert" : " alerts") +
          (total > rows.length ? " (showing " + rows.length + ")" : "");
        body.innerHTML = rows.length
          ? rows.map(function (a) { return alertCard(a, acknowledged); }).join("")
          : '<div class="empty-state" style="padding:2rem">' + (acknowledged ? "No acknowledged alerts" : "No live alerts") + "</div>";
      }).catch(function (err) {
        body.innerHTML = '<div class="empty-state" style="padding:2rem">' + esc((err && err.message) || "Failed to load alerts") + "</div>";
      });
    }

    function when(v) {
      return v ? (typeof window.formatDateTime === "function" ? window.formatDateTime(v) : esc(String(v))) : "";
    }

    function alertCard(a, acknowledged) {
      var sev = a.severity || "informational";
      var ruleName = (a.rule && a.rule.name) || "";
      var endpoint = a.assetId
        ? '<a href="/endpoints.html?id=' + encodeURIComponent(a.assetId) + '">' + esc(a.assetHostname || "Endpoint") + "</a>"
        : "";
      var testFlag = a.testRun ? ' <span class="badge" title="Raised by a test run of the automation">TEST</span>' : "";
      var members = Array.isArray(a.members) ? a.members : [];
      var actions = [];
      if (members.length > 1 && window.PolarisAlertMembers) {
        actions.push('<button class="btn btn-sm btn-secondary" data-alert-action="members" data-id="' + esc(a.id) + '">Components (' + members.length + ")</button>");
      }
      if (!acknowledged && mayAck && a.canAcknowledge !== false) {
        actions.push('<button class="btn btn-sm btn-primary" data-alert-action="ack" data-id="' + esc(a.id) + '">Acknowledge</button>');
      }
      if (mayClear && a.canClear !== false && !a.cleared) {
        actions.push('<button class="btn btn-sm btn-danger" data-alert-action="clear" data-id="' + esc(a.id) + '">Clear</button>');
      }
      var ackLine = acknowledged
        ? '<div class="alert-card-ack">Acknowledged' + (a.acknowledgedBy ? " by " + esc(a.acknowledgedBy) : "") +
            (a.acknowledgedAt ? " · " + when(a.acknowledgedAt) : "") +
            (a.acknowledgeNote ? '<div class="alert-card-note">' + esc(a.acknowledgeNote) + "</div>" : "") + "</div>"
        : "";
      return '<div class="conflict-card alert-card" data-alert-id="' + esc(a.id) + '">' +
        '<div class="conflict-card-header">' +
          '<span class="badge badge-level-' + esc(sev) + '">' + esc(sev.toUpperCase()) + "</span>" + testFlag +
          (ruleName ? "<strong>" + esc(ruleName) + "</strong>" : "") +
          '<span class="conflict-card-subnet">' + when(a.triggeredAt) + "</span>" +
        "</div>" +
        '<div class="alert-card-body">' +
          '<div class="alert-card-message">' + esc(a.message || "") + "</div>" +
          (endpoint ? '<div class="alert-card-meta">Endpoint: ' + endpoint + "</div>" : "") +
          ackLine +
        "</div>" +
        (actions.length ? '<div class="conflict-card-actions">' + actions.join("") + "</div>" : "") +
      "</div>";
    }

    body.addEventListener("click", function (e) {
      var rt = e.target.closest("[data-conflict-retry]");
      if (rt) {
        rt.disabled = true;
        api.conflicts.retry(rt.getAttribute("data-conflict-retry")).then(function () {
          window.Charon.toast("Enforcement sync re-queued", "success");
          return afterChange();
        }).catch(function (err) {
          rt.disabled = false;
          window.Charon.toast((err && err.message) || "Retry failed", "error");
        });
        return;
      }
      var el = e.target.closest("[data-alert-action]");
      if (!el) return;
      var id = el.getAttribute("data-id");
      var a = lastAlerts.find(function (x) { return String(x.id) === id; });
      var action = el.getAttribute("data-alert-action");
      if (action === "members" && a) { window.PolarisAlertMembers.open(a); return; }
      if (action === "ack") acknowledge(el, a || { id: id });
      if (action === "clear") clearAlert(el, id);
    });

    function afterChange() {
      return refreshBadge().then(loadView);
    }

    function acknowledge(el, a) {
      var required = !!(a.requireAckNote || (a.rule && a.rule.requireAckNote));
      promptAckNote(required).then(function (note) {
        if (note === null) return;
        el.disabled = true;
        return api.alerts.acknowledge([a.id], note || undefined).then(function () {
          C.toast("Alert acknowledged", "success");
          return afterChange();
        }).catch(function (err) {
          el.disabled = false;
          C.toast((err && err.message) || "Couldn't acknowledge the alert", "error");
        });
      });
    }

    function clearAlert(el, id) {
      if (!window.confirm("Clear this alert? It leaves the live list without an acknowledgement, and its automation may raise it again.")) return;
      el.disabled = true;
      api.alerts.clear([id]).then(function () {
        C.toast("Alert cleared", "success");
        return afterChange();
      }).catch(function (err) {
        el.disabled = false;
        C.toast((err && err.message) || "Couldn't clear the alert", "error");
      });
    }

    /**
     * The acknowledge dialog (polaris _ackPromptOpts): the question is a
     * placeholder, never a value; an untouched optional box submits as no
     * note. Resolves with the note, "" when left blank, or null if cancelled.
     * The emailed ack page (alert-ack.js) asks the same question.
     */
    function promptAckNote(required) {
      return new Promise(function (resolve) {
        var ov = document.getElementById("alert-ack-note-modal");
        if (!ov) {
          ov = document.createElement("div");
          ov.id = "alert-ack-note-modal";
          ov.className = "modal-overlay";
          document.body.appendChild(ov);
        }
        ov.innerHTML =
          '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="ack-note-title" tabindex="-1">' +
            '<div class="modal-header"><h3 id="ack-note-title">Acknowledge alert</h3>' +
              '<button class="btn-icon modal-close" aria-label="Close dialog">&times;</button></div>' +
            '<div class="modal-body"><div class="form-group">' +
              '<label for="ack-note-input">' + (required ? "Note (required)" : "Note (optional)") + "</label>" +
              '<textarea id="ack-note-input" rows="4" maxlength="2000" placeholder="What is the problem and what is the fix?"></textarea>' +
              '<p class="hint">' + (required ? "This alert's automation requires a note." : "Anyone reading this alert later sees the note.") + "</p>" +
              '<p class="ack-error" id="ack-note-error" style="display:none"></p>' +
            "</div></div>" +
            '<div class="modal-footer"><button class="btn btn-secondary" id="ack-note-cancel">Cancel</button>' +
              '<button class="btn btn-primary" id="ack-note-ok">Acknowledge</button></div>' +
          "</div>";
        var input = ov.querySelector("#ack-note-input");
        var done = false;
        function finish(v) {
          if (done) return;
          done = true;
          ov.classList.remove("open");
          document.removeEventListener("keydown", onKey, true);
          resolve(v);
        }
        function onKey(e) { if (e.key === "Escape") { e.stopPropagation(); finish(null); } }
        ov.querySelector(".modal-close").addEventListener("click", function () { finish(null); });
        ov.querySelector("#ack-note-cancel").addEventListener("click", function () { finish(null); });
        ov.addEventListener("click", function (e) { if (e.target === ov) finish(null); });
        ov.querySelector("#ack-note-ok").addEventListener("click", function () {
          var note = input.value.trim();
          if (required && !note) {
            var errEl = ov.querySelector("#ack-note-error");
            errEl.textContent = "A note is required to acknowledge this — say what the problem is and what the fix was.";
            errEl.style.display = "";
            input.focus();
            return;
          }
          finish(note);
        });
        document.addEventListener("keydown", onKey, true);
        requestAnimationFrame(function () { ov.classList.add("open"); input.focus(); });
      });
    }

    // ── Conflicts ────────────────────────────────────────────────────────────
    function loadConflicts() {
      var mine = scopeSel.value === "mine";
      return api.conflicts.list(mine ? { mine: 1 } : {}).then(function (r) {
        if (filterSel.value !== "conflicts") return;
        var rows = (r && (r.conflicts || r.items)) || [];
        countEl.textContent = rows.length + (rows.length === 1 ? " conflict" : " conflicts") + (mine ? " (mine)" : "");
        body.innerHTML = rows.length
          ? rows.map(conflictCard).join("")
          : '<div class="empty-state" style="padding:2rem">No conflicts' + (mine ? " on your endpoints" : "") + "</div>";
      }).catch(function (err) {
        body.innerHTML = '<div class="empty-state" style="padding:2rem">' + esc((err && err.message) || "Failed to load conflicts") + "</div>";
      });
    }

    var CONFLICT_TITLES = {
      enforcement: "Enforcement",
      enforcement_drift: "Enforcement drift",
      enforcement_error: "Enforcement error",
      duplicate_endpoint: "Duplicate endpoint",
    };

    function conflictCard(c) {
      var kind = c.kind || c.type || "";
      var title = c.title || CONFLICT_TITLES[kind] || kind || "Conflict";
      var links = [];
      if (c.integrationId) {
        links.push('<a class="btn btn-sm btn-secondary" href="/integrations.html?id=' + encodeURIComponent(c.integrationId) + '">' +
          esc(c.integrationName ? "Open " + c.integrationName : "Open integration") + "</a>");
      }
      if (c.retryable && window.Charon.can("enforcement", "write")) {
        links.push('<button type="button" class="btn btn-sm btn-primary" data-conflict-retry="' + esc(c.id) + '">Retry sync</button>');
      }
      var eps = Array.isArray(c.endpoints) ? c.endpoints
        : c.endpointId ? [{ id: c.endpointId, hostname: c.endpointName || c.hostname }] : [];
      eps.forEach(function (ep) {
        if (!ep || !ep.id) return;
        links.push('<a class="btn btn-sm btn-secondary" href="/endpoints.html?id=' + encodeURIComponent(ep.id) + '">' +
          esc(ep.hostname || ep.name || "Open endpoint") + "</a>");
      });
      return '<div class="conflict-card" data-conflict-kind="' + esc(kind) + '">' +
        '<div class="conflict-card-header">' +
          '<span class="badge badge-level-' + (c.severity ? esc(c.severity) : "error") + '">' + esc(title.toUpperCase()) + "</span>" +
          (c.subject ? "<strong>" + esc(c.subject) + "</strong>" : "") +
          '<span class="conflict-card-subnet">' + when(c.updatedAt || c.detectedAt) + "</span>" +
        "</div>" +
        '<div class="alert-card-body"><div class="alert-card-message">' + esc(c.summary || c.message || "") + "</div>" +
          (c.lastError ? '<div class="alert-card-message muted">' + esc(c.lastError) + "</div>" : "") + "</div>" +
        (links.length ? '<div class="conflict-card-actions">' + links.join("") + "</div>" : "") +
      "</div>";
    }
  }
})();
