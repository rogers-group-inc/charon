/**
 * public/js/assets-maintenance.js
 *
 * Maintenance modal for the Endpoints page (toolbar → Maintenance, gated by
 * the maintenanceManagement RBAC key), ported from polaris's Assets-page modal
 * (business rule 22(k)). In Charon an endpoint in maintenance has its
 * ALERTING paused — nothing else about it changes. Two tabs:
 *
 *   Create Schedule — name + dynamic endpoint filter (hostname, IP or subnet
 *     CIDR, OS, OS version, kind, ZTNA tag, domain, manager, user, agent
 *     version — revoked endpoints are never eligible) with a debounced live
 *     endpoint-list preview, plus a schedule editor (one-time window, or a
 *     recurrence whose DAYS AND HOURS come from the shared `PolarisRecurrence`
 *     editor in public/js/recurrence-editor.js, plus optional active date
 *     bounds). The same form doubles as the editor when a schedule is opened
 *     from the list tab.
 *
 *   Schedules — every schedule with a human-readable date/time summary,
 *     enabled toggle, edit + delete.
 *
 * Also exposes the ad-hoc helper used by the Endpoints row action:
 * maintCreateAdhoc(endpointId, hostname, endLocalIso) creates a one-shot
 * single-endpoint schedule starting now (the server reconciles inline, so the
 * endpoint is in maintenance before the call resolves).
 *
 * polaris's path-check mode, dependents toggle, Integration / Source /
 * Behind-FortiGate rules and calendar link have no Charon counterpart and are
 * not carried. Times are SERVER-LOCAL wall-clock — the recurrence engine
 * evaluates schedules against the Charon server's clock, stated in the UI hint.
 *
 * Depends on the globals maintenance-bridge.js supplies (api.maintenanceSchedules,
 * openModal/closeModal/showToast/showConfirm/escapeHtml/tabbedBodyHTML/
 * wireModalTabs/collectTagCriteria/loadAssets), loaded before this file.
 */

/* global api, openModal, closeModal, showToast, showConfirm, escapeHtml,
          tabbedBodyHTML, wireModalTabs, loadAssets, collectTagCriteria, formatDateTime */
// The shared recurrence editor is reached as `window.PolarisRecurrence`, never
// bare: the DOM tests eval these files against a happy-dom Window that is not
// the module's global object, so a bare reference resolves in a browser and
// throws in the harness.

// ─── Filter vocabulary ───────────────────────────────────────────────────────

var MAINT_CRITERIA_FIELDS = [
  { value: "hostname",     label: "Hostname",         kind: "string" },
  { value: "subnet",       label: "IP / Subnet",      kind: "subnet" },
  { value: "os",           label: "Operating system", kind: "string" },
  { value: "osVersion",    label: "OS version",       kind: "string" },
  { value: "assetType",    label: "Kind",             kind: "assetType" },
  { value: "tag",          label: "ZTNA tag",         kind: "string" },
  { value: "domain",       label: "Domain",           kind: "string" },
  { value: "managedBy",    label: "Managed by",       kind: "string" },
  { value: "boundUser",    label: "User",             kind: "string" },
  { value: "agentVersion", label: "Agent version",    kind: "string" },
];
var MAINT_STRING_OPS = [
  { value: "contains", label: "contains" },
  { value: "exact",    label: "is" },
  { value: "pattern",  label: "matches (wildcard *)" },
];
// (The weekday vocabulary moved to window.PolarisRecurrence.weekdays with the
// day/hours editor — nothing here renders a day picker of its own any more.)

var _maintSchedules = [];       // list-tab cache
var _maintEditingId = null;     // schedule id being edited (null = create mode)
var _maintEditingAssetIds = []; // explicit assetIds carried by the edited schedule
var _maintPreviewTimer = null;
// The device kinds the agent reports (tagService.parseDeviceFacts).
var _MAINT_KINDS = ["server", "workstation"];
// Server-clock skew (ms to ADD to a browser wall clock to reach the server's).
// Null until the first /server-time read resolves; 0 once it does and the two
// clocks agree. See _maintLoadServerClock.
var _maintClockSkewMs = null;
var _maintServerTz = "";
// Has the operator typed in either one-shot field? Gates the async re-prefill
// so a late clock read can never overwrite a time they picked themselves.
var _maintOneshotTouched = false;

// ─── Local-time formatting ──────────────────────────────────────────────────

function _maintPad(n) { return (n < 10 ? "0" : "") + n; }

/** Date → "YYYY-MM-DDTHH:MM" in local time (datetime-local value format). */
function _maintLocalIso(d) {
  return d.getFullYear() + "-" + _maintPad(d.getMonth() + 1) + "-" + _maintPad(d.getDate()) +
    "T" + _maintPad(d.getHours()) + ":" + _maintPad(d.getMinutes());
}

// ─── Server clock ───────────────────────────────────────────────────────────
//
// Maintenance windows are picked in the SERVER's local wall clock — the
// recurrence engine runs there and the shapes carry no offset (see
// serverClockInfo in src/utils/maintenanceRecurrence.ts). Prefilling a
// datetime-local from the BROWSER's clock therefore posts the operator's digits
// for the server to read as its own: on a UTC-clocked host with a Central
// operator a "now → now + 2h" window lands 5-6 hours in the server's past and
// has already ENDED, so the schedule saves cleanly and no asset ever enters
// maintenance. Everything below picks, validates and labels in server time.

/** Parse "YYYY-MM-DDTHH:MM" treating the digits as BROWSER-local. */
function _maintParseLocalIso(iso) {
  var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(iso || ""));
  if (!m) return null;
  var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * A Date whose BROWSER-local wall-clock digits equal the server's wall clock
 * right now — i.e. exactly what _maintLocalIso must be fed to produce a value
 * the server will read back as the same moment. Falls back to the browser's own
 * clock while the skew is unknown (unread, or the read failed): that is the
 * pre-fix behaviour, which is right whenever the two clocks agree and no worse
 * than it ever was when they don't.
 */
