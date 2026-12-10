// public/js/device.js — the browser-registration screen (/device.html,
// business rule 20; ported from polaris rule 212).
//
// A signed-in browser that is not a registered browser of its account lands
// here, from the protected-page gate in src/app.ts or from app.js on a
// 403 device_not_registered. It reads GET /auth/device (allowlisted past the
// gate) and shows one state:
//   unregistered — name the browser and request approval, or redeem a code;
//                  an approver the Self-approval setting covers can approve it
//                  on the spot; with Self-Registration on (and mail set up, and
//                  an address on the account) "Email me a code";
//   pending      — the request's name, time and thumbprint, a Check again
//                  button, and a quiet re-check every 15 s while visible.
// No gate, already registered → home; not signed in → the login page. A
// connection the server does not see as HTTPS gets a note, never a block.
//
// Everything it learns arrives as JSON and goes onto the page through
// textContent, never innerHTML. On load it drops the browser's cached data: a
// protected page reaches here by a redirect, which no script on that page saw.
// The keep list mirrors app.js' DEVICE_GATE_KEEP_KEYS (a test holds them
// equal); this page does not load app.js, whose requests the gate refuses.

(function () {
  "use strict";

  var HOME = "/";
  var RECHECK_MS = 15000;
  var KEEP_KEYS = { "charon-theme": 1, "charon-branding": 1, "charon-layout": 1 };
  var recheckTimer = null;
  var UNREG_MSG = document.getElementById("dg-unreg-msg").innerHTML; // static markup, before any paint

  function $(id) { return document.getElementById(id); }

  function clearLocalData() {
    try { sessionStorage.clear(); } catch (e) { /* storage blocked */ }
    try {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var key = localStorage.key(i);
        if (key && !KEEP_KEYS[key]) localStorage.removeItem(key);
      }
    } catch (e) { /* storage blocked */ }
    try {
      if (typeof caches !== "undefined" && caches && typeof caches.keys === "function") {
        caches.keys().then(function (names) {
          return Promise.all(names.map(function (n) { return caches.delete(n); }));
        }).catch(function () {});
      }
    } catch (e) { /* no Cache Storage (plain HTTP) */ }
  }

  function show(stateId, withCode) {
    ["dg-loading", "dg-unregistered", "dg-sent", "dg-pending"].forEach(function (id) {
      $(id).hidden = id !== stateId;
    });
    $("dg-code").hidden = !withCode;
    $("dg-foot").hidden = stateId === "dg-loading";
  }

  function setError(id, text) { $(id).textContent = text || ""; }

  function whenText(v) {
    if (!v) return "—";
    return typeof window.timeAgo === "function" ? window.timeAgo(v) : String(v);
  }

  function paintUsername(name) {
    Array.prototype.forEach.call(document.querySelectorAll(".dg-username"), function (el) { el.textContent = name || ""; });
  }

  function paint(status) {
    if (!status || !status.gate) { window.location.replace(HOME); return; }
    if (!status.signedIn) { window.location.replace("/login.html"); return; }
    if (status.state === "active") { window.location.replace(HOME); return; }
    clearLocalData();
    paintUsername(status.username);
    $("dg-https").hidden = status.https !== false;
    if (status.state === "pending") {
      var r = status.request || {};
      $("dg-pending-name").textContent = r.displayName || "—";
      $("dg-pending-when").textContent = whenText(r.requestedAt);
      $("dg-pending-thumb").textContent = r.thumbprint || "—";
      $("dg-pending-selfapp").hidden = status.selfApprove !== true || status.atLimit === true;
      show("dg-pending", true);
      scheduleRecheck();
      return;
    }
    paintUnregistered(status);
  }

  /**
   * Not registered: at the person's browser limit only a request is offered
   * (an approver de-registers one of theirs to approve it); otherwise "Email
   * me a code" when Self-Registration is on, mail is set up and the account
   * has an address, a request, and an enrollment code.
   */
  function paintUnregistered(status) {
    var atLimit = status.atLimit === true;
    var selfApprove = !atLimit && status.selfApprove === true;
    var selfReg = status.selfRegistration === true && status.emailAvailable === true;
    var self = !atLimit && !selfApprove && selfReg && status.hasEmail === true;
    $("dg-unreg-title").textContent = atLimit ? "Too many registered browsers" : "Register this browser";
    $("dg-unreg-msg").innerHTML = UNREG_MSG; // the page's own markup, never server text
    paintUsername(status.username);
    if (atLimit) {
      $("dg-unreg-msg").textContent = status.selfApprove === true
        ? "You already have " + (status.maxActive || "the most") + " registered browsers, " + (status.username || "") +
          ". De-register one you no longer use first (from another of your browsers), then approve this one."
        : "You already have " + (status.maxActive || "the most") + " registered browsers, " +
          (status.username || "") + ". Ask an approver to register this one in place of one you no longer use.";
    }
    $("dg-selfapp").hidden = !selfApprove;
    $("dg-self").hidden = !self;
    $("dg-request-btn").textContent = atLimit ? "Ask an approver" : self ? "Ask an approver instead" : "Request registration";
    $("dg-request-btn").className = "btn " + (self || selfApprove ? "btn-secondary" : "btn-primary");
    $("dg-no-email").hidden = !(selfReg && status.hasEmail === false && !atLimit && !selfApprove);
    show("dg-unregistered", !atLimit);
    prefillName(status.suggestedName);
  }

  /**
   * Pre-fill the Browser name box with the server's User-Agent guess
   * ("Firefox on Windows"), once, and never over what the person typed.
   */
  var nameFilled = false;
  function prefillName(suggested) {
    var box = $("dg-name");
    if (nameFilled || !box || box.value || !suggested || suggested === "Unknown browser") return;
    nameFilled = true;
    box.value = suggested;
  }

  function minutesUntil(iso) {
    var ms = Date.parse(iso) - Date.now();
    return isNaN(ms) ? null : Math.max(1, Math.round(ms / 60000));
  }

  /** Self-Registration: email a code, then show the "Check your email" state. */
  function emailCode(errorId, btn) {
    setError(errorId, "");
    btn.disabled = true;
    return window.api.post("/auth/device/email-code", {}, { noRedirect: true }).then(function (r) {
      var mins = minutesUntil(r && r.expiresAt);
      $("dg-sent-msg").textContent = "We sent a code to " + ((r && r.maskedEmail) || "your email address") +
        ". It works once" + (mins ? " and expires in " + mins + " minutes." : ".");
      $("dg-sent-input").value = "";
      setError("dg-sent-error", "");
      show("dg-sent", false);
      $("dg-sent-input").focus();
    }, function (err) {
      setError(errorId, (err && err.status === 429)
        ? "Too many codes sent. Wait a while and try again."
        : (err && err.status === 503)
          ? "Email is not set up on this server. Ask an approver instead."
          : (err && err.message) || "Could not send the code.");
    }).then(function () { btn.disabled = false; });
  }

  function enroll(code, errorId, btn, retryText) {
    btn.disabled = true;
    window.api.post("/auth/device/enroll", { code: code }, { noRedirect: true })
      .then(function () { window.location.replace(HOME); }, function (err) {
        // The server's one message for every failure: it never says whether
        // the code was wrong, spent, expired or someone else's.
        setError(errorId, (err && err.status === 429)
          ? "Too many attempts. Wait a few minutes and try again."
          : retryText);
        btn.disabled = false;
      });
  }

  $("dg-email-btn").addEventListener("click", function () { emailCode("dg-email-error", this); });
  $("dg-resend").addEventListener("click", function () { emailCode("dg-sent-error", this); });
  $("dg-back").addEventListener("click", function () { load(); });

  $("dg-sent-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var code = ($("dg-sent-input").value || "").trim();
    setError("dg-sent-error", "");
    if (!code) { setError("dg-sent-error", "Type the code from the email."); return; }
    enroll(code, "dg-sent-error", $("dg-sent-btn"), "That code did not work. Check it, or send a new one.");
  });

  $("dg-code-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var code = ($("dg-code-input").value || "").trim();
    setError("dg-code-error", "");
    if (!code) { setError("dg-code-error", "Type the code your administrator gave you."); return; }
    enroll(code, "dg-code-error", $("dg-code-btn"), "That code did not work. Check it, or ask for a new one.");
  });

  function load() {
    return window.api.get("/auth/device", { noRedirect: true }).then(paint, function (err) {
      if (err && err.status === 401) { window.location.replace("/login.html"); return; }
      show("dg-unregistered", true);
      setError("dg-request-error", "Could not reach Charon: " + ((err && err.message) || err));
    });
  }

  function scheduleRecheck() {
    clearTimeout(recheckTimer);
    recheckTimer = setTimeout(function () {
      if (document.hidden) { scheduleRecheck(); return; }
      load();
    }, RECHECK_MS);
  }

  $("dg-request-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = $("dg-request-btn");
    var label = ($("dg-name").value || "").trim();
    setError("dg-request-error", "");
    if (!label) { setError("dg-request-error", "Give this browser a name, such as Work laptop."); $("dg-name").focus(); return; }
    btn.disabled = true;
    window.api.post("/auth/device/request", { label: label }, { noRedirect: true })
      .then(load, function (err) { setError("dg-request-error", (err && err.message) || "Could not send the request."); })
      .then(function () { btn.disabled = false; });
  });

  /** Approve this browser yourself; the server checks again. */
  function selfApprove(btn, errorId, needName) {
    var label = ($("dg-name").value || "").trim();
    setError(errorId, "");
    if (needName && !label) { setError(errorId, "Give this browser a name, such as Work laptop."); $("dg-name").focus(); return; }
    btn.disabled = true;
    window.api.post("/auth/device/self-approve", { label: label }, { noRedirect: true })
      .then(function () { window.location.replace(HOME); }, function (err) {
        setError(errorId, (err && err.message) || "Could not approve this browser.");
        btn.disabled = false;
      });
  }
  $("dg-selfapp-btn").addEventListener("click", function () { selfApprove(this, "dg-selfapp-error", true); });
  $("dg-pending-selfapp-btn").addEventListener("click", function () { selfApprove(this, "dg-pending-selfapp-error", false); });

  $("dg-check-btn").addEventListener("click", function () { load(); });

  $("dg-signout").addEventListener("click", function () {
    // Raw fetch, as the account menu's Logout.
    fetch("/api/v1/auth/logout", { method: "POST", credentials: "same-origin", headers: window.api.csrfHeaders() })
      .catch(function () { /* log out locally regardless */ })
      .then(function () { window.location.href = "/signed-out.html"; });
  });

  // Branding: the public GET /branding the login page paints from.
  (function () {
    var brandLogo = window.CharonBrandLogo;
    var logo = $("dg-logo");
    var nameEl = $("dg-app-name");
    var b = {};
    function paintBrand() {
      if (!brandLogo) return;
      var r = brandLogo.applyTo(logo, b, "login");
      nameEl.hidden = !r.showName;
      if (r.custom) brandLogo.setFavicon(r.src);
    }
    paintBrand();
    if (brandLogo) brandLogo.onThemeChange(paintBrand);
    fetch("/api/v1/branding", { credentials: "same-origin" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data) return;
        b = data;
        if (data.appName) {
          nameEl.textContent = data.appName;
          document.title = data.appName + " — Register this browser";
        }
        $("dg-subtitle").textContent = data.subtitle || "";
        paintBrand();
      })
      .catch(function () {});
  })();

  load();
})();
