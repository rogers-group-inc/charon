/**
 * public/js/automations-ui.js — the polaris app-modals.js / app-rows.js helpers
 * the ported Automations page and Alert-ack page call that settings-ui.js does
 * not carry (business rule 22): the stepper Enter / arrow keys
 * (wireModalStepKeys), modal tabs (tabbedBodyHTML / wireModalTabs), the
 * stacked showChoice / showPrompt dialogs, and the paginated list-controls row
 * (renderPageControls / clearPageControls). Copied verbatim from polaris; load
 * after settings-ui.js, which provides _trapFocus / _focusFirstIn /
 * _focusableIn / _modalStepKeyTeardown.
 */

// polaris app-boot.js's `userReady` — the promise every module waits on
// before its first permission check. settings-ui.js resolves the Charon one.
var userReady = window.__charonUserReady || Promise.resolve();

function wireModalStepKeys(opts) {
  if (_modalStepKeyTeardown) { _modalStepKeyTeardown(); _modalStepKeyTeardown = null; }
  function onKey(e) {
    if (e.key !== "Enter" && e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    // A field-level handler that already acted owns the key: both wizard
    // typeaheads preventDefault on Enter while a suggestion is highlighted.
    if (e.defaultPrevented || e.repeat) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // Only keys typed inside the shared modal. A dialog stacked OVER the
    // wizard (the code editor, the address book, a showConfirm) builds its own
    // overlay, so this leaves that layer's Enter alone.
    var t = e.target;
    if (!t || !t.closest || !t.closest("#modal-overlay")) return;
    var tag = (t.tagName || "").toUpperCase();
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      // Arrows belong to the caret in a text field and to the options of a
      // select; the footer only hears them from elsewhere in the dialog.
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable) return;
      var move = _stepKeyBtn(e.key === "ArrowRight" ? opts.next : opts.back);
      if (!move) return;
      e.preventDefault();
      move.click();
      _focusVisibleStepPanel(move);
      return;
    }
    // Enter: a textarea keeps it for newlines, and a focused button or link
    // keeps its own activation (Tab to Back, press Enter, and you go back).
    if (tag === "TEXTAREA" || t.closest("button, a[href]")) return;
    var next = _stepKeyBtn(opts.next);
    var btn = next || _stepKeyBtn(opts.submit);
    if (!btn) return;
    e.preventDefault();
    btn.click();
    if (next) _focusVisibleStepPanel(next);
  }
  document.addEventListener("keydown", onKey);
  _modalStepKeyTeardown = function () { document.removeEventListener("keydown", onKey); };
  return _modalStepKeyTeardown;
}

// A footer button that is on screen and clickable, by id or element. Visibility
// is read off the inline `display` those footers toggle — deliberately NOT
// `offsetParent === null` the way `_focusableIn` does it, because happy-dom has
// no layout engine and that test would call every button hidden, making the DOM
// tests vacuous.
function _stepKeyBtn(ref) {
  var el = typeof ref === "string" ? document.getElementById(ref) : ref;
  if (!el || el.disabled || el.hidden) return null;
  if (el.isConnected === false) return null;
  if (el.style && el.style.display === "none") return null;
  return el;
}

// Move focus into the step that just became visible, so the next keystroke
// isn't typed into a field on the step the operator has left (a hidden field
// keeps focus, swallows the arrows, and reads as a dead keyboard). Falls back
// to the button that did the moving, which keeps Enter and the arrows live.
function _focusVisibleStepPanel(fallback) {
  var overlay = document.getElementById("modal-overlay");
  var panel = overlay && overlay.querySelector(".step-panel.visible");
  var f = panel ? _focusableIn(panel) : [];
  if (f.length) { try { f[0].focus(); return; } catch (_) { /* element gone */ } }
  if (fallback && typeof fallback.focus === "function") {
    try { fallback.focus(); } catch (_) { /* element gone */ }
  }
}
if (typeof window !== "undefined") window.wireModalStepKeys = wireModalStepKeys;