function maintServerNow() {
  return new Date(Date.now() + (_maintClockSkewMs || 0));
}

/**
 * Read the server's clock once per page and cache the skew.
 *
 * The skew folds timezone difference AND plain clock drift into one number,
 * which is all the callers need. It is rounded to the minute because the
 * pickers are minute-granular and the round trip contributes sub-second error.
 */
async function _maintLoadServerClock() {
  if (_maintClockSkewMs !== null) return;
  try {
    var info = await api.maintenanceSchedules.serverTime();
    var serverWall = _maintParseLocalIso(info && info.now);
    if (!serverWall) return;
    var raw = serverWall.getTime() - Date.now();
    _maintClockSkewMs = Math.round(raw / 60000) * 60000;
    _maintServerTz = (info && info.timeZone) || "";
  } catch (err) {
    // Best-effort: leave the skew unknown so maintServerNow falls back.
  }
}

/** Human label for the server clock: "America/Chicago — now Aug 19 2026 14:30". */
function maintServerClockLabel() {
  if (_maintClockSkewMs === null) return "";
  var nowIso = _maintLocalIso(maintServerNow());
  return (_maintServerTz ? _maintServerTz + " — " : "") + "server time now " + _maintFmtLocal(nowIso);
}

/**
 * Paint the live server clock into the editor's When hint, and re-prefill the
 * one-shot fields from it unless the operator has already typed a time.
 */
function _maintApplyServerClock() {
  var hint = document.getElementById("maint-tz-hint");
  if (hint) {
    var label = maintServerClockLabel();
    hint.textContent = "Times are the Charon server’s local wall-clock" +
      (label ? " (" + label + ")" : "") +
      ". An end time at or before the start time spans midnight into the next day.";
  }
  if (_maintOneshotTouched || _maintEditingId) return;
  var startEl = document.getElementById("maint-start");
  var endEl = document.getElementById("maint-end");
  if (!startEl || !endEl) return;
  var now = maintServerNow();
  startEl.value = _maintLocalIso(now);
  endEl.value = _maintLocalIso(new Date(now.getTime() + 2 * 60 * 60 * 1000));
}

var _MAINT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function _maintFmtLocal(iso) {
  // "2026-07-12T22:00(:ss)" → "Jul 12 2026 22:00"
  var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(String(iso || ""));
  if (!m) return String(iso || "");
  return _MAINT_MONTHS[Number(m[2]) - 1] + " " + Number(m[3]) + " " + m[1] + " " + m[4];
}

/**
 * Human-readable one-liner for a schedule's recurrence shape.
 *
 * A thin delegate to `window.PolarisRecurrence.summary` (public/js/recurrence-editor.js),
 * which owns the shape now that two surfaces edit it — this modal and the
 * automations wizard's quiet time (polaris rule 44). Kept as a local name
 * because this file's list tab calls it, and resolved at
 * CALL time so script order between the two files can't matter.
 */
function maintScheduleSummary(schedule) {
  return window.PolarisRecurrence.summary(schedule);
}

// ─── Modal shell ────────────────────────────────────────────────────────────

/**
 * Open the Maintenance modal.
 *
 * opts.assetIds — explicit endpoint ids to pin as targets. They land in
 *   `_maintEditingAssetIds`, the same explicit-ids channel an edited
 *   schedule's pins ride. A name is prefilled but nothing is created until Save.
 *
 * opts.scheduleId — open an EXISTING schedule for review, loaded into the
 *   editor exactly as clicking it on the Schedules tab does.
 */
async function openMaintenanceModal(opts) {
  var pinned = (opts && Array.isArray(opts.assetIds)) ? opts.assetIds.slice() : [];
  var openId = (opts && opts.scheduleId) || null;
  _maintEditingId = null;
  _maintEditingAssetIds = pinned;
  var body = tabbedBodyHTML("maint", [
    { key: "create",   label: "Create Schedule", html: _maintEditorHTML() },
    { key: "list",     label: "Schedules",       html: '<div id="maint-list-body" class="empty-state">Loading…</div>' },
  ]);
  openModal("Maintenance", body, _maintFooterHTML(), { large: true });
  wireModalTabs("maint");
  Array.prototype.forEach.call(document.querySelectorAll("#maint-tabs .page-tab"), function (tab) {
    tab.addEventListener("click", function () {
      document.getElementById("maint-footer-actions").style.display =
        tab.getAttribute("data-tab") === "create" ? "contents" : "none";
    });
  });
  _maintWireEditor();
  var listed = _maintReloadList();
  // Pinned selection: _maintWireEditor() has just reset the editor's one-shot
  // date fields, so prefill AFTER it — and paint the explicit-includes line
  // here rather than in _maintEditorHTML(), which renders before the pins are
  // known to the DOM.
  if (pinned.length) {
    var nameEl = document.getElementById("maint-name");
    if (nameEl && !nameEl.value) {
      nameEl.value = "Maintenance — " + pinned.length +
        (pinned.length === 1 ? " endpoint" : " endpoints");
    }
    _maintSyncExplicitLine();
    _maintRefreshPreview();
    if (nameEl) { nameEl.focus(); nameEl.select(); }
  }
  // Review an existing schedule: wait for the list the modal just asked for
  // rather than issuing a second one, then hand the row to the same loader the
  // Schedules tab uses. A schedule deleted between the widget's last refresh
  // and the click leaves the modal open on the list, which is where the
  // operator can see for themselves that it is gone.
  if (openId) {
    try { await listed; } catch (e) { /* the list tab reports its own failure */ }
    var row = _maintSchedules.find(function (s) { return s.id === openId; });
    if (row) _maintLoadIntoEditor(row);
    else showToast("That maintenance schedule no longer exists", "error");
  }
}

/**
 * Enable or disable one schedule. The PUT is a FULL-body update (there is no
 * partial route), so every stored field has to be passed through or
 * normalizeInput silently resets it to its default.
 *
 * `row` is the cached schedule when the caller has one; otherwise it is read
 * back from the list. Throws on failure — callers own the toast.
 */
