/**
 * public/js/user-devices.js — the browsers an account has signed in from
 * (business rule 20; ported from polaris rule 212). Global: CharonDevices.
 *
 * Two surfaces, one table:
 *   - openForUser(user, opts): the Users page's per-account Browsers
 *     slide-over (admin view, /users/:id/devices; acts need users:write,
 *     Approve / Reject / Issue enrollment code need the approver list).
 *   - openMine(): the account menu's "My browsers" dialog (/auth/devices, any
 *     signed-in account, every auth mode — browsers are Charon's own).
 *
 * Two verbs: Sign out (end the browser's sessions, keep the browser) and
 * Remove browser (also forget it, so its next sign-in counts as new). The
 * browser the caller is on is never a target — the server refuses it, and the
 * menu says why.
 *
 * Hovering a browser's name shows its thumbprint (what tells two "Chrome on
 * Windows" rows apart) in a hover card the pointer can move into; the
 * thumbprint and the Last address cell copy on click (the .copy-cell look).
 * The Endpoint column (the enrolled Charon endpoint whose current address is
 * the browser's last address) is drawn only when the response says the caller
 * may read endpoints (`endpoints: true`); its name links to the Endpoints page.
 *
 * BOTH CLIENT LAYERS. users.html runs the polaris-port layer (settings-api.js'
 * `api`, settings-ui.js' buildOverlay / showConfirm / formatDate); every other
 * page runs the Charon layer (api.js' window.api, app.js' window.Charon), and
 * app.js lazy-loads this file there for the account menu's "My browsers". So
 * this module carries its own HTTP helper (fetch + the charon_csrf header,
 * errors with .status / .data — the shape both layers throw) and uses each UI
 * helper when the page has it, a small local stand-in when it does not. It
 * needs only row-menu.js (showRowMenu) and display-time.js (timeAgo,
 * formatDateTime), which every app page loads. Nothing runs until a surface
 * is opened.
 */

