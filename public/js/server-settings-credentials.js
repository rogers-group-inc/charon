/**
 * public/js/server-settings-credentials.js — Server Settings: Credentials tab (stored credentials).
 * Ported from polaris public/js/server-settings.js (split per tab; every
 * declaration stays a page global, exactly as in the single polaris file).
 *
 * Charon is agent-based: the stored credential types are WinRM and SSH (agent
 * push deployment) and REST API. polaris's SNMP / HTTP credential types, MIB
 * Database and Manufacturer Profiles cards are not carried. The manufacturer
 * alias helpers live with the Identification tab, which renders that card.
 */

// ─── Credentials Tab ───────────────────────────────────────────────────────

var _credsLoaded = false;
var _credsData = [];
// credential id → count of assets effectively using it (asset/class/integration
// tiers resolved server-side). Drives the Assets column + click-through slide-in.
var _credUsageCounts = {};
// Mask sentinel must match the server's credentialService.MASK. Secrets
// arrive pre-masked from GET; the server preserves the real value on PUT
// whenever the mask (or an empty string) is resubmitted.
var _credMask = "••••••••";

async function loadCredentialsTab() {
  var container = document.getElementById("tab-credentials");
  container.innerHTML = '<div class="settings-card"><p class="empty-state">Loading...</p></div>';
  try {
    // `credentials=write` owns "add credentials, edit your own" (the ownership
    // dimension); a role without it sees the tab's empty state.
    if (_credsWritable()) {
      var results = await Promise.all([
        api.credentials.list().catch(function () { return []; }),
        api.credentials.usageCounts().catch(function () { return {}; }),
      ]);
      _credsData = results[0] || [];
      _credUsageCounts = results[1] || {};
    } else {
      _credsData = [];
    }
    _credsLoaded = true;
    renderCredentialsTab();
  } catch (err) {
    container.innerHTML = '<div class="settings-card"><p class="empty-state">Error: ' + escapeHtml(err.message) + '</p></div>';
  }
}

function credTypeLabel(t) {
  if (t === "winrm")   return "WinRM";
  if (t === "ssh")     return "SSH";
  if (t === "restapi") return "REST API";
  return t;
}

function credSummary(c) {
  var cfg = c.config || {};
  if (c.type === "winrm") {
    return escapeHtml(cfg.username || "") + (cfg.useHttps ? " · HTTPS" : "");
  }
  if (c.type === "ssh") {
    var hasKey = typeof cfg.privateKey === "string" && cfg.privateKey;
    var auth = hasKey ? "private key" : "password";
    if (hasKey && typeof cfg.passphrase === "string" && cfg.passphrase) auth += " (encrypted)";
    return escapeHtml(cfg.username || "") + " · " + auth +
      (cfg.verifyHostKey === false ? " · host key NOT verified" : " · host key pinned") +
      (cfg.allowReboot === true ? " · reboots allowed" : "");
  }
  if (c.type === "restapi") {
    var url = cfg.baseUrl || "";
    var verifyTls = cfg.verifyTls === true ? "verify TLS" : "skip TLS";
    return escapeHtml(url) + " · " + verifyTls + (cfg.allowReboot === true ? " · reboots allowed" : "");
  }
  return "";
}

// Any role with `credentials=write` manages the Stored Credentials card —
// their own rows at write, everyone's at fullwrite (the ownership dimension).
function _credsWritable() {
  if (typeof permAtLeast === "function") return permAtLeast("credentials", "write");
  return !(typeof isAdmin === "function" && !isAdmin());
}

// Ownership check for ONE row, shared with the server's assertOwnership: null
// createdBy is unowned (rows predating the column) and fullwrite-only.
function _credEditable(c) {
  if (typeof canEditCredential === "function") return canEditCredential(c);
  return _credsWritable();
}