function tabbedBodyHTML(prefix, tabs) {
  return '<div class="page-tabs" id="' + prefix + '-tabs" style="margin-bottom:1rem">' +
      tabs.map(function (t, i) {
        return '<button type="button" class="page-tab' + (i === 0 ? " active" : "") +
          '" data-tab="' + escapeHtml(t.key) + '">' + escapeHtml(t.label) + "</button>";
      }).join("") +
    "</div>" +
    tabs.map(function (t, i) {
      return '<div class="page-tab-panel' + (i === 0 ? " active" : "") +
        '" id="' + prefix + "-tab-" + escapeHtml(t.key) + '">' + t.html + "</div>";
    }).join("");
}

function wireModalTabs(prefix) {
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
}


function showChoice(message, opts) {
  opts = opts || {};
  var choices = Array.isArray(opts.choices) ? opts.choices.filter(function (c) { return c && c.id; }) : [];
  return new Promise(function (resolve) {
    var overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.style.zIndex = "1300";
    var title = opts.title || "Choose";
    overlay.innerHTML =
      '<div class="modal" role="dialog" aria-modal="true" tabindex="-1">' +
        '<div class="modal-header"><h3></h3></div>' +
        '<div class="modal-body"><p style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap"></p></div>' +
        '<div class="modal-footer" style="flex-wrap:wrap;gap:0.5rem">' +
          '<button class="btn btn-secondary" data-choice="cancel"></button>' +
        '</div>' +
      '</div>';
    var dialog = overlay.querySelector(".modal");
    dialog.setAttribute("aria-label", title);
    dialog.querySelector(".modal-header h3").textContent = title;
    // textContent throughout: the message interpolates hostnames straight
    // from the database.
    overlay.querySelector(".modal-body p").textContent = message || "";
    var footer = overlay.querySelector(".modal-footer");
    var cancelBtn = overlay.querySelector('[data-choice="cancel"]');
    cancelBtn.textContent = opts.cancelLabel || "Cancel";
    var firstBtn = null;
    choices.forEach(function (c) {
      var b = document.createElement("button");
      b.className = "btn " + (c.kind === "danger" ? "btn-danger" : c.kind === "secondary" ? "btn-secondary" : "btn-primary");
      b.setAttribute("data-choice", String(c.id));
      b.textContent = c.label || String(c.id);
      b.onclick = function () { done(String(c.id)); };
      footer.appendChild(b);
      if (!firstBtn) firstBtn = b;
    });

    document.body.appendChild(overlay);
    var prevFocus = document.activeElement;
    var settled = false;
    var teardownTrap = _trapFocus(dialog, function () { done(null); });
    function done(val) {
      if (settled) return;
      settled = true;
      teardownTrap();
      overlay.classList.remove("open");
      overlay.addEventListener("transitionend", function () {
        if (overlay.parentNode) overlay.remove();
      }, { once: true });
      setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
      if (prevFocus && typeof prevFocus.focus === "function") {
        try { prevFocus.focus(); } catch (_) { /* element gone */ }
      }
      resolve(val);
    }
    cancelBtn.onclick = function () { done(null); };
    // A held Enter must not pick an answer nobody has read (see showConfirm).
    // A deliberate Enter falls through to the focused button's own click.
    dialog.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && e.repeat) e.preventDefault();
    });
    var shown = false;
    var reveal = function () {
      if (shown) return;
      shown = true;
      overlay.classList.add("open");
      try { (firstBtn || cancelBtn).focus(); } catch (_) { _focusFirstIn(dialog); }
    };
    requestAnimationFrame(reveal);
    setTimeout(reveal, 50);
  });
}

if (typeof window !== "undefined") window.showChoice = showChoice;