async function maintSetScheduleEnabled(id, enabled, row) {
  var full = row;
  if (!full) {
    var res = await api.maintenanceSchedules.list();
    full = (res.schedules || []).find(function (s) { return s.id === id; });
    if (!full) throw new Error("That maintenance schedule no longer exists");
  }
  return api.maintenanceSchedules.update(id, {
    name: full.name,
    enabled: enabled,
    criteria: full.criteria || null,
    assetIds: full.assetIds || [],
    schedule: full.schedule,
  });
}

// ─── Tab 1 — schedule editor ────────────────────────────────────────────────

function _maintFieldKind(field) {
  var f = MAINT_CRITERIA_FIELDS.find(function (x) { return x.value === field; });
  return f ? f.kind : "string";
}

function _maintRuleCellsHTML(field, op, valueStr) {
  var kind = _maintFieldKind(field);

  var opHtml;
  if (kind === "string") {
    // width:auto beats the global `select { width: 100% }` — with basis
    // `auto` that 100% width becomes the flex basis and the op select
    // stretches across the row, crushing the value input.
    opHtml = '<select class="maint-rule-op" style="flex:0 0 auto;width:auto">' +
      MAINT_STRING_OPS.map(function (o) {
        return '<option value="' + o.value + '"' + (o.value === op ? " selected" : "") + '>' + escapeHtml(o.label) + '</option>';
      }).join("") + '</select>';
  } else if (kind === "subnet") {
    opHtml = '<span style="flex:0 0 auto;align-self:center;color:var(--color-text-secondary);font-size:0.82rem">in</span>';
  } else {
    opHtml = '<span style="flex:0 0 auto;align-self:center;color:var(--color-text-secondary);font-size:0.82rem">is</span>';
  }
  var placeholder, listAttr = "";
  if (kind === "subnet") placeholder = "10.1.0.0/16, 10.2.3.4/32";
  else if (kind === "assetType") { placeholder = "server, workstation"; listAttr = ' list="maint-assettype-list"'; }
  else placeholder = "value, another value";
  return opHtml +
    '<input type="text" class="maint-rule-input" style="flex:1"' + listAttr +
    ' placeholder="' + escapeHtml(placeholder) + '" value="' + escapeHtml(valueStr || "") + '">';
}

function _maintRuleRowHTML(rule) {
  var field = rule ? rule.field : "hostname";
  var op = rule ? (rule.op || "contains") : "contains";
  var valueStr = "";
  if (rule) {
    if (rule.field === "subnet") valueStr = (rule.cidrs || []).join(", ");
    else valueStr = (rule.values || []).join(", ");
  }
  var fieldOpts = MAINT_CRITERIA_FIELDS.map(function (f) {
    return '<option value="' + f.value + '"' + (f.value === field ? " selected" : "") + '>' + escapeHtml(f.label) + '</option>';
  }).join("");
  return '<div class="maint-rule" style="display:flex;gap:6px;margin-bottom:6px;align-items:flex-start">' +
    '<select class="maint-rule-field" style="flex:0 0 9.5rem">' + fieldOpts + '</select>' +
    '<div class="maint-rule-cells" style="display:flex;gap:6px;flex:1">' + _maintRuleCellsHTML(field, op, valueStr) + '</div>' +
    '<button type="button" class="maint-rule-remove btn-icon" title="Remove rule" aria-label="Remove rule" ' +
      'style="flex:0 0 auto;border:1px solid var(--color-border);border-radius:4px;background:transparent;color:var(--color-text-secondary);cursor:pointer;width:30px;height:30px">×</button>' +
  '</div>';
}

