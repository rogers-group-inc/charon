// public/js/recipient-picker.js
//
// The To / Cc / Bcc recipient picker — pill boxes, typeahead, drag between
// boxes — and the pill <-> payload mapping behind it. Ported from polaris
// (business rule 22), where it was lifted out of automations-wizard.js so
// every dialog that picks alert recipients uses the SAME control.
//
// Charon divergence: polaris's picker also routes to map regions, user tags
// and "the triggering device's region" (dynamic pills). Charon operator
// accounts carry no regions or tags, so a pill here is one of five things:
//   * user          — a Charon account, by id (survives a rename);
//   * role          — every user holding a role, by id;
//   * address       — a typed email address, or an address-book contact;
//   * assetContacts — "Asset's Responsible Contacts" (dynamic, rule 22(l)):
//                     the contacts whose device filter covers the TRIGGERING
//                     endpoint, resolved at fire time.
// With `contacts:read` the typeahead searches /contacts/search (accounts ∪
// address book), the Address book button opens PolarisAddressBook.openPicker
// and a typed address offers the save-to-book "+"; without it the typeahead
// matches the accounts and roles the host already loaded.
//
// Two layers:
//   * module scope — the pure vocabulary (DYNAMIC_PILL_KINDS, isDynamicKind,
//     recipNeedle, pillsToRecipients, recipientsToPills). Plain globals, as
//     they were in the wizard, which still calls them by name.
//   * PolarisRecipientPicker.create(ctx) — one picker bound to a host's
//     catalogues: ctx.scopeOptions() (roles — the /automations/scope-options
//     shape), ctx.users() (the recipient accounts), ctx.contactEmails()
//     (a Set of addresses already in the book, or null), ctx.pushDevices()
//     (userId -> enrolled browsers). Every getter is optional.
//
// Load order: after settings-api.js and automations-address-book.js (the
// Address book button opens PolarisAddressBook.openPicker), BEFORE
// automations-wizard.js.

// ─── Recipient pill ⇄ payload (pure; exported for tests) ───
// The Notify action's To/Cc/Bcc token fields store a pill as
// {kind:"user"|"role"|"address"|"assetContacts", value, label}; the wire
// shape splits that into recipientUserIds + recipientRoles + addresses +
// recipientAssetContacts.

/**
 * The DYNAMIC recipient kinds: they name no address or account, they name a
 * RULE for finding one at fire time from the triggering asset. They were
 * checkboxes sitting under the recipient fields, which put "who gets this" in
 * two places at once; as pills they read in the same list as everyone else.
 * Their `value` is a constant — one of each is meaningful, so the pill's
 * identity IS its kind.
 *
 * Charon divergence: polaris's "Asset's Region Users" (deviceRegion) is not
 * carried — Charon accounts carry no regions.
 */
