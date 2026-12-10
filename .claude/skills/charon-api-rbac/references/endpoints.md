# Endpoint catalogue (under /api/v1)

Gates read "mount gate" unless the route adds its own. Paths are relative to `/api/v1`. The
public / authenticated split and catalogue moved from ARCHITECTURE.md § 4, expanded per route
file.

### Public — operator auth (`src/api/routes/auth.ts`)
Mounted before `requireAuth`; each route gates itself. The login steps run the Local Login
Access gate and are CSRF-exempt (`/api/v1/auth/login` prefix).
- `POST   /auth/login`          — local password step; `loginLimiter`. Answers `{ ok }` (session
  issued), `{ mfaRequired, methods }` or `{ passwordChangeRequired, policy }` (pending state in
  the session, `src/utils/pendingAuth.ts`)
- `POST   /auth/login/totp`     — TOTP / backup-code step (`isBackupCode`); `loginLimiter`
- `POST   /auth/login/password-change` — forced change, only after every factor; `passwordChangeLimiter`
- `POST   /auth/logout`
- `GET    /auth/me`             — 401 when signed out; else user, authProvider, role + colour,
  permissions, totpEnabled, autoLogoutMinutes, timezone, detectedTimezone, serverTimezone,
  theme + themeSource (business rule 21: the account's own theme, else the server default, else
  null; `themeSource` is `user` / `server` / `none`),
  deviceApprover (on the browser approver list AND the gate on — rule 20(c)) (drives `Charon.init()`)
- `/me/timezone` (`userTimezone.ts`, behind `requireAuth`, NO function-key gate; it needs a session):
  `GET` returns `{timezone, serverTimezone, options}`; `PUT {timezone}` (Zod-strict IANA name or
  `"auto"`, audited `user.timezone.changed`); `POST /detected {timezone}` (the browser's zone on
  boot; best-effort, always 200 when authenticated)
- `/me/theme` (`userTheme.ts`, behind `requireAuth`, NO function-key gate; it needs a session;
  business rule 21): `GET` returns `{theme, source, own, serverDefault}`; `PUT {theme}` (checked
  by `userThemeService → normalizeThemePreference()`, 400 on anything else, `"auto"` refused;
  `null` hands the account back to the server default). Audited `user.theme.changed`, except a
  band step (erdtree → erdtree), which is saved silently
- `GET    /auth/password-policy` — PUBLIC: policy, rule labels, limits (wizard + forced change need it)
- Self-service, `requireSessionUser` (a session, never an API token):
  `PUT /auth/password` (`passwordChangeLimiter`; revokes other sessions, rotates this one),
  `GET /auth/totp/status`, `POST /auth/totp/enroll`, `POST /auth/totp/confirm` and
  `DELETE /auth/totp` (`totpCodeLimiter`)