function _maintEditorHTML() {
  return (
    '<div id="maint-edit-banner" class="hint" style="display:none;margin-bottom:8px;font-weight:600"></div>' +
    '<div class="form-group">' +
      '<label>Schedule name</label>' +
      '<input type="text" id="maint-name" maxlength="200" placeholder="e.g. Shop switch stack patching">' +
    '</div>' +

    '<div class="form-group" style="border-top:1px solid var(--color-border);padding-top:12px">' +
      '<label>Endpoint filter</label>' +
      '<p class="hint">Endpoints matching ALL rules enter maintenance while the schedule is active: their automations neither fire nor escalate, and a live offline alert is cleared as planned. Tags, posture and enforcement are unaffected. Revoked endpoints are never eligible. A single IP is a /32 CIDR (e.g. <code>10.2.3.4/32</code>).</p>' +
      '<div id="maint-rules">' + _maintRuleRowHTML(null) + '</div>' +
      '<button type="button" id="maint-add-rule" class="btn btn-secondary btn-sm" style="margin-top:4px">+ Add Rule</button>' +
      '<div id="maint-explicit" class="hint" style="display:none;margin-top:6px"></div>' +
      '<datalist id="maint-assettype-list"></datalist>' +
    '</div>' +

    '<div class="form-group">' +
      '<label>Included endpoints (preview)</label>' +
      '<div id="maint-preview" class="hint" style="font-style:italic">Add a filter rule to preview matching endpoints.</div>' +
    '</div>' +

    '<div class="form-group" style="border-top:1px solid var(--color-border);padding-top:12px">' +
      '<label>When</label>' +
      '<p class="hint" id="maint-tz-hint">Times are the Charon server’s local wall-clock. An end time at or before the start time spans midnight into the next day.</p>' +
      '<label style="display:inline-flex;align-items:center;gap:6px;margin-right:16px;cursor:pointer">' +
        '<input type="radio" name="maint-kind" id="maint-kind-oneshot" value="oneshot" checked style="width:auto"> One-time window' +
      '</label>' +
      '<label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">' +
        '<input type="radio" name="maint-kind" id="maint-kind-recurring" value="recurring" style="width:auto"> Recurring' +
      '</label>' +

      '<div id="maint-oneshot-block" style="margin-top:10px;display:flex;gap:12px;flex-wrap:wrap">' +
        '<div><label>Start</label><input type="datetime-local" id="maint-start"></div>' +
        '<div><label>End</label><input type="datetime-local" id="maint-end"></div>' +
      '</div>' +

      '<div id="maint-recurring-block" style="margin-top:10px;display:none">' +
        '<div style="display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end">' +
          '<div><label>Repeats</label>' +
            '<select id="maint-freq" style="width:auto">' +
              '<option value="days">Specific days of the week</option>' +
              '<option value="monthly">Monthly</option><option value="yearly">Yearly</option>' +
            '</select></div>' +
          '<div id="maint-monthly-block" style="display:none"><label>Day of month</label>' +
            '<input type="number" id="maint-daymonth" min="1" max="31" value="1" style="max-width:90px">' +
            '<span class="hint" style="display:block">31 = last-day clamp in short months</span></div>' +
          '<div id="maint-yearly-block" style="display:none"><label>Month / day</label>' +
            '<select id="maint-month" style="max-width:110px">' +
              _MAINT_MONTHS.map(function (m, i) { return '<option value="' + (i + 1) + '">' + m + '</option>'; }).join("") +
            '</select> ' +
            '<input type="number" id="maint-day" min="1" max="31" value="1" style="max-width:80px">' +
          '</div>' +
        '</div>' +
        // Days AND their hours, from the shared recurrence editor
        // (public/js/recurrence-editor.js) — the RULES editor the quiet-time
        // editors use too, because all three edit the same stored shape: each
        // rule is a set of days plus all day or hour ranges, with presets and
        // a week strip that shows what the rules mean before the save does.
        // Rendered ONCE; a loaded schedule re-seeds it through fillRulesEditor.
        '<div id="maint-weekly-block" style="margin-top:8px">' +
          '<label>Days and hours</label>' +
          '<div id="maint-days">' + window.PolarisRecurrence.rulesEditorHtml("maint-rules", { hint: false, defaultStart: "20:00", defaultEnd: "02:00", presets: _MAINT_PRESETS }) + '</div>' +
        '</div>' +
        // Monthly / yearly match ONE day per period, so they have no per-day
        // rows — but they still need hours, and several ranges on that day is
        // the same want.
        '<div id="maint-period-hours" style="margin-top:10px;display:none">' +
          '<label>Hours</label>' +
          '<div id="maint-period-hours-host">' + window.PolarisRecurrence.hoursListHtml([]) + '</div>' +
        '</div>' +
        '<div style="margin-top:10px">' +
          '<label>Date range (optional)</label>' +
          '<div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">' +
            '<input type="date" id="maint-active-from" style="width:auto"> &ndash; ' +
            '<input type="date" id="maint-active-until" style="width:auto">' +
          '</div>' +
          '<span class="hint">First / last day the schedule applies (inclusive). Leave empty for no bounds.</span>' +
        '</div>' +
      '</div>' +
    '</div>' +

    '<div class="form-group" style="display:flex;align-items:center;gap:16px;border-top:1px solid var(--color-border);padding-top:12px">' +
      '<label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;margin:0">' +
        '<input type="checkbox" id="maint-enabled" checked style="width:auto"> Enabled' +
      '</label>' +
    '</div>'
  );
}

/** Repaint whatever the open page shows after a schedule write. */
function _maintAfterWrite() {
  if (typeof loadAssets === "function") loadAssets();
}

/**
 * The editor's actions, rendered into the modal FOOTER rather than the form
 * (the header X closes the modal). openMaintenanceModal shows them only while
 * the Create tab is the one on screen.
 */
function _maintFooterHTML() {
  return '<span id="maint-footer-actions" style="display:contents">' +
      '<button type="button" class="btn btn-secondary" id="maint-cancel-edit" style="display:none">Cancel Edit</button>' +
      '<button type="button" class="btn btn-primary" id="maint-save">Create Schedule</button>' +
    '</span>';
}

/**
 * Re-seed the per-day rows from a stored shape (null = the defaults).
 *
 * The host div is stable and already wired, so replacing its contents keeps
 * the shared editor's delegated handlers — which is the whole reason the
 * wiring sits on the host rather than on the rows.
 */
// One-click starting points for the maintenance rules editor. 20:00–02:00 is
// this modal's long-standing evening default (polaris's calendar click-to-create
// says the same), so the presets are built on it.
var _MAINT_PRESETS = [
  { key: "everynight", label: "Every night 20:00–02:00", rules: [{ days: [0, 1, 2, 3, 4, 5, 6], ranges: [{ startTime: "20:00", endTime: "02:00" }] }] },
  { key: "weeknights", label: "Weeknights 20:00–02:00", rules: [{ days: [1, 2, 3, 4, 5], ranges: [{ startTime: "20:00", endTime: "02:00" }] }] },
  { key: "sunday", label: "Sunday early hours", rules: [{ days: [0], ranges: [{ startTime: "00:00", endTime: "06:00" }] }] },
  { key: "weekends", label: "Weekends all day", rules: [{ days: [0, 6], ranges: [] }] },
];

function _maintRenderDayEditor(shape) {
  var host = document.querySelector("#maint-days .rc-rules");
  if (!host) return;
  // Re-seed the rules from the stored shape (null = the editor's default). The
  // host is kept and its delegated handlers with it; only the rule list is
  // rewritten.
  window.PolarisRecurrence.fillRulesEditor(host, shape);
}

/** The monthly/yearly hour list, seeded through the same resolution order. */
function _maintRenderPeriodHours(shape) {
  var host = document.getElementById("maint-period-hours-host");
  if (!host) return;
  var ranges = shape ? window.PolarisRecurrence.dayRanges(shape, 0) : null;
  host.innerHTML = window.PolarisRecurrence.hoursListHtml(ranges || []);
}

function _maintCollectCriteria() {
  // Shared DOM→criteria walker (maintenance-bridge.js collectTagCriteria):
  // comma-split, bare-IP→/32 promotion.
  return collectTagCriteria({
    rowSelector: "#maint-rules .maint-rule",
    fieldSel: ".maint-rule-field",
    opSel: ".maint-rule-op",
    inputSel: ".maint-rule-input",
  });
}