(function () {
  "use strict";

  // ─── Layer adapter ────────────────────────────────────────────────────────

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }

  /** One request, either layer: JSON in and out, errors carry status + data. */
  function http(method, path, body) {
    var init = { method: method, headers: {}, credentials: "same-origin" };
    if (method !== "GET") {
      var csrf = readCookie("charon_csrf");
      if (csrf) init.headers["X-CSRF-Token"] = csrf;
    }
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch("/api/v1" + path, init).then(function (res) {
      if (res.status === 401) {
        if (location.pathname !== "/login.html") location.href = "/login.html";
        throw Object.assign(new Error("Not signed in"), { status: 401 });
      }
      return res.text().then(function (text) {
        var data = null;
        if (text) { try { data = JSON.parse(text); } catch (_) { data = null; } }
        if (!res.ok) {
          var err = new Error((data && data.error) || "Request failed (" + res.status + ")");
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function enc(v) { return encodeURIComponent(v); }

  var API = {
    adminList: function (uid) { return http("GET", "/users/" + enc(uid) + "/devices"); },
    adminSignOut: function (uid, id) { return http("POST", "/users/" + enc(uid) + "/devices/" + enc(id) + "/sign-out", {}); },
    adminRemove: function (uid, id) { return http("DELETE", "/users/" + enc(uid) + "/devices/" + enc(id)); },
    adminRename: function (uid, id, name) { return http("PATCH", "/users/" + enc(uid) + "/devices/" + enc(id), { name: name }); },
    adminSignOutAll: function (uid) { return http("POST", "/users/" + enc(uid) + "/devices/sign-out-all", {}); },
    mine: function () { return http("GET", "/auth/devices"); },
    mySignOut: function (id) { return http("POST", "/auth/devices/" + enc(id) + "/sign-out", {}); },
    myRemove: function (id) { return http("DELETE", "/auth/devices/" + enc(id)); },
    myRename: function (id, name) { return http("PATCH", "/auth/devices/" + enc(id), { name: name }); },
    mySignOutOthers: function () { return http("POST", "/auth/devices/sign-out-others", {}); },
    device: function (id) { return http("GET", "/devices/" + enc(id)); },
    approve: function (id, replaceId) { return http("POST", "/devices/" + enc(id) + "/approve", replaceId ? { replaceDeviceId: replaceId } : {}); },
    reject: function (id) { return http("POST", "/devices/" + enc(id) + "/reject", {}); },
    issueCode: function (userId) { return http("POST", "/devices/enrollment-codes", { userId: userId }); },
  };

  function toast(msg, kind) {
    if (typeof window.showToast === "function") window.showToast(msg, kind);
    else if (window.Charon && typeof window.Charon.toast === "function") window.Charon.toast(msg, kind);
  }

  function copyText(text) {
    if (typeof window.copyTextToClipboard === "function") return window.copyTextToClipboard(text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    }
    return Promise.resolve(false);
  }

  function fullTime(v) { return typeof window.formatDateTime === "function" ? window.formatDateTime(v) : String(v); }
  function when(v) {
    if (!v) return "—";
    var ago = typeof window.timeAgo === "function" ? window.timeAgo(v) : "";
    var full = fullTime(v);
    return '<span title="' + esc(full) + '">' + esc(ago || full) + "</span>";
  }
  function day(v) {
    if (!v) return "—";
    return typeof window.formatDate === "function" ? esc(window.formatDate(v)) : esc(String(v).slice(0, 10));
  }

  /**
   * A stacked dialog: settings-ui.js' buildOverlay where the page has it, else
   * the same .modal-overlay markup with Escape / backdrop / close wiring.
   * Returns { overlay, dialog, close }.
   */
  function overlay(z, title, bodyHtml, footerHtml, onClose, wide) {
    if (typeof window.buildOverlay === "function") return window.buildOverlay(z, title, bodyHtml, footerHtml, onClose, wide);
    var ov = document.createElement("div");
    ov.className = "modal-overlay";
    ov.style.zIndex = String(z);
    ov.innerHTML =
      '<div class="modal' + (wide ? " modal-large" : " modal-wide") + '" role="dialog" aria-modal="true" tabindex="-1">' +
        '<div class="modal-header"><h3>' + esc(title) + "</h3>" +
          '<button class="btn-icon modal-close" type="button" aria-label="Close dialog">&times;</button></div>' +
        '<div class="modal-body">' + bodyHtml + "</div>" +
        '<div class="modal-footer">' + footerHtml + "</div>" +
      "</div>";
    document.body.appendChild(ov);
    var dialog = ov.querySelector(".modal");
    var prevFocus = document.activeElement;
    var closed = false;
    function onKey(e) { if (e.key === "Escape") close(); }
    function close() {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      ov.classList.remove("open");
      setTimeout(function () { if (ov.parentNode) ov.remove(); }, 300);
      if (prevFocus && typeof prevFocus.focus === "function") { try { prevFocus.focus(); } catch (_) { /* gone */ } }
      if (onClose) onClose();
    }
    document.addEventListener("keydown", onKey, true);
    ov.querySelector(".modal-close").addEventListener("click", close);
    ov.addEventListener("click", function (e) { if (e.target === ov) close(); });
    requestAnimationFrame(function () { ov.classList.add("open"); try { dialog.focus(); } catch (_) { /* fine */ } });
    return { overlay: ov, dialog: dialog, close: close };
  }

  function confirmBox(message) {
    if (typeof window.showConfirm === "function") return window.showConfirm(message);
    return new Promise(function (resolve) {
      var settled = false;
      var dlg = overlay(1300, "Confirm",
        '<p style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap;margin:0">' + esc(message) + "</p>",
        '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-danger" data-pd="ok">Confirm</button>',
        function () { if (!settled) { settled = true; resolve(false); } });
      dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
      dlg.dialog.querySelector('[data-pd="ok"]').addEventListener("click", function () { settled = true; dlg.close(); resolve(true); });
    });
  }

  /**
   * The slide-over skeleton (polaris buildSlideover's DOM, which styles.css
   * styles): agent-tab-bridge.js' builder where loaded, else this one.
   */
  function slideover(opts) {
    if (typeof window.buildSlideover === "function") return window.buildSlideover(opts);
    var p = opts.prefix;
    var ov = document.createElement("div");
    ov.id = p + "-overlay";
    ov.className = "slideover-overlay";
    ov.innerHTML =
      '<div class="slideover" id="' + opts.id + '" role="dialog" aria-labelledby="' + p + '-title" tabindex="-1">' +
        '<div class="slideover-resize-handle"></div>' +
        '<div class="slideover-header">' +
          '<div class="slideover-header-top"><h3 id="' + p + '-title">' + esc(opts.title) + "</h3>" +
            '<div class="slideover-header-actions">' + opts.headerActions + "</div>" +
            '<button class="btn-icon" id="' + p + '-close" title="Close" aria-label="Close">&times;</button></div>' +
          '<div class="slideover-meta" id="' + p + '-meta"></div>' +
        "</div>" +
        '<div class="slideover-body" id="' + p + '-body">' + opts.bodyHTML + "</div>" +
        '<div class="slideover-footer" id="' + p + '-footer">' + opts.footer + "</div>" +
      "</div>";
    document.body.appendChild(ov);
    var panel = ov.firstChild;
    function close() { ov.classList.remove("open"); }
    ov.addEventListener("click", function (e) { if (e.target === ov) close(); });
    ov.querySelector("#" + p + "-close").addEventListener("click", close);
    if (typeof window.wireSlideoverEscape === "function") window.wireSlideoverEscape(ov, close);
    else document.addEventListener("keydown", function (e) { if (e.key === "Escape" && ov.classList.contains("open")) close(); });
    if (opts.resizeKey && typeof window.initSlideoverResize === "function") window.initSlideoverResize(panel, opts.resizeKey);
    return {
      overlay: ov,
      panel: panel,
      open: function () {
        if (typeof window.raiseSlideover === "function") window.raiseSlideover(ov);
        if (typeof window.revealOverlay === "function") window.revealOverlay(ov);
        else requestAnimationFrame(function () { ov.classList.add("open"); });
      },
      close: close,
    };
  }

  // ─── Sources ──────────────────────────────────────────────────────────────

  /** The source a surface reads and acts through. */
  function adminSource(user) {
    return {
      list: function () { return API.adminList(user.id); },
      signOut: function (d) { return API.adminSignOut(user.id, d.id); },
      remove: function (d) { return API.adminRemove(user.id, d.id); },
      rename: function (d, name) { return API.adminRename(user.id, d.id, name); },
      signOutAll: function () { return API.adminSignOutAll(user.id); },
    };
  }
  function selfSource() {
    return {
      list: function () { return API.mine(); },
      signOut: function (d) { return API.mySignOut(d.id); },
      remove: function (d) { return API.myRemove(d.id); },
      rename: function (d, name) { return API.myRename(d.id, name); },
      signOutAll: function () { return API.mySignOutOthers(); },
    };
  }

  // ─── The table ────────────────────────────────────────────────────────────

  function statusBadge(d) {
    // De-registered after going unused longer than the lifetime.
    if (d.lapsedAt) {
      return '<span class="badge badge-expired" title="' + esc("Not used for too long; de-registered " + fullTime(d.lapsedAt) + ". It has to register again.") + '">Expired</span>';
    }
    // Waiting for approval, or a request that waited too long (it can no
    // longer be approved; the person asks again).
    if (d.status === "pending") {
      return d.expired
        ? '<span class="badge badge-expired" title="Not approved in time; the browser has to request again">Request expired</span>'
        : '<span class="badge badge-reserved" title="Waiting for an approver">Pending</span>';
    }
    return d.signedIn
      ? '<span class="badge badge-active" title="' + esc(d.sessionCount + " live session" + (d.sessionCount === 1 ? "" : "s")) + '">Signed in</span>'
      : '<span class="badge badge-released">Signed out</span>';
  }

  function copyCellHTML(value) {
    return '<span class="mono copy-cell" title="Click to copy" data-copy="' + esc(value) + '">' + esc(value) + "</span>";
  }

  /** Copy a .copy-cell's value: flash it and say so. */
  function copyCell(el) {
    var text = el.getAttribute("data-copy");
    if (!text) return;
    copyText(text).then(function (ok) {
      if (!ok) { toast("Could not copy to the clipboard", "error"); return; }
      el.classList.add("copy-cell-flash");
      setTimeout(function () { el.classList.remove("copy-cell-flash"); }, 600);
      toast("Copied " + text, "success");
    });
  }

  /**
   * The Endpoint column. The Endpoints page has no detail view; the link opens
   * it with ?id=<id>, which scrolls to and highlights that endpoint's row.
   */
  function endpointCell(d) {
    if (!d.endpoint || !d.endpoint.id) return "<td>—</td>";
    return '<td><a class="dep-tree-link" href="/endpoints.html?id=' + esc(enc(d.endpoint.id)) + '" title="Open this endpoint">' +
      esc(d.endpoint.name || d.endpoint.id) + "</a></td>";
  }

  // --- The name's hover card ------------------------------------------------
  // One card on <body> (a slide-over's transform would otherwise re-anchor a
  // position:fixed child), styled as the polaris MAC hover card. It shows after
  // a short delay, stays while the pointer is on the name or the card, and goes
  // 100 ms after it leaves both, so the thumbprint can be clicked.

  var _tip = null, _tipShowTimer = null, _tipHideTimer = null;
  var TIP_SHOW_DELAY = 300;

  function tipHTML(d) {
    return '<div class="mac-tooltip-header">Browser</div>' +
      '<div class="mac-tooltip-row"><span>Thumbprint</span>' + copyCellHTML(d.thumbprint || "") + "</div>" +
      (d.name ? '<div class="mac-tooltip-row"><span>Detected as</span><span>' + esc(d.label) + "</span></div>" : "");
  }

  function ensureTip() {
    if (_tip) return _tip;
    _tip = document.createElement("div");
    _tip.className = "mac-tooltip";
    _tip.setAttribute("role", "tooltip");
    _tip.style.minWidth = "0";
    _tip.addEventListener("mouseenter", function () { clearTimeout(_tipHideTimer); });
    _tip.addEventListener("mouseleave", scheduleHideTip);
    _tip.addEventListener("click", function (e) {
      var cell = e.target.closest(".copy-cell");
      if (!cell) return;
      e.stopPropagation();
      copyCell(cell);
    });
    document.body.appendChild(_tip);
    return _tip;
  }

  function showTip(trigger, d) {
    if (!d.thumbprint || !trigger.isConnected) return;
    clearTimeout(_tipHideTimer);
    var tip = ensureTip();
    tip.innerHTML = tipHTML(d);
    tip.style.visibility = "hidden";
    tip.classList.add("mac-tooltip-visible");
    var r = trigger.getBoundingClientRect();
    var h = tip.offsetHeight, w = tip.offsetWidth;
    var above = r.top - h - 8;
    tip.style.top = (above < 8 ? r.bottom + 8 : above) + "px";
    tip.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + "px";
    tip.style.visibility = "";
  }

  function scheduleHideTip() {
    clearTimeout(_tipShowTimer);
    clearTimeout(_tipHideTimer);
    _tipHideTimer = setTimeout(hideTip, 100);
  }

  function hideTip() {
    clearTimeout(_tipShowTimer);
    clearTimeout(_tipHideTimer);
    if (_tip) _tip.classList.remove("mac-tooltip-visible");
  }

  /** The table. Every server string goes through esc(). */
  function tableHTML(devices, opts) {
    if (!devices.length) {
      return '<div class="table-wrapper"><table><tbody><tr><td class="empty-state">' +
        esc(opts.emptyText || "No browsers yet. A browser is recorded the first time it signs in.") +
        "</td></tr></tbody></table></div>";
    }
    var rows = devices.map(function (d) {
      var current = d.isCurrent ? ' <span class="badge badge-readonly">This browser</span>' : "";
      // No title on the name: the hover card carries the thumbprint and, for
      // a renamed browser, the label it was detected as.
      return '<tr data-row-menu-row data-device-id="' + esc(d.id) + '"' + (d.lapsedAt ? ' class="pd-lapsed"' : "") + ">" +
        '<td><button type="button" class="row-menu-trigger device-menu" data-device-id="' + esc(d.id) + '"' +
          ' aria-haspopup="menu" aria-expanded="false">' + esc(d.displayName) + "</button>" + current + "</td>" +
        "<td>" + statusBadge(d) + "</td>" +
        (opts.showThumbprint ? "<td>" + (d.thumbprint ? copyCellHTML(d.thumbprint) : "—") + "</td>" : "") +
        "<td>" + when(d.lastSeenAt) + "</td>" +
        "<td>" + (d.lastIp ? copyCellHTML(d.lastIp) : "—") + "</td>" +
        (opts.showEndpoint ? endpointCell(d) : "") +
        (opts.showFirstSeen ? "<td>" + day(d.firstSeenAt) + "</td>" : "") +
        "</tr>";
    }).join("");
    return '<div class="table-wrapper"><table>' +
      "<thead><tr><th>Browser</th>" +
      '<th style="width:130px">Status</th>' +
      (opts.showThumbprint ? '<th style="width:110px">Thumbprint</th>' : "") +
      '<th style="width:120px">Last seen</th>' +
      '<th style="width:130px">Last address</th>' +
      (opts.showEndpoint ? '<th style="width:160px">Endpoint</th>' : "") +
      (opts.showFirstSeen ? '<th style="width:110px">First seen</th>' : "") +
      "</tr></thead><tbody>" + rows + "</tbody></table></div>";
  }

  // ─── Dialogs ──────────────────────────────────────────────────────────────

  /** Rename in a stacked dialog (z 1300) so the surface underneath keeps its DOM. */
  function promptRename(device, source, onDone) {
    var dlg = overlay(1300, "Rename browser",
      '<div class="form-group"><label for="pd-rename-input">Name</label>' +
        '<input type="text" id="pd-rename-input" maxlength="80" value="' + esc(device.name || "") + '" placeholder="' + esc(device.label) + '">' +
        '<div class="hint">Leave it blank to go back to "' + esc(device.label) + '".</div></div>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-primary" data-pd="save">Save</button>');
    var input = dlg.dialog.querySelector("#pd-rename-input");
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    function save() {
      var name = (input.value || "").trim();
      source.rename(device, name || null)
        .then(function () { dlg.close(); toast("Browser renamed", "success"); onDone(); })
        .catch(function (err) { toast("Could not rename: " + ((err && err.message) || err), "error"); });
    }
    dlg.dialog.querySelector('[data-pd="save"]').addEventListener("click", save);
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); save(); } });
  }

  function confirmRemove(device, whoseText, source, onDone) {
    var dlg = overlay(1300, "Remove browser",
      '<p style="margin:0 0 0.75rem">Remove <strong>' + esc(device.displayName) + "</strong> from " + esc(whoseText) + " browsers?</p>" +
      '<ul style="margin:0 0 0.75rem;padding-left:1.1rem;line-height:1.6">' +
        "<li>Its sessions end now, so it has to sign in again.</li>" +
        "<li>Charon forgets it, so its next sign-in counts as a new browser.</li>" +
      "</ul>" +
      '<p class="hint" style="margin:0">To end its sessions but keep it as a known browser, use Sign out instead.</p>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-danger" data-pd="ok">Remove browser</button>');
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    dlg.dialog.querySelector('[data-pd="ok"]').addEventListener("click", function () {
      source.remove(device)
        .then(function () { dlg.close(); toast("Removed " + device.displayName, "success"); onDone(); })
        .catch(function (err) { toast("Could not remove: " + ((err && err.message) || err), "error"); });
    });
  }

  /** The keyboard and touch route to the thumbprint the hover card shows. */
  function copyThumbprintItem(device) {
    return { label: "Copy thumbprint", onSelect: function () {
      copyText(device.thumbprint).then(function (ok) {
        toast(ok ? "Copied " + device.thumbprint : "Could not copy to the clipboard", ok ? "success" : "error");
      });
    } };
  }

  /**
   * Approve, in a stacked confirmation that repeats the thumbprint: the person
   * who asked reads theirs from the browser's screen, and this is where the two
   * are matched — a stray click must not admit a browser. At the owner's limit
   * GET /devices/:id lists their browsers, least recently used first; approving
   * de-registers the one chosen (preselected: the first).
   */
  function confirmApprove(device, ctx) {
    API.device(device.id).then(function (res) { return (res && res.device) || {}; }, function () { return {}; })
      .then(function (detail) { openApprove(device, ctx, detail.atLimit ? (detail.ownerBrowsers || []) : []); });
  }

  function openApprove(device, ctx, others) {
    var pick = others.length
      ? '<p style="margin:0 0 0.4rem">' + esc(ctx.whoText) + " already has " + others.length + " registered browsers, the most allowed. Choose one to de-register:</p>" +
        others.map(function (b, i) {
          return '<label class="al-pick"><input type="radio" name="pd-replace" value="' + esc(b.id) + '"' + (i === 0 ? " checked" : "") + ">" +
            "<span><strong>" + esc(b.displayName) + "</strong></span>" +
            '<span class="al-when">Last used ' + esc(typeof window.timeAgo === "function" ? window.timeAgo(b.lastSeenAt) : b.lastSeenAt) + "</span></label>";
        }).join("") + '<div style="height:.75rem"></div>'
      : "";
    var dlg = overlay(1300, "Approve " + device.displayName + "?",
      '<p style="margin:0 0 0.75rem">Approve <strong>' + esc(device.displayName) + "</strong> for " + esc(ctx.whoText) + "?</p>" +
      '<p style="margin:0 0 0.75rem">Thumbprint ' + copyCellHTML(device.thumbprint || "") + "</p>" +
      pick +
      '<p class="hint" style="margin:0">Check it matches the thumbprint on their screen. Once approved, the browser can see everything this account can.</p>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-primary" data-pd="ok">Approve</button>');
    function chosen() {
      var r = dlg.dialog.querySelector('input[name="pd-replace"]:checked');
      return r ? others.find(function (b) { return b.id === r.value; }) || null : null;
    }
    function okLabel() { var b = chosen(); return b ? "De-register " + b.displayName + " and approve" : "Approve"; }
    var okBtn = dlg.dialog.querySelector('[data-pd="ok"]');
    okBtn.textContent = okLabel();
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    dlg.dialog.addEventListener("click", function (e) {
      var cell = e.target.closest(".copy-cell");
      if (cell) copyCell(cell);
    });
    dlg.dialog.addEventListener("change", function (e) {
      if (e.target && e.target.name === "pd-replace") okBtn.textContent = okLabel();
    });
    okBtn.addEventListener("click", function () {
      var b = chosen();
      okBtn.disabled = true;
      API.approve(device.id, b ? b.id : null)
        .then(function () {
          dlg.close();
          toast("Approved " + device.displayName + (b ? "; de-registered " + b.displayName : ""), "success");
          ctx.reload();
        })
        .catch(function (err) {
          okBtn.disabled = false;
          toast("Could not approve: " + ((err && err.message) || err), "error");
        });
    });
  }

  function confirmReject(device, ctx) {
    confirmBox("Reject " + device.displayName + " for " + ctx.whoText + "? It stays unable to see anything; the person can ask again.").then(function (ok) {
      if (!ok) return;
      API.reject(device.id)
        .then(function () { toast("Rejected " + device.displayName, "success"); ctx.reload(); })
        .catch(function (err) { toast("Could not reject: " + ((err && err.message) || err), "error"); });
    });
  }

  var NOT_APPROVER = "Only the approvers set in Users › Authentication › Browser Registration can approve";

  /** A pending request's menu. Approve is the primary verb. */
  function pendingMenuItems(device, ctx) {
    var items = [];
    if (!ctx.canApprove) {
      items.push({ label: "Approve", disabled: true, title: NOT_APPROVER });
    } else if (device.expired) {
      items.push({ label: "Approve", disabled: true, title: "This request has expired. Ask them to request again, or issue an enrollment code." });
    } else {
      items.push({ label: "Approve", primary: true, onSelect: function () { confirmApprove(device, ctx); } });
    }
    if (device.thumbprint) items.push(copyThumbprintItem(device));
    items.push({ separator: true });
    items.push(ctx.canApprove
      ? { label: "Reject", danger: true, onSelect: function () { confirmReject(device, ctx); } }
      : { label: "Reject", danger: true, disabled: true, title: NOT_APPROVER });
    return items;
  }

  function menuItems(device, ctx) {
    // The admin slide-over approves; My browsers treats its own pending
    // browsers like any other (Rename / Remove withdraws the request).
    if (device.status === "pending" && ctx.admin) return pendingMenuItems(device, ctx);
    // An expired browser has no sessions and can't be renamed back to life:
    // it can only be taken off the list.
    if (device.lapsedAt) {
      var lapsed = [];
      if (device.thumbprint) lapsed.push(copyThumbprintItem(device));
      lapsed.push({ separator: true });
      lapsed.push(ctx.canWrite
        ? { label: "Remove browser", danger: true, onSelect: function () {
            ctx.source.remove(device)
              .then(function () { toast("Removed " + device.displayName, "success"); ctx.reload(); })
              .catch(function (err) { toast("Could not remove: " + ((err && err.message) || err), "error"); });
          } }
        : { label: "Remove browser", danger: true, disabled: true, title: "Needs Users Read-Write" });
      return lapsed;
    }
    var currentTitle = "This is the browser you are using. Sign out from the account menu instead.";
    if (!ctx.canWrite) {
      var ro = [{ label: "Rename", disabled: true, title: "Needs Users Read-Write" }];
      if (device.thumbprint) ro.unshift(copyThumbprintItem(device));
      return ro;
    }
    var items = [
      { label: "Rename", onSelect: function () { promptRename(device, ctx.source, ctx.reload); } },
    ];
    if (device.thumbprint) items.unshift(copyThumbprintItem(device));
    if (device.isCurrent) {
      items.push({ label: "Sign out", disabled: true, title: currentTitle });
    } else {
      items.push({
        label: "Sign out",
        disabled: !device.signedIn,
        title: device.signedIn ? "End this browser's sessions; it stays a known browser" : "Not signed in",
        onSelect: function () {
          ctx.source.signOut(device)
            .then(function (r) { toast("Signed out " + device.displayName + (ctx.whoText ? " (" + ctx.whoText + ")" : "") + (r && r.sessionsEnded ? "" : ": it had no live session"), "success"); ctx.reload(); })
            .catch(function (err) { toast("Could not sign out: " + ((err && err.message) || err), "error"); });
        },
      });
    }
    items.push({ separator: true });
    items.push(device.isCurrent
      ? { label: "Remove browser", danger: true, disabled: true, title: currentTitle }
      : { label: "Remove browser", danger: true, onSelect: function () { confirmRemove(device, ctx.whoseText, ctx.source, ctx.reload); } });
    return items;
  }

  /** One delegated listener per container, bound once (canon: never per paint). */
  function wireMenus(container, ctx) {
    if (container.__pdWired) { container.__pdCtx = ctx; return; }
    container.__pdWired = true;
    container.__pdCtx = ctx;
    function deviceFor(trigger) {
      var id = trigger.getAttribute("data-device-id");
      return (container.__pdCtx.devices || []).find(function (x) { return x.id === id; }) || null;
    }
    container.addEventListener("click", function (e) {
      var cell = e.target.closest(".copy-cell");
      if (cell) { copyCell(cell); return; }
      var trigger = e.target.closest(".device-menu");
      if (!trigger) return;
      var d = deviceFor(trigger);
      if (!d || typeof window.showRowMenu !== "function") return;
      hideTip();
      window.showRowMenu(trigger, menuItems(d, container.__pdCtx), { label: "Actions for " + d.displayName });
    });
    // mouseenter / mouseleave do not bubble: rebuild them from mouseover /
    // mouseout on the one container (never a listener per row per paint).
    container.addEventListener("mouseover", function (e) {
      var trigger = e.target.closest(".device-menu");
      if (!trigger || (e.relatedTarget && trigger.contains(e.relatedTarget))) return;
      var d = deviceFor(trigger);
      if (!d) return;
      clearTimeout(_tipShowTimer);
      clearTimeout(_tipHideTimer);
      _tipShowTimer = setTimeout(function () { showTip(trigger, d); }, TIP_SHOW_DELAY);
    });
    container.addEventListener("mouseout", function (e) {
      var trigger = e.target.closest(".device-menu");
      if (!trigger || (e.relatedTarget && trigger.contains(e.relatedTarget))) return;
      scheduleHideTip();
    });
  }

  /** Waiting requests first; otherwise the server's order (last seen). */
  function sortPendingFirst(devices) {
    function rank(d) { return d.lapsedAt ? 3 : d.status === "pending" ? (d.expired ? 1 : 0) : 2; }
    return devices
      .map(function (d, i) { return { d: d, i: i }; })
      .sort(function (a, b) { return rank(a.d) - rank(b.d) || a.i - b.i; })
      .map(function (x) { return x.d; });
  }

  /**
   * Issue a one-time enrollment code for this account: confirm, then show the
   * code ONCE. Closing the dialog is the only way out and it is never shown
   * again — the server keeps only its hash.
   */
  function openIssueCode(user, ctx) {
    var dlg = overlay(1300, "Issue enrollment code for " + user.username,
      '<p style="margin:0 0 0.5rem">The code registers one browser signed in as <strong>' + esc(user.username) + "</strong>, without a request. It works once.</p>" +
      '<p class="hint" style="margin:0">Use it when someone cannot wait for approval, or to let yourself back in.</p>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-primary" data-pd="ok">Issue code</button>');
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    var okBtn = dlg.dialog.querySelector('[data-pd="ok"]');
    okBtn.addEventListener("click", function () {
      okBtn.disabled = true;
      API.issueCode(user.id).then(function (res) {
        dlg.close();
        showIssuedCode(user, res);
        ctx.reload();
      }).catch(function (err) {
        okBtn.disabled = false;
        toast("Could not issue a code: " + ((err && err.message) || err), "error");
      });
    });
  }

  function showIssuedCode(user, res) {
    var until = res && res.expiresAt ? fullTime(res.expiresAt) : "";
    var dlg = overlay(1300, "Enrollment code for " + user.username,
      '<div class="device-enroll-code mono" id="pd-issued-code">' + esc(res && res.code) + "</div>" +
      '<p class="hint" style="margin:0 0 0.5rem">Works once' + (until ? ", until <strong>" + esc(until) + "</strong>" : "") +
        ". Give it to " + esc(user.username) + " over a channel you trust; they type it on the browser's registration screen.</p>" +
      '<p class="hint" style="margin:0">Charon keeps only a hash of it. Lost it? Issue another.</p>',
      '<button class="btn btn-secondary" data-pd="copy">Copy code</button><button class="btn btn-primary" data-pd="done">Done</button>');
    dlg.dialog.querySelector('[data-pd="done"]').addEventListener("click", dlg.close);
    dlg.dialog.querySelector('[data-pd="copy"]').addEventListener("click", function () {
      copyText(res.code).then(function (ok) {
        toast(ok ? "Code copied" : "Could not copy to the clipboard", ok ? "success" : "error");
      });
    });
  }

  // ─── Users page: per-account Browsers slide-over ─────────────────────────

  var _panel = null;

  function ensurePanel() {
    if (_panel) return _panel;
    _panel = slideover({
      id: "user-devices-panel",
      prefix: "user-devices",
      title: "Browsers",
      headerActions:
        // Re-reads the list in place: a request that arrived, an approval or
        // sign-out made elsewhere (another approver, the approval page).
        '<button type="button" class="btn btn-glyph btn-glyph-refresh btn-sm btn-secondary" id="user-devices-refresh" title="Reload this account\'s browsers">Refresh</button>' +
        '<button type="button" class="btn btn-sm btn-secondary" id="user-devices-issue-code" style="display:none">Issue enrollment code</button>' +
        '<button type="button" class="btn btn-sm btn-secondary" id="user-devices-signout-all">Sign out everywhere</button>',
      bodyHTML: '<div id="user-devices-content" style="padding:1rem 1.25rem 1rem 2.5rem"></div>',
      footer: '<button type="button" class="btn btn-secondary" id="user-devices-done">Close</button>',
      resizeKey: "charon.panel.width.user-devices",
    });
    document.getElementById("user-devices-done").addEventListener("click", function () { _panel.close(); });
    return _panel;
  }

  function openForUser(user, opts) {
    opts = opts || {};
    var panel = ensurePanel();
    var source = adminSource(user);
    var canWrite = opts.canWrite !== false;
    var isSelf = !!opts.isSelf;
    var content = document.getElementById("user-devices-content");
    var title = document.getElementById("user-devices-title");
    var meta = document.getElementById("user-devices-meta");
    var allBtn = document.getElementById("user-devices-signout-all");
    var codeBtn = document.getElementById("user-devices-issue-code");
    title.textContent = "Browsers · " + user.username;
    allBtn.style.display = canWrite ? "" : "none";
    codeBtn.style.display = "none";
    content.innerHTML = '<p class="empty-state">Loading…</p>';

    var ctx = {
      source: source,
      canWrite: canWrite,
      admin: true,
      canApprove: !!opts.canApprove,
      whoText: user.username,
      whoseText: isSelf ? "your" : user.username + "'s",
      devices: [],
      reload: function () { load(); if (typeof opts.onChange === "function") opts.onChange(); },
    };

    function load() {
      return source.list().then(function (res) {
        var devices = sortPendingFirst((res && res.devices) || []);
        var gate = !!(res && res.gate);
        ctx.devices = devices;
        var signedIn = devices.filter(function (d) { return d.signedIn; }).length;
        var pending = devices.filter(function (d) { return d.status === "pending" && !d.expired; }).length;
        meta.innerHTML =
          (user.authProviderLabel ? "<span>" + esc(user.authProviderLabel) + "</span>" : "") +
          "<span>" + devices.length + " browser" + (devices.length === 1 ? "" : "s") + "</span>" +
          (pending ? '<span class="badge badge-reserved">' + pending + " pending</span>" : "") +
          (signedIn ? '<span class="badge badge-active">' + signedIn + " signed in</span>" : "");
        // Codes only while registered browsers are required.
        codeBtn.style.display = gate && ctx.canApprove ? "" : "none";
        hideTip();
        content.innerHTML = tableHTML(devices, { showFirstSeen: !gate, showThumbprint: gate, showEndpoint: !!(res && res.endpoints) });
        wireMenus(content, ctx);
      }).catch(function (err) {
        content.innerHTML = '<p class="empty-state">Could not load browsers: ' + esc((err && err.message) || err) + "</p>";
      });
    }

    codeBtn.onclick = function () { openIssueCode(user, ctx); };

    var refreshBtn = document.getElementById("user-devices-refresh");
    refreshBtn.disabled = false;
    refreshBtn.textContent = "Refresh";
    refreshBtn.onclick = function () {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "Refreshing…";
      if (typeof opts.onChange === "function") opts.onChange();
      load().then(function () {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "Refresh";
      });
    };

    allBtn.onclick = function () {
      var msg = isSelf
        ? "Sign out every other browser on your account? This window stays signed in."
        : "Sign " + user.username + " out everywhere? Every session on every browser ends; the browsers stay known.";
      confirmBox(msg).then(function (ok) {
        if (!ok) return;
        source.signOutAll()
          .then(function (r) { toast("Signed out " + ((r && r.sessionsEnded) || 0) + " session(s)", "success"); ctx.reload(); })
          .catch(function (err) { toast("Could not sign out: " + ((err && err.message) || err), "error"); });
      });
    };

    load();
    panel.open();
  }

  // ─── Account menu: My browsers ────────────────────────────────────────────

  function openMine() {
    var source = selfSource();
    var dlg = overlay(1000, "My browsers",
      '<p class="hint" style="margin:0 0 0.75rem">Browsers you have signed in from. Sign out one you no longer use or have lost. Click a browser\'s name, or right-click its row, for more.</p>' +
      '<div id="my-devices-content"><p class="empty-state">Loading…</p></div>',
      '<button class="btn btn-secondary" data-pd="others" style="margin-right:auto">Sign out all other browsers</button>' +
      '<button class="btn btn-secondary" data-pd="close">Close</button>', hideTip, true);
    var content = dlg.dialog.querySelector("#my-devices-content");
    dlg.dialog.querySelector('[data-pd="close"]').addEventListener("click", dlg.close);
    var ctx = { source: source, canWrite: true, whoText: "", whoseText: "your", devices: [], reload: load };
    function load() {
      source.list().then(function (res) {
        ctx.devices = sortPendingFirst((res && res.devices) || []);
        hideTip();
        content.innerHTML = tableHTML(ctx.devices, { showFirstSeen: false, showEndpoint: !!(res && res.endpoints) });
        wireMenus(content, ctx);
      }).catch(function (err) {
        content.innerHTML = '<p class="empty-state">Could not load your browsers: ' + esc((err && err.message) || err) + "</p>";
      });
    }
    dlg.dialog.querySelector('[data-pd="others"]').addEventListener("click", function () {
      confirmBox("Sign out every other browser on your account? This one stays signed in.").then(function (ok) {
        if (!ok) return;
        source.signOutAll()
          .then(function (r) { toast("Signed out " + ((r && r.sessionsEnded) || 0) + " session(s) on other browsers", "success"); load(); })
          .catch(function (err) { toast("Could not sign out: " + ((err && err.message) || err), "error"); });
      });
    });
    load();
  }

  window.CharonDevices = {
    openForUser: openForUser,
    openMine: openMine,
    // Exposed for tests.
    _tableHTML: tableHTML,
    _menuItems: menuItems,
    _sortPendingFirst: sortPendingFirst,
    _tipHTML: tipHTML,
    _http: http,
  };
})();
