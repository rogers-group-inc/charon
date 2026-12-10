// public/js/recipient-picker.js
//
// The To / Cc / Bcc recipient picker — pill boxes, typeahead, drag between
// boxes — and the pill <-> payload mapping behind it. Ported from polaris
// (business rule 22), where it was lifted out of automations-wizard.js so
// every dialog that picks alert recipients uses the SAME control.
//
// Charon divergence: polaris's picker also routes to address-book contacts,
// map regions, user tags and "the triggering device's region / responsible
// contacts" (dynamic pills), and opens an Address book. Charon has no address
// book, regions or user tags, so a pill here is one of three things:
//   * user    — a Charon account, by id (survives a rename);
//   * role    — every user holding a role, by id;
//   * address — a typed email address.
// The typeahead matches the accounts and roles the host already loaded
// (GET /automations/recipient-users and /automations/scope-options) — there is
// no server-side directory search.
//
// Two layers:
//   * module scope — the pure vocabulary (DYNAMIC_PILL_KINDS, isDynamicKind,
//     recipNeedle, pillsToRecipients, recipientsToPills). Plain globals, as
//     they were in the wizard, which still calls them by name.
//   * PolarisRecipientPicker.create(ctx) — one picker bound to a host's
//     catalogues: ctx.scopeOptions() (roles — the /automations/scope-options
//     shape), ctx.users() (the recipient accounts), ctx.pushDevices()
//     (userId -> enrolled browsers). Every getter is optional.
//
// Load order: after settings-api.js, BEFORE automations-wizard.js.

// ─── Recipient pill ⇄ payload (pure; exported for tests) ───
// The Notify action's To/Cc/Bcc token fields store a pill as
// {kind:"user"|"role"|"address", value, label}; the wire shape splits that
// into recipientUserIds + recipientRoles + addresses.

/**
 * The dynamic recipient kinds — none in Charon (polaris's "Asset's Region
 * Users" / "Asset's Responsible Contacts" need regions and an address book).
 * Kept as an empty map so every caller's `isDynamicKind` test still reads.
 */
var DYNAMIC_PILL_KINDS = {};

/** Polaris's level-scoped device-region pill; never produced in Charon. */
var DYNAMIC_LEVEL_KIND = "deviceRegionLevel";

/** Is this pill one of the dynamic "resolve from the triggering device" kinds? */
function isDynamicKind(kind) {
  return !!DYNAMIC_PILL_KINDS[kind];
}

/**
 * Fold a typed fragment and a label to one comparable form. Labels may carry a
 * typographic apostrophe and nobody types one.
 */