function _maintCollectSchedule() {
  var oneshot = document.getElementById("maint-kind-oneshot").checked;
  if (oneshot) {
    var startAt = document.getElementById("maint-start").value;
    var endAt = document.getElementById("maint-end").value;
    if (!startAt || !endAt) throw new Error("Start and end are required for a one-time window");
    return { version: 1, kind: "oneshot", startAt: startAt, endAt: endAt };
  }
  var freq = document.getElementById("maint-freq").value;
  var out = { version: 1, kind: "recurring", freq: freq };
  if (freq === "days") {
    // The shared editor owns the whole days-and-hours half of the shape: it
    // decides between the compact form (every chosen day keeps the same
    // hours → `hours`, and `freq: "daily"` when that is all seven) and
    // per-day `hoursByDay`. Its error text names the day at fault.
    var collected = window.PolarisRecurrence.collectRulesEditor(document.querySelector("#maint-days .rc-rules"));
    if (collected.empty) throw new Error("Pick at least one day of the week");
    if (collected.error) throw new Error(collected.error);
    Object.keys(collected).forEach(function (k) { out[k] = collected[k]; });
  } else {
    if (freq === "monthly") out.dayOfMonth = parseInt(document.getElementById("maint-daymonth").value, 10) || 1;
    if (freq === "yearly") {
      out.month = parseInt(document.getElementById("maint-month").value, 10) || 1;
      out.day = parseInt(document.getElementById("maint-day").value, 10) || 1;
    }
    var hours = window.PolarisRecurrence.collectHoursList(document.getElementById("maint-period-hours-host"), "Hours");
    if (hours.error) throw new Error(hours.error);
    // An empty list is all day, which the shape says by carrying no hours.
    if (hours.ranges.length) out.hours = hours.ranges;
  }
  var af = document.getElementById("maint-active-from").value;
  var au = document.getElementById("maint-active-until").value;
  if (af) out.activeFrom = af;
  if (au) out.activeUntil = au;
  return out;
}

function _maintRefreshPreview() {
  var el = document.getElementById("maint-preview");
  if (!el) return;
  var criteria = _maintCollectCriteria();
  if (!criteria && !_maintEditingAssetIds.length) {
    // Cancel any in-flight debounce before painting the placeholder — a
    // pending timer from the previous state (e.g. the operator just clicked
    // Remove on the explicit-includes line) would otherwise land ~400ms later
    // and overwrite this line with a stale device list.
    if (_maintPreviewTimer) { clearTimeout(_maintPreviewTimer); _maintPreviewTimer = null; }
    el.innerHTML = "Add a filter rule to preview matching endpoints.";
    return;
  }
  el.textContent = "Checking…";
  if (_maintPreviewTimer) clearTimeout(_maintPreviewTimer);
  _maintPreviewTimer = setTimeout(async function () {
    try {
      var res = await api.maintenanceSchedules.preview({ criteria: criteria, assetIds: _maintEditingAssetIds });
      if (!res.total) {
        el.innerHTML = '<em>No endpoints match.</em>';
        return;
      }
      var rows = res.assets.map(function (a) {
        return "<tr><td>" + escapeHtml(a.hostname || "—") + "</td><td>" + escapeHtml(a.ipAddress || "—") +
          "</td><td>" + escapeHtml([a.os, a.assetType].filter(Boolean).join(" · ") || "—") + "</td></tr>";
      }).join("");
      var more = res.total > res.assets.length
        ? '<div class="hint" style="font-style:italic">…and ' + (res.total - res.assets.length) + " more</div>"
        : "";
      el.innerHTML =
        "<div><strong>" + res.total + "</strong> endpoint" + (res.total === 1 ? "" : "s") + " included</div>" +
        '<div style="max-height:180px;overflow-y:auto;margin-top:4px;border:1px solid var(--color-border);border-radius:4px">' +
          '<table class="data-table" style="margin:0"><thead><tr><th>Hostname</th><th>IP</th><th>OS / kind</th></tr></thead>' +
          "<tbody>" + rows + "</tbody></table></div>" + more;
    } catch (err) {
      el.textContent = "Preview unavailable: " + (err && err.message ? err.message : "error");
    }
  }, 400);
}

function _maintSyncScheduleBlocks() {
  var oneshot = document.getElementById("maint-kind-oneshot").checked;
  document.getElementById("maint-oneshot-block").style.display = oneshot ? "flex" : "none";
  document.getElementById("maint-recurring-block").style.display = oneshot ? "none" : "";
  var freq = document.getElementById("maint-freq").value;
  document.getElementById("maint-weekly-block").style.display  = (!oneshot && freq === "days")    ? "" : "none";
  document.getElementById("maint-monthly-block").style.display = (!oneshot && freq === "monthly") ? "" : "none";
  document.getElementById("maint-yearly-block").style.display  = (!oneshot && freq === "yearly")  ? "" : "none";
  // Monthly and yearly match one day per period, so they take the hour list on
  // its own; the per-day rows are the days mode's. The All-day reveal inside
  // either one belongs to the shared editor, not here.
  document.getElementById("maint-period-hours").style.display =
    (!oneshot && (freq === "monthly" || freq === "yearly")) ? "" : "none";
}

function _maintSyncExplicitLine() {
  var el = document.getElementById("maint-explicit");
  if (!el) return;
  if (!_maintEditingAssetIds.length) { el.style.display = "none"; return; }
  el.style.display = "";
  // Wording covers both sources of explicit pins: an edited schedule's stored
  // assetIds and a bulk-bar selection carried in by openMaintenanceModal.
  el.innerHTML = "Includes <strong>" + _maintEditingAssetIds.length + "</strong> explicitly selected endpoint" +
    (_maintEditingAssetIds.length === 1 ? "" : "s") +
    ' (revoked endpoints are never eligible) ' +
    '<button type="button" class="btn btn-secondary btn-sm" id="maint-clear-explicit">Remove</button>';
  var btn = document.getElementById("maint-clear-explicit");
  if (btn) btn.addEventListener("click", function () {
    _maintEditingAssetIds = [];
    _maintSyncExplicitLine();
    _maintRefreshPreview();
  });
}