function renderCredentialsTab() {
  var container = document.getElementById("tab-credentials");
  var mayWriteCreds = _credsWritable();

  var html = "";

  // ── 1. Stored Credentials (credentials=write; own rows only below fullwrite) ──
  if (mayWriteCreds) {
    var rows = _credsData.map(function (c) {
      var n = _credUsageCounts[c.id] || 0;
      var assetsCell = n > 0
        ? '<button type="button" data-action="usage" data-id="' + escapeHtml(c.id) + '" data-name="' + escapeHtml(c.name) + '" title="Show the assets using this credential" ' +
            'style="background:none;border:none;padding:0;cursor:pointer;color:var(--color-accent);font:inherit;text-decoration:underline">' + n + '</button>'
        : '<span style="color:var(--color-text-secondary)">0</span>';
      // Editing, deleting and TESTING are all ownership-scoped — testing
      // because passing the row's id merges its stored secrets into the
      // probe, so it is "borrow this password", not a read.
      var mine = _credEditable(c);
      var lock = mine ? "" : " disabled";
      var lockTitle = mine ? "" :
        ' title="' + escapeHtml(c.createdBy
          ? ("Owned by " + c.createdBy + " — needs Full Read-Write on Credentials")
          : "No recorded owner — needs Full Read-Write on Credentials") + '"';
      var ownerCell = c.createdBy
        ? escapeHtml(c.createdBy)
        : '<span style="color:var(--color-text-tertiary)" title="Created before credentials had an owner — only Full Read-Write can edit it">&mdash;</span>';
      return '<tr>' +
        '<td>' + escapeHtml(c.name) + '</td>' +
        '<td>' + credTypeLabel(c.type) + '</td>' +
        '<td style="color:var(--color-text-secondary);font-size:0.85rem">' + credSummary(c) + '</td>' +
        '<td style="color:var(--color-text-secondary);font-size:0.85rem">' + ownerCell + '</td>' +
        '<td>' + assetsCell + '</td>' +
        '<td style="text-align:right">' +
          '<button class="btn btn-sm btn-secondary" data-action="edit" data-id="' + escapeHtml(c.id) + '"' + lock + lockTitle + '>Edit</button> ' +
          '<button class="btn btn-sm btn-secondary" data-action="test" data-id="' + escapeHtml(c.id) + '"' + lock + lockTitle + '>Test</button> ' +
          '<button class="btn btn-sm btn-danger" data-action="delete" data-id="' + escapeHtml(c.id) + '" data-name="' + escapeHtml(c.name) + '"' + lock + lockTitle + '>Delete</button>' +
        '</td>' +
      '</tr>';
    }).join("");

    html +=
      '<div class="settings-card">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem">' +
          '<h4 style="margin:0">Stored Credentials</h4>' +
          '<button class="btn btn-primary btn-sm" id="btn-cred-new">Add Credential</button>' +
        '</div>' +
        '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:1rem">' +
          'Named credentials Charon uses to reach hosts: SSH and WinRM logins for pushing the endpoint agent, and REST API tokens. ' +
          'Secrets are encrypted at rest and never shown again after saving. FortiManager / FortiGate integrations keep their own API tokens on the integration.' +
          ((typeof permAtLeast === "function" && !permAtLeast("credentials", "fullwrite"))
            ? '<br><span style="color:var(--color-text-tertiary)">You can edit, delete and test the credentials you created; the rest are listed read-only.</span>'
            : '') +
        '</p>' +
        (_credsData.length === 0
          ? '<p class="empty-state">No credentials yet. Click "Add Credential" to create one.</p>'
          : '<table class="data-table"><thead><tr><th>Name</th><th>Type</th><th>Details</th><th>Owner</th><th>Assets</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>') +
      '</div>';
  }

  if (!mayWriteCreds) {
    html += '<div class="settings-card"><p class="empty-state">Managing stored credentials needs Read-Write on Credentials.</p></div>';
  }

  container.innerHTML = html;

  // Wire credentials list controls only when rendered.
  if (mayWriteCreds) {
    document.getElementById("btn-cred-new").addEventListener("click", function () { openCredentialModal(null); });
    container.querySelectorAll('button[data-action="edit"]').forEach(function (btn) {
      btn.addEventListener("click", function () { openCredentialModal(btn.getAttribute("data-id")); });
    });
    container.querySelectorAll('button[data-action="test"]').forEach(function (btn) {
      btn.addEventListener("click", function () { testCredentialFromList(btn.getAttribute("data-id")); });
    });
    container.querySelectorAll('button[data-action="delete"]').forEach(function (btn) {
      btn.addEventListener("click", function () {
        deleteCredential(btn.getAttribute("data-id"), btn.getAttribute("data-name"));
      });
    });
    container.querySelectorAll('button[data-action="usage"]').forEach(function (btn) {
      btn.addEventListener("click", function () {
        openCredUsagePanel(btn.getAttribute("data-id"), btn.getAttribute("data-name"));
      });
    });
  }
}

// ─── Tag assets slide-in ─────────────────────────────────────────────────────
// Clicking a chip in the Tags card lists the assets carrying exactly that tag
// (GET /assets/by-tag). Same shape as the credential-usage slide-in below; a
// row opens the asset panel in place through PolarisPanels.
var _tagAssetsReturnFocus = null;
var _tagAssetsCurrent = null;

function _ensureTagAssetsPanelDOM() {
  if (document.getElementById("tag-assets-overlay")) return;
  var overlay = document.createElement("div");
  overlay.id = "tag-assets-overlay";
  overlay.className = "slideover-overlay";
  overlay.innerHTML =
    '<div class="slideover" id="tag-assets-panel" role="dialog" aria-labelledby="tag-assets-title" tabindex="-1">' +
      '<div class="slideover-resize-handle"></div>' +
      '<div class="slideover-header">' +
        '<div class="slideover-header-top">' +
          '<h3 id="tag-assets-title">Tag</h3>' +
          '<button class="btn-icon" id="tag-assets-close" title="Close">&times;</button>' +
        '</div>' +
        '<div class="slideover-meta" id="tag-assets-meta"></div>' +
      '</div>' +
      '<div class="slideover-body" id="tag-assets-body"></div>' +
    '</div>';
  document.body.appendChild(overlay);

  overlay.addEventListener("click", function (e) { if (e.target === overlay) closeTagAssetsPanel(); });
  document.getElementById("tag-assets-close").addEventListener("click", closeTagAssetsPanel);
  wireSlideoverEscape(overlay, closeTagAssetsPanel);

  var body = document.getElementById("tag-assets-body");
  var openRow = function (row) {
    var assetId = row.getAttribute("data-asset-id");
    if (!assetId) return;
    if (window.PolarisPanels && typeof window.PolarisPanels.openAsset === "function") {
      window.PolarisPanels.openAsset(assetId);
      return;
    }
    window.location.href = "/assets.html#view=asset:" + encodeURIComponent(assetId);
  };
  body.addEventListener("click", function (e) {
    var row = e.target.closest ? e.target.closest("[data-asset-id]") : null;
    if (row) openRow(row);
  });
  body.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    var row = e.target.closest ? e.target.closest("[data-asset-id]") : null;
    if (row) { e.preventDefault(); openRow(row); }
  });

  if (typeof initSlideoverResize === "function") {
    initSlideoverResize(document.getElementById("tag-assets-panel"), "polaris.panel.width.tagassets");
  }
}