function showPrompt(message, opts) {
  opts = opts || {};
  return new Promise(function (resolve) {
    // Standalone overlay at the same z-index as showConfirm, for the same
    // reason: it must stack over an open modal without destroying its DOM.
    var overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.style.zIndex = "1300";
    var title = opts.title || "Enter a value";
    var field = opts.multiline
      ? '<textarea id="prompt-input" rows="3" style="width:100%;resize:vertical"></textarea>'
      : (opts.password
        ? '<input type="password" id="prompt-input" autocomplete="current-password" style="width:100%">'
        : '<input type="text" id="prompt-input" style="width:100%">');
    overlay.innerHTML =
      '<div class="modal" role="dialog" aria-modal="true" tabindex="-1">' +
        '<div class="modal-header"><h3></h3></div>' +
        '<div class="modal-body">' +
          '<p class="prompt-message" style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap;margin:0 0 0.75rem"></p>' +
          '<div class="form-group" style="margin-bottom:0">' +
            '<label for="prompt-input" class="prompt-label"></label>' +
            field +
            '<p class="hint prompt-help" style="margin:0.35rem 0 0;display:none"></p>' +
            '<p class="prompt-error" style="margin:0.35rem 0 0;font-size:0.82rem;color:var(--color-danger);display:none"></p>' +
          '</div>' +
        '</div>' +
        '<div class="modal-footer">' +
          '<button class="btn btn-secondary" data-prompt="cancel">Cancel</button>' +
          '<button class="btn" data-prompt="ok"></button>' +
        '</div>' +
      '</div>';

    var dialog = overlay.querySelector(".modal");
    dialog.setAttribute("aria-label", title);
    dialog.querySelector(".modal-header h3").textContent = title;
    // textContent throughout: every one of these is caller-supplied copy, and
    // some callers interpolate a hostname straight from discovery.
    var msgEl = overlay.querySelector(".prompt-message");
    if (message) msgEl.textContent = message; else msgEl.style.display = "none";
    var labelEl = overlay.querySelector(".prompt-label");
    if (opts.label) labelEl.textContent = opts.label; else labelEl.style.display = "none";
    if (opts.help) {
      var helpEl = overlay.querySelector(".prompt-help");
      helpEl.textContent = opts.help;
      helpEl.style.display = "";
    }
    var input = overlay.querySelector("#prompt-input");
    if (opts.placeholder) input.placeholder = opts.placeholder;
    if (opts.value) input.value = opts.value;
    if (opts.maxLength) input.maxLength = opts.maxLength;
    var okBtn = overlay.querySelector('[data-prompt="ok"]');
    okBtn.textContent = opts.okLabel || "OK";
    okBtn.classList.add(opts.danger ? "btn-danger" : "btn-primary");

    document.body.appendChild(overlay);
    var prevFocus = document.activeElement;
    // Escape / backdrop resolve null — cancelling must never read as "".
    var teardownTrap = _trapFocus(dialog, function () { done(null); });

    function done(val) {
      teardownTrap();
      overlay.classList.remove("open");
      overlay.addEventListener("transitionend", function () {
        if (overlay.parentNode) overlay.remove();
      }, { once: true });
      setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
      if (prevFocus && typeof prevFocus.focus === "function") {
        try { prevFocus.focus(); } catch (_) { /* element gone */ }
      }
      resolve(val);
    }

    var errEl = overlay.querySelector(".prompt-error");
    function submit() {
      // A password is taken exactly as typed: trimming it would change it.
      var v = opts.password ? input.value : input.value.trim();
      if (opts.required && !v) {
        // Don't resolve — an empty required field is a correction, not a cancel.
        // Say so: a red border alone reads as a button that did nothing, which
        // is exactly how "I clicked Acknowledge and nothing happened" starts.
        input.focus();
        input.classList.add("input-error");
        errEl.textContent = opts.requiredMessage || "This can't be left blank.";
        errEl.style.display = "";
        return;
      }
      done(v);
    }

    overlay.querySelector('[data-prompt="cancel"]').onclick = function () { done(null); };
    okBtn.onclick = submit;
    input.addEventListener("input", function () {
      input.classList.remove("input-error");
      errEl.style.display = "none";
    });
    // Enter submits a single-line field; a textarea keeps Enter for newlines.
    if (!opts.multiline) {
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); submit(); }
      });
    }

    // See openModal: rAF alone never fires in a hidden tab.
    var shown = false;
    var reveal = function () {
      if (shown) return;
      shown = true;
      overlay.classList.add("open");
      try { input.focus(); } catch (_) { _focusFirstIn(dialog); }
    };
    requestAnimationFrame(reveal);
    setTimeout(reveal, 50);
  });
}
if (typeof window !== "undefined") window.showPrompt = showPrompt;

