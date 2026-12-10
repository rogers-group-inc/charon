// public/js/operation-notify.js
//
// Who hears about an enforcement-mode change, and the install's notification
// policy (business rule 23). Ported from polaris public/js/recipient-picker.js
// (notifyEditor, policyLocksNotify, policyRecipientsText, policyNoteHTML —
// polaris rule 217) and its reboot dialog's "Email notifications" box.
//
// CHARON: polaris keeps these helpers in recipient-picker.js; here they sit in
// their own file over window.PolarisRecipientPicker, so the picker itself
// stays the automations' verbatim port. Load order: api.js, app.js,
// recipient-picker.js, then this file. Works on the app.js page layer (no
// settings-ui.js): the picker's bare `escapeHtml` is supplied below when the
// page has none.
//
//   CharonOperationNotify.confirmModeChange(opts) — the mode-change dialog:
//     the change in words, an "Email notifications" box (locked on while the
//     policy requires it), To / Cc / Bcc and the email channels. Resolves
//     { notify } (null = no email asked for) or null when cancelled.
//   CharonOperationNotify.openPolicyModal() — the install's policy: the
//     Require switch and the Always notify list (Endpoints page header).
(function () {
  "use strict";

  function esc(x) {
    return String(x == null ? "" : x).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  // recipient-picker.js calls a bare escapeHtml (settings-ui.js's global on
  // the automations page). The app.js layer keeps its copy private.
  if (typeof window.escapeHtml !== "function") window.escapeHtml = esc;

  function RP() { return window.PolarisRecipientPicker || null; }

  /**
   * The "who hears about it, and through which email channel" editor.
   * Stateless over the DOM: build it with the same inputs to render, wire and
   * read. opts: prefix, defaults ({ notify, users, catalog, channels }), spec,
   * noChannels (the policy's list rides each change's own channels).
   */
  function notifyEditor(opts) {
    opts = opts || {};
    var rp = RP();
    if (!rp) return null;
    var d = opts.defaults || {};
    var catalog = d.catalog || {};
    var users = d.users || [];
    var channels = d.channels || [];
    var prefix = opts.prefix || "op";
    var spec = opts.spec || d.notify || { to: {}, cc: null, bcc: null, channelIds: [] };
    var picker = rp.create({ scopeOptions: function () { return catalog; }, users: function () { return users; } });

    function chosenChannels() {
      var ids = (spec.channelIds || []).filter(function (id) { return channels.some(function (c) { return c.id === id; }); });
      // Nothing chosen: the oldest enabled one — what the server uses for an empty list, made visible.
      return ids.length ? ids : (channels[0] ? [channels[0].id] : []);
    }

    function html() {
      var picked = chosenChannels();
      var chans = channels.length
        ? channels.map(function (c) {
            return '<label style="display:flex;gap:0.5rem;align-items:center;font-size:0.85rem;cursor:pointer">' +
              '<input type="checkbox" data-notify-channel="' + esc(c.id) + '"' + (picked.indexOf(c.id) !== -1 ? " checked" : "") + "> " +
              esc(c.name) + ' <span style="opacity:.6;font-size:.85em">' + (c.type === "oauth_m365" ? "Microsoft 365" : "SMTP") + "</span></label>";
          }).join("")
        : '<p class="hint" style="margin:0;color:var(--color-warning)">No email channel is enabled — add one under Automations → Delivery, or nothing can be sent.</p>';
      return '<div class="na-recips" id="' + prefix + '-notify-recips">' +
          picker.recipBoxHtml("to", "To", rp.recipientsToPills(spec.to, users, catalog.roles), false, "email") +
          picker.recipBoxHtml("cc", "Cc", rp.recipientsToPills(spec.cc, users, catalog.roles), false, "email") +
          picker.recipBoxHtml("bcc", "Bcc", rp.recipientsToPills(spec.bcc, users, catalog.roles), false, "email") +
        "</div>" + (opts.noChannels ? "" :
        '<div class="form-group" id="' + prefix + '-notify-channels" style="margin:0.4rem 0 0">' +
          '<label style="display:block;font-size:0.8rem;margin-bottom:0.25rem">Send through</label>' +
          '<div style="display:flex;flex-wrap:wrap;gap:0.4rem 1rem">' + chans + "</div>" +
        "</div>");
    }

    function boxes(root) { return root ? root.querySelector("#" + prefix + "-notify-recips") : null; }
    function box(root, field) { var h = boxes(root); return h ? h.querySelector('.na-recip-box[data-field="' + field + '"]') : null; }

    function wire(root, onChange) {
      var host = boxes(root);
      if (host) picker.wireRecipBoxes(host, onChange || function () {});
      var ch = root ? root.querySelector("#" + prefix + "-notify-channels") : null;
      if (ch) ch.addEventListener("change", function () { if (onChange) onChange(); });
    }

    /** The spec as the server takes it (operationNotifyService.notifySpecSchema). */
    function read(root) {
      function list(field) {
        var b = box(root, field);
        return b ? rp.pillsToRecipients(picker.pillsOf(b)) : {};
      }
      function orNull(r) { return Object.keys(r).length ? r : null; }
      var ids = [];
      (root ? root.querySelectorAll("#" + prefix + "-notify-channels [data-notify-channel]") : []).forEach(function (el) {
        if (el.checked) ids.push(el.getAttribute("data-notify-channel"));
      });
      return { to: list("to"), cc: orNull(list("cc")), bcc: orNull(list("bcc")), channelIds: ids };
    }

    /** Something in To, and a channel ticked whenever there is one to tick. */
    function ready(root) {
      var b = box(root, "to");
      var hasTo = !!(b && picker.pillsOf(b).length);
      var anyChannel = !!opts.noChannels || !channels.length ||
        !!(root && root.querySelector("#" + prefix + "-notify-channels [data-notify-channel]:checked"));
      return hasTo && anyChannel;
    }

    return { html: html, wire: wire, read: read, ready: ready };
  }

  /** While the policy is required, the dialog locks "Email notifications" on. Pure. */
  function policyLocksNotify(defaults) {
    return !!(defaults && defaults.policy && defaults.policy.required);
  }

  /** Who the policy always adds, as one line ("" when nobody or off). Pure. */
  function policyRecipientsText(defaults) {
    if (!policyLocksNotify(defaults)) return "";
    var rec = defaults.policy.recipients;
    var rp = RP();
    if (!rec || !rp) return "";
    var catalog = defaults.catalog || {};
    var users = defaults.users || [];
    var parts = [];
    [["To", rec.to], ["Cc", rec.cc], ["Bcc", rec.bcc]].forEach(function (f) {
      if (!f[1]) return;
      var labels = rp.recipientsToPills(f[1], users, catalog.roles).map(function (p) { return p.label || p.value; });
      if (labels.length) parts.push(f[0] + ": " + labels.join(", "));
    });
    return parts.join("; ");
  }

  /** The note under a locked box while the policy is on ("" when off). Pure. */
  function policyNoteHTML(defaults) {
    if (!policyLocksNotify(defaults)) return "";
    var who = policyRecipientsText(defaults);
    return '<p class="hint" data-notify-policy style="margin:0.35rem 0 0">This install requires an email for every enforcement-mode change' +
      (who ? " and always adds " + esc(who) : "") + ".</p>";
  }

  // ─── A standalone dialog (both page layers) ─────────────────────────────────

  function openOverlay(id, title, bodyHTML, footerHTML) {
    var old = document.getElementById(id);
    if (old) old.remove();
    var overlay = document.createElement("div");
    overlay.id = id;
    overlay.className = "modal-overlay";
    overlay.innerHTML =
      '<div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="' + id + '-title" tabindex="-1">' +
        '<div class="modal-header"><h3 id="' + id + '-title">' + esc(title) + "</h3>" +
          '<button class="btn-icon modal-close" aria-label="Close dialog">&times;</button></div>' +
        '<div class="modal-body">' + bodyHTML + "</div>" +
        '<div class="modal-footer">' + footerHTML + "</div>" +
      "</div>";
    document.body.appendChild(overlay);
    requestAnimationFrame(function () { overlay.classList.add("open"); });
    return overlay;
  }

  function closeOverlay(overlay) {
    overlay.classList.remove("open");
    setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 300);
  }

  var NOTIFY_HINT = "Emailed once the change is made. Roles are worked out when the email is sent.";

  /**
   * The mode-change dialog. opts: { title, message (plain text), confirmLabel,
   * danger }. Resolves { notify } — the spec, or null when no email was asked
   * for — or null when cancelled. The server applies the policy again: this
   * box is the operator's view of it, never its enforcement.
   */
  function confirmModeChange(opts) {
    opts = opts || {};
    return window.api.get("/enforcement-notify/defaults").catch(function () { return null; }).then(function (defaults) {
      return new Promise(function (resolve) {
        var locked = policyLocksNotify(defaults);
        var ed = defaults ? notifyEditor({ prefix: "em", defaults: defaults }) : null;
        var body =
          '<p style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap;margin:0" id="em-message"></p>' +
          (ed ? '<div style="margin-top:0.9rem">' +
            '<label style="display:flex;gap:0.5rem;align-items:center;font-size:0.85rem;cursor:' + (locked ? "default" : "pointer") + '">' +
              '<input type="checkbox" id="em-notify"' + (locked ? " checked disabled" : "") + "> Email notifications</label>" +
            '<div id="em-notify-fields" style="margin-top:0.6rem' + (locked ? "" : ";display:none") + '">' +
              ed.html() +
              '<p class="hint" style="margin:0.35rem 0 0">' + esc(NOTIFY_HINT) + "</p>" +
              policyNoteHTML(defaults) +
            "</div></div>"
            : '<p class="hint" style="margin:0.9rem 0 0">Email notifications could not be loaded.</p>') +
          '<p class="form-error" id="em-error" hidden></p>';
        var overlay = openOverlay("enforcement-mode-modal", opts.title || "Confirm", body,
          '<button class="btn btn-secondary" data-em="cancel">Cancel</button>' +
          '<button class="btn ' + (opts.danger ? "btn-danger" : "btn-primary") + '" data-em="ok"></button>');
        overlay.querySelector("#em-message").textContent = opts.message || "";
        var ok = overlay.querySelector('[data-em="ok"]');
        ok.textContent = opts.confirmLabel || "Confirm";
        var box = overlay.querySelector("#em-notify");
        var fields = overlay.querySelector("#em-notify-fields");
        var settled = false;
        function emailing() { return locked || !!(box && box.checked); }
        function sync() {
          if (fields) fields.style.display = emailing() ? "" : "none";
          ok.disabled = !!(ed && emailing() && !ed.ready(fields));
        }
        function done(v) {
          if (settled) return;
          settled = true;
          document.removeEventListener("keydown", onKey, true);
          closeOverlay(overlay);
          resolve(v);
        }
        function onKey(e) { if (e.key === "Escape") { e.stopPropagation(); done(null); } }
        document.addEventListener("keydown", onKey, true);
        if (ed && fields) ed.wire(fields, sync);
        if (box) box.addEventListener("change", sync);
        overlay.querySelector(".modal-close").addEventListener("click", function () { done(null); });
        overlay.querySelector('[data-em="cancel"]').addEventListener("click", function () { done(null); });
        overlay.addEventListener("click", function (e) { if (e.target === overlay) done(null); });
        ok.addEventListener("click", function () { done({ notify: ed && emailing() ? ed.read(fields) : null }); });
        sync();
      });
    });
  }

  // ─── The install's policy (Endpoints page header) ───────────────────────────

  /**
   * The policy modal. Editable at enforcement Full Read-Write (`canEdit` from
   * the GET); read-only text otherwise — the catalogue (which lists users) is
   * only sent to an editor, so the list is not named then.
   */
  function openPolicyModal() {
    window.api.get("/enforcement-notify/policy").then(function (p) {
      var pol = (p && p.policy) || { required: false, recipients: null };
      var ed = p && p.canEdit ? notifyEditor({
        prefix: "onp",
        defaults: { catalog: p.catalog, users: p.users, channels: [] },
        spec: { to: (pol.recipients && pol.recipients.to) || {}, cc: (pol.recipients && pol.recipients.cc) || null, bcc: (pol.recipients && pol.recipients.bcc) || null, channelIds: [] },
        noChannels: true,
      }) : null;
      var body = ed
        ? '<label style="display:flex;gap:0.5rem;align-items:flex-start;font-size:0.85rem;cursor:pointer">' +
            '<input type="checkbox" id="f-onp-required"' + (pol.required ? " checked" : "") + ' style="margin-top:0.2rem">' +
            "<span>Require an email for every enforcement-mode change" +
              '<span class="hint" style="display:block;margin-top:0.15rem">A Fortinet integration switched between dry-run and enforce, or an endpoint\'s host firewall switched between monitor and enforce. The <strong>Email notifications</strong> box in those dialogs is locked on; a change sent with no recipients (an API token, a script) takes the list below, and is refused when the list names nobody. The policy never changes what is written.</span>' +
            "</span></label>" +
          '<div id="onp-fields" style="margin-top:0.75rem' + (pol.required ? "" : ";display:none") + '">' +
            '<label style="display:block;font-size:0.8rem;margin-bottom:0.25rem">Always notify <span style="color:var(--color-text-tertiary);font-weight:normal">(optional)</span></label>' +
            ed.html() +
            '<p class="hint" style="margin:0.35rem 0 0">Added to every enforcement-mode change email, alongside whoever the operator picks, and sent through the same email channels. Roles are worked out when each email is sent.</p>' +
          "</div>" +
          '<p class="form-error" id="onp-error" hidden></p>'
        : '<p class="hint" style="margin:0">' +
            (pol.required
              ? "Every enforcement-mode change emails someone" + (pol.recipients ? ", and the install's always-notify list hears every one" : "") + "."
              : "Email notifications for enforcement-mode changes are optional.") +
            " An administrator with Enforcement Full Read-Write changes this.</p>";
      var overlay = openOverlay("enforcement-notify-policy-modal", "Enforcement notifications", body,
        '<button class="btn btn-secondary" data-onp="close">' + (ed ? "Cancel" : "Close") + "</button>" +
        (ed ? '<button class="btn btn-primary" data-onp="save">Save</button>' : ""));
      function close() { document.removeEventListener("keydown", onKey, true); closeOverlay(overlay); }
      function onKey(e) { if (e.key === "Escape") { e.stopPropagation(); close(); } }
      document.addEventListener("keydown", onKey, true);
      overlay.querySelector(".modal-close").addEventListener("click", close);
      overlay.querySelector('[data-onp="close"]').addEventListener("click", close);
      overlay.addEventListener("click", function (e) { if (e.target === overlay) close(); });
      if (!ed) return;
      var box = overlay.querySelector("#f-onp-required");
      var fields = overlay.querySelector("#onp-fields");
      ed.wire(fields, function () {});
      box.addEventListener("change", function () { fields.style.display = box.checked ? "" : "none"; });
      var save = overlay.querySelector('[data-onp="save"]');
      save.addEventListener("click", function () {
        save.disabled = true;
        var spec = ed.read(fields);
        window.api.put("/enforcement-notify/policy", { required: !!box.checked, recipients: { to: spec.to || {}, cc: spec.cc, bcc: spec.bcc } })
          .then(function (res) {
            close();
            window.Charon.toast(res.policy.required ? "Enforcement-mode changes now always email" : "Enforcement-mode change emails are optional", "success");
          })
          .catch(function (err) {
            var el = overlay.querySelector("#onp-error");
            el.textContent = (err && err.message) || "Failed to save notification settings";
            el.hidden = false;
          })
          .then(function () { save.disabled = false; });
      });
    }).catch(function (err) {
      window.Charon.toast((err && err.message) || "Could not load the notification policy", "error");
    });
  }

  window.CharonOperationNotify = {
    notifyEditor: notifyEditor,
    policyLocksNotify: policyLocksNotify,
    policyRecipientsText: policyRecipientsText,
    policyNoteHTML: policyNoteHTML,
    confirmModeChange: confirmModeChange,
    openPolicyModal: openPolicyModal,
  };
})();
