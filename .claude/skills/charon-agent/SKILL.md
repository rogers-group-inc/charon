---
name: charon-agent
description: "The Charon endpoint agent (a Go service + CLI in agent/, forked from the Polaris agent; no GUI) end to end: enrollment with a one-time invitation code, the per-agent bearer, leaf-cert SHA-256 pinning instead of system roots and dual-pin rotation (preflight → stage → swap → retire, Server Settings → Web Server), the heartbeat + posture loops, the config / state polls and the telemetry WebSocket (refresh-config, refresh-state), what an agent is told about itself (GET /agents/state: tags, segmentation policies, hostEnforcementMode), the agent CLI (charon-agent status / tags / policies / firewall show|diff|disable|enable|clear / login / logout) and its two-endpoint local IPC, host firewall enforcement on Linux (the inet charon nftables table, monitor vs enforce, verify-or-roll-back, the local hold, POST /agents/enforcement), user binding (terminal login with TOTP, the browser confirmation at /agent-login.html, OS-user binding), posture collectors, the read-only host firewall inventory (nftables, Windows Firewall), how the server builds the agent itself (agentBuildService, the manifest, signing) and serves it, push deployment (AgentDeployment: SSH / WinRM install, upgrade, upgrade-all, uninstall; agent.conf with the enrollment code; the systemd unit; the SSH Deployment card and onboarding / offboarding scripts; Intune publishing; the Charon Agent card — on Integrations → Agents), the agent WebSocket session manager (refresh-config, refresh-state, revoke-disconnect, silence → offline), and agent/VERSION. Load for anything under agent/, push deploy / deploy agent / install agent remotely, onboarding script, deployment keypair, the /agents/* and /agent/* and /agent-login routes, enrollment, invitation codes, cert pins or certificate rotation, agent bearer revocation, posture reporting, micro-segmentation on the host, charon-agent CLI, or agent build / upgrade."
---

# Charon agent

The agent is one static Go binary (`agent/`, forked from the Polaris agent) that runs as a
privileged service and doubles as the administrator's CLI on the host. It enrolls with a
one-time invitation code, pins the server's leaf certificate, reports heartbeat + posture,
receives its own ZTNA tags and segmentation policies, reads the host firewall, and on Linux
enforces those policies in its own nftables table. There is no GUI. Its trust model is business rule 4: **pin + bearer** — never system roots.

## Which file

| You need… | Read |
|---|---|
| the wire protocol (enroll, heartbeat, posture, config, state, login, the WS), the Go package map, the CLI | [references/agent-protocol.md](references/agent-protocol.md) |
| enrollment internals and cert-pin rotation (the two canonical patterns), revocation | [references/enrollment-pinning.md](references/enrollment-pinning.md) |
| how the server builds, versions and serves the agent; push deployment (SSH / WinRM install, upgrade, uninstall, `agent.conf`, the service units, the SSH Deployment card and onboarding scripts, Intune publishing) | [references/agent-build.md](references/agent-build.md) |

## Invariants

- **The agent trusts only the pinned leaf SHA-256** (canonical ∪ staged), not system roots
  (`agent/internal/pinned/tls.go → VerifyPeerCertificate()`; server side the SHA-256 of the
  leaf DER, as `src/services/certInfo.ts → leafPin()` and
  `src/services/webServerService.ts → certFacts()` compute it). An empty pin set trusts
  nothing, and the agent never adopts one. `agent.conf` spells a pin `sha256:<hex>`; the
  server's API speaks bare hex (`agent/internal/config/config.go → NormalizePins()`).
- **Rotating the server cert without re-enrolling agents requires staging the new pin first**
  and letting every agent take it in, then swapping, then retiring the old pin (rule 4). The
  swap refuses an unstaged pin; the last pin and the served cert's pin are never retired
  (rule 4a). The agent follows a rotation by saving the new set and exiting for a service
  restart — so the unit MUST restart it on a clean exit.
- **Bearers and invitation codes are stored hashed (SHA-384) and shown once** (rule 3).
  Revoking a bearer sets the endpoint `revoked` and locks out both WS and HTTP.
- **The CLI's privilege is the operating system's** (rule 13): `tags` / `policies` /
  `firewall` only on the admin endpoint; the bearer never crosses the local channel; `status`
  names no tag or policy.
- **What an agent is told is server-authoritative and bearer-scoped** (rule 14), and
  delivering a policy enforces nothing — an endpoint is `hostEnforcementMode = monitor` until
  an operator with `enforcement` fullwrite switches it.
- **Host enforcement only restricts, and only in the agent's own table** (rule 17): Linux
  `inet charon`, never another table; apply → verify the server is reachable → else roll back;
  a local `firewall disable` hold outranks the server. agent-protocol.md → "Host enforcement".
- **A login binding outranks an OS-reported one** (rule 15). A login, logout, os-user change
  or posture-state change must reconcile tags — `src/jobs/tagReconcileJob.ts →
  enqueueReconcile()` from the agent routes.
- **The agent has no remote-execution surface.** Nothing the server sends is run.
- **Push deploy (business rule 12):** `endpoints` fullwrite; pinned SSH / WinRM (rule 11); the
  binary's manifest SHA-256 is checked on the host before it is installed; each install mints
  its own single-use 10-minute code into a root / SYSTEM-only `agent.conf`; uninstall revokes
  the bearer.
- **A revoked bearer's live WebSocket is closed too**, in whichever process holds it
  (`agentTokenService → revokeBearer()` → `agentChannelService → publishDisconnect()`).
- **Every pin-store change pushes `refresh-config`** to connected agents
  (`certPinService` → `publishConfigRefresh("*")`).
- **The wire shapes are hand-mirrored**: `agent/internal/transport/client.go` and
  `src/api/routes/agents.ts` + `agentStateService` / `agentEnrollmentService`. Change server
  and agent together, bump `agent/VERSION`, and regenerate the Windows version resources
  (`make winres`).

Related: `charon-api-rbac` (the public agent routes and CSRF exemption),
`charon-change-impact` → services/agent-trust.md (the server-side services),
`charon-business-rules` (rules 3, 4, 12–17).