function sizeStickyTableWrappers() {
  document.querySelectorAll(".table-wrapper-sticky").forEach(function (w) {
    // Inside a folder card the wrapper is sized by the card's flex column
    // (styles.css "Folder CARD"), not by the viewport.
    if (w.closest(".folder-card")) { w.style.maxHeight = ""; return; }
    var docTop = w.getBoundingClientRect().top + window.scrollY;
    var h = window.innerHeight - docTop - 72;
    w.style.maxHeight = Math.max(260, Math.round(h)) + "px";
  });
}
window.addEventListener("resize", sizeStickyTableWrappers);

/**
 * Clear both the bottom and optional top pagination containers.
 */
function clearPageControls(containerId) {
  var mainEl = document.getElementById(containerId);
  if (mainEl) mainEl.innerHTML = "";
  var topEl = document.getElementById(containerId + "-top");
  if (topEl) topEl.innerHTML = "";
  sizeStickyTableWrappers();
}

function renderPageControls(containerId, total, pageSize, currentPage, onPageChange, onSizeChange, opts) {
  var containers = [];
  var mainEl = document.getElementById(containerId);
  if (mainEl) containers.push(mainEl);
  var topEl = document.getElementById(containerId + "-top");
  if (topEl) containers.push(topEl);
  if (containers.length === 0) return;

  var totalPages = Math.max(1, Math.ceil(total / pageSize));

  // Page number buttons
  var pageButtons = "";
  var startPage = Math.max(1, currentPage - 2);
  var endPage = Math.min(totalPages, startPage + 4);
  if (endPage - startPage < 4) startPage = Math.max(1, endPage - 4);

  if (startPage > 1) {
    pageButtons += '<button class="btn btn-secondary btn-sm pg-btn" data-page="1">1</button>';
    if (startPage > 2) pageButtons += '<span style="color:var(--color-text-tertiary)">...</span>';
  }
  for (var p = startPage; p <= endPage; p++) {
    if (p === currentPage) {
      pageButtons += '<button class="btn btn-primary btn-sm pg-btn" data-page="' + p + '" disabled>' + p + '</button>';
    } else {
      pageButtons += '<button class="btn btn-secondary btn-sm pg-btn" data-page="' + p + '">' + p + '</button>';
    }
  }
  if (endPage < totalPages) {
    if (endPage < totalPages - 1) pageButtons += '<span style="color:var(--color-text-tertiary)">...</span>';
    pageButtons += '<button class="btn btn-secondary btn-sm pg-btn" data-page="' + totalPages + '">' + totalPages + '</button>';
  }

  var navHtml =
    '<button class="btn btn-secondary btn-sm pg-prev" ' + (currentPage <= 1 ? 'disabled' : '') + '>&laquo; Prev</button>' +
    pageButtons +
    '<button class="btn btn-secondary btn-sm pg-next" ' + (currentPage >= totalPages ? 'disabled' : '') + '>Next &raquo;</button>' +
    // nowrap: at narrow widths this label would otherwise break between the
    // number and the word, which reads as two separate facts.
    // opts.itemLabel names what is counted ("events" on the two event logs).
    '<span style="font-size:0.82rem;color:var(--color-text-tertiary);margin-left:8px;white-space:nowrap">' + total + ' ' + ((opts && opts.itemLabel) || 'items') + '</span>';

  // Standard list-controls row: a 3-column grid keeps the page navigation
  // centered across the full width regardless of the right cluster's size.
  // Left cell empty, center = pagination, right cell = action buttons + the
  // page-size ("Show N") selector (rendered when onSizeChange is supplied).
  // Replaces the older absolute-positioned action-button cluster. Documented
  // in polaris-ui-canon → "Paginated list controls row".
  var pageSizes = (opts && opts.pageSizes) || [15, 25, 50, 100];
  var hasTop = !!topEl; // render the size selector only once (top row when present)
  // opts.topNav === false: the top row carries only the right cluster (action
  // buttons + "Show N") and no page navigation — the page buttons stay in the
  // bottom row. Implied when the -top row sits in a .table-head-row, where it
  // shares a line with the tab strip (Assets, Automations, IPAM).
  var topNav = !(opts && opts.topNav === false) &&
    !(topEl && topEl.closest && topEl.closest(".table-head-row"));

  containers.forEach(function (container) {
    if (container === topEl && !topNav) {
      container.style.display = "flex";
      container.style.margin = "";
      container.style.gridTemplateColumns = "";
      container.innerHTML =
        '<div class="pg-right" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end"></div>';
      _fillPageControlsRight(container.querySelector(".pg-right"), true);
      return;
    }
    container.style.display = "grid";
    // Breathing room against the table: the top row sits above the wrapper and
    // the bottom row below it, and flush against the border both read as table
    // chrome rather than as controls FOR the table.
    container.style.margin = (container === topEl) ? "0 0 10px" : "10px 0 0";
    // minmax(0,1fr) rather than 1fr: a 1fr track refuses to shrink below its
    // content, so on a narrow table the side columns push into the centered
    // nav instead of letting it wrap.
    container.style.gridTemplateColumns = "minmax(0,1fr) auto minmax(0,1fr)";
    container.style.alignItems = "center";
    container.style.gap = "12px";
    container.style.position = "";
    container.innerHTML =
      '<span></span>' +
      '<div class="pg-center" style="display:flex;align-items:center;gap:12px;justify-content:center;flex-wrap:wrap">' + navHtml + '</div>' +
      '<div class="pg-right" style="display:flex;align-items:center;gap:6px;justify-self:end;flex-wrap:wrap;justify-content:flex-end"></div>';

    container.querySelector('.pg-prev').addEventListener("click", function () {
      if (currentPage > 1) onPageChange(currentPage - 1);
    });
    container.querySelector('.pg-next').addEventListener("click", function () {
      if (currentPage < totalPages) onPageChange(currentPage + 1);
    });
    container.querySelectorAll(".pg-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        onPageChange(parseInt(btn.getAttribute("data-page"), 10));
      });
    });

    // When the top row lives in a tab row (topNav off) it already carries the
    // action buttons, so the bottom row is page navigation only — Refresh /
    // Clear Filters are not repeated at the foot of the page.
    _fillPageControlsRight(container.querySelector('.pg-right'), !hasTop || container === topEl, topNav || container === topEl);
  });
  sizeStickyTableWrappers();

  function _fillPageControlsRight(right, withSize, withButtons) {
    if (withButtons !== false && opts && opts.actionButtons && opts.actionButtons.length) {
      opts.actionButtons.forEach(function (cfg) {
        // { el }: a page's OWN button (its primary Add), moved into the row at
        // this position on every render — its listeners, menu and permission
        // gating (display set by the page) travel with the element. Only in a
        // tab row (.table-head-row); elsewhere the button stays where the page
        // put it (the standalone blocks / subnets pages).
        if (cfg.el) {
          if (right.closest(".table-head-row")) right.appendChild(cfg.el);
          return;
        }
        var btn = document.createElement("button");
        btn.className = "btn btn-secondary btn-sm" + (cfg.className ? " " + cfg.className : "");
        btn.textContent = cfg.label;
        // Optional: a button whose label changes with context (Assets' Clear
        // Filters / Reset Filter) says which one it is here.
        if (cfg.title) btn.title = cfg.title;
        btn.addEventListener("click", cfg.onClick);
        right.appendChild(btn);
      });
    }
    if (typeof onSizeChange === "function" && withSize) {
      // No "Show" label: each option says what it is ("25 / page").
      var sel = document.createElement("select");
      sel.className = "page-size-select";
      sel.style.width = "auto";
      sel.setAttribute("aria-label", "Rows per page");
      pageSizes.forEach(function (s) {
        var o = document.createElement("option");
        o.value = String(s); o.textContent = s + " / page";
        if (s === pageSize) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener("change", function () { onSizeChange(parseInt(sel.value, 10) || pageSize); });
      right.appendChild(sel);
    }
  }
}