function recipNeedle(s) {
  return String(s || "").toLowerCase().replace(/[’']/g, "");
}

/** Pills → the payload halves. Order preserved, duplicates dropped. */
function pillsToRecipients(pills) {
  var userIds = [], addresses = [], roles = [];
  var out = {};
  (pills || []).forEach(function (p) {
    if (!p || !p.value) return;
    if (p.kind === "user") { if (userIds.indexOf(p.value) === -1) userIds.push(p.value); }
    else if (p.kind === "role") { if (roles.indexOf(p.value) === -1) roles.push(p.value); }
    else {
      var a = String(p.value).trim().toLowerCase();
      if (a && addresses.indexOf(a) === -1) addresses.push(a);
    }
  });
  if (userIds.length) out.recipientUserIds = userIds;
  if (addresses.length) out.addresses = addresses;
  if (roles.length) out.recipientRoles = roles;
  return out;
}

/** The payload halves → pills. A user id with no matching account is KEPT as an
 *  "unknown" pill rather than silently dropped on the next save — losing a
 *  recipient because their account was renamed is worse than showing a stub.
 *  `maxLevel` is polaris's region-depth argument; accepted and ignored. */
// eslint-disable-next-line no-unused-vars
function recipientsToPills(rec, users, roles, maxLevel) {
  var byId = {};
  (users || []).forEach(function (u) { byId[u.id] = u; });
  var roleById = {};
  (roles || []).forEach(function (r) { roleById[r.id] = r; });
  var out = [];
  ((rec && rec.recipientRoles) || []).forEach(function (id) {
    // Roles are stored by ID, so a renamed role keeps routing; a DELETED one
    // survives as an unknown pill rather than vanishing on the next save.
    var r = roleById[id];
    out.push({ kind: "role", value: id, label: r ? r.name : "(unknown role)", unknown: !r });
  });
  ((rec && rec.recipientUserIds) || []).forEach(function (id) {
    var u = byId[id];
    out.push({ kind: "user", value: id, label: u ? (u.displayName || u.username) : "(unknown user)", unknown: !u });
  });
  ((rec && rec.addresses) || []).forEach(function (a) {
    out.push({ kind: "address", value: a, label: a });
  });
  return out;
}

/* eslint-disable-next-line no-unused-vars */
function createRecipientPicker(ctx) {
  ctx = ctx || {};
  // What the HOST holds — the wizard's /scope-options payload, its recipient
  // accounts, its push-device counts — read through getters so a catalogue
  // the host loads AFTER create() is still the one used.
  function scopeOptions() { return (ctx.scopeOptions && ctx.scopeOptions()) || null; }
  function users() { return (ctx.users && ctx.users()) || []; }
  function pushDevices() { return (ctx.pushDevices && ctx.pushDevices()) || {}; }
  /** The suggestion-row badge for one account on a push box. */
  function pushDeviceBadge(userId) {
    var n = (pushDevices()[userId]) || 0;
    return n ? n + " device" + (n === 1 ? "" : "s") : "no push device";
  }

  /** Role catalogue for the recipient tokens (from /automations/scope-options). */
  function awRoles() { return (scopeOptions() && scopeOptions().roles) || []; }
  /** Polaris's region nesting depth; Charon has no regions. */
  function awRegionMaxLevel() { return 1; }

  /** No dynamic recipients in Charon (see the file header). */
  // eslint-disable-next-line no-unused-vars
  function dynamicSuggestions(q, field, mode) { return []; }

  /** Roles matching the typed fragment, as suggestion entries. */
  function roleSuggestions(q) {
    var needle = recipNeedle(q);
    return awRoles()
      .filter(function (r) { return recipNeedle(r.name).indexOf(needle) !== -1; })
      .map(function (r) { return { source: "role", id: r.id, email: "", name: r.name, description: "Every user with this role" }; });
  }

  /** Accounts matching the typed fragment (username, display name or email). */
  function userSuggestions(q) {
    var needle = recipNeedle(q);
    return users()
      .filter(function (u) {
        return [u.username, u.displayName, u.email].some(function (s) { return s && recipNeedle(s).indexOf(needle) !== -1; });
      })
      .slice(0, 20)
      .map(function (u) { return { source: "user", id: u.id, email: u.email || "", name: u.displayName || u.username }; });
  }

  // Polaris's region / tag suggestion sources: no counterpart in Charon.
  function regionSuggestions() { return []; }
  function tagSuggestions() { return []; }

  // No address book in Charon: the Address book button and save-to-book "+"
  // never render.
  function canReadContacts() { return false; }
  function canAddContacts() { return false; }

  // What each pill kind prints ahead of its label, and what its tooltip says.
  var PILL_QUALIFIER = { role: "role:" };
  var PILL_TITLE = {};

  function pillHtml(p) {
    var cls = "tag-chip" + (p.unknown ? " na-unknown" : "");
    var title = p.kind === "user"
      ? (p.unknown ? "This user account no longer exists" : "Charon user account")
      : p.kind === "role"
        ? (p.unknown ? "This role no longer exists" : "Every user holding this role")
        : PILL_TITLE[p.kind] || p.value;
    return '<span class="' + cls + '" draggable="true" data-kind="' + escapeHtml(p.kind) + '" ' +
        'data-value="' + escapeHtml(p.value) + '" data-label="' + escapeHtml(p.label) + '" ' +
        (p.unknown ? 'data-unknown="1" ' : "") +
        'title="' + escapeHtml(title) + '">' +
      (PILL_QUALIFIER[p.kind]
        ? '<span style="opacity:.6;font-size:.85em">' + PILL_QUALIFIER[p.kind] + '</span> '
        : "") +
      escapeHtml(p.label) +
      '<button type="button" class="tag-chip-delete" data-na-del aria-label="Remove recipient">&times;</button>' +
    "</span>";
  }

  /**
   * May a pill of this kind live in this box? A `push` box takes only what
   * resolves to an ACCOUNT, because a push subscription hangs off a user — the
   * web_push transport ignores `addresses`, so an address is refused at the
   * box rather than silently dropped at delivery.
   */
  var PUSH_PILL_KINDS = { user: true, role: true };
  function pillAllowedInField(kind, field, mode) {
    if (mode === "push" && !PUSH_PILL_KINDS[kind]) return false;
    return !isDynamicKind(kind) || field === "to";
  }
  /** The mode a box was built in, read back off the DOM (see recipBoxHtml). */
  function boxMode(box) { return (box && box.getAttribute("data-mode")) || "email"; }

  /** One suggestion entry → a pill. */
  function pickerEntryToPill(e) {
    if (!e) return null;
    if (e.source === "role") return { kind: "role", value: e.id, label: e.name };
    if (e.source === "user") return { kind: "user", value: e.id, label: e.name || e.email };
    if (!e.email) return null;
    return { kind: "address", value: e.email, label: e.name ? e.name + " <" + e.email + ">" : e.email };
  }

  // `withBook` is polaris's Address book button flag; accepted and ignored.
  // eslint-disable-next-line no-unused-vars
  function recipBoxHtml(field, label, pills, withBook, mode) {
    // The push variant omits "address" for the same reason the box refuses
    // one: there is no subscription behind an address.
    var placeholder = field !== "to" ? ""
      : mode === "push"
        ? "Type a name or role"
        : "Type a name, address or role";
    return '<div class="na-recip-row">' +
      '<label class="na-recip-label">' + escapeHtml(label) + "</label>" +
      '<div class="na-recip-box" data-field="' + field + '" data-mode="' + (mode || "email") + '">' +
        (pills || []).map(pillHtml).join("") +
        '<input type="text" class="na-recip-input" autocomplete="off" spellcheck="false" ' +
               'placeholder="' + escapeHtml(placeholder) + '" aria-label="Add a ' + escapeHtml(label) + ' recipient">' +
        '<div class="aw-suggest"></div>' +
      "</div>" +
    "</div>";
  }

  /** Read a box's pills back out of the DOM. */
  function pillsOf(box) {
    return Array.from(box.querySelectorAll(":scope > .tag-chip")).map(function (el) {
      return {
        kind: el.getAttribute("data-kind"),
        value: el.getAttribute("data-value"),
        // From the attribute, not textContent: the chip also renders a "role:"
        // qualifier and the × button, which a text scrape would fold into the
        // label and then re-render on the next drag.
        label: el.getAttribute("data-label") || "",
        unknown: el.hasAttribute("data-unknown"),
      };
    });
  }

  function addPill(box, p) {
    if (!p || !p.value) return false;
    var dup = pillsOf(box).some(function (x) {
      return x.kind === p.kind && String(x.value).toLowerCase() === String(p.value).toLowerCase();
    });
    if (dup) return false;
    box.querySelector(".na-recip-input").insertAdjacentHTML("beforebegin", pillHtml(p));
    return true;
  }

  var EMAIL_RE = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;

  // Module-scope drag state. dataTransfer.getData is unreadable during
  // dragover, so the payload rides here and the MIME type is what dragover
  // filters on.
  var _naDragEl = null;
  var _naDragCue = null;
  function naClearDrag() {
    if (_naDragCue) { _naDragCue.classList.remove("aw-drop-into"); _naDragCue = null; }
    if (_naDragEl) { _naDragEl.classList.remove("na-dragging"); _naDragEl = null; }
  }

  /**
   * Wire one action's three boxes: typeahead, keyboard, removal, and drag
   * between the boxes. `host` is the .na-recips wrapper — DnD is scoped to it,
   * so a pill can never jump into a different Notify action's fields.
   */
  function wireRecipBoxes(host, onChange) {
    host.querySelectorAll(".na-recip-box").forEach(function (box) {
      var input = box.querySelector(".na-recip-input");
      var sugg = box.querySelector(".aw-suggest");
      var mode = boxMode(box);
      var items = [];
      var idx = -1;

      function closeSuggest() { sugg.classList.remove("open"); sugg.innerHTML = ""; items = []; idx = -1; }
      function paint() {
        Array.from(sugg.children).forEach(function (el, i) { el.classList.toggle("active", i === idx); });
        if (idx >= 0 && sugg.children[idx]) sugg.children[idx].scrollIntoView({ block: "nearest" });
      }
      function openSuggest(entries) {
        items = entries || [];
        if (!items.length) {
          sugg.innerHTML = '<div class="aw-suggest-empty">' +
            (mode === "push" ? "No matching user or role." : "No match — type a full address and press Enter.") + "</div>";
          sugg.classList.add("open");
          idx = -1;
          return;
        }
        sugg.innerHTML = items.map(function (e, i) {
          var badge = e.source;
          var label = e.email ? (e.name ? e.name + " — " + e.email : e.email) : (e.name || "");
          // On a push box the count IS the useful half of the row: an account
          // with no enrolled browser is picked exactly as easily as one with
          // three, and nothing else on screen tells them apart.
          if (mode === "push" && e.source === "user") badge = pushDeviceBadge(e.id);
          return '<div class="aw-suggest-item" data-i="' + i + '" title="' + escapeHtml(e.email || e.description || "") + '">' +
            escapeHtml(label) +
            ' <span style="opacity:.6;font-size:.85em">' + escapeHtml(badge) + "</span></div>";
        }).join("");
        sugg.classList.add("open");
        idx = 0;
        paint();
      }
      function commit() {
        if (idx >= 0 && items[idx]) {
          if (addPill(box, pickerEntryToPill(items[idx]))) onChange();
          input.value = "";
          closeSuggest();
          return;
        }
        var raw = input.value.trim();
        if (!raw) return;
        if (mode === "push") {
          // A typed address has no subscription behind it, so committing one
          // would add a recipient the push transport ignores at fire time.
          showToast("A push alert reaches a Charon account — pick a user or role, not an address", "error");
          return;
        }
        if (!EMAIL_RE.test(raw)) { showToast('"' + raw + '" is not a valid email address', "error"); return; }
        if (addPill(box, { kind: "address", value: raw.toLowerCase(), label: raw.toLowerCase() })) onChange();
        input.value = "";
        closeSuggest();
      }

      input.addEventListener("input", function () {
        var q = input.value.trim();
        if (q.length < 2) { closeSuggest(); return; }
        // Every catalogue is already loaded, so the list resolves locally.
        openSuggest(roleSuggestions(q).concat(userSuggestions(q)));
      });
      input.addEventListener("keydown", function (ev) {
        if (ev.key === "ArrowDown") { ev.preventDefault(); if (items.length) { idx = (idx + 1) % items.length; paint(); } }
        else if (ev.key === "ArrowUp") { ev.preventDefault(); if (items.length) { idx = (idx - 1 + items.length) % items.length; paint(); } }
        else if (ev.key === "Enter") { ev.preventDefault(); commit(); }
        else if (ev.key === "," || ev.key === ";") { ev.preventDefault(); commit(); }
        else if (ev.key === "Escape") {
          // stopPropagation so the wizard modal doesn't close behind us.
          if (sugg.classList.contains("open")) { ev.stopPropagation(); closeSuggest(); }
        } else if (ev.key === "Backspace" && !input.value) {
          var ps = box.querySelectorAll(":scope > .tag-chip");
          if (ps.length) { ps[ps.length - 1].remove(); onChange(); }
        }
      });
      input.addEventListener("blur", function () { setTimeout(closeSuggest, 150); });
      // mousedown + preventDefault keeps focus in the input so the blur-close
      // above doesn't race the tap.
      sugg.addEventListener("mousedown", function (ev) {
        var it = ev.target.closest && ev.target.closest(".aw-suggest-item");
        if (!it) return;
        ev.preventDefault();
        idx = Number(it.getAttribute("data-i"));
        commit();
      });
      // Clicking the box's padding should focus the field — it reads as one control.
      box.addEventListener("mousedown", function (ev) { if (ev.target === box) { ev.preventDefault(); input.focus(); } });
    });

    // Pill removal, delegated across all three boxes.
    host.addEventListener("click", function (ev) {
      var del = ev.target.closest && ev.target.closest("[data-na-del]");
      if (del) { del.closest(".tag-chip").remove(); onChange(); }
    });

    // ── Drag a pill between To / Cc / Bcc ──
    // Cross-container MOVE: a custom MIME type makes the drag identifiable
    // during dragover, and the element itself is stashed module-side because
    // getData is unreadable there.
    host.addEventListener("dragstart", function (ev) {
      var chip = ev.target.closest && ev.target.closest(".na-recip-box > .tag-chip");
      if (!chip) return;
      _naDragEl = chip;
      chip.classList.add("na-dragging");
      try {
        ev.dataTransfer.setData("application/x-polaris-recipient", "1");
        ev.dataTransfer.setData("text/plain", chip.getAttribute("data-value") || "");
        ev.dataTransfer.effectAllowed = "move";
      } catch (_) { /* older browsers */ }
    });
    host.addEventListener("dragover", function (ev) {
      var types = ev.dataTransfer && ev.dataTransfer.types;
      if (!types || Array.prototype.indexOf.call(types, "application/x-polaris-recipient") === -1) return;
      var box = ev.target.closest && ev.target.closest(".na-recip-box");
      // Scoped to THIS action's fields — a pill must not jump between two
      // Notify actions, whose recipients are unrelated.
      if (!box || !host.contains(box) || !_naDragEl || _naDragEl.parentNode === box) return;
      if (!pillAllowedInField(_naDragEl.getAttribute("data-kind"), box.getAttribute("data-field"), boxMode(box))) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      if (_naDragCue !== box) {
        if (_naDragCue) _naDragCue.classList.remove("aw-drop-into");
        _naDragCue = box;
        box.classList.add("aw-drop-into");
      }
    });
    host.addEventListener("drop", function (ev) {
      var box = ev.target.closest && ev.target.closest(".na-recip-box");
      if (!box || !_naDragEl || _naDragEl.parentNode === box) { naClearDrag(); return; }
      ev.preventDefault();
      var p = {
        kind: _naDragEl.getAttribute("data-kind"),
        value: _naDragEl.getAttribute("data-value"),
        label: _naDragEl.getAttribute("data-label") || "",
        unknown: _naDragEl.hasAttribute("data-unknown"),
      };
      if (!pillAllowedInField(p.kind, box.getAttribute("data-field"), boxMode(box))) {
        showToast("“" + p.label + "” cannot go in that field", "error");
        naClearDrag();
        return;
      }
      var moved = addPill(box, p);
      _naDragEl.remove();       // a move, not a copy — remove either way, since
      naClearDrag();            // a duplicate in the destination means it's there
      if (moved) onChange();
    });
    host.addEventListener("dragend", naClearDrag);
    host.addEventListener("dragleave", function (ev) {
      if (_naDragCue && ev.target === _naDragCue) { _naDragCue.classList.remove("aw-drop-into"); _naDragCue = null; }
    });
  }

  return {
    recipBoxHtml: recipBoxHtml,
    wireRecipBoxes: wireRecipBoxes,
    pillsOf: pillsOf,
    addPill: addPill,
    pillHtml: pillHtml,
    pickerEntryToPill: pickerEntryToPill,
    pillAllowedInField: pillAllowedInField,
    boxMode: boxMode,
    canReadContacts: canReadContacts,
    canAddContacts: canAddContacts,
    awRoles: awRoles,
    awRegionMaxLevel: awRegionMaxLevel,
    dynamicSuggestions: dynamicSuggestions,
    roleSuggestions: roleSuggestions,
    userSuggestions: userSuggestions,
    regionSuggestions: regionSuggestions,
    tagSuggestions: tagSuggestions,
    EMAIL_RE: EMAIL_RE,
  };
}

if (typeof window !== "undefined") {
  window.PolarisRecipientPicker = {
    create: createRecipientPicker,
    isDynamicKind: isDynamicKind,
    recipNeedle: recipNeedle,
    pillsToRecipients: pillsToRecipients,
    recipientsToPills: recipientsToPills,
    DYNAMIC_PILL_KINDS: DYNAMIC_PILL_KINDS,
    DYNAMIC_LEVEL_KIND: DYNAMIC_LEVEL_KIND,
  };
}