function closeTagAssetsPanel() {
  var overlay = document.getElementById("tag-assets-overlay");
  if (overlay) overlay.classList.remove("open");
  _tagAssetsCurrent = null;
  if (_tagAssetsReturnFocus && typeof _tagAssetsReturnFocus.focus === "function") {
    try { _tagAssetsReturnFocus.focus(); } catch (_) { }
  }
  _tagAssetsReturnFocus = null;
}

function _tagAssetsRow(a) {
  var label = a.hostname || a.ipAddress || a.id;
  var sub = [];
  if (a.ipAddress && a.hostname) sub.push(escapeHtml(a.ipAddress));
  if (a.assetType) sub.push(escapeHtml(a.assetType));
  if (a.status && a.status !== "active") sub.push(escapeHtml(a.status));
  if (a.monitorStatus) sub.push(escapeHtml(a.monitorStatus));
  return '<div data-asset-id="' + escapeHtml(a.id) + '" role="button" tabindex="0" title="Open asset details" ' +
    'style="padding:0.5rem 0.6rem;border:1px solid var(--color-border);border-radius:0.35rem;margin-bottom:0.4rem;cursor:pointer;background:var(--color-surface)">' +
    '<div style="font-weight:500;color:var(--color-accent)">' + escapeHtml(label) + '</div>' +
    (sub.length ? '<div style="font-size:0.78rem;color:var(--color-text-secondary);margin-top:0.1rem">' + sub.join(" · ") + '</div>' : "") +
    '</div>';
}

/**
 * One chip in the Tags card. `canOpenTagAssets` makes it the button that opens
 * the assets-with-this-tag slide-in (GET /assets/by-tag needs assets:read).
 */
function _tagRegistryChipHTML(t, canOpenTagAssets) {
  // .hue-pill (styles.css) draws the chip from `--hue` alone and keeps the
  // label legible whatever colour the operator picked.
  var hueStyle = tagHueStyle(t.color);
  var colorStyle = hueStyle ? ' style="' + hueStyle + '"' : '';
  // Either filter shape counts — a tag written before the condition-tree
  // cutover still auto-assigns through the folded-forward flat blob.
  var managed = !!(t.assetCondition || (t.criteria && t.criteria.rules && t.criteria.rules.length));
  var autoMark = managed
    ? '<span title="Auto-assigned by filter" style="margin-right:4px">&#9881;</span>'
    : '';
  // An `azure:` row is the Arc sync's: read-only here (the server
  // refuses PUT / DELETE), and removed automatically once no asset
  // carries it — so it offers neither verb.
  var mirrored = /^azure:/i.test(t.name);
  var canEdit = isAdmin() && !mirrored;
  var chipTitle = [
    canOpenTagAssets ? "Show the assets with this tag" : "",
    mirrored ? "Mirrored from Azure by the Azure Arc integration — change it in Azure; Polaris removes it once no asset carries it" : "",
  ].filter(Boolean).join(". ");
  return '<span class="tag-chip' + (hueStyle ? ' hue-pill hue-strong' : '') + (canOpenTagAssets ? ' tag-chip-open' : '') + '"' +
      ' data-tag-name="' + escapeHtml(t.name) + '"' +
      (chipTitle ? ' title="' + escapeHtml(chipTitle) + '"' : '') +
      (canOpenTagAssets ? ' role="button" tabindex="0"' : '') +
      colorStyle + '>' +
    autoMark +
    escapeHtml(t.name) +
    (canEdit ? '<button class="tag-chip-edit" data-tag-id="' + t.id + '" title="Edit" style="margin-left:4px;background:none;border:none;color:inherit;cursor:pointer;font-size:0.75rem;opacity:0.7;padding:0">&#9998;</button>' : '') +
    (canEdit ? '<button class="tag-chip-delete" data-tag-id="' + t.id + '" title="Delete">&times;</button>' : '') +
  '</span>';
}

async function openTagAssetsPanel(tagName) {
  if (!tagName) return;
  _ensureTagAssetsPanelDOM();
  var overlay = document.getElementById("tag-assets-overlay");
  // A first open records the trigger; a chip clicked while the panel already
  // shows another tag pivots it in place.
  if (!overlay.classList.contains("open")) _tagAssetsReturnFocus = document.activeElement;
  _tagAssetsCurrent = tagName;
  var metaEl = document.getElementById("tag-assets-meta");
  var bodyEl = document.getElementById("tag-assets-body");
  document.getElementById("tag-assets-title").textContent = tagName;
  metaEl.textContent = "";
  bodyEl.innerHTML = '<p class="empty-state" style="padding:1rem 1.25rem">Loading...</p>';

  raiseSlideover(overlay);
  requestAnimationFrame(function () {
    overlay.classList.add("open");
    var panel = document.getElementById("tag-assets-panel");
    if (panel) panel.focus();
  });

  try {
    var r = await api.assets.byTag(tagName);
    // A late answer for a tag the panel has since left (or closed) is dropped.
    if (_tagAssetsCurrent !== tagName) return;
    var total = r.total || 0;
    var rows = r.assets || [];
    metaEl.innerHTML = '<span>' + total + ' asset' + (total === 1 ? "" : "s") + ' with this tag</span>';
    if (total === 0) {
      bodyEl.innerHTML = '<div style="padding:1rem 1.25rem"><p class="empty-state" style="padding:1rem 0">No assets carry this tag.</p></div>';
      return;
    }
    bodyEl.innerHTML =
      '<div style="padding:1rem 1.25rem">' +
        (rows.length < total
          ? '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.75rem">Showing the first ' + rows.length + ' of ' + total + '.</p>'
          : '') +
        rows.map(_tagAssetsRow).join("") +
      '</div>';
  } catch (err) {
    if (_tagAssetsCurrent !== tagName) return;
    bodyEl.innerHTML = '<p class="empty-state" style="padding:1rem 1.25rem;color:var(--color-danger)">' +
      escapeHtml(err.message || "Failed to load") + '</p>';
  }
}

