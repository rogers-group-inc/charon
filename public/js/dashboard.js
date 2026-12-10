/**
 * public/js/dashboard.js — Dashboard page bootstrap.
 *
 * Loads the current user (renders the sidebar), then reads /health for the HA
 * leader/role badge. The endpoint/session/sync/posture tiles populate once
 * those subsystems land; for now they show a placeholder.
 *
 * An account on the built-in Restricted role (business rule 19 — a first-time
 * SSO / LDAP user no group mapping covers) reaches nothing, so instead of tiles
 * that can never fill it gets a contact-your-administrator notice and no
 * further requests (ported from polaris renderRestrictedNotice, rule 214).
 */
(function () {
  "use strict";

  function renderRestrictedNotice(user) {
    var tiles = document.getElementById("dashboard-tiles");
    var intro = document.getElementById("dashboard-intro");
    var slot = document.getElementById("dashboard-empty-state");
    if (tiles) tiles.hidden = true;
    if (intro) intro.hidden = true;
    if (!slot) return;
    var esc = window.Charon.escapeHtml;
    var name = (user && user.username) || "";
    slot.hidden = false;
    slot.innerHTML =
      '<div class="dashboard-restricted" role="status">' +
        '<div class="dashboard-restricted-title">Your account has restricted access</div>' +
        '<p>You are signed in' + (name ? ' as <strong>' + esc(name) + '</strong>' : '') +
          ' with the <strong>Restricted</strong> role, which cannot see anything in Charon yet.</p>' +
        '<p>Contact your Charon administrator to be given access.</p>' +
      '</div>';
  }

  document.addEventListener("DOMContentLoaded", function () {
    window.Charon.init().then(function (user) {
      if (!user) return; // init already redirected to the login page
      if (window.Charon.isRestrictedRole()) { renderRestrictedNotice(user); return; }
      fetch("/health").then(function (r) { return r.json(); }).then(function (h) {
        document.getElementById("mLeader").textContent = h.role || "—";
      }).catch(function () {});
    });
  });
})();