// The Kind rule's typing aid. Static: the agent reports one of two kinds.
function _maintLoadEditorLookups() {
  var dl = document.getElementById("maint-assettype-list");
  if (dl) {
    dl.innerHTML = _MAINT_KINDS.map(function (k) {
      return '<option value="' + escapeHtml(k) + '"></option>';
    }).join("");
  }
}

function _maintWireEditor() {
  _maintLoadEditorLookups();

  // Sensible one-shot defaults: now → now + 2h, in the SERVER's wall clock.
  // maintServerNow falls back to the browser clock until the skew read lands;
  // _maintApplyServerClock re-prefills (and labels the zone) when it does.
  _maintOneshotTouched = false;
  var now = maintServerNow();
  document.getElementById("maint-start").value = _maintLocalIso(now);
  document.getElementById("maint-end").value = _maintLocalIso(new Date(now.getTime() + 2 * 60 * 60 * 1000));
  _maintApplyServerClock();
  _maintLoadServerClock().then(_maintApplyServerClock);

  // An operator-typed time is never overwritten by the async re-prefill.
  ["maint-start", "maint-end"].forEach(function (id) {
    document.getElementById(id).addEventListener("input", function () { _maintOneshotTouched = true; });
  });

  var addRule = document.getElementById("maint-add-rule");
  if (addRule) addRule.addEventListener("click", function () {
    document.getElementById("maint-rules").insertAdjacentHTML("beforeend", _maintRuleRowHTML(null));
  });
  // The endpoint filter's rows. (The recurrence editor's host also carries
  // id "maint-rules" — rulesEditorHtml's prefix — but the filter's renders
  // first, so getElementById finds the filter, as in polaris's asset mode.)
  var rulesEl = document.getElementById("maint-rules");
  rulesEl.addEventListener("change", function (e) {
    var fieldSel = e.target.closest ? e.target.closest(".maint-rule-field") : null;
    if (fieldSel) {
      var row = fieldSel.closest(".maint-rule");
      row.querySelector(".maint-rule-cells").innerHTML = _maintRuleCellsHTML(fieldSel.value, "contains", "");
    }
    _maintRefreshPreview();
  });
  rulesEl.addEventListener("input", function () { _maintRefreshPreview(); });
  rulesEl.addEventListener("click", function (e) {
    var rm = e.target.closest ? e.target.closest(".maint-rule-remove") : null;
    if (rm) {
      var row = rm.closest(".maint-rule");
      if (row) row.remove();
      _maintRefreshPreview();
    }
  });

  ["maint-kind-oneshot", "maint-kind-recurring", "maint-freq"].forEach(function (id) {
    document.getElementById(id).addEventListener("change", _maintSyncScheduleBlocks);
  });
  // Wired ONCE on the stable hosts: the shared editor delegates its handlers,
  // so re-rendering their contents (reset, or loading a schedule) keeps them.
  window.PolarisRecurrence.wireRulesEditor(document.querySelector("#maint-days .rc-rules"), null, _MAINT_PRESETS);
  window.PolarisRecurrence.wire(document.getElementById("maint-period-hours-host"));
  _maintSyncScheduleBlocks();

  document.getElementById("maint-save").addEventListener("click", _maintSave);
  document.getElementById("maint-cancel-edit").addEventListener("click", function () {
    _maintResetEditor();
  });
}

function _maintResetEditor() {
  _maintEditingId = null;
  _maintEditingAssetIds = [];
  document.getElementById("maint-name").value = "";
  document.getElementById("maint-rules").innerHTML = _maintRuleRowHTML(null);
  document.getElementById("maint-enabled").checked = true;
  document.getElementById("maint-kind-oneshot").checked = true;
  document.getElementById("maint-freq").value = "days";
  _maintRenderDayEditor(null);
  _maintRenderPeriodHours(null);
  _maintOneshotTouched = false;
  var now = maintServerNow();
  document.getElementById("maint-start").value = _maintLocalIso(now);
  document.getElementById("maint-end").value = _maintLocalIso(new Date(now.getTime() + 2 * 60 * 60 * 1000));
  _maintApplyServerClock();
  document.getElementById("maint-edit-banner").style.display = "none";
  document.getElementById("maint-save").textContent = "Create Schedule";
  document.getElementById("maint-cancel-edit").style.display = "none";
  _maintSetEditorTabLabel(false);
  _maintSyncScheduleBlocks();
  _maintSyncExplicitLine();
  _maintRefreshPreview();
}

/**
 * The editor tab is named for what Save will do: "Create Schedule" while the
 * form is blank, "Edit Schedule" while it holds a stored schedule. Cancel Edit
 * and a successful save both go back through _maintResetEditor, which renames
 * it back.
 */
function _maintSetEditorTabLabel(editing) {
  var tab = document.querySelector('#maint-tabs .page-tab[data-tab="create"]');
  if (tab) tab.textContent = editing ? "Edit Schedule" : "Create Schedule";
}

/** Who made a schedule — `createdBy` is the creating account's username,
 *  null for a row from before it was recorded or made by the system. */
function maintScheduleOwner(row) {
  return row && row.createdBy ? String(row.createdBy) : "";
}