// ─── Credential usage slide-in ───────────────────────────────────────────────
// Lists the assets a credential reaches, grouped by the tier each one inherits
// it from (asset / class / integration). Models the canonical asset-details
// slide-over (assets.js): append a `.slideover-overlay` to <body>, toggle the
// `.open` class, reuse initSlideoverResize. Clicking an asset hands off via the
// #view=asset:<id> deep link — assets.js is NOT loaded on this page (see the
// wiring comment below).
var _credUsageReturnFocus = null;

function _ensureCredUsagePanelDOM() {
  if (document.getElementById("cred-usage-overlay")) return;
  var overlay = document.createElement("div");
  overlay.id = "cred-usage-overlay";
  overlay.className = "slideover-overlay";
  overlay.innerHTML =
    '<div class="slideover" id="cred-usage-panel">' +
      '<div class="slideover-resize-handle"></div>' +
      '<div class="slideover-header">' +
        '<div class="slideover-header-top">' +
          '<h3 id="cred-usage-title">Credential usage</h3>' +
          '<button class="btn-icon" id="cred-usage-close">&times;</button>' +
        '</div>' +
        '<div class="slideover-meta" id="cred-usage-meta"></div>' +
      '</div>' +
      '<div class="slideover-body" id="cred-usage-body"></div>' +
    '</div>';
  document.body.appendChild(overlay);

  overlay.addEventListener("click", function (e) { if (e.target === overlay) closeCredUsagePanel(); });
  document.getElementById("cred-usage-close").addEventListener("click", closeCredUsagePanel);
  // Escape only when this panel is topmost — the asset panel a row opens
  // stacks over it (wireSlideoverEscape / isTopmostSlideover, app.js).
  wireSlideoverEscape(overlay, closeCredUsagePanel);

  // Click-through to asset details, in place over this panel: PolarisPanels
  // (app.js) loads assets.js on demand on the Server Settings page. The
  // canonical #view=asset:<id> deep link, which processSearchHash() opens on
  // load, stays as the fallback.
  document.getElementById("cred-usage-body").addEventListener("click", function (e) {
    var row = e.target.closest ? e.target.closest("[data-asset-id]") : null;
    if (!row) return;
    var assetId = row.getAttribute("data-asset-id");
    if (!assetId) return;
    if (window.PolarisPanels && typeof window.PolarisPanels.openAsset === "function") {
      window.PolarisPanels.openAsset(assetId);
      return;
    }
    window.location.href = "/assets.html#view=asset:" + encodeURIComponent(assetId);
  });

  if (typeof initSlideoverResize === "function") {
    initSlideoverResize(document.getElementById("cred-usage-panel"), "polaris.panel.width.credusage");
  }
}

function closeCredUsagePanel() {
  var overlay = document.getElementById("cred-usage-overlay");
  if (overlay) overlay.classList.remove("open");
  if (_credUsageReturnFocus && typeof _credUsageReturnFocus.focus === "function") {
    try { _credUsageReturnFocus.focus(); } catch (_) { }
  }
  _credUsageReturnFocus = null;
}

function _credStreamBadges(streams) {
  if (!streams || !streams.length) return "";
  return streams.map(function (s) {
    return '<span style="display:inline-block;font-size:0.68rem;padding:0.05rem 0.4rem;border-radius:0.25rem;' +
      'background:var(--color-bg-tertiary);color:var(--color-text-secondary);margin:0 0.15rem 0.15rem 0;white-space:nowrap">' +
      escapeHtml(s) + '</span>';
  }).join("");
}

function _credUsageAssetRow(a) {
  var label = a.hostname || a.ipAddress || a.assetId;
  var sub = [];
  if (a.ipAddress && a.hostname) sub.push(escapeHtml(a.ipAddress));
  if (a.assetType) sub.push(escapeHtml(a.assetType));
  if (!a.monitored) sub.push('<span style="color:var(--color-text-tertiary)">not monitored</span>');
  return '<div data-asset-id="' + escapeHtml(a.assetId) + '" role="button" tabindex="0" ' +
    'title="Open asset details" ' +
    'style="padding:0.5rem 0.6rem;border:1px solid var(--color-border);border-radius:0.35rem;margin-bottom:0.4rem;cursor:pointer;background:var(--color-surface)">' +
    '<div style="font-weight:500;color:var(--color-accent)">' + escapeHtml(label) + '</div>' +
    (sub.length ? '<div style="font-size:0.78rem;color:var(--color-text-secondary);margin-top:0.1rem">' + sub.join(" · ") + '</div>' : "") +
    (a.streams && a.streams.length ? '<div style="margin-top:0.3rem">' + _credStreamBadges(a.streams) + '</div>' : "") +
    '</div>';
}

function _credUsageSectionHeader(title, count, blurb) {
  return '<div style="margin:1rem 0 0.5rem">' +
    '<h4 style="margin:0 0 0.15rem">' + escapeHtml(title) + ' (' + count + ')</h4>' +
    (blurb ? '<p style="margin:0;font-size:0.78rem;color:var(--color-text-secondary)">' + escapeHtml(blurb) + '</p>' : "") +
    '</div>';
}