- Settings, `requireAuth` + `authentication` read (GET) / write (PUT):
  `PUT /auth/password-policy`, `GET|PUT /auth/session-settings` (turning `skipLoginPage` ON
  needs a caller signed in via SAML / OIDC and a ready provider), `GET|PUT /auth/agent-mode`
  (the endpoint agent's sign-in mode; was `/server-settings/auth-mode`),
  `GET|PUT /auth/login-access` (PUT: `adminActionLimiter`; refuses a scope excluding the
  caller's own IP; was `PUT /server-settings/login-access`)

### Public — operator SSO (`src/api/routes/authSso.ts`, mounted at `/auth`)
- `GET  /auth/saml/config`, `/auth/oidc/config`, `/auth/entra-proxy/config` — login-page probes
  (booleans + a SAML brand hint); `ssoCallbackLimiter`
- `GET  /auth/saml/login`, `/auth/oidc/login` — redirect to the IdP; `ssoEntryLimiter`
- `POST /auth/saml/callback` — ACS (cross-site form POST, CSRF-exempt); `ssoCallbackLimiter`
- `GET  /auth/oidc/callback`; `ssoCallbackLimiter`
- `POST /auth/saml/logout` (`requireAuth`) — returns the IdP single-logout URL when the session came from SAML
- `GET  /auth/entra-proxy/login` — App Proxy header login (trusted connector IPs only); `entraProxyLoginLimiter`
- Every failure redirects to `/login.html?error=…`
- Settings: `GET /auth/{saml,oidc,ldap,entra-proxy}/settings` (`authentication` read; secrets
  masked), `PUT …/settings` and `POST …/test` (`authentication` write)

### Passkeys (`src/api/routes/authPasskeys.ts`, mounted at `/auth`)
- Public: `GET /auth/passkeys/config` (`ssoCallbackLimiter`), `POST /auth/passkeys/login/options`,
  `POST /auth/passkeys/login` (passwordless; CSRF-exempt), `POST /auth/login/passkey/options`,
  `POST /auth/login/passkey` (second factor, needs the pending password step) — all
  `passkeyCeremonyLimiter` + Local Login Access
- Self (`requireSessionUser`): `GET /auth/passkeys`, `POST /auth/passkeys/register/options`
  (current password required), `POST /auth/passkeys/register`, `PATCH|DELETE /auth/passkeys/:id`
- `GET|PUT /auth/passkey-settings` — `authentication` read / write

### Browser registration — self (`src/api/routes/authDevices.ts`, mounted at `/auth`; business rule 20)
The registration screen's routes are in `DEVICE_GATE_ALLOWED` (`src/api/middleware/deviceGate.ts`),
so an unregistered browser can reach them; the rest are gated like everything else.
- `GET    /auth/device` — this browser's state (`active` / `pending` / unregistered), what the screen
  may offer (request, self-approve, enrollment code, emailed code — `emailAvailable`), suggestedName
- `POST   /auth/device/request` (`deviceRequestLimiter`) — ask an approver (409 when the gate is off)
- `POST   /auth/device/self-approve` (`deviceRequestLimiter`) — only as `selfApproval` allows (20(e))
- `POST   /auth/device/enroll` (`deviceEnrollAddressLimiter` 15 min / 20 per IP +
  `deviceEnrollAccountLimiter` 15 min / 5 per account) — redeem a one-time code
- `POST   /auth/device/email-code` (`selfCodeAddressLimiter` 1 h / 10 + `selfCodeAccountLimiter`
  1 h / 3) — Self-Registration; 503 while no email channel (SMTP / Microsoft 365) is enabled
- My browsers (`requireSessionUser`): `GET /auth/devices` (Endpoint column with `endpoints:read`),
  `POST /auth/devices/sign-out-others`, `POST /auth/devices/:deviceId/sign-out`,
  `PATCH|DELETE /auth/devices/:deviceId` — never the browser you are on

### Browser registration — admin and approvers (`src/api/routes/devices.ts`, mounted at `/devices`)
No function key: gated inside the file.
- Admin-equivalent SESSION only (`requireAdminSession`: `users` AND `roles` fullwrite, an API token
  refused): `GET|PUT /devices/approvers`, `POST /devices/approvers/preview`,
  `GET|PUT /devices/settings` (GET adds `emailAvailable`; PUT 409 `gate_enable_refused` when the
  actor's or every approver's browser is unregistered)
- On the approver list (`requireDeviceApprover`, session only): `GET /devices`,
  `GET /devices/pending-count`, `GET /devices/:id`, `POST /devices/:id/approve` (`replaceDeviceId`
  at the person's limit), `POST /devices/:id/reject`, `POST /devices/:id/revoke`,
  `POST /devices/enrollment-codes` — revoke and codes keep rule 10's escalation guard; approving
  one's own browser or issuing oneself a code is 403 unless `selfApproval` covers the caller

### Users — `users read` (`src/api/routes/users.ts`)
- `GET    /users` — accounts + isOnline / totpEnabled / passkeyCount / needsRoleReview /
  deviceCount / signedInDeviceCount (+ pendingDeviceCount for an approver with the browser gate on)
- `POST   /users` (write) — local account; role may not exceed the caller (`assertGrantWithinCaller`)
- `PUT    /users/:id/password`, `PUT /users/:id/role`, `DELETE /users/:id/totp`,
  `DELETE /users/:id/passkeys`, `DELETE /users/:id` (write) — refused on an admin-equivalent
  account unless the caller is admin-equivalent; last admin-equivalent account protected (409);
  the target's sessions are revoked
- `DELETE /users/:id/role-review` (write) — dismiss the new-SSO-account flag
- `GET    /users/:id/passkeys`
- `GET    /users/:id/devices` — the account's browsers (Endpoint column with `endpoints:read`);
  `POST /users/:id/devices/sign-out-all`, `POST /users/:id/devices/:deviceId/sign-out`,
  `PATCH|DELETE /users/:id/devices/:deviceId` (write; same admin-equivalent guard; never the
  caller's own current browser)

### Roles — per route (`src/api/routes/roles.ts`)
- `GET    /roles/functions`, `GET /roles`, `GET /roles/:id` — `roles` read
- `POST   /roles`, `PUT /roles/:id`, `DELETE /roles/:id` — `roles` write; a role may only grant
  what the caller holds (an edit counts raised keys only); taking admin-equivalence away needs
  an admin-equivalent caller and never leaves zero admin-equivalent users

### Group mappings — `users fullwrite` (`src/api/routes/groupMappings.ts`)
- `GET /group-mappings[?provider=]`, `GET /group-mappings/:id`, `POST`, `PUT /:id`, `DELETE /:id`
  — the mapped role may not exceed the caller; withdrawing an admin-equivalent mapping needs an
  admin-equivalent caller

### Public — agent (`src/api/routes/agent.ts`, `src/api/routes/agents.ts`, `src/api/routes/agentsWs.ts`)
- `GET    /agent/auth-config`   — server-dictated agent login mode
- `POST   /agents/enroll`       — invitation code → bearer + cert pins (rate-limited)
- `POST   /agents/heartbeat`    — agent bearer; address, OS, agent version, `osUsers` (≤ 32) and `facts { kind, domain, managedBy[] }`; reconciles + pushes `refresh-state` when the os-user binding or the device's hostname / OS / facts changed
- `POST   /agents/posture`      — agent bearer; enqueues a reconcile when the state changed
- `GET    /agents/config`       — agent bearer; current pins (rotation) + active auth mode
- `POST   /agents/enforcement`  — agent bearer; what the agent did with its policies: `{ revision, mode, status, backend?, rules?, sets?, elements?, detail? }` → stored on the Endpoint, audited on a status change (business rule 17)
- `GET    /agents/state`        — agent bearer; the bearer's OWN tags + policies + `hostEnforcementMode` + bound user + `peers` (addresses of the source tags it enforces against) + `alwaysAllow`; ETag = content revision, 304 on `If-None-Match`, `Cache-Control: no-store` (business rule 14)
- `POST   /agents/login`        — agent bearer; `agentLoginLimiter` (per endpoint); local mode only; `{ mfaRequired }` until a second call carries a `totp` that verifies; binds {user↔device↔IP}, enqueues reconcile
- `POST   /agents/login/start`  — agent bearer; `agentLoginLimiter`; begins the browser sign-in → `{ url, code, userCode, expiresInSec, pollIntervalSec }` (the url carries no code)
- `POST   /agents/login/poll`   — agent bearer; `{ code }` → `pending` | `bound` | `expired`
- `POST   /agents/logout`       — agent bearer; clears the binding, enqueues reconcile

Every bearer route acts on `req.agent.endpointId` and ignores any endpoint id in the request.

### Sign in a device — any signed-in SESSION (`src/api/routes/agentLogin.ts`, mounted at `/agent-login`)
The browser half of `charon-agent login` (business rule 15). No function key — it binds the
caller's own identity; `requireSessionUser` (an API token is refused) + `agentLoginConfirmLimiter`.
- `GET    /agent-login/request?code=` — which device the typed user code belongs to (changes nothing)
- `POST   /agent-login/confirm`       — `{ code }`; binds the session's user to that endpoint, reconciles, pushes `refresh-state`
- WS `GET /agents/ws`           — telemetry (bearer in `Sec-WebSocket-Protocol`)

### Endpoints — `endpoints read` (`src/api/routes/endpoints.ts`)
- `GET    /endpoints/invitations`        — `invitationCodes read`
- `POST   /endpoints/invitations`        — `invitationCodes write`; plaintext shown once
- `DELETE /endpoints/invitations/:id`    — `invitationCodes write`
- `GET    /endpoints`
- `GET    /endpoints/:id`                — includes tags
- `POST   /endpoints/:id/revoke`         — `endpoints write`
- `PATCH  /endpoints/:id/host-enforcement` — `{ mode: "monitor" | "enforce", notify? }`; **`enforcement` fullwrite** (business rule 17); Event + `refresh-state` to that agent. `notify` is a `NotifySpec` (`operationNotifyService → notifySpecSchema`: To / Cc / Bcc + email `channelIds`); the install's policy fills an empty one or refuses 400 before the write (business rule 23); answers `{ id, hostEnforcementMode, changed, notified }`
- `GET    /endpoints/host-enforcement/always-allow` (`enforcement` read), `PUT` (**`enforcement` fullwrite**) — `{ cidrs[] }`; mounted before `/:id`

### Agent push deployments — `endpoints read` (`src/api/routes/agentDeploy.ts`, mounted at `/agent-deployments`)
- `GET    /agent-deployments`                — list (never the invitation code id)
- `POST   /agent-deployments`                — 202; bulk targets, transport, credential — **`endpoints fullwrite`**, `adminActionLimiter` (business rule 12)
- `POST   /agent-deployments/:id/retry`      — retry / reinstall (fresh single-use code) — **`endpoints fullwrite`**
- `POST   /agent-deployments/:id/upgrade`    — **`endpoints fullwrite`**
- `POST   /agent-deployments/:id/uninstall`  — revokes the endpoint's bearer — **`endpoints fullwrite`**
- `DELETE /agent-deployments/:id`            — forget the record — **`endpoints fullwrite`**

### Public — agent installer download (`src/api/routes/agentBinary.ts`)
- `GET    /agents/binary/:file` — manifest binaries only, `agentBinaryLimiter`; mounted BEFORE `/agents` (whose router demands a bearer). The Windows push install pulls from here pinning the agent cert and checking the SHA-256.

### Integrations — `integrations read` (`src/api/routes/integrations.ts`)
- `GET    /integrations/types`
- `GET    /integrations`, `GET /integrations/:id` — secrets masked
- `GET    /integrations/health-summary` — enabled integrations whose last test failed (sidebar poll)
- `GET    /integrations/discoveries` — queued / running discovery runs
- `GET    /integrations/:id/fmg-activity` — FortiManager worker-lane snapshot (fortimanager only)
- `POST   /integrations`, `PUT /integrations/:id`, `DELETE /integrations/:id` — `integrations write`; the config is parsed with its type's schema on create AND update (`CONFIG_SCHEMAS`; SSRF host guard)
- `POST   /integrations/:id/test`, `POST /integrations/test` (unsaved config) — `integrations write`
- `POST   /integrations/:id/test/fortigate-sample` — FMG direct mode, one random managed gate — `integrations write`
- `POST   /integrations/:id/discover` — 202, queues a run (directory sources only) — `integrations write`
- `DELETE /integrations/:id/discover` — cancel a run — **`integrations fullwrite`**
- `POST   /integrations/:id/query` — READ-ONLY API console with the stored credentials (FMG `get`, FortiGate / Graph GET, LDAP search, Azure Resource Manager GET — plus POST to the Resource Graph query endpoint only), audited — **`integrations fullwrite`**
- `PATCH  /integrations/:id/enforcement` — **`enforcement fullwrite`** (dry_run ⇄ enforce); `{ mode, notify? }` as the host switch above (business rule 23); 404 for an unknown integration; a no-op writes nothing; answers `{ ok, mode, changed, notified }`
- `GET    /integrations/:id/enforcement-state` — `enforcement read`

### Directory — `directory read` (`src/api/routes/directory.ts`)
- `GET    /directory` — read-only DirectoryObject listing

### Groups — `groups read` (`src/api/routes/groups.ts`)
- `GET    /groups`, `GET /groups/:id/members`
- `POST   /groups`, `PUT /groups/:id`, `DELETE /groups/:id` — `groups write`

### Tags — `tags read` (`src/api/routes/tags.ts`)
- `GET    /tags`
- `POST   /tags`, `PUT /tags/:id`, `DELETE /tags/:id` — `tags write`
- `POST   /tags/:id/sources`, `DELETE /tags/sources/:sourceId` — `tags write`
- `POST   /tags/reconcile` — `tags write`; fleet-wide reconcile

### Policies — `policies read` (`src/api/routes/policies.ts`)
- `GET    /policies` — with `srcTag`, `dstTag`, `services`
- `POST   /policies`, `PUT /policies/:id`, `DELETE /policies/:id` — `policies write`. Body:
  `srcTagId` / `dstTagId` (null = any; at least one), `serviceIds[]`, `action`, `targets`,
  `priority`, `enabled`. Each write pushes `refresh-state` to the endpoints holding either tag.

### Service objects — `policies read` (`src/api/routes/serviceObjects.ts`, mounted at `/service-objects`)
- `GET    /service-objects`
- `POST   /service-objects`, `PUT /service-objects/:id`, `DELETE /service-objects/:id` — `policies write`; a delete is 409 while a policy uses the object

### Public — login branding (`src/api/routes/settings/customization.ts` → `publicBrandingRouter`)
Mounted at `/branding` BEFORE `requireAuth`; rate-limited (120/min). Returns only
`{ appName, subtitle, logoUrl, logoVersion }` — the logo only when one is uploaded AND "show on
login page" is on; never the app version (`brandingService.toPublicBranding`).
- `GET    /branding`

### Public — HA node enrollment (`src/api/routes/settings/ha.ts` → `haEnrollRouter`)
Mounted at `/ha/enroll` BEFORE `requireAuth`; rate-limited (`haEnrollLimiter`); CSRF-exempt at
exactly this path. The caller holds a single-use token, never a session (business rule 9).
- `POST   /ha/enroll`               — spend the token, record a pending request, return the poll handle
- `GET    /ha/enroll/:requestId`    — poll; `?download=1` downloads the bundle once, after approval

### Server settings — `serverSettingsSystem read` (`src/api/routes/serverSettings.ts`)
- `GET    /server-settings/ha` — leader state + replication (older summary; the HA tab uses `/ha/*`)
- `GET    /server-settings/identification`

The old `/server-settings/certificates{,/stage,/promote}` routes are gone; the leaf cert changes
only through the Web Server tab's rotate flow below.

### Server Settings tabs (`src/api/routes/settings/*.ts`)
Mounted at `/server-settings` (and the root mounts noted) with NO router-level gate — every route
declares its own `requirePermission`. "sys" = `serverSettingsSystem`, "data" =
`serverSettingsData`.

**Identification** (`identification.ts`) — sys read for GET / previews, sys write for mutations and outbound probes
- `/server-settings/tags` (GET, POST), `/tags/settings` (GET, PUT), `/tags/filter-schema` (GET),
  `POST /tags/preview-criteria` (read), `PUT|DELETE /tags/:id` — asset tags, not ZTNA tags
- `GET|PUT /server-settings/dns`, `POST /dns/test` (write)
- `GET /server-settings/oui`, `POST /oui/refresh`, `GET /oui/lookup/:prefix`,
  `GET|POST /oui/overrides`, `DELETE /oui/overrides/:prefix`
- root mount `/device-icons`: `GET /`, `POST /`, `PUT /:id`, `DELETE /:id`; `GET /:id/image` —
  no permission key (any signed-in user; SVG served under a sandboxing CSP)
- root mount `/asset-types`: `GET /`, `GET /match-schema`, `POST /match-preview` (read),
  `POST /match-apply` (write), `GET /:id`, `POST /`, `PUT /:id`, `DELETE /:id`

**Web Server** (`webServer.ts`) — anything touching TLS, pins, nginx or the login scope is fullwrite
- `GET /server-settings/certificates` (read), `POST` (fullwrite, multipart, `adminActionLimiter`), `DELETE /:id`
  (fullwrite) — trusted CA list, NOT the leaf
- `GET /server-settings/https` (read) — served leaf-cert facts
- `GET /server-settings/proxy` (read); `PUT /proxy`, `POST /proxy/adopt-managed-mode`,
  `POST /proxy/apply` (fullwrite; apply also `adminActionLimiter`)
- `POST /server-settings/proxy/cert/preflight` (fullwrite, multipart cert + key) — validate a pair
- `POST /server-settings/proxy/cert/rotate` (fullwrite, `adminActionLimiter`) — refuses an unstaged pin (409)
- `GET /server-settings/agents/cert-pins/summary` (read) — per-pin uptake + the accepted store
- `POST /server-settings/agents/cert-pins/bulk-add` (fullwrite, `adminActionLimiter`) — stage a pin
- `POST /server-settings/agents/cert-pins/bulk-remove` (fullwrite, `adminActionLimiter`) — retire a pin; 409 for the
  served cert's pin; the last pin is never retired (business rule 4a)

**Agents** (`agents.ts`, mounted at `/server-settings`; ported from polaris)
- `GET|PUT /server-settings/agents/windows-ssh` (sys read / write) — SSH Deployment onboarding config
- `POST /server-settings/agents/windows-ssh/generate` (sys write **+ `credentials write`**, `adminActionLimiter`) — the deployment keypair
- `GET /server-settings/agents/windows-ssh/script?platform=&kind=` (sys read) — onboarding remediation / detection script, or `kind=offboarding`
- `GET /server-settings/agents/build/inventory`, `/build/current`, `/build/:buildId` (sys read); `POST /agents/build` (sys write, `adminActionLimiter`, 202); `DELETE /agents/build/:buildId` (sys write); `POST /agents/prune` (sys write, limiter) — the in-app agent build
- `GET|PUT /server-settings/agents/auto-build` (sys read / write); `GET /agents/signing` (sys read — config masked, availability incl. the resolved jar path read-only, `certInfo`, `keystoreManaged`, `managedKeystorePath`; never a password), `PUT /agents/signing` (strict body — no jar path field), `POST /agents/signing/test` (sys write, limiter)
- `POST /server-settings/agents/signing/keystore` (sys write, `adminActionLimiter`, multipart `file` + `password`, 256 KB → 413) — validate, then install the uploaded PKCS#12; `DELETE /agents/signing/keystore` (sys write, limiter) — remove the uploaded keystore only
- `GET /server-settings/agents/auto-upgrade-setting` (sys read) → `{ enabled }`, default false; `PUT` (sys write **+ `endpoints fullwrite`**, `adminActionLimiter`) — a standing upgrade-all after each published build
- `GET /server-settings/agents/script-publish/targets` (sys read); `POST /script-publish/intune` (sys write **+ `integrations fullwrite`**) — always UNASSIGNED
- `GET /server-settings/agents/script-publish/arc/machines?integrationId=` (sys read) — the Azure Arc machine roster for the picker, each with the enrolled agent reporting its hostname; `POST /script-publish/arc` `{ integrationId, armIds[] }` (sys write **+ `integrations fullwrite`**) — RUNS the onboarding script as root / SYSTEM on the named machines (explicit ids only, 200 per run, opt-in `allowRunCommand`); `GET /script-publish/arc/result?integrationId=&armId=` (sys read) — one machine's outcome
- `GET /server-settings/agents/ssh-host-keys`, `GET /tls-cert-pins`, `GET /archived-host-pins` (sys read); `DELETE /ssh-host-keys/:id`, `DELETE /tls-cert-pins/:id`, `POST /tls-cert-pins/:id/trust {fingerprint}` (sys write) — business rule 11
- `GET|PUT /server-settings/agents/server-url` (sys read / write) — override + effective URL (allowlisted) + `derived` (what it would be without the override)
- `GET /server-settings/agents/installed` (`endpoints read`) → `{ agents, currentVersion }`; `/installed-summary` (`endpoints read`) → `agentDeployService → installedSummary()` (per-status and per-version counts for the card's fleet line)
- `GET|PUT /server-settings/agents/user-binding` (`agentUserBinding.ts`; **`authentication` read / fullwrite**) — `{ mode: "login" | "os-user" }` (business rule 15)
- `POST /server-settings/agents/upgrade-all` (sys write **+ `endpoints fullwrite`**, `adminActionLimiter`)
- `GET|PUT /server-settings/ipv6` (read / write),
  `GET /login-access` (read; the read-only Web Server card — editing is `PUT /auth/login-access`)

**Maintenance + Retention** (`maintenance.ts`, mounted at `/server-settings`)
- `GET /server-settings/database`, `/capacity-advisor`, `/platform-lifecycle`, `/pg-tuning`,
  `/queue-mode` — sys read; `POST /capacity-advisor/stage` — sys write (stages `.env`)
- `POST /database/backup` (data write); `POST /database/restore` (data fullwrite, multipart, `adminActionLimiter`);
  `GET /database/backups`, `/database/backup-tooling` (data read); `DELETE /database/backups/:id`,
  `GET /database/backups/:id/download` (data write)
- `GET /database/backup-schedule` (data read); `PUT` (data fullwrite — holds a passphrase)
- `POST /queue-mode`, `POST /security-tokens/generate` (data write); `POST /restart` (data fullwrite, `adminActionLimiter`)
- `GET /updates/check`, `/updates/status`, `/updates/repo`, `/updates/settings`,
  `/updates/history` (data read); `POST /updates/apply` (data fullwrite, `adminActionLimiter`); `POST /updates/dismiss`,
  `PUT /updates/settings` (data write); `GET /updates/activity` — no permission key (any
  signed-in user; redacted)
- `GET|PUT /sample-retention` (data read / write); `GET|PUT /agent-event-log` (sys read / write)

**Customization** (`customization.ts`)
- `GET /server-settings/branding` — no permission key (the sidebar reads it for every user);
  the login page reads the trimmed public view at `GET /branding` (see Public — login branding);
  `PUT /branding`, `POST /branding/logo` (multipart, magic-byte checked, no SVG),
  `DELETE /branding/logo` — sys write
- `GET|PUT /server-settings/reboot` (sys read / write)
- `GET /server-settings/default-theme` — no permission key (as in polaris; `/me/theme` echoes it
  anyway); `PUT /default-theme {theme}` — sys write; `null` clears it; audited
  `server.default_theme.changed` (business rule 21)

**Credentials** (`credentials.ts`)
- root mount `/credentials`: `GET /`, `GET /usage`, `GET /:id`, `GET /:id/usage` (credentials
  read); `POST /test` (credentials write, rate-limited, ownership-scoped), `POST /`, `PUT /:id`,
  `DELETE /:id` (credentials write: own rows; fullwrite: any row)
  — types `winrm` / `ssh` / `restapi` only (polaris's `snmp` / `http`, the MIB database and
  manufacturer profiles are not carried: Charon is agent-based)
- `/server-settings/manufacturer-aliases`: `GET` (sys read); `POST`, `PUT /:id`, `DELETE /:id`
  (sys write) — edited on the Identification tab, served from this router

**API Tokens** (`apiTokens.ts`)
- `GET /server-settings/api-docs` (sys read), `PUT` (sys write)
- root mount `/api-tokens`: `GET /` (apiTokens read); `POST /` (mint, role-bound; raw token
  returned once), `PUT /:id/trusted-hosts`, `POST /:id/revoke`, `DELETE /:id` (apiTokens write)

**High Availability** (`ha.ts`; root mount `/ha`)
- `GET /ha/status`, `POST /ha/advisories` (sys read)
- `POST /ha/enable`, `POST /ha/disable`, `POST /ha/tokens`, `POST /ha/enrollments/:id/approve`,
  `POST /ha/enrollments/:id/reject`, `GET /ha/teardown-script` (sys **fullwrite**; enable, disable, tokens and approve also
  `adminActionLimiter`)

### Maintenance — agent installers — `serverSettingsData read` (`src/api/routes/maintenance.ts`)
- `GET    /server-settings/maintenance/agents`, `GET …/agents/download/:file` — the built agent binaries (manifest allowlist)

Capacity, backups, updates and restart moved to `src/api/routes/settings/maintenance.ts` above.

### Events — `events read` (`src/api/routes/events.ts`)
- `GET    /events` — paginated, filtered audit log

### Automations — per route `automationManagement` (`src/api/routes/notificationRules.ts`, mounted at `/automations`)
- `GET    /automations` — every automation (api_call headers masked; broken references flagged)
- `GET    /automations/schema` — the wizard's vocabulary catalog (triggers, metrics, fields, scope conditions, channel types)
- `GET    /automations/scope-options` — `{ assetTypes, osPlatforms, managedBy, domains, tags, roles }` for the scope builder
- `GET    /automations/recipient-users` — the recipient picker's user list
- `POST   /automations/dimension-values` — device-filter values (hostname / IP / MAC) — read
- `POST   /automations/preview` — which endpoints would match / fire now — write
- `POST   /automations/message-example` — the rendered alert message for a sample endpoint — write
- `POST   /automations/test-delivery` — a real send of a test alert through the chosen actions (`testRun` alert) — write
- `POST   /automations` · `PUT /automations/:id` · `DELETE /automations/:id` — write; `notification_rule.*` Events
  (Polaris's poll-cadence, capacity-alert-hold and removal-impact endpoints are not carried.)

### Alert groups — per route `automationManagement` (`src/api/routes/alertGroups.ts`, mounted at `/automations/groups`)
- `GET    /automations/groups` · `GET /automations/groups/:id` — read
- `GET    /automations/groups/joinable` — automations whose trigger can join a group — read
- `GET    /automations/groups/:id/removal-impact` — what deleting the group changes — read
- `POST   /automations/groups` · `PUT /automations/groups/:id` · `POST /automations/groups/:id/clone` · `DELETE /automations/groups/:id` — write; `alert_group.*` Events

### Global quiet times — per route `automationManagement` (`src/api/routes/quietTimeSchedules.ts`, mounted at `/automations/quiet-times`; rule 22(j))
- `GET    /automations/quiet-times` · `GET /automations/quiet-times/:id` — read
- `GET    /automations/quiet-times/summaries` · `GET /automations/quiet-times/summaries/:id` — the summary log and one summary's covered / listed / recipients — read
- `GET    /automations/quiet-times/summaries/:id/email?address=` — the copy one recipient got — read
- `POST   /automations/quiet-times/summaries/:id/resend` — retry the recipients not yet reached — write; `quiet_time.summary_resent`
- `POST   /automations/quiet-times` · `PUT /automations/quiet-times/:id` · `DELETE /automations/quiet-times/:id` — write; `quiet_time.*` Events

### Delivery channels — per route `automationManagement` (`src/api/routes/notificationChannels.ts`, mounted at `/delivery-channels`)
- `GET    /delivery-channels` · `GET /delivery-channels/:id` — read; secrets masked (rule 22g)
- `GET    /delivery-channels/web-push` — the Web Push singleton's state — read
- `PUT    /delivery-channels/web-push` — turn Web Push on / off — write
- `POST   /delivery-channels/web-push/test` — a test push to the caller's own browsers — write
- `POST   /delivery-channels` · `PUT /delivery-channels/:id` · `DELETE /delivery-channels/:id` — write (delete refused while referenced); `notification_channel.*` Events
- `POST   /delivery-channels/:id/test` — send a test through the channel — write
- `POST   /delivery-channels/:id/generate-vapid` — mint and seal the VAPID keypair — write

### Alerts — per route `alerts` / `alertClear` (`src/api/routes/notifications.ts`, mounted at `/alerts`)
- `GET    /alerts` — `?severity=&acknowledged=&assetId=&search=&includeCleared=&sortBy=&sortDir=&limit=&offset=`; rows carry `canAcknowledge` / `canClear` for the caller (rule 22(m)) — `alerts` read
- `GET    /alerts/counts` — `{ live, unacknowledged, acknowledged, bySeverity }` (test alerts excluded) — `alerts` read
- `GET    /alerts/:id` — one alert for the viewer (the ack page) — `alerts` read
- `POST   /alerts/acknowledge` — `{ ids (≤ 2000), note?, source?: ack_page | web_push_action }` (default source `ui`) — `alerts` write, scoped below fullwrite to alerts on endpoints the caller enrolled; every id checked before any write (rule 22(m)); a required ack note is enforced
- `POST   /alerts/clear` — `{ ids (≤ 2000) }` — `alertClear` write + the same `alerts` scope as acknowledge (rule 22(m)); runs reset actions

### Maintenance schedules — per route `maintenanceManagement` (`src/api/routes/maintenanceSchedules.ts`, mounted at `/maintenance-schedules`)
- `GET    /maintenance-schedules` — every schedule; rows carry `canEdit` for a write caller (own schedules, or all at fullwrite) — read
- `GET    /maintenance-schedules/occurrences` — `?from=&to=` occurrences of the enabled schedules — read
- `GET    /maintenance-schedules/server-time` — the server's zone / offset (`serverClockInfo`) for the modal's wall-clock fields — read
- `GET    /maintenance-schedules/endpoints/:endpointId` — the endpoint's open windows, holds and schedule membership — read
- `POST   /maintenance-schedules/endpoints/:endpointId/release` — end the endpoint's current maintenance (closes `operator`, suppressed for the occurrence) — write, endpoint must be the caller's unless fullwrite
- `POST   /maintenance-schedules/preview` — `{ criteria?, assetIds? }` → matching endpoints (≤ 50 listed) — write
- `POST   /maintenance-schedules` · `PUT /maintenance-schedules/:id` · `DELETE /maintenance-schedules/:id` — write; `assertScheduleInScope`: write = own schedule, explicit endpoint ids the caller enrolled, no criteria (403); fullwrite = any. Reconciles inline; writes `maintenance_schedule.*` Events

### Notification preference — per route `alerts` read (`src/api/routes/notificationPreference.ts`, mounted at `/me/notification-preference`)
- `GET    /me/notification-preference` — `{ preference, options }` for the session account
- `PUT    /me/notification-preference` — `{ preference: email | push | any }`; a bearer with no session account gets 401

### Push subscriptions — per route `alerts` read (`src/api/routes/pushSubscriptions.ts`, mounted at `/push-subscriptions`)
- `GET    /push-subscriptions/key` — `{ enabled, publicKey }` (empty key while Web Push is off)
- `POST   /push-subscriptions` — save this browser's subscription for the session user (`oldEndpoint` replaces a rotated one)
- `DELETE /push-subscriptions` — remove this browser's subscription (the caller's own only)

### Enforcement notifications — per route `enforcement` (`src/api/routes/enforcementNotify.ts`, mounted at `/enforcement-notify`; business rule 23)
- `GET    /enforcement-notify/defaults` — **`enforcement fullwrite`**; what the mode-change dialog opens with: `{ notify, users, catalog, channels, policy }`
- `GET    /enforcement-notify/policy` — `enforcement read`; `{ policy, canEdit }`, plus the picker catalogue (`users`, `catalog`, `channels`) only when `canEdit` (fullwrite)
- `PUT    /enforcement-notify/policy` — **`enforcement fullwrite`**; `{ required, recipients? }` → `{ policy }`; one `setting.operation_notify_policy_updated` Event per real change

### Conflicts — `events read` (`src/api/routes/conflicts.ts`, mounted at `/conflicts`)
- `GET    /conflicts` — `?mine=1&kind=` — enforcement drift / error rows and duplicate endpoints, capped (`LIST_CAP`); a bearer's "mine" is empty
- `GET    /conflicts/count` — `{ count, scope }` by the account's `conflictScope`; a bearer counts all (rule 22h)
- `GET    /conflicts/scope` · `PUT /conflicts/scope` — `{ scope: all | mine }`, the session account's own (400 without one)
- `POST   /conflicts/:id/retry` — `enforcement` write; re-queues the enforcement sync for a retryable enforcement conflict (never leaves dry-run); writes `conflict.retry`

### Contacts (address book) — per route `contacts` (`src/api/routes/contacts.ts`, mounted at `/contacts`; rule 22(l))
- `GET    /contacts` — `?q&origin&limit&offset` — `contacts` read; one page + `total` (limit ≤ 200); `directorySources` is always empty (no directory sync in Charon)
- `GET    /contacts/search` — `?q` — `contacts` read, rate-limited 240/min; Charon users ∪ manual contacts, deduped by address (user wins), ≤ 50
- `POST   /contacts/preview` — `contacts` read; `{ assetCondition?, assetAllDevices?, assetIds? }` → `{ matchCount, unmonitoredCount (revoked), sample ≤ 100 }`
- `GET    /contacts/filter-schema` — `contacts` read; the endpoint scope vocabulary + option lists (so browsing the book needs no `automationManagement`)
- `GET    /contacts/endpoint-search` — `?q` — `contacts` read + `endpoints` read; bounded (≤ 25) non-revoked endpoints by hostname / IP, for pinning
- `GET    /contacts/:id` — `contacts` read
- `POST   /contacts` — `contacts` write; `createdBy` = the actor; 409 on a duplicate address; writes `contact.created`
- `PUT    /contacts/:id` · `DELETE /contacts/:id` — `contacts` write and the row's creator, or `contacts` fullwrite (polaris rule 43(c)); writes `contact.updated` / `contact.deleted`