/** Load a schedule row into the editor and switch to the (now Edit) tab. */
function _maintLoadIntoEditor(row) {
  _maintEditingId = row.id;
  _maintEditingAssetIds = Array.isArray(row.assetIds) ? row.assetIds.slice() : [];
  document.getElementById("maint-name").value = row.name || "";
  document.getElementById("maint-enabled").checked = row.enabled !== false;

  var criteria = row.criteria;
  document.getElementById("maint-rules").innerHTML = criteria && criteria.rules && criteria.rules.length
    ? criteria.rules.map(function (r) { return _maintRuleRowHTML(r); }).join("")
    : _maintRuleRowHTML(null);

  var s = row.schedule || {};
  var oneshot = s.kind === "oneshot";
  document.getElementById("maint-kind-oneshot").checked = oneshot;
  document.getElementById("maint-kind-recurring").checked = !oneshot;
  if (oneshot) {
    // Stored times are already server-local wall clock — load verbatim.
    _maintOneshotTouched = true;
    document.getElementById("maint-start").value = String(s.startAt || "").slice(0, 16);
    document.getElementById("maint-end").value = String(s.endAt || "").slice(0, 16);
  } else {
    // Stored daily/weekly both load as the "specific days" UI mode: daily =
    // all boxes checked, weekly = its daysOfWeek subset.
    var storedFreq = s.freq || "daily";
    var daysMode = storedFreq === "daily" || storedFreq === "weekly";
    document.getElementById("maint-freq").value = daysMode ? "days" : storedFreq;
    // Both halves are re-rendered from the stored shape rather than poked
    // field by field: the shared editor reads `hours` / `hoursByDay` / the
    // legacy startTime-endTime pair in ONE resolution order, and a loader that
    // set individual controls would be a second, drifting copy of it.
    _maintRenderDayEditor(daysMode ? s : null);
    _maintRenderPeriodHours(daysMode ? null : s);
    if (s.dayOfMonth) document.getElementById("maint-daymonth").value = s.dayOfMonth;
    if (s.month) document.getElementById("maint-month").value = s.month;
    if (s.day) document.getElementById("maint-day").value = s.day;
    document.getElementById("maint-active-from").value = s.activeFrom || "";
    document.getElementById("maint-active-until").value = s.activeUntil || "";
  }

  var banner = document.getElementById("maint-edit-banner");
  var owner = maintScheduleOwner(row);
  var created = row.createdAt ? new Date(row.createdAt) : null;
  banner.textContent = "Editing schedule: " + (row.name || row.id) +
    " — created by " + (owner || "an unknown user") +
    (created && !isNaN(created.getTime()) ? " on " + (typeof formatDateTime === "function" ? formatDateTime(created) : created.toLocaleString()) : "");
  banner.style.display = "";
  document.getElementById("maint-save").textContent = "Save Changes";
  document.getElementById("maint-cancel-edit").style.display = "";
  _maintSetEditorTabLabel(true);
  _maintSyncScheduleBlocks();
  _maintSyncExplicitLine();
  _maintRefreshPreview();

  var createTab = document.querySelector('#maint-tabs .page-tab[data-tab="create"]');
  if (createTab) createTab.click();
}

async function _maintSave() {
  var btn = document.getElementById("maint-save");
  btn.disabled = true;
  try {
    var name = document.getElementById("maint-name").value.trim();
    if (!name) throw new Error("Schedule name is required");
    var criteria = _maintCollectCriteria();
    if (!criteria && !_maintEditingAssetIds.length) throw new Error("Add at least one filter rule");
    var body = {
      name: name,
      enabled: document.getElementById("maint-enabled").checked,
      criteria: criteria,
      assetIds: _maintEditingAssetIds,
      schedule: _maintCollectSchedule(),
    };
    if (_maintEditingId) {
      await api.maintenanceSchedules.update(_maintEditingId, body);
      showToast("Maintenance schedule updated");
    } else {
      await api.maintenanceSchedules.create(body);
      showToast("Maintenance schedule created");
    }
    _maintResetEditor();
    await _maintReloadList();
    // Endpoints may have entered maintenance immediately (inline reconcile) — refresh the table.
    _maintAfterWrite();
    var listTab = document.querySelector('#maint-tabs .page-tab[data-tab="list"]');
    if (listTab) listTab.click();
  } catch (err) {
    showToast(err && err.message ? err.message : "Failed to save schedule", "error");
  } finally {
    btn.disabled = false;
  }
}

// ─── Tab 2 — schedules list ─────────────────────────────────────────────────

function _maintTargetsSummary(row) {
  var parts = [];
  var ruleCount = row.criteria && row.criteria.rules ? row.criteria.rules.length : 0;
  if (ruleCount) parts.push(ruleCount + " filter rule" + (ruleCount === 1 ? "" : "s"));
  var explicit = Array.isArray(row.assetIds) ? row.assetIds.length : 0;
  if (explicit) parts.push(explicit + " explicit endpoint" + (explicit === 1 ? "" : "s"));
  return parts.join(" + ") || "—";
}