async function openCredUsagePanel(credId, credName) {
  _ensureCredUsagePanelDOM();
  _credUsageReturnFocus = document.activeElement;
  var titleEl = document.getElementById("cred-usage-title");
  var metaEl = document.getElementById("cred-usage-meta");
  var bodyEl = document.getElementById("cred-usage-body");
  titleEl.textContent = credName ? credName : "Credential usage";
  metaEl.textContent = "";
  bodyEl.innerHTML = '<p class="empty-state" style="padding:1rem 1.25rem">Loading...</p>';

  raiseSlideover(document.getElementById("cred-usage-overlay"));
  requestAnimationFrame(function () {
    var ov = document.getElementById("cred-usage-overlay");
    ov.classList.add("open");
    var panel = document.getElementById("cred-usage-panel");
    if (panel) panel.focus();
  });

  try {
    var u = await api.credentials.usage(credId);
    var total = u.total || 0;
    metaEl.innerHTML =
      '<span>' + total + ' asset' + (total === 1 ? "" : "s") + ' use this credential</span>';

    if (total === 0 && !u.classRefCount && !u.integrationRefCount) {
      bodyEl.innerHTML =
        '<div style="padding:1rem 1.25rem">' +
          '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.75rem">' +
            'This shows where the credential is configured across the monitor-settings tiers and agent installs — not a live probe trace.' +
          '</p>' +
          '<p class="empty-state" style="padding:1rem 0">No assets use this credential, and it is not referenced by any class or integration setting.</p>' +
        '</div>';
      return;
    }

    var html =
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0.5rem 0 0.25rem">' +
        'Assets are grouped by the tier they inherit this credential from. Click any asset to open its details.' +
      '</p>';

    // Asset level
    if (u.assetLevel && u.assetLevel.length) {
      html += _credUsageSectionHeader("Asset level", u.assetLevel.length, "Configured directly on the asset.");
      html += u.assetLevel.map(_credUsageAssetRow).join("");
    }

    // Class level
    if (u.classLevel && u.classLevel.length) {
      var classCount = u.classLevel.reduce(function (n, g) { return n + g.assets.length; }, 0);
      html += _credUsageSectionHeader("Class level", classCount, "Inherited from a per-class monitor override (integration + asset type).");
      html += u.classLevel.map(function (g) {
        var scope = (g.integrationName || "Manual tier") + " · " + g.assetType;
        return '<div style="margin:0.25rem 0 0.6rem">' +
          '<div style="font-size:0.82rem;font-weight:500;margin-bottom:0.3rem">' + escapeHtml(scope) +
            (g.streams && g.streams.length ? ' <span style="font-weight:400;color:var(--color-text-secondary)">— ' + g.streams.map(escapeHtml).join(", ") + '</span>' : "") +
          '</div>' +
          g.assets.map(_credUsageAssetRow).join("") +
          '</div>';
      }).join("");
    }

    // Integration level
    if (u.integrationLevel && u.integrationLevel.length) {
      var intCount = u.integrationLevel.reduce(function (n, g) { return n + g.assets.length; }, 0);
      html += _credUsageSectionHeader("Integration level", intCount, "Inherited from the integration's default monitor credential.");
      html += u.integrationLevel.map(function (g) {
        return '<div style="margin:0.25rem 0 0.6rem">' +
          '<div style="font-size:0.82rem;font-weight:500;margin-bottom:0.3rem">' + escapeHtml(g.integrationName) + '</div>' +
          g.assets.map(_credUsageAssetRow).join("") +
          '</div>';
      }).join("");
    }

    // Operations — reboots and Polaris Agent install / upgrade / reboot opt-in.
    if (u.operationLevel && u.operationLevel.length) {
      var opCount = u.operationLevel.reduce(function (n, g) { return n + g.assets.length; }, 0);
      html += _credUsageSectionHeader("Operations", opCount, "Used to act on the asset rather than poll it — reboots and agent installs. An asset can also appear under a monitoring tier above.");
      html += u.operationLevel.map(function (g) {
        return '<div style="margin:0.25rem 0 0.6rem">' +
          '<div style="font-size:0.82rem;font-weight:500;margin-bottom:0.3rem">' + escapeHtml(g.label) + '</div>' +
          g.assets.map(_credUsageAssetRow).join("") +
          '</div>';
      }).join("");
    }

    // Config references with no current assets (e.g. a class/integration default
    // pointing here but no asset matches the class yet).
    if (total === 0 && (u.classRefCount || u.integrationRefCount)) {
      var refs = [];
      if (u.classRefCount) refs.push(u.classRefCount + " class override" + (u.classRefCount === 1 ? "" : "s"));
      if (u.integrationRefCount) refs.push(u.integrationRefCount + " integration default" + (u.integrationRefCount === 1 ? "" : "s"));
      html += '<p class="empty-state" style="padding:1rem 0">No assets currently resolve to this credential, but it is referenced by ' +
        refs.join(" and ") + '.</p>';
    }

    bodyEl.innerHTML = '<div style="padding:0.75rem 1.25rem 1.25rem">' + html + '</div>';
  } catch (err) {
    bodyEl.innerHTML = '<p class="empty-state" style="padding:1rem 1.25rem">Error: ' + escapeHtml(err.message) + '</p>';
  }
}

// Launches the Test Connection modal directly from the credentials list,
// without going through the edit modal first. Secrets in the GET payload are
// masked, but the server's /credentials/test endpoint merges real values back
// in via `id`, so the probe sees the actual stored secrets.
async function testCredentialFromList(id) {
  var cred;
  try { cred = await api.credentials.get(id); }
  catch (err) { showToast(err.message, "error"); return; }
  openCredentialTestModal({
    id: cred.id,
    name: cred.name,
    type: cred.type,
    config: cred.config,
    fromList: true,
  });
}

