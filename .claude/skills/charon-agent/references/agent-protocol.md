# Agent protocol

The agent enrolls once (`{ endpointId, bearerToken, serverCertPins }`), then talks to the server
over HTTPS pinned to the server's leaf certificate, with a per-agent bearer. It reports a
heartbeat and posture, polls its config and state, and holds a WebSocket open for server
nudges. Everything the server pushes is a nudge — the data is always fetched over HTTP.

## Routes (server side)

| Agent action | Route | Server code |
|---|---|---|
| ask which login to show | `GET /api/v1/agent/auth-config` (public) — `{ mode, params }`. The Go agent does not call it: it reads `authMode` from `GET /agents/config`. Kept for other clients. The mode is set in Users → Authentication → Settings (`PUT /auth/agent-mode`) | `src/services/authService.ts → getAgentAuthConfig()` |
| enroll | `POST /api/v1/agents/enroll` (public, `enrollLimiter`) — `{ code, hostname, osPlatform, osVersion, arch, agentVersion, observedFingerprint }` | `src/services/agentEnrollmentService.ts → enroll()` — `observedFingerprint` (the bare-hex pin the agent is pinned to) must be an agent pin or the enroll is refused and the code left spent; a code minted by a push deployment flips that deployment `active` (`agentDeployService → markDeploymentEnrolled()`) |
| heartbeat | `POST /api/v1/agents/heartbeat` (bearer) — `{ ip, mac, hostname, osVersion, agentVersion, osUsers[], facts { kind, domain, managedBy[] } }`; a changed hostname / OS / fact set reconciles the endpoint (the device_* tag sources, business rule 16) | `src/services/agentHeartbeatService.ts → recordHeartbeat()`; hands `osUsers` to `osUserBindingService → applyOsUsers()` (a no-op unless Setting `agent.userBinding` is `os-user`); the route reconciles and pushes `refresh-state` when the binding changed |
| posture | `POST /api/v1/agents/posture` (bearer) — `{ posture: { diskEncryption?, firewall?, antivirus?, osVersion? } }`; an undetermined signal is OMITTED, never sent as false | `src/services/postureService.ts → ingestPosture()`; reconcile on change |
| config / pin refresh | `GET /api/v1/agents/config` (bearer) → `{ serverCertPins, authMode, heartbeatIntervalSec }` | `src/services/certPinService.ts → getAgentCertPins()` + auth mode; records the delivered pins |
| state | `GET /api/v1/agents/state` (bearer; ETag / `If-None-Match` → 304; `no-store`) → `{ revision, tags[{name, reasons}], policies[…], hostEnforcementMode, boundUser?, peers{tag: [ip]}, alwaysAllow[cidr] }`. `peers` holds only the source tags of policies this endpoint enforces as a destination on the host; a host that enforces nothing learns no other endpoint's address | `src/services/agentStateService.ts → getEndpointState()` (business rule 14); peers and the always-allow list from `src/services/hostEnforcementService.ts` |
| enforcement report | `POST /api/v1/agents/enforcement` (bearer) — `{ revision, mode, status, backend?, rules?, sets?, elements?, detail? }`; `status` is `monitoring` / `applied` / `rolled_back` / `error` / `unsupported` / `held`; `detail` is capped at 500 and never interpreted | `hostEnforcementService → recordEnforcementReport()` — stored on `Endpoint.hostEnforcementReport`; an Event (`host_enforcement.<status>`) when the status changes, or the revision for an apply; `monitoring` / `unsupported` write none |
| user login (local) | `POST /api/v1/agents/login` (bearer, `agentLoginLimiter`) — `{ username, password, totp? }` → `{ ok, user }` or `{ mfaRequired: true }`; 400 unless the mode is local | `authService → localLogin()` + `totpLoginStep()`; `verificationService → bindVerification()`; reconcile + `refresh-state` |
| user login (browser) | `POST /api/v1/agents/login/start` → `{ url, code, userCode, expiresInSec, pollIntervalSec }`; `POST /agents/login/poll { code }` → `pending` / `bound` / `expired` | `src/services/agentLoginService.ts`; the person confirms at `/agent-login.html` (`src/api/routes/agentLogin.ts`) — business rule 15 |
| logout | `POST /api/v1/agents/logout` (bearer) | `verificationService → clearBinding()`; reconcile + `refresh-state` |
| telemetry socket | WS `/api/v1/agents/ws` (bearer in `Sec-WebSocket-Protocol: bearer.<token>`) | `src/api/routes/agentsWs.ts` + `src/services/agentChannelService.ts` — open → `online` + `hello` frame, close → `offline` (unless a newer socket replaced it); 30 s ping / pong; a non-JSON frame closes that socket |
| server → agent | WS frames `{type:"refresh-config"}`, `{type:"refresh-state"}` (empty payloads) | `agentChannelService → publishConfigRefresh()` (every pin-store change) / `publishStateRefresh()` (a reconcile change, a policy / service edit, a binding change); cross-process via Postgres NOTIFY `charon_agent_cfg_refresh` |
| binary download | `GET /api/v1/agents/binary/:file` (public, `agentBinaryLimiter`) | `src/api/routes/agentBinary.ts` — manifest files only; the Windows push install fetches here pinned |
| liveness | (leader job) | `src/jobs/endpointSilenceJob.ts` — an `online` endpoint silent for 2 heartbeat intervals goes `offline`; abstains while the whole fleet is dark |

