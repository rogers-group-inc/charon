/**
 * public/js/agent-login.js — "Sign in a device": the browser half of
 * `charon-agent login`.
 *
 * The device's terminal shows a short code. A signed-in user types it here,
 * is shown which device asked, and confirms — which binds THEIR identity to
 * that device (POST /agent-login/confirm). No permission gate: every signed-in
 * user may bind themselves.
 *
 * Deliberately NOT done here: reading the code from the URL. A link must not
 * be able to pre-fill, let alone complete, a sign-in — typing the code is what
 * ties the page to the terminal the person is actually looking at.
 */
(function () {
  "use strict";

  var el = function (id) { return document.getElementById(id); };
  var pendingCode = null;

  function showError(msg) {
    var box = el("agent-login-error");
    box.textContent = msg;
    box.hidden = !msg;
  }

  function show(step) {
    el("agent-login-form").hidden = step !== "code";
    el("agent-login-confirm").hidden = step !== "confirm";
    el("agent-login-done").hidden = step !== "done";
  }

  // Group as the terminal prints it (XXXX-XXXX) while the person types.
  function formatCode(raw) {
    var c = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    return c.length > 4 ? c.slice(0, 4) + "-" + c.slice(4) : c;
  }

  function lookup(ev) {
    ev.preventDefault();
    showError("");
    var code = formatCode(el("agent-login-code").value);
    if (code.replace("-", "").length !== 8) {
      showError("Enter the 8-character code shown on the device.");
      return;
    }
    var btn = el("agent-login-lookup");
    btn.disabled = true;
    window.api.get("/agent-login/request?code=" + encodeURIComponent(code)).then(function (dev) {
      pendingCode = code;
      // textContent throughout: the hostname is reported by the device.
      el("agent-login-hostname").textContent = dev.hostname || "Unnamed device";
      el("agent-login-platform").textContent = dev.osPlatform || "Unknown";
      el("agent-login-ip").textContent = dev.requestIp || "Unknown";
      show("confirm");
    }).catch(function (err) {
      showError(err.message || "That code could not be checked.");
    }).then(function () { btn.disabled = false; });
  }

  function confirm() {
    if (!pendingCode) return;
    showError("");
    var btn = el("agent-login-yes");
    btn.disabled = true;
    window.api.post("/agent-login/confirm", { code: pendingCode }).then(function (res) {
      pendingCode = null;
      el("agent-login-done-text").textContent =
        (res.hostname || "The device") + " is now signed in as " + res.user + ".";
      show("done");
    }).catch(function (err) {
      showError(err.message || "The sign-in could not be completed.");
      // A refused code is spent or expired either way — start over.
      cancel();
    }).then(function () { btn.disabled = false; });
  }

  function cancel() {
    pendingCode = null;
    el("agent-login-code").value = "";
    show("code");
    el("agent-login-code").focus();
  }

  document.addEventListener("DOMContentLoaded", function () {
    window.Charon.init();
    el("agent-login-form").addEventListener("submit", lookup);
    el("agent-login-code").addEventListener("input", function (e) { e.target.value = formatCode(e.target.value); });
    el("agent-login-yes").addEventListener("click", confirm);
    el("agent-login-no").addEventListener("click", function () { showError(""); cancel(); });
    el("agent-login-code").focus();
  });
})();