async function openCredentialModal(id, initialState) {
  var cred = null;
  if (id) {
    try { cred = await api.credentials.get(id); }
    catch (err) { showToast(err.message, "error"); return; }
  }
  var isNew = !cred;
  // initialState overrides the fetched-or-default form values; passed by the
  // Test Connection modal's Back button so the operator's in-flight edits
  // (including a freshly-typed password) survive the round-trip.
  var formName   = initialState ? initialState.name   : (cred ? cred.name   : "");
  var formType   = initialState ? initialState.type   : (cred ? cred.type   : "ssh");
  var formConfig = initialState ? initialState.config : (cred ? cred.config : null);
  var title = isNew ? "Add Credential" : ("Edit Credential — " + (cred ? cred.name : ""));
  var body =
    '<div class="form-group"><label>Name</label>' +
      '<input type="text" id="f-cred-name" value="' + escapeHtml(formName) + '" placeholder="e.g. Linux deploy (SSH)">' +
    '</div>' +
    '<div class="form-group"><label>Type</label>' +
      '<select id="f-cred-type"' + (isNew ? '' : ' disabled') + '>' +
        '<option value="ssh"'     + (formType === "ssh"     ? ' selected' : '') + '>SSH</option>' +
        '<option value="winrm"'   + (formType === "winrm"   ? ' selected' : '') + '>WinRM</option>' +
        '<option value="restapi"' + (formType === "restapi" ? ' selected' : '') + '>REST API</option>' +
      '</select>' +
      (isNew ? '<p class="hint">Type cannot be changed after creation.</p>' : '') +
    '</div>' +
    '<div id="cred-type-fields"></div>';
  var footer =
    '<button class="btn btn-secondary" id="btn-cred-test" style="margin-right:auto">Test Connection</button>' +
    '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button class="btn btn-primary" id="btn-cred-save">Save</button>';
  openModal(title, body, footer);

  function renderTypeFields() {
    var t = document.getElementById("f-cred-type").value;
    // New credentials default to verify-ON (2026-06-03 review, H1). SSH
    // host-key pinning is ON for every credential unless it stores
    // verifyHostKey: false (business rule 113), so its box reads checked for
    // an existing credential with no flag. initialState (Back button) always
    // wins so in-flight edits survive.
    var cfg = formConfig || (isNew ? { verifyTls: true, verifyHostKey: true } : {});
    var host = document.getElementById("cred-type-fields");
    if (t === "winrm")        host.innerHTML = credWinrmForm(cfg);
    else if (t === "ssh")     host.innerHTML = credSshForm(cfg);
    else if (t === "restapi") host.innerHTML = credRestApiForm(cfg);
  }
  document.getElementById("f-cred-type").addEventListener("change", function () {
    // Switching type discards the config from the old type — there's no
    // sensible cross-type carryover (SSH key vs WinRM password etc.)
    formConfig = null;
    renderTypeFields();
  });
  renderTypeFields();

  document.getElementById("btn-cred-test").addEventListener("click", function () {
    var name = (document.getElementById("f-cred-name").value || "").trim();
    var selectedType = document.getElementById("f-cred-type").value;
    var config = readCredentialForm(selectedType);
    openCredentialTestModal({
      id: id,
      name: name,
      type: selectedType,
      config: config,
    });
  });

  document.getElementById("btn-cred-save").addEventListener("click", async function () {
    var name = (document.getElementById("f-cred-name").value || "").trim();
    if (!name) { showToast("Name is required", "error"); return; }
    var selectedType = document.getElementById("f-cred-type").value;
    var config = readCredentialForm(selectedType);
    try {
      if (isNew) await api.credentials.create({ name: name, type: selectedType, config: config });
      else await api.credentials.update(id, { name: name, config: config });
      closeModal();
      showToast("Credential saved");
      await loadCredentialsTab();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

// Test Connection modal — opens on top of the credential edit modal (or from a
// row's Test button). The operator types the host to probe; the credential as
// it currently sits in the form is what gets exercised. Back returns to the
// credential modal with the in-flight edits preserved (including a freshly
// typed password) so the result can inform the next save. Charon has no asset
// inventory, so polaris's "choose an existing asset" mode is not carried.
function openCredentialTestModal(state) {
  var typeLabel = credTypeLabel(state.type);
  var title = "Test Credential" + (state.name ? " — " + state.name : "");
  var isRest = state.type === "restapi";
  var body =
    '<p style="font-size:0.85rem;color:var(--color-text-secondary);margin:0 0 0.75rem">' +
      (isRest
        ? 'A REST API credential dials its own <strong>Base URL</strong>; the host below is only recorded with the test. '
        : 'Type the address to test this ' + escapeHtml(typeLabel) + ' credential against. ') +
      'The form values you entered are what gets exercised.' +
    '</p>' +
    '<div class="form-group"><label>IP address or hostname' + (isRest ? ' <span style="font-weight:normal;color:var(--color-text-tertiary)">(optional)</span>' : '') + '</label>' +
      '<input type="text" id="f-cred-test-host" autocomplete="off" spellcheck="false" placeholder="10.20.30.40">' +
      '<p class="hint">Just the host — no scheme, port or path; a pasted URL is refused rather than silently trimmed. Nothing is saved; this only picks the target for one probe.</p>' +
    '</div>' +
    '<div id="f-cred-test-result" style="display:none"></div>';
  var footer =
    (state.fromList ? '' : '<button class="btn btn-secondary" id="btn-cred-test-back" style="margin-right:auto">&larr; Back</button>') +
    '<button class="btn btn-secondary" onclick="closeModal()">Close</button>' +
    '<button class="btn btn-primary" id="btn-cred-test-run"' + (isRest ? '' : ' disabled') + '>Run Test</button>';
  openModal(title, body, footer);

  var hostInput = document.getElementById("f-cred-test-host");
  var resultBox = document.getElementById("f-cred-test-result");
  var runBtn    = document.getElementById("btn-cred-test-run");
  var backBtn   = document.getElementById("btn-cred-test-back");

  function syncRunEnabled() {
    runBtn.disabled = !isRest && !(hostInput.value || "").trim();
  }
  hostInput.addEventListener("input", syncRunEnabled);
  hostInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !runBtn.disabled) { e.preventDefault(); runBtn.click(); }
  });
  setTimeout(function () { hostInput.focus(); }, 0);

  runBtn.addEventListener("click", async function () {
    var typedHost = (hostInput.value || "").trim();
    if (!isRest && !typedHost) return;
    runBtn.disabled = true;
    var origLabel = runBtn.textContent;
    runBtn.textContent = "Testing…";
    resultBox.style.display = "block";
    resultBox.innerHTML = '<p style="font-size:0.85rem;color:var(--color-text-secondary);margin:0.75rem 0 0">Running probe…</p>';
    var body = { type: state.type, config: state.config };
    if (typedHost) body.host = typedHost;
    if (state.id) body.id = state.id;
    try {
      var res = await api.credentials.test(body);
      var ok = !!res.success;
      var color = ok ? 'var(--color-success,#27ae60)' : 'var(--color-danger,#c0392b)';
      var detail = ok
        ? 'Probe answered in ' + (res.responseTimeMs || 0) + ' ms.'
        : (res.error || 'Probe failed (no error returned).');
      resultBox.innerHTML =
        '<div style="margin-top:0.75rem;padding:0.75rem;border:1px solid ' + color + ';border-radius:4px;background:rgba(127,127,127,0.04)">' +
          '<div style="font-weight:600;color:' + color + '">' + (ok ? '✓ Success' : '✗ Failed') + '</div>' +
          '<div style="font-size:0.85rem;margin-top:0.25rem">' + escapeHtml(detail) + '</div>' +
          (res.host ? '<div style="font-size:0.78rem;color:var(--color-text-secondary);margin-top:0.25rem">Host: ' + escapeHtml(res.host) + '</div>' : '') +
        '</div>';
    } catch (err) {
      resultBox.innerHTML =
        '<div style="margin-top:0.75rem;padding:0.75rem;border:1px solid var(--color-danger,#c0392b);border-radius:4px">' +
          '<div style="font-weight:600;color:var(--color-danger,#c0392b)">✗ Failed</div>' +
          '<div style="font-size:0.85rem;margin-top:0.25rem">' + escapeHtml(err.message || "Test request failed") + '</div>' +
        '</div>';
    } finally {
      runBtn.textContent = origLabel;
      syncRunEnabled();
    }
  });

  if (backBtn) {
    backBtn.addEventListener("click", function () {
      openCredentialModal(state.id, { name: state.name, type: state.type, config: state.config });
    });
  }
}

function credWinrmForm(cfg) {
  return (
    '<div class="form-group"><label>Username</label>' +
      '<input type="text" id="f-winrm-user" value="' + escapeHtml(cfg.username || "") + '" placeholder="Administrator">' +
    '</div>' +
    '<div class="form-group"><label>Password</label>' +
      '<input type="password" id="f-winrm-pass" value="' + escapeHtml(cfg.password || "") + '">' +
    '</div>' +
    '<div class="form-group"><label>Port</label>' +
      '<input type="number" id="f-winrm-port" value="' + escapeHtml(String(cfg.port || "")) + '" placeholder="5986" min="1" max="65535">' +
    '</div>' +
    '<div class="form-group">' +
      '<label style="display:flex;align-items:center;gap:8px;cursor:pointer">' +
        '<input type="checkbox" id="f-winrm-https"' + (cfg.useHttps ? " checked" : "") + '>' +
        '<span>Use HTTPS</span>' +
      '</label>' +
    '</div>' +
    '<div class="form-group">' +
      '<label style="display:flex;align-items:center;gap:8px;cursor:pointer">' +
        '<input type="checkbox" id="f-winrm-verifytls"' + (cfg.verifyTls === true ? " checked" : "") + '>' +
        '<span>Verify TLS certificate</span>' +
      '</label>' +
      '<p class="hint">Applies when Use HTTPS is on. WinRM sends the username and password as Basic auth. When checked, the certificate must chain to a trusted CA. When unchecked (a self-signed listener), Charon pins the certificate it sees on the first connection and refuses to send the password if it ever changes; when a certificate is legitimately re-issued, the refusal is logged on the Events page with the setting to clear to trust the new one.</p>' +
    '</div>'
  );
}

function credSshForm(cfg) {
  return (
    '<div class="form-group"><label>Username</label>' +
      '<input type="text" id="f-ssh-user" value="' + escapeHtml(cfg.username || "") + '">' +
    '</div>' +
    '<div class="form-group"><label>Password</label>' +
      '<input type="password" id="f-ssh-pass" value="' + escapeHtml(cfg.password || "") + '">' +
      '<p class="hint">Provide either a password or a private key.</p>' +
    '</div>' +
    '<div class="form-group"><label>Private Key</label>' +
      '<textarea id="f-ssh-key" rows="5" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----">' + escapeHtml(cfg.privateKey || "") + '</textarea>' +
    '</div>' +
    '<div class="form-group"><label>Private Key Passphrase <span style="font-weight:normal;color:var(--color-text-tertiary)">(only if the key is encrypted)</span></label>' +
      '<input type="password" id="f-ssh-passphrase" value="' + escapeHtml(cfg.passphrase || "") + '" autocomplete="new-password">' +
      // Charon: polaris's note about its generated SSH-deployment keys dropped (no such feature here).
      '<p class="hint">Leave blank for an unencrypted key.</p>' +
    '</div>' +
    '<div class="form-group"><label>Port</label>' +
      '<input type="number" id="f-ssh-port" value="' + escapeHtml(String(cfg.port || "")) + '" placeholder="22" min="1" max="65535">' +
    '</div>' +
    '<div class="form-group">' +
      '<label style="display:flex;align-items:center;gap:8px;cursor:pointer">' +
        '<input type="checkbox" id="f-ssh-verifyhostkey"' + (cfg.verifyHostKey !== false ? " checked" : "") + '>' +
        '<span>Verify the server\'s host key</span>' +
      '</label>' +
      '<p class="hint">Recommended. When off, Charon accepts whatever host key is presented, so anything answering on the target\'s address can impersonate it and receive this login. On first connection Charon pins the key it sees and refuses later connections if it changes; if a host is legitimately rebuilt or re-keyed, the refusal is logged on the Events page with the setting to clear to trust the new key.</p>' +
    '</div>' +
    credAllowRebootHTML(cfg,
      "Lets this login run <code>execute reboot</code> on a FortiGate it is set on, restart the FortiSwitches and FortiAPs that FortiGate manages, or reboot a standalone FortiSwitch / FortiAP over its own CLI.")
  );
}

/**
 * The "Allow reboots" opt-in (business rule 115) — one box shared by the two
 * credential kinds that can reboot a FortiGate / FortiSwitch / FortiAP: SSH
 * and REST API token. Off by default; the server refuses it on any other kind
 * and records every flip on the credential's Event.
 */
function credAllowRebootHTML(cfg, what) {
  return '<div class="form-group">' +
    '<label style="display:flex;align-items:center;gap:8px;cursor:pointer">' +
      '<input type="checkbox" id="f-cred-allowreboot"' + (cfg.allowReboot === true ? " checked" : "") + '>' +
      '<span>Allow reboots</span>' +
    '</label>' +
    '<p class="hint">Off by default. ' + what + ' Anyone with Read-Write on Assets can then reboot those devices from the asset’s <strong>Reboot</strong> button, now or on a schedule; FortiGate HA members are always refused. ' +
      'The admin behind the credential also needs System read-write on the device.</p>' +
  '</div>';
}

function credRestApiForm(cfg) {
  return (
    '<div class="form-group"><label>Base URL</label>' +
      '<input type="text" id="f-rest-baseurl" value="' + escapeHtml(cfg.baseUrl || "") + '" placeholder="https://device.example/">' +
      '<p class="hint">Full URL the credential authenticates against, including scheme. Trailing slashes are normalized. ' + 'This is what <strong>Test</strong> dials. When this credential is selected on a monitored device stream, only the token, ' + 'the <em>port</em> and the TLS setting are used — the request goes to that device’s own address, not to this host.</p>' +
    '</div>' +
    '<div class="form-group"><label>API Token</label>' +
      '<input type="password" id="f-rest-token" value="' + escapeHtml(cfg.apiToken || "") + '">' +
      '<p class="hint">Sent as <code>Authorization: Bearer &lt;token&gt;</code>.</p>' +
    '</div>' +
    '<div class="form-group">' +
      '<label style="display:flex;align-items:center;gap:6px;cursor:pointer">' +
        '<input type="checkbox" id="f-rest-verifytls"' + (cfg.verifyTls === true ? " checked" : "") + '>' +
        '<span>Verify TLS certificate</span>' +
      '</label>' +
      '<p class="hint">Off by default to match FortiOS REST behaviour where self-signed device certs are common. Turn on when targeting a host with a real certificate.</p>' +
    '</div>' +
    credAllowRebootHTML(cfg,
      "Lets this token reboot a FortiGate it is set on (FortiOS <code>system/os/reboot</code>), and restart the FortiSwitches and FortiAPs that FortiGate manages.")
  );
}

function readCredentialForm(type) {
  var cfg = _readCredentialFormFields(type);
  // Allow reboots (business rule 115) rides the SSH and REST API forms. Sent
  // on those types every time — an unticked box must clear a stored `true`,
  // since the server merges config onto the stored row.
  var allowReboot = document.getElementById("f-cred-allowreboot");
  if (allowReboot && (type === "ssh" || type === "restapi")) {
    cfg.allowReboot = allowReboot.checked;
  }
  return cfg;
}

function _readCredentialFormFields(type) {
  function num(v) { v = (v || "").trim(); return v ? Number(v) : undefined; }
  if (type === "winrm") {
    var w = {
      username: document.getElementById("f-winrm-user").value,
      password: document.getElementById("f-winrm-pass").value,
      useHttps: document.getElementById("f-winrm-https").checked,
      verifyTls: document.getElementById("f-winrm-verifytls").checked,
    };
    var wp = num(document.getElementById("f-winrm-port").value);
    if (wp !== undefined) w.port = wp;
    return w;
  }
  if (type === "restapi") {
    return {
      baseUrl: (document.getElementById("f-rest-baseurl").value || "").trim(),
      apiToken: document.getElementById("f-rest-token").value,
      verifyTls: document.getElementById("f-rest-verifytls").checked,
    };
  }
  var s = {
    username: document.getElementById("f-ssh-user").value,
    password: document.getElementById("f-ssh-pass").value,
    privateKey: document.getElementById("f-ssh-key").value,
    passphrase: document.getElementById("f-ssh-passphrase").value,
    verifyHostKey: document.getElementById("f-ssh-verifyhostkey").checked,
  };
  var sp = num(document.getElementById("f-ssh-port").value);
  if (sp !== undefined) s.port = sp;
  return s;
}

async function deleteCredential(id, name) {
  var ok = await showConfirm('Delete credential "' + name + '"?');
  if (!ok) return;
  try {
    await api.credentials.delete(id);
    showToast("Credential deleted");
    await loadCredentialsTab();
  } catch (err) {
    showToast(err.message, "error");
  }
}