async function _maintReloadList() {
  var el = document.getElementById("maint-list-body");
  if (!el) return;
  try {
    var res = await api.maintenanceSchedules.list();
    _maintSchedules = res.schedules || [];
  } catch (err) {
    el.innerHTML = '<div class="empty-state">' + escapeHtml(err.message || "Failed to load schedules") + "</div>";
    return;
  }
  if (!_maintSchedules.length) {
    el.innerHTML = '<div class="empty-state">No maintenance schedules yet. Create one on the Create Schedule tab.</div>';
    return;
  }
  var rows = _maintSchedules.map(function (s) {
    return "<tr>" +
      "<td><a href=\"#\" class=\"maint-edit-link\" data-id=\"" + s.id + "\">" + escapeHtml(s.name) + "</a></td>" +
      "<td>" + escapeHtml(maintScheduleSummary(s.schedule)) + "</td>" +
      '<td style="white-space:nowrap">' + escapeHtml(_maintTargetsSummary(s)) + "</td>" +
      '<td style="white-space:nowrap">' + (maintScheduleOwner(s)
        ? escapeHtml(maintScheduleOwner(s))
        : '<span style="color:var(--color-text-tertiary)">—</span>') + "</td>" +
      // Rule 22(k): at Read-Write a window the caller did not create, on
      // endpoints they did not enroll, is shown and not editable here.
      (s.canEdit === false
        ? '<td style="white-space:nowrap">' + (s.enabled ? "Enabled" : "Disabled") + '</td>' +
          '<td style="white-space:nowrap"><span class="hint" title="Not created by you, and on endpoints you did not enroll (or an endpoint filter, which needs Full Read-Write)">Not yours to change</span></td>'
        : '<td style="white-space:nowrap"><label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">' +
            '<input type="checkbox" class="maint-enable-toggle" data-id="' + s.id + '"' + (s.enabled ? " checked" : "") + ' style="width:auto">' +
            (s.enabled ? "Enabled" : "Disabled") + "</label></td>" +
          '<td style="white-space:nowrap">' +
            '<button type="button" class="btn btn-secondary btn-sm maint-edit-btn" data-id="' + s.id + '">Edit</button> ' +
            '<button type="button" class="btn btn-danger btn-sm maint-delete-btn" data-id="' + s.id + '">Delete</button>' +
          "</td>") +
      "</tr>";
  }).join("");
  el.innerHTML =
    '<table class="data-table"><thead><tr style="white-space:nowrap">' +
    '<th>Name</th><th>Schedule</th><th>Targets</th>' +
    '<th title="The account that created the schedule">Created by</th>' +
    '<th>State</th><th></th>' +
    "</tr></thead><tbody>" + rows + "</tbody></table>" +
    '<p class="hint" style="margin-top:8px">Disabling or deleting a schedule ends its active maintenance windows immediately and alerting resumes.</p>';

  el.querySelectorAll(".maint-edit-btn, .maint-edit-link").forEach(function (b) {
    b.addEventListener("click", function (e) {
      e.preventDefault();
      var row = _maintSchedules.find(function (s) { return s.id === b.getAttribute("data-id"); });
      if (row) _maintLoadIntoEditor(row);
    });
  });
  el.querySelectorAll(".maint-enable-toggle").forEach(function (cb) {
    cb.addEventListener("change", async function () {
      var row = _maintSchedules.find(function (s) { return s.id === cb.getAttribute("data-id"); });
      if (!row) return;
      try {
        await maintSetScheduleEnabled(row.id, cb.checked, row);
        showToast(cb.checked ? "Schedule enabled" : "Schedule disabled");
        await _maintReloadList();
        _maintAfterWrite();
      } catch (err) {
        showToast(err.message || "Failed to update schedule", "error");
        cb.checked = !cb.checked;
      }
    });
  });
  el.querySelectorAll(".maint-delete-btn").forEach(function (b) {
    b.addEventListener("click", async function () {
      var row = _maintSchedules.find(function (s) { return s.id === b.getAttribute("data-id"); });
      if (!row) return;
      var ok = await showConfirm('Delete maintenance schedule "' + row.name + '"? Active windows end immediately and alerting resumes.');
      if (!ok) return;
      try {
        await api.maintenanceSchedules.delete(row.id);
        showToast("Schedule deleted");
        await _maintReloadList();
        _maintAfterWrite();
      } catch (err) {
        showToast(err.message || "Failed to delete schedule", "error");
      }
    });
  });
}

// ─── Ad-hoc entry (Endpoints row action) ────────────────────────────────────

/**
 * Validate an ad-hoc "enter maintenance until" value from a datetime-local
 * field. Returns {ok, value} or {ok:false, error}.
 *
 * A datetime-local whose time half is untouched reads as "" — the operator
 * sees a filled-in date and Charon sees nothing. The ad-hoc entry point runs
 * through this so that case, and an end time already in the past, are refused
 * with a reason instead of silently dropped.
 *
 * "In the past" is judged against the SERVER's clock, because that is what the
 * value is read as: on a UTC-clocked host a Central operator's "+2h" end time
 * is already hours behind the server, and the window it produces closes on the
 * very next reconcile. Callers may pass nowMs to pin it.
 */
function maintValidateAdhocEnd(value, nowMs) {
  var raw = String(value == null ? "" : value).trim();
  if (!raw) return { ok: false, error: "Pick the date AND time maintenance should end." };
  var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(raw);
  if (!m) return { ok: false, error: "Enter a full end date and time." };
  var when = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
  if (isNaN(when.getTime())) return { ok: false, error: "Enter a full end date and time." };
  if (when.getTime() <= (nowMs == null ? maintServerNow().getTime() : nowMs)) {
    return { ok: false, error: "The end time must be in the future." };
  }
  return { ok: true, value: raw.slice(0, 16) };
}

/**
 * Create a one-shot single-endpoint maintenance schedule starting now. The
 * server reconciles inline, so the endpoint is already in maintenance when the
 * promise resolves. endLocalIso is a datetime-local value ("YYYY-MM-DDTHH:MM").
 */
async function maintCreateAdhoc(assetId, hostname, endLocalIso) {
  return api.maintenanceSchedules.create({
    name: "Ad-hoc — " + (hostname || assetId),
    assetIds: [assetId],
    schedule: {
      version: 1,
      kind: "oneshot",
      // startNow: the SERVER stamps the start with its own wall clock. A
      // browser-stamped startAt lands in the server's future whenever the
      // operator's clock runs fast or sits in a TZ ahead of the server —
      // the "didn't immediately enter maintenance" bug.
      startNow: true,
      endAt: endLocalIso,
    },
  });
}

window.openMaintenanceModal = openMaintenanceModal;
window.maintCreateAdhoc = maintCreateAdhoc;
// The one enable/disable writer — the full-body PUT's passthrough list lives in one place.
window.maintSetScheduleEnabled = maintSetScheduleEnabled;
window.maintScheduleSummary = maintScheduleSummary;
window.maintLocalIso = _maintLocalIso;
window.maintValidateAdhocEnd = maintValidateAdhocEnd;
// Server-clock helpers: the ad-hoc row action in endpoints.js prefills and
// labels its "until" picker in server time through these.
window.maintServerNow = maintServerNow;
window.maintLoadServerClock = _maintLoadServerClock;
window.maintServerClockLabel = maintServerClockLabel;