var DYNAMIC_PILL_KINDS = { assetContacts: "recipientAssetContacts" };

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
    if (DYNAMIC_PILL_KINDS[p.kind]) { out[DYNAMIC_PILL_KINDS[p.kind]] = true; return; }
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
  // Dynamic entries first: they're the broadest thing in the list, and reading
  // "the device's contacts, plus Jane" in that order matches how an operator
  // describes it.
  if (rec && rec.recipientAssetContacts) {
    out.push({ kind: "assetContacts", value: "1", label: "Asset’s Responsible Contacts" });
  }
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
  function contactEmails() { return (ctx.contactEmails && ctx.contactEmails()) || null; }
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

  /**
   * Dynamic recipients matching the typed fragment — "Asset's Responsible
   * Contacts", which until now existed ONLY behind the Address book button, so
   * typing the thing you wanted matched nothing and read as "we don't have it".
   *
   * The catalogue itself comes from the address-book module, which already owns
   * it for the picker's panes; a second copy here would drift. To-only,
   * mirroring `pillAllowedInField` — suggesting one into Cc would look like it
   * worked and then send to nobody. Listed FIRST because, as in the picker, it
   * isn't a search hit: it's the standing answer to "whoever owns the device".
   */
  function dynamicSuggestions(q, field, mode) {
    if (field !== "to") return [];
    var needle = recipNeedle(q);
    var book = window.PolarisAddressBook;
    if (!book || !book.dynamicEntries) return [];
    return book.dynamicEntries(awRegionMaxLevel()).filter(function (e) {
      if (!pillAllowedInField(e.source, field, mode)) return false;
      return recipNeedle(e.name).indexOf(needle) !== -1;
    });
  }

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

  function canReadContacts() { return typeof permAtLeast === "function" && permAtLeast("contacts", "read"); }
  function canAddContacts() { return typeof permAtLeast === "function" && permAtLeast("contacts", "write"); }

  // What each pill kind prints ahead of its label, and what its tooltip says.
  var PILL_QUALIFIER = { role: "role:", assetContacts: "dynamic:" };
  var PILL_TITLE = {
    assetContacts: "At fire time: the address-book contacts whose device filter covers the TRIGGERING device",
  };

  function pillHtml(p) {
    var cls = "tag-chip" + (p.unknown ? " na-unknown" : "");
    var title = p.kind === "user"
      ? (p.unknown ? "This user account no longer exists" : "Charon user account")
      : p.kind === "role"
        ? (p.unknown ? "This role no longer exists" : "Every user holding this role")
        : PILL_TITLE[p.kind] || p.value;
    // The save affordance only makes sense for a typed address that isn't
    // already in the book, and only for someone who may add one.
    var showSave = p.kind === "address" && canAddContacts() &&
      contactEmails() && !contactEmails().has(String(p.value).toLowerCase());
    return '<span class="' + cls + '" draggable="true" data-kind="' + escapeHtml(p.kind) + '" ' +
        'data-value="' + escapeHtml(p.value) + '" data-label="' + escapeHtml(p.label) + '" ' +
        (p.unknown ? 'data-unknown="1" ' : "") +
        'title="' + escapeHtml(title) + '">' +
      (PILL_QUALIFIER[p.kind]
        ? '<span style="opacity:.6;font-size:.85em">' + PILL_QUALIFIER[p.kind] + '</span> '
        : "") +
      escapeHtml(p.label) +
      (showSave
        ? '<button type="button" class="na-chip-save" data-na-save title="Save to address book" aria-label="Save to address book">&plus;</button>'
        : "") +
      '<button type="button" class="tag-chip-delete" data-na-del aria-label="Remove recipient">&times;</button>' +
    "</span>";
  }

  /**
   * May a pill of this kind live in this box? Two independent gates, and both
   * exist because the alternative is a pill that looks accepted and then
   * reaches nobody:
   *
   *  - FIELD. The dynamic kinds are To-only: the wire shape has no per-field
   *    slot for them (they're flags on the ACTION, while Cc/Bcc are
   *    EmailRecipients lists), and at fire time the expander folds contact
   *    addresses into the To owner map.
   *  - MODE. A `push` box takes only what resolves to an ACCOUNT, because a
   *    push subscription hangs off a user. `usersForTarget` on the web_push
   *    transport ignores `addresses` and `recipientAssetContacts` outright, so
   *    those two are refused at the box rather than silently dropped at
   *    delivery (polaris business rule 25's posture: say no where the operator
   *    is looking).
   */
  var PUSH_PILL_KINDS = { user: true, role: true };
  function pillAllowedInField(kind, field, mode) {
    if (mode === "push" && !PUSH_PILL_KINDS[kind]) return false;
    return !isDynamicKind(kind) || field === "to";
  }
  /** The mode a box was built in, read back off the DOM (see recipBoxHtml). */
  function boxMode(box) { return (box && box.getAttribute("data-mode")) || "email"; }

  /**
   * One address-book picker / suggestion entry → a pill. The picker's `source`
   * is the vocabulary: `user`, `role`, the address-shaped sources (`contact`
   * and a typed address) and the dynamic `assetContacts` entry.
   */
  function pickerEntryToPill(e) {
    if (!e) return null;
    if (e.source === "assetContacts") return { kind: "assetContacts", value: "1", label: e.name };
    if (e.source === "role") return { kind: "role", value: e.id, label: e.name };
    if (e.source === "user") return { kind: "user", value: e.id, label: e.name || e.email };
    if (!e.email) return null;
    return { kind: "address", value: e.email, label: e.name ? e.name + " <" + e.email + ">" : e.email };
  }

  function recipBoxHtml(field, label, pills, withBook, mode) {
    // The To hint names “asset’s…” because the dynamic recipients are the one
    // thing here nobody would think to TYPE — they read as a picker feature.
    // The push variant omits "address" for the same reason the box refuses
    // one: there is no subscription behind an address.
    var dyn = canReadContacts() ? " or “asset’s…”" : "";
    var placeholder = field !== "to" ? ""
      : mode === "push"
        ? "Type a name or role"
        : "Type a name, address, role" + dyn;
    return '<div class="na-recip-row">' +
      '<label class="na-recip-label">' + escapeHtml(label) + "</label>" +
      '<div class="na-recip-box" data-field="' + field + '" data-mode="' + (mode || "email") + '">' +
        (pills || []).map(pillHtml).join("") +
        '<input type="text" class="na-recip-input" autocomplete="off" spellcheck="false" ' +
               'placeholder="' + escapeHtml(placeholder) + '" aria-label="Add a ' + escapeHtml(label) + ' recipient">' +
        '<div class="aw-suggest"></div>' +
      "</div>" +
      (withBook && canReadContacts()
        ? '<button type="button" class="btn btn-secondary btn-sm na-book" title="Open the address book">Address book</button>'
        : "") +
    "</div>";
  }

  /** Read a box's pills back out of the DOM. */
  function pillsOf(box) {
    return Array.from(box.querySelectorAll(":scope > .tag-chip")).map(function (el) {
      return {
        kind: el.getAttribute("data-kind"),
        value: el.getAttribute("data-value"),
        // From the attribute, not textContent: the chip also renders a "role:"
        // qualifier and the ×/+ buttons, which a text scrape would fold into
        // the label and then re-render on the next drag.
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
   * Wire one action's three boxes: typeahead, keyboard, removal, the save-to-
   * book affordance, the address-book button, and drag between the boxes. `host` is the .na-recips wrapper — DnD is scoped to it,
   * so a pill can never jump into a different Notify action's fields.
   */
  function wireRecipBoxes(host, onChange) {
    host.querySelectorAll(".na-recip-box").forEach(function (box) {
      var input = box.querySelector(".na-recip-input");
      var sugg = box.querySelector(".aw-suggest");
      var mode = boxMode(box);
      var items = [];
      var idx = -1;
      var suggestTimer = null;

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
          var badge = e.source === "user" ? "user"
            : e.source === "contact" ? "contact"
              : isDynamicKind(e.source) ? "dynamic" : e.source;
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
        clearTimeout(suggestTimer);
        if (q.length < 2) { closeSuggest(); return; }
        // Dynamic recipients and roles resolve LOCALLY and show immediately —
        // both catalogues are already loaded, so the list shouldn't wait on a
        // network round trip (or disappear when the caller lacks
        // contacts:read). Without contacts:read the accounts the host loaded
        // are matched locally too (Charon: the recipient-users catalogue).
        var local = dynamicSuggestions(q, box.getAttribute("data-field"), mode)
          .concat(roleSuggestions(q), regionSuggestions(q), tagSuggestions(q));
        if (!canReadContacts()) { openSuggest(local.concat(userSuggestions(q))); return; }
        openSuggest(local);
        suggestTimer = setTimeout(function () {
          api.contacts.search(q).then(function (r) {
            // Ignore a response that lost the race with newer typing.
            if (input.value.trim() !== q) return;
            // On a push box the search half is narrowed to Charon ACCOUNTS:
            // contacts are addresses, which this transport cannot reach, and
            // offering them is how an operator builds an action that delivers
            // nothing.
            var hits = ((r && r.entries) || []).filter(function (e) {
              return pillAllowedInField(e.source === "user" ? "user" : "address", "to", mode);
            });
            openSuggest(local.concat(hits));
          }).catch(function () { /* keep the local matches already shown */ });
        }, 250);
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

    // Pill removal + save-to-book, delegated across all three boxes.
    host.addEventListener("click", async function (ev) {
      var del = ev.target.closest && ev.target.closest("[data-na-del]");
      if (del) { del.closest(".tag-chip").remove(); onChange(); return; }

      var save = ev.target.closest && ev.target.closest("[data-na-save]");
      if (save) {
        var chip = save.closest(".tag-chip");
        var email = chip.getAttribute("data-value");
        save.disabled = true;
        try {
          await api.contacts.create({ email: email });
          if (contactEmails()) contactEmails().add(String(email).toLowerCase());
          save.remove();
          showToast("Saved to the address book", "success");
        } catch (err) {
          showToast((err && err.message) || "Could not save to the address book", "error");
          save.disabled = false;
        }
        return;
      }

      var book = ev.target.closest && ev.target.closest(".na-book");
      if (book) {
        // The mode travels with the request: in push mode the picker adds a
        // "Push devices" column, withholds the rows push cannot reach, and
        // offers To alone. Counts ride along rather than being fetched there,
        // since this file already holds them.
        var srcBox = book.closest(".na-recip-row").querySelector(".na-recip-box");
        var bookMode = boxMode(srcBox);
        // Every pill already on THIS action, tagged with its field, so the
        // picker can head each pane with the recipients the operator has.
        var current = [];
        host.querySelectorAll(".na-recip-box").forEach(function (b) {
          var f = b.getAttribute("data-field");
          pillsOf(b).forEach(function (p) { current.push({ kind: p.kind, value: p.value, label: p.label, field: f }); });
        });
        var res = await window.PolarisAddressBook.openPicker(
          bookMode === "push"
            ? { field: "to", mode: "push", pushDevices: pushDevices(), current: current }
            : { field: "to", current: current },
        );
        if (!res) return;
        // Current recipients the operator unticked come off wherever they sit —
        // matched on kind + value, the same identity addPill dedupes on.
        var removedAny = false;
        (res.removed || []).forEach(function (r) {
          var box = host.querySelector('.na-recip-box[data-field="' + r.field + '"]');
          if (!box) return;
          box.querySelectorAll(":scope > .tag-chip").forEach(function (chip) {
            if (chip.getAttribute("data-kind") === r.kind &&
                String(chip.getAttribute("data-value")).toLowerCase() === String(r.value).toLowerCase()) {
              chip.remove();
              removedAny = true;
            }
          });
        });
        if (removedAny) onChange();
        var dest = host.querySelector('.na-recip-box[data-field="' + res.field + '"]');
        if (!dest) return;
        var added = 0, refused = 0;
        res.entries.forEach(function (e) {
          var p = pickerEntryToPill(e);
          if (!p) return;
          if (!pillAllowedInField(p.kind, res.field, boxMode(dest))) { refused++; return; }
          if (addPill(dest, p)) added++;
        });
        if (refused) {
          showToast(bookMode === "push"
            ? "A push alert reaches a Charon account — contacts and typed addresses have no subscription behind them"
            : "“Asset’s …” recipients can only go in To — they resolve per alert, and Cc/Bcc are fixed lists", "error");
        }
        if (added) onChange();
      }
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
        // Keep the pill where it was: a dynamic one resolves per alert, and
        // Cc/Bcc are fixed lists with no slot for it in the wire shape.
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
