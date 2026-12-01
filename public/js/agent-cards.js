(function () {
  "use strict";

  // ─── Charon Agent card + SSH Deployment card (Integrations → Agents) ────────
  //
  // Mounts the two cards where polaris renders them: the Integrations page's
  // Agents tab (polaris "Polaris Agents"; its Discovery Rules card has no
  // Charon counterpart). This file only creates the card shells:
  //
  //   Charon Agent     body rendered by agent-build.js into #agent-build-body —
  //                    one copy of every pane, in polaris's order
  //   SSH Deployment   body rendered by agent-ssh-onboarding.js
  //
  // The Integrations page is a Charon-layer page (api.js); the port-layer
  // globals those modules call come from agent-tab-bridge.js.
  //
  // The page gate is only integrations:read, so every pane checks the key its
  // own route checks (agent-build.js → the _can* helpers). The Charon Agent
  // card shows with serverSettingsSystem:read (the whole card) or endpoints:read
  // (the fleet line and the Installed agents list only); the SSH Deployment
  // card needs serverSettingsSystem:read.

  function initAgentCards() {
    var slot = document.getElementById("agent-cards-slot");
    if (!slot) return;
    var showSsh = permAtLeast("serverSettingsSystem", "read");
    var showAgent = showSsh || permAtLeast("endpoints", "read");
    slot.innerHTML =
      (showAgent
        ? '<div class="settings-card" id="agent-card">' +
            '<h4>Charon Agent</h4>' +
            '<p class="hint" style="margin-bottom:0.75rem">Cross-compiled agent binaries served to push-deployed hosts: ' +
              'one per operating system and architecture, built on this server. Push deployment and upgrades install ' +
              'the built version.</p>' +
            '<div id="agent-build-body"><p class="empty-state" style="padding:0.5rem 0;margin:0">Loading...</p></div>' +
          '</div>'
        : '') +
      (showSsh
        ? '<div class="settings-card" id="agent-ssh-onboarding-card">' +
            '<h4>SSH Deployment</h4>' +
            '<p class="hint" style="margin-bottom:0.75rem">Prepare hosts for push deployment: Charon holds one deployment ' +
              'keypair, and an onboarding script you roll out with your own tooling installs its public half for an ' +
              'administrative account on each host. The managed SSH credentials this creates are the ones to pick when ' +
              'you deploy the agent from Endpoints.</p>' +
            '<div id="agent-ssh-onboarding-body"><p class="empty-state" style="padding:0.5rem 0;margin:0">Loading...</p></div>' +
          '</div>'
        : '');

    if (showAgent && window.CharonAgentBuild) window.CharonAgentBuild.init();
    if (showSsh && window.CharonAgentSshOnboarding) window.CharonAgentSshOnboarding.init();
  }

  // True when the caller can read at least one card — the page hides the
  // Agents tab otherwise rather than showing an empty panel.
  function anyVisible() {
    return permAtLeast("serverSettingsSystem", "read") || permAtLeast("endpoints", "read");
  }

  window.CharonAgentCards = { init: initAgentCards, anyVisible: anyVisible };
})();
