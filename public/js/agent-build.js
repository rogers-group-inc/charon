(function () {
  "use strict";

  // ─── Agent build section of the Charon Agent card (Integrations → Agents) ───
  //
  // Ported from polaris public/js/agent-build.js, cut down to what Charon's
  // card does not already have: the build itself (toolchain state, Build /
  // Cancel, live progress), clean-up of old versions, the auto-build switch
  // and optional Windows code signing. The binaries table, push-deployed
  // summary, upgrade-all and server URL stay in agent-cards.js.
  //
  // Renders into #agent-build-body. Port-layer globals (api.serverSettings.*,
  // permAtLeast, showToast, showConfirm, escapeHtml) come from
  // agent-tab-bridge.js.
  //
  // Gates (each route checks its own):
  //   read   GET  /agents/build/inventory|current|:id, /agents/auto-build,
  //               /agents/signing                      serverSettingsSystem:read
  //   write  POST /agents/build, DELETE /agents/build/:id, POST /agents/prune,
  //          PUT /agents/auto-build, PUT /agents/signing,
  //          POST /agents/signing/test                 serverSettingsSystem:write

  var POLL_MS = 2000;
  var _pollTimer = null;
  var _onBuilt = null; // agent-cards.js: reload the binaries table + summary

  function byId(id) { return document.getElementById(id); }
  function canWrite() { return permAtLeast("serverSettingsSystem", "write"); }
  function mib(bytes) { return ((bytes || 0) / (1024 * 1024)).toFixed(1) + " MiB"; }
  function errMsg(err) { return (err && err.message) || "unknown error"; }

  function init(opts) {
    _onBuilt = (opts && opts.onBuilt) || null;
    if (!byId("agent-build-body")) return;
    refresh();
  }

  // One round: inventory + the active build. Re-arms itself while a build runs.
  function refresh() {
    var body = byId("agent-build-body");
    if (!body) return;
    if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = null; }
    Promise.all([
      api.serverSettings.agentBuildInventory(),
      api.serverSettings.agentBuildCurrent().catch(function () { return { current: null, queue: [] }; }),
    ]).then(function (r) {
      if (!byId("agent-build-body")) return;
      render(r[0], r[1]);
    }).catch(function (err) {
      body.innerHTML = '<p class="empty-state" style="padding:0.5rem 0;margin:0">Could not load the agent build state: ' +
        escapeHtml(errMsg(err)) + '</p>';
    });
  }

  function toolchainLine(inv) {
    if (!inv.sourcePresent) {
      return '<span style="color:var(--color-warning)">The agent source is not present on this server, so it cannot build the agent.</span>';
    }
    if (!inv.goAvailable) {
      return '<span style="color:var(--color-warning)">Go is not installed on this server.</span> Install Go ' +
        escapeHtml(inv.goMinimum) + ' or newer to build the agent here.';
    }
    if (inv.goTooOld) {
      return '<span style="color:var(--color-warning)">' + escapeHtml(inv.goVersion || "Go") +
        ' is too old.</span> Building the agent needs Go ' + escapeHtml(inv.goMinimum) + ' or newer.';
    }
    return escapeHtml(inv.goVersion || "Go available");
  }

  function versionLine(inv) {
    var built = inv.manifest && inv.manifest.version;
    if (!built) return 'Not built yet' + (inv.sourceVersion ? ' &mdash; the source is v' + escapeHtml(inv.sourceVersion) : '');
    var out = 'v' + escapeHtml(built);
    if (inv.manifest.builtAt) out += ' <span class="hint">built ' + escapeHtml(formatWhen(inv.manifest.builtAt)) + '</span>';
    if (inv.stale) {
      out += ' <span class="badge badge-warning" style="margin-left:0.4rem">Source is v' + escapeHtml(inv.sourceVersion) + '</span>';
    }
    if (inv.manifest.signed === true) out += ' <span class="badge badge-active" style="margin-left:0.4rem">Signed</span>';
    if (inv.manifest.signed === false) out += ' <span class="badge badge-conflict" style="margin-left:0.4rem">Signing failed</span>';
    return out;
  }

  function formatWhen(iso) {
    if (typeof window.formatDateTime === "function") return window.formatDateTime(iso);
    try { return new Date(iso).toLocaleString(); } catch (_) { return iso; }
  }

  function stepsHtml(build) {
    var icon = { pending: "&#9675;", running: "&#9881;", success: "&#10003;", failed: "&#10007;" };
    var color = { success: "var(--color-success)", failed: "var(--color-danger, #c0392b)", running: "var(--color-text)", pending: "var(--color-text-secondary)" };
    return (build.steps || []).map(function (s) {
      var label = s.platform === "sign" ? "sign " + s.arch : s.platform + "-" + s.arch;
      return '<div style="display:flex;gap:0.5rem;font-size:0.85rem;color:' + (color[s.status] || "inherit") + '">' +
        '<span style="width:1.2rem;text-align:center">' + (icon[s.status] || "") + '</span>' +
        '<code style="flex:0 0 11rem">' + escapeHtml(label) + '</code>' +
        '<span style="flex:1;word-break:break-word">' +
          (s.error ? escapeHtml(s.error) : (s.elapsedMs != null ? (s.elapsedMs / 1000).toFixed(1) + " s" : (s.status === "running" ? "Building..." : ""))) +
        '</span></div>';
    }).join("");
  }

  function activeHtml(snap) {
    var b = snap.current;
    if (!b) return "";
    var queued = (snap.queue || []).length;
    return '<div style="margin-top:0.6rem;padding:0.6rem;border:1px solid var(--color-border);border-radius:6px">' +
      '<div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.4rem">' +
        '<strong style="flex:1">Building v' + escapeHtml(b.version) + ' &mdash; ' + escapeHtml(b.phase) + '</strong>' +
        (canWrite() ? '<button class="btn btn-sm btn-secondary" id="btn-agent-build-cancel" data-build-id="' + escapeHtml(b.buildId) + '">Cancel</button>' : '') +
      '</div>' + stepsHtml(b) +
      (queued ? '<p class="hint" style="margin:0.4rem 0 0">' + queued + ' more build' + (queued === 1 ? '' : 's') + ' queued.</p>' : '') +
    '</div>';
  }

  function render(inv, snap) {
    var body = byId("agent-build-body");
    var building = !!snap.current;
    var old = inv.oldVersions || [];
    var oldBytes = old.reduce(function (n, v) { return n + (v.bytes || 0); }, 0);
    var buildLabel = inv.manifest ? (inv.stale ? "Build v" + (inv.sourceVersion || "") : "Rebuild") : "Build agent";
    var buildBtn = "";
    if (canWrite()) {
      buildBtn = building
        ? '<button class="btn btn-sm btn-secondary" disabled>Building...</button>'
        : '<button class="btn btn-sm btn-primary" id="btn-agent-build"' + (inv.canBuild ? '' : ' disabled') + '>' + escapeHtml(buildLabel) + '</button>';
    }
    body.innerHTML =
      '<div class="db-info-grid" style="margin-bottom:0.5rem">' +
        '<div class="db-info-label">Built version</div><div class="db-info-value">' + versionLine(inv) + '</div>' +
        '<div class="db-info-label">Go toolchain</div><div class="db-info-value">' + toolchainLine(inv) + '</div>' +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">' + buildBtn +
        (old.length
          ? '<span class="hint" style="flex:1;margin:0">' + old.length + ' older version' + (old.length === 1 ? '' : 's') +
              ' on disk (' + mib(oldBytes) + ').</span>' +
            (canWrite() ? '<button class="btn btn-sm btn-secondary" id="btn-agent-prune">Clean up</button>' : '')
          : '<span style="flex:1"></span>') +
      '</div>' +
      activeHtml(snap) +
      '<div id="agent-build-last"></div>' +
      '<div style="margin-top:0.6rem;font-size:0.85rem">' +
        '<label style="display:flex;align-items:center;gap:0.4rem">' +
          '<input type="checkbox" id="agent-auto-build"' + (canWrite() ? '' : ' disabled') + '> ' +
          'Rebuild automatically after an update changes the agent version' +
        '</label>' +
      '</div>' +
      '<div id="agent-signing"></div>';

    wire(inv, snap);
    loadAutoBuild();
    loadSigning(inv);
    if (building) _pollTimer = setTimeout(function () { pollBuild(snap.current.buildId); }, POLL_MS);
  }

  // While a build runs, follow it by id so the final state (complete / failed)
  // is seen even though /current goes null the moment it ends.
  function pollBuild(buildId) {
    api.serverSettings.agentBuildStatus(buildId).then(function (b) {
      if (!byId("agent-build-body")) return;
      if (b.phase === "complete" || b.phase === "failed" || b.phase === "cancelled") {
        if (b.phase === "complete") showToast("Agent v" + b.version + " built", "success");
        else if (b.phase === "failed") showToast("Agent build failed: " + (b.error || "unknown error"), "error");
        else showToast("Agent build cancelled", "success");
        refreshThen(function () { showLast(b); });
        if (b.phase === "complete" && _onBuilt) _onBuilt();
        return;
      }
      refresh();
    }).catch(function () { refresh(); });
  }

  function refreshThen(fn) {
    refresh();
    setTimeout(fn, 600);
  }

  function showLast(b) {
    var slot = byId("agent-build-last");
    if (!slot || b.phase === "complete") return;
    slot.innerHTML = '<div style="margin-top:0.6rem;padding:0.6rem;border:1px solid var(--color-border);border-radius:6px">' +
      '<strong>Last build (v' + escapeHtml(b.version) + '): ' + escapeHtml(b.phase) + '</strong>' +
      (b.error ? '<p class="hint" style="margin:0.3rem 0;word-break:break-word">' + escapeHtml(b.error) + '</p>' : '') +
      stepsHtml(b) + '</div>';
  }

  function wire(inv, snap) {
    var build = byId("btn-agent-build");
    if (build) {
      build.addEventListener("click", function () {
        build.disabled = true;
        api.serverSettings.agentBuildStart().then(function (r) {
          showToast(r.queuePosition ? "Build queued (position " + r.queuePosition + ")" : "Building agent v" + r.version, "success");
          refresh();
        }).catch(function (err) {
          showToast("Could not start the build: " + errMsg(err), "error");
          build.disabled = false;
        });
      });
    }
    var cancel = byId("btn-agent-build-cancel");
    if (cancel) {
      cancel.addEventListener("click", function () {
        cancel.disabled = true;
        api.serverSettings.agentBuildCancel(cancel.getAttribute("data-build-id")).then(refresh).catch(function (err) {
          showToast("Could not cancel the build: " + errMsg(err), "error");
          refresh();
        });
      });
    }
    var prune = byId("btn-agent-prune");
    if (prune) {
      prune.addEventListener("click", function () {
        showConfirm("Remove older agent versions from this server?\n\nThe current version, any version a push deployment last installed, and the " +
          "most recent few are kept.").then(function (ok) {
          if (!ok) return;
          prune.disabled = true;
          api.serverSettings.agentPrune().then(function (r) {
            var n = (r.removed || []).length;
            showToast(n ? "Removed " + n + " old version" + (n === 1 ? "" : "s")
              : "Nothing to remove — every older version is in use or among the " + (r.keepLastN || 0) + " most recent", "success");
            refresh();
          }).catch(function (err) {
            showToast("Clean up failed: " + errMsg(err), "error");
            prune.disabled = false;
          });
        });
      });
    }
  }

  function loadAutoBuild() {
    var box = byId("agent-auto-build");
    if (!box) return;
    api.serverSettings.agentAutoBuildGet().then(function (r) {
      box.checked = !!(r && r.enabled);
      box.addEventListener("change", function () {
        var want = box.checked;
        api.serverSettings.agentAutoBuildSet(want).then(function () {
          showToast("Automatic rebuild " + (want ? "on" : "off"), "success");
        }).catch(function (err) {
          box.checked = !want;
          showToast("Could not save: " + errMsg(err), "error");
        });
      });
    }).catch(function () { box.disabled = true; });
  }

  // ─── Code signing (optional) ───────────────────────────────────────────────

  function loadSigning() {
    var slot = byId("agent-signing");
    if (!slot) return;
    api.serverSettings.agentSigningGet().then(function (r) {
      var cfg = (r && r.config) || {};
      var av = (r && r.availability) || {};
      var fail = r && r.lastFailure;
      var w = canWrite();
      var dis = w ? '' : ' disabled';
      var state = !cfg.enabled ? 'Off'
        : (av.ok ? '<span style="color:var(--color-success)">Ready</span>'
                 : '<span style="color:var(--color-warning)">' + escapeHtml(av.error || "Not ready") + '</span>');
      slot.innerHTML =
        '<details style="margin-top:0.75rem;padding-top:0.5rem;border-top:1px solid var(--color-border);font-size:0.85rem">' +
          '<summary style="cursor:pointer;color:var(--color-text-secondary)">Windows code signing: ' + state + '</summary>' +
          '<p class="hint" style="margin:0.5rem 0">Optional. Signs the two Windows binaries during the build with a code-signing ' +
            'certificate from your own CA (a PKCS#12 keystore on this server), so managed endpoints can allow the agent by ' +
            'publisher. Needs a Java runtime and the jsign jar on the server. If signing fails the build still completes, ' +
            'unsigned.</p>' +
          (fail ? '<p style="margin:0.4rem 0;color:var(--color-warning)">Last signing failure (v' + escapeHtml(fail.version) + ', ' +
            escapeHtml(formatWhen(fail.at)) + '): ' + escapeHtml(fail.error) + '</p>' : '') +
          '<div class="charon-agent-signing" style="display:grid;grid-template-columns:11rem 1fr;gap:0.4rem 0.6rem;align-items:center">' +
            '<label for="agent-sign-enabled">Sign Windows binaries</label>' +
            '<div><input type="checkbox" id="agent-sign-enabled"' + (cfg.enabled ? ' checked' : '') + dis + '></div>' +
            '<label for="agent-sign-keystore">Keystore path</label>' +
            '<input type="text" id="agent-sign-keystore" value="' + escapeHtml(cfg.keystorePath || "") + '" placeholder="/etc/charon/codesign.pfx"' + dis + '>' +
            '<label for="agent-sign-password">Keystore password</label>' +
            '<input type="password" id="agent-sign-password" autocomplete="new-password" value="' + escapeHtml(cfg.keystorePassword || "") + '"' + dis + '>' +
            '<label for="agent-sign-alias">Key alias</label>' +
            '<input type="text" id="agent-sign-alias" value="' + escapeHtml(cfg.alias || "") + '" placeholder="only when the keystore holds several"' + dis + '>' +
            '<label for="agent-sign-tsa">Timestamp URL</label>' +
            '<input type="text" id="agent-sign-tsa" value="' + escapeHtml(cfg.tsaUrl || "") + '"' + dis + '>' +
          '</div>' +
          (w ? '<div style="display:flex;gap:0.5rem;margin-top:0.6rem">' +
                 '<button class="btn btn-sm btn-secondary" id="btn-agent-sign-save">Save</button>' +
                 '<button class="btn btn-sm btn-secondary" id="btn-agent-sign-test">Test</button>' +
               '</div>' : '') +
        '</details>';
      var save = byId("btn-agent-sign-save");
      if (save) {
        save.addEventListener("click", function () {
          save.disabled = true;
          api.serverSettings.agentSigningSet({
            enabled: byId("agent-sign-enabled").checked,
            keystorePath: byId("agent-sign-keystore").value.trim(),
            keystorePassword: byId("agent-sign-password").value,
            alias: byId("agent-sign-alias").value.trim(),
            tsaUrl: byId("agent-sign-tsa").value.trim(),
          }).then(function () {
            showToast("Code signing settings saved", "success");
            loadSigning();
          }).catch(function (err) {
            showToast("Could not save: " + errMsg(err), "error");
            save.disabled = false;
          });
        });
      }
      var test = byId("btn-agent-sign-test");
      if (test) {
        test.addEventListener("click", function () {
          test.disabled = true;
          api.serverSettings.agentSigningTest().then(function (t) {
            showToast(t.message || (t.ok ? "Ready" : "Not ready"), t.ok ? "success" : "error");
          }).catch(function (err) {
            showToast("Test failed: " + errMsg(err), "error");
          }).then(function () { test.disabled = false; });
        });
      }
    }).catch(function () { slot.innerHTML = ""; });
  }

  window.CharonAgentBuild = { init: init, refresh: refresh };
})();