Every bearer route acts on the bearer's own endpoint; none takes an endpoint id from the request.

## Agent side (`agent/`)

One Go module, `github.com/charon/agent`, built `CGO_ENABLED=0`.

| Package | What it does |
|---|---|
| `agent/cmd/charon-agent/main.go` | flag / subcommand dispatch; `runAgent()`: load `agent.conf`, enroll if there is no bearer, start the CLI endpoints, then the heartbeat (60 s, or the server's `heartbeatIntervalSec`), posture (300 s) and config + state (600 s) loops and the WebSocket. All loops share one random start jitter so a fleet deployed together does not beat in step |
| `agent/cmd/charon-agent/service_windows.go` | the SCM handler (from Polaris): Stop / Shutdown cancel the run context |
| `agent/cmd/charon-agent/ipc_handler.go`, `cli.go` | the CLI commands and the service side that answers them |
| `agent/internal/config` | `agent.conf` (INI): `server_url`, `cert_fingerprint(s)` as `sha256:<hex>`, `enrollment_token` → `bearer_token`, `agent_id`; atomic 0600 save; a protected DACL on Windows. `NormalizePins()` / `BarePin()` bridge the server's bare-hex pins |
| `agent/internal/pinned` | the TLS verifier: the leaf's SHA-256 must be in the pin set; system roots are never consulted; an empty set trusts nothing |
| `agent/internal/transport` | `client.go` (every route above; `StatusError` unwraps the server's `{error}`), `ws.go` (reconnect with backoff) |
| `agent/internal/state` | the last `/agents/state` answer, cached as `state.json` beside `agent.conf` so `tags` / `policies` answer offline |
| `agent/internal/ipc` | the CLI ↔ service channel: two endpoints, privilege enforced by the OS (business rule 13) |
| `agent/internal/firewall` | the host firewall inventory (read-only: nftables over netlink on Linux via `github.com/google/nftables`, frontend firewalld / ufw detected; Windows Defender Firewall over COM; `IsOwnedName()` marks what the agent owns) — and the enforcement half: `plan.go → Plan()` turns the state into a `Ruleset` (pure, platform-neutral, hashed), `apply_linux.go` writes it as the `inet charon` table in one netlink batch, `apply_other.go` is the unsupported stub. See "Host enforcement" below |
| `agent/internal/enforce` | the `Controller`: decides monitor / enforce / held on every state change, applies, verifies the server is still reachable, rolls back, reports |
| `agent/internal/posture` | disk encryption, antivirus, and the firewall signal taken from the inventory so posture and `firewall show` cannot disagree |
| `agent/internal/devicefacts` | what the device says it is: `kind` (Windows ProductType; a graphical default systemd target is a workstation), `domain` (`NetGetJoinInformation`; `realm list`), `managedBy` (Intune MDM enrollment, the Azure Connected Machine agent, a Satellite-registered rhsm; a joined domain implies `ad`). Cached ten minutes; shown by `charon-agent status` |
| `agent/internal/osuser` | interactive OS sessions (`who`; WTS on Windows), system accounts excluded, capped at 32 |
| `agent/internal/collectors` | host identity from the Polaris agent: hostname, OS, primary address |

**Pin rotation on the agent:** `refreshConfig()` compares the server's pins with `agent.conf`;
on a difference it saves the new set and exits 0, and the service manager restarts it
(`Restart=always`; `sc.exe failure` actions on Windows). The restart is what swaps the pinned
TLS config on the HTTP client and the WebSocket together. An empty pin set from the server is
never adopted.

**CLI:** `status` (any local user); `tags`, `policies`, `firewall show | diff | disable |
enable | clear` (admin endpoint); `login`, `logout`. `login` asks the service for the auth mode — local prompts for a username,
a no-echo password and, if asked, an authenticator code; SAML / OIDC prints the confirmation
page link and the user code, then polls.

**What the fork removed from the Polaris agent:** every monitoring collector and sample stream,
`internal/scriptexec`, `internal/reboot` and the command poll. A Charon agent has no
remote-execution surface.

## Host enforcement (business rule 17)

Linux / nftables only. Windows and macOS report `unsupported` and write nothing.

- **What is written:** one table, `inet charon`, with one chain `input` (hook input, priority
  -10, policy accept). Nothing else on the host is read for the purpose or touched — firewalld,
  ufw and hand-written tables stay as they are, so the result can only be *more* restrictive
  than the host already was. A port the host's own firewall blocks stays blocked whatever a
  Charon policy allows.
- **Rule order:** accept loopback, established / related, IPv6 neighbour discovery and the
  always-allow networks; then each policy this endpoint is the *destination* of with targets
  `host` or `both`, in priority order (source = the peer set of the policy's source tag, or
  anyone when it has none); then a final drop for every **governed** service — a protocol /
  port some allow policy names (ICMP too, when an allow policy names it). A port no policy
  names is never dropped. `tcp` / `udp` with no ports means any port of that protocol and
  governs nothing. A `deny` policy is a drop rule in its priority position.
- **Sets:** per source tag `p<i>_4` / `p<i>_6` from `peers[tag]` (generated names — a tag name
  is not a safe kernel object name); `always4` / `always6` interval
  sets from `alwaysAllow`. Caps: `MaxRules` 4096, `MaxSetElements` 65 536 — over either, the
  plan fails and nothing is applied.
- **`monitor`:** plan, report `monitoring` with "would apply N rules", remove the table if one
  is there. **`enforce`:** apply atomically, then confirm a heartbeat reaches the server within
  30 s (the check gives up at about 27 s); no contact → remove the table and report
  `rolled_back`. A plan already verified (its hash is in `enforcement.json` beside
  `agent.conf`) is re-applied on a restart without a new window, so a service restart leaves no
  gap.
- **Local hold:** `charon-agent firewall disable` writes `enforcement.hold` beside `agent.conf`
  and removes the table; the agent reports `held` and applies nothing until `firewall enable`.
  It survives restarts and upgrades. `firewall diff` prints the plan against what is installed;
  `firewall clear` removes the table without the service (what the uninstall script runs).
- **The reported `rules` / `elements` are the planned counts**, not a kernel readback.

**Not built yet:** Windows host enforcement (a Charon-owned WFP layer is the candidate), a
macOS firewall reader, source-side (egress) rules, and drift self-heal — a `charon` table
deleted by hand stays gone until the next state change or service restart.

**Testing it live:** the destination host's own firewall must already allow the port, or every
probe reads "blocked" before Charon does anything (firewalld on a RHEL-family image blocks
5432 by default).
