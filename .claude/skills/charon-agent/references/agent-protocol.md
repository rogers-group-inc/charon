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
| state | `GET /api/v1/agents/state` (bearer; ETag / `If-None-Match` → 304; `no-store`) → `{ revision, tags[{name, reasons}], policies[…], hostEnforcementMode, boundUser? }` | `src/services/agentStateService.ts → getEndpointState()` (business rule 14) |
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
| `agent/internal/firewall` | READ-ONLY host firewall inventory: nftables over netlink on Linux (`github.com/google/nftables`; frontend firewalld / ufw detected), Windows Defender Firewall over COM. `IsOwnedName()` marks the `charon` table / `charon-*` rules the agent will own |
| `agent/internal/posture` | disk encryption, antivirus, and the firewall signal taken from the inventory so posture and `firewall show` cannot disagree |
| `agent/internal/devicefacts` | what the device says it is: `kind` (Windows ProductType; a graphical default systemd target is a workstation), `domain` (`NetGetJoinInformation`; `realm list`), `managedBy` (Intune MDM enrollment, the Azure Connected Machine agent, a Satellite-registered rhsm; a joined domain implies `ad`). Cached ten minutes; shown by `charon-agent status` |
| `agent/internal/osuser` | interactive OS sessions (`who`; WTS on Windows), system accounts excluded, capped at 32 |
| `agent/internal/collectors` | host identity from the Polaris agent: hostname, OS, primary address |

**Pin rotation on the agent:** `refreshConfig()` compares the server's pins with `agent.conf`;
on a difference it saves the new set and exits 0, and the service manager restarts it
(`Restart=always`; `sc.exe failure` actions on Windows). The restart is what swaps the pinned
TLS config on the HTTP client and the WebSocket together. An empty pin set from the server is
never adopted.

**CLI:** `status` (any local user); `tags`, `policies`, `firewall show` (admin endpoint);
`login`, `logout`. `login` asks the service for the auth mode — local prompts for a username,
a no-echo password and, if asked, an authenticator code; SAML / OIDC prints the confirmation
page link and the user code, then polls.

**What the fork removed from the Polaris agent:** every monitoring collector and sample stream,
`internal/scriptexec`, `internal/reboot` and the command poll. A Charon agent has no
remote-execution surface.

**Not built yet:** host firewall writes (every endpoint is `monitor`), peer addresses in the
state, a macOS firewall reader.
