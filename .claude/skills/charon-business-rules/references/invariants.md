# Business rules — the invariants

The contract layer: what must hold today, and the code that holds it. Rules 1–7 are the
founding invariants (moved verbatim from the original "Global invariants" list) and have no
narrative by design. From rule 8 on, every invariant ends with a pointer to its
`narrative-N.md`. Never renumber; retire in place.

1. **Fortinet ownership scoping** — Charon only creates/edits objects named `charon-*`. No code
   path may read-then-rewrite an operator-authored object. Enforced in
   `fortinetEnforcementService.ts`; the `charon-` prefix is applied ONLY at the Fortinet
   boundary, never stored on a Tag/Policy name.
2. **Enforcement is dry-run by default** — `Integration.enforcementMode` starts `dry_run`. Going
   `enforce` requires the `enforcement` fullwrite permission + an explicit UI confirm. Dry-run
   writes NOTHING to a firewall.
3. **Secrets never leave plaintext** — Config secrets are AES-256-GCM at rest + masked on read +
   preserved-on-unchanged. Bearers/codes are stored as SHA-384 only and shown once.
   `CHARON_DATA_KEY` is required in prod.
4. **Agent trust = pin + bearer** — The agent pins the server leaf-cert SHA-256 (not system
   roots) and carries a hashed bearer. Rotating the cert without re-enrolling agents REQUIRES
   staging the new pin first (dual-pin).
5. **Leader-only singletons** — Schedulers + enforcement scheduling run only on the
   advisory-lock holder. Adding a scheduler → start it inside `startSchedulers()` (leader), not
   at module load.
6. **Roles branch on flags** — Gate subsystems on `roleConfig()` booleans, never on the
   `CHARON_ROLE` string.
7. **Repo is public** — No secrets, real hostnames, PII/COI/CIM in code, tests, migrations, or
   seeds.
3a. **Credentials-tab secrets are sealed and never returned** — Secret fields of the Server
   Settings → Credentials types (`winrm` / `ssh` / `restapi`) are sealed with
   `src/utils/crypto.ts → encryptSecret()` before they reach `Credential.config`
   (`src/services/credentials/credentialService.ts → sealSecrets()`), masked on every response
   (`stripSecrets()`), and preserved when the mask comes back unchanged
   (`mergeConfigPreservingSecrets()`). `openSecrets()` / `getCredential(…, { revealSecrets })`
   serve server-side probes only. The tab sees only its own three types (`CREDENTIAL_TYPES`): a
   `Credential` row of any other type — one an integration owns — is invisible to it (filtered
   from the list, 404 by id), so the tab can neither show nor overwrite it. Leans on rule 3.
3b. **A stored sign-in secret never follows a changed destination** — The OIDC client secret
   and the LDAP bind password live inside JSON Setting rows (`oidc`, `ldap`) as
   `src/utils/crypto.ts` envelopes (`src/utils/settingSecret.ts → sealSettingSecret()`), are
   masked on every read (`maskSettingSecret()`), and an echoed mask keeps the stored value —
   EXCEPT when the field naming where the secret is sent changes in the same save (OIDC
   discovery URL or client id; LDAP server URL or certificate check):
   `nextSettingSecret()` then answers 400 and the secret must be typed again. Otherwise an
   operator with `authentication:write` could repoint a stored secret at a server they control
   and read it off the wire. The TOTP secret (`User.totpSecret`) is an envelope too
   (`src/services/authService.ts → startTotpEnrollment()`). Leans on rule 3.
4a. **A pin rotation can never strand the fleet** — `src/services/webServerService.ts →
   rotateCertAndKey()` refuses (409) a certificate whose leaf SHA-256 is neither the canonical
   nor a staged pin (only the first cert, with no canonical pin, is exempt), and
   `src/services/certPinService.ts → swapCanonicalPin()` keeps the previous pin accepted.
   `retirePin()` never removes the last remaining pin (`computeRetire()` → `last_pin`), and
   `POST /server-settings/agents/cert-pins/bulk-remove` refuses the pin of the certificate nginx
   is serving (`getServedCertFingerprint()`). The fresh-install bootstrap
   (`certPinService.computeBootstrap()`) adopts the served cert's pin only when NO canonical pin
   exists — it never replaces one. Pins are bare lowercase-hex SHA-256. Leans on rule 4.
8. **API tokens act only through their bound role** — A verified bearer token is authorised by
   the permission matrix of `ApiToken.roleId`, read fresh per request
   (`src/api/middleware/permissions.ts → resolveSnapshot()`), and wins over any ambient session.
   A token with no role (minted before role binding) resolves to no snapshot and reaches nothing
   gated by `requirePermission`; only `requireSessionOrTokenPermission` still honours its legacy
   `scopes`. `src/services/apiTokenService.ts → createToken()` refuses a role that outranks the
   minting caller on any function key (`grantExceedsCaller()`); an admin-equivalent binding is
   allowed but logs a warning Event. A role referenced by a token cannot be deleted
   (`onDelete: Restrict`). Non-empty `trustedHosts` limit source addresses; a real token from
   elsewhere is answered 403 by `attachApiToken`. Leans on rule 3.
   → [narrative-8.md#rule-8](narrative-8.md#rule-8)
9. **An HA enrollment token buys only the right to ask** — `POST /api/v1/ha/enroll` is public,
   so the token it takes is single-use (spent at registration), expires (24 h), and is stored as
   SHA-384 only, as is the node's poll handle (`HaEnrollment.tokenHash`, `requestIdHash`;
   `src/services/haEnrollmentService.ts → registerEnrollment()`, `hashRequestId()`). Registration
   records the source address, node name and SSH host-key fingerprints and waits; the bundle —
   which carries `.env` (`CHARON_DATA_KEY`), the nginx leaf key and the replication password — is
   released by `claimBundle()` only after an operator approves (`approveEnrollment()`,
   `serverSettingsSystem` fullwrite), only once (`delivered` is terminal), only to the address
   that registered, inside the claim window. Every token rejection returns the same text.
   Leans on rule 3.
   → [narrative-9.md#rule-9](narrative-9.md#rule-9)
10. **Nobody grants authority they do not hold** — Wherever authority is handed out — creating or
   editing a role, creating an account on a role or moving one onto it, a group mapping that
   hands a role to IdP group members — the route calls
   `src/api/middleware/permissions.ts → assertGrantWithinCaller()`: every function key in the
   target must be within the caller's own level (`grantsBeyond()`; an edit counts only RAISED
   keys), and an admin-equivalent target (`users` AND `roles` fullwrite) needs an
   admin-equivalent caller (`assertNoPrivilegeEscalation()`). Acting ON an admin-equivalent
   account (password / 2FA / passkey reset, re-role, delete) or withdrawing an admin-equivalent
   group mapping needs an admin-equivalent caller too. The mirror guards keep at least one
   admin-equivalent account: `src/services/userService.ts → changeRole() / deleteUser()` and
   `src/services/roleService.ts → assertRoleDemotionAllowed()` (409). `requirePermission`
   stashes the resolved snapshot on `req.roleSnapshot`, so the guards see API-token callers
   too. Leans on rule 8.
   → [narrative-10.md#rule-10](narrative-10.md#rule-10)
11. **A secret is never sent to an unauthenticated server** — Every outbound SSH connection
   checks the server's host key against `SshHostKey` (trust on first use, keyed by the address
   dialed) before authenticating (`src/utils/remoteExec.ts → buildHostVerifier()`), unless its
   credential sets `verifyHostKey: false`; every HTTPS request carrying a secret WITHOUT CA
   verification (integration `verifySsl` off, WinRM, credential probes) checks the leaf against
   `TlsCertPin` after the handshake and before the request is written
   (`src/utils/tlsDispatcher.ts → tlsFetch()`, `src/utils/pinnedTlsAgent.ts → pinnedAgentFor()`).
   A changed identity is refused, fails closed on an internal error, and writes a warning Event;
   a changed certificate is parked as `pendingFingerprint` and trusted only when an administrator
   confirms that exact fingerprint (`tlsCertPinService → trustPendingCert()`). Deleting a pin
   re-opens first-use trust and is audited. A CA-verified connection is not pinned and keeps the
   operator-uploaded trusted CAs (`verifyingTlsDispatcher()`).
   → [narrative-11.md#rule-11](narrative-11.md#rule-11)
11a. **A stored secret follows its destination** — A blank or masked secret in an integration
   edit is reused from the stored row only while host, port, TLS mode and FortiManager's
   direct-mode leg are unchanged (`src/utils/secretDestination.ts → restoreStoredSecrets()`,
   called by `integrationConfig.writeConfig()`); otherwise the save is refused (400) until the
   secret is re-entered, so an edit can never redirect a stored token to a new server. Leans on
   rules 3, 11.
   → [narrative-11.md#rule-11a](narrative-11.md#rule-11a)
12. **A push deploy runs as root only behind fullwrite, a pinned transport, a verified installer
   and a sealed single-use code** — Deploy, retry, upgrade, uninstall and upgrade-all
   (`src/services/agentDeployService.ts`) need `endpoints` fullwrite. The transport is pinned
   (rule 11). The binary must carry a SHA-256 in the agent manifest
   (`agentInstallScripts.selectAgentBinary()` never picks one without); the digest is computed
   by the build from the bytes it publishes (`agentBuildService`), re-checked on the server
   before upload, and checked on the host before anything is installed; Windows downloads it
   from `/api/v1/agents/binary` accepting only an agent certificate pin. Unix runs stage in a
   fresh private directory (`utils/remoteStaging.ts`). Every install mints its own invitation
   code (`maxUses: 1`, 10-minute TTL) into an `agent.conf` readable by root / SYSTEM +
   Administrators only (`renderAgentConf()`; `AGENT_CONF_PATHS`); the server URL in it passes
   the script-safe allowlist (`utils/agentServerUrl.ts`). Every substituted script value is
   allowlisted. The Linux agent runs as root with only `CAP_NET_ADMIN` in its bounding set
   (`utils/agentUnit.ts`). Uninstall revokes the endpoint's bearer. Leans on rules 3, 4, 11.
   → [narrative-12.md#rule-12](narrative-12.md#rule-12)

13. **The agent CLI's privilege is the operating system's** — `charon-agent` is one binary: a
   root / LocalSystem service and a CLI that asks it questions over a local channel
   (`agent/internal/ipc`). The service listens on TWO endpoints and a command is admitted by
   the endpoint it arrived on, never by anything the request says: the user endpoint (Unix
   socket mode 0666; Windows pipe open to Authenticated Users) carries `status`, `login`,
   `logout`; the admin endpoint (socket mode 0600; pipe DACL SYSTEM + Administrators) carries
   `tags`, `policies`, `firewall` (`agent/cmd/charon-agent/ipc_handler.go → adminCommands`,
   `handleIPC()`). The bearer never crosses the channel — the service is the only process that
   talks to the server. `status` is readable by any local user, so it carries counts and never
   a tag or policy name. The CLI can read and bind a user; it cannot run anything: the agent
   has no remote-command surface. Leans on rule 4.
   → [narrative-13.md#rule-13](narrative-13.md#rule-13)

14. **An endpoint's state is server-authoritative and bearer-scoped** — `GET /agents/state`
   (`src/services/agentStateService.ts → getEndpointState()`) hands an agent its tags (with
   reasons), the policies they pull in (`policyService → resolvePoliciesForTags()`), its
   `hostEnforcementMode` and bound user. It is computed for `req.agent.endpointId` — the
   bearer's endpoint, never an id from the request — from rows the reconciler wrote; nothing
   the agent sends feeds it. The payload carries tag / policy NAMES only: no ids, no
   `charon-` Fortinet spelling. Peer ADDRESSES are included only where the endpoint must
   enforce — for the source tags of host-targeted policies it is the destination of
   (`hostEnforcementService → peerTagsOf()` / `resolvePeerAddresses()`); a host that enforces
   nothing learns no other endpoint's address. A tag disabled since the last
   reconcile neither shows nor pulls its policies in. `revision` is a hash of the content
   (`computeRevision()`), served as the ETag with `Cache-Control: no-store`. The WebSocket
   `refresh-state` frame is a body-less nudge (`agentChannelService → publishStateRefresh()`);
   the data always travels the pinned HTTP path. Receiving a policy enforces nothing:
   `hostEnforcementMode` defaults to `monitor`. Leans on rules 2, 4.
   → [narrative-14.md#rule-14](narrative-14.md#rule-14)

15. **A user binding is only as strong as the way it was made** — `Endpoint.boundVia` records
   it. `login`: the person authenticated — `POST /agents/login` (local; a TOTP account binds
   only after `authService → totpLoginStep()` verifies, never on the password alone) or the
   browser flow (`src/services/agentLoginService.ts`): the agent holds a device code stored
   only as SHA-384, the person TYPES a short user code into `/agent-login.html`, sees which
   device asked, and confirms with a CSRF-protected POST from their own session
   (`requireSessionUser` — never an API token); requests are single-use and live ten minutes.
   `os-user`: the agent reported who is signed in to the OS — opt-in (Setting
   `agent.userBinding`, `authentication` fullwrite), resolved only to an account
   `DirectoryObject` already mirrors, and ambiguity binds nobody
   (`osUserBindingService → applyOsUsers()`). A login binding is never displaced or cleared by
   an os-user one: `verificationService → bindOsUser()` / `clearBinding(id, "os-user")` are
   conditional writes. Every binding change reconciles the endpoint's tags.
   → [narrative-15.md#rule-15](narrative-15.md#rule-15)

16. **A device's facts are its own assertions** — The device_* tag sources
   (`src/services/tagService.ts → matchDeviceSource()`) tag an endpoint from what it IS:
   hostname, OS, server / workstation, who manages it (`Endpoint.deviceFacts`), its directory
   computer object, or an operator's manual assignment. Every one of those except
   `device_manual` is reported by the agent, so anyone with administrator rights on an
   enrolled host can change it — a tag sourced from them trusts that host's administrator.
   What bounds that: a rename after enrollment writes a warning Event
   (`agentHeartbeatService → recordHeartbeat()`, `endpoint.hostname_changed`); refs are
   validated when added (`normalizeSourceRef()` — a hostname pattern that matches every host
   is refused); patterns are globs matched without a regex (`utils/wildcard.ts`); the
   directory computer object is matched by name only (and so is the Azure Arc record behind
   `device_arc_tag` / `device_arc_resource_group`: the value is Azure's, the join is the
   reported hostname, and two Arc records with one name match nothing); and a change to any
   fact reconciles, so
   a tag never outlives the fact that granted it. Where a host must not be able to talk its
   way into a tag, use `device_manual`. Leans on rules 14, 15.
   → [narrative-16.md#rule-16](narrative-16.md#rule-16)

17. **Host enforcement only restricts, in its own table, and watches by default** —
   `Endpoint.hostEnforcementMode` starts `monitor`: the agent computes what it would do and
   writes nothing. Only `PATCH /endpoints/:id/host-enforcement` turns `enforce` on, behind
   `enforcement` fullwrite and an Event (`hostEnforcementService → setHostEnforcementMode()`);
   no policy edit, tag change, deploy or agent report ever does. An enforcing agent writes
   ONLY the `inet charon` nftables table (`agent/internal/firewall`), applied as one atomic
   batch, at input priority -10 with policy accept — a drop there is final, an accept only
   passes the packet on, so Charon can restrict a host and never open what its own firewall
   blocks. Loopback, established traffic and the always-allow networks
   (Setting `hostEnforcement.alwaysAllow`; a network covering every address is refused) are
   accepted ahead of any policy. A service named in an allow policy becomes reachable only by
   the allowed tags; a port no allow policy names is untouched. If the server cannot be
   reached after an apply the agent rolls back; a local administrator can always hold
   enforcement off (`charon-agent firewall disable`). Back to `monitor` removes the table.
   Leans on rules 1, 2, 13, 14, 16.
   → [narrative-17.md#rule-17](narrative-17.md#rule-17)

18. **The app never holds root; a privileged host action is a request root answers** —
   The Charon units run as `charon` with `NoNewPrivileges=true`: no sudo, no setuid, no
   polkit grant. Each privileged host action is a root-owned `.path` unit watching a request
   file in the app's spool (`/opt/charon/state/host-actions/`) and a one-shot service that
   does ONE fixed job (`charon-restart` → `systemctl restart --no-block charon.target`;
   `charon-nginx-apply` → validate-or-roll-back the staged site). The request carries only an
   id (`hostActionService → requestHostAction()`); root reads anything from the spool AS
   `charon` (`runuser`), so a planted symlink gains nothing; it answers in its own
   root-owned `StateDirectory`, never the spool; and it runs only root-owned files — the
   nginx wrapper from `/usr/local/libexec/charon/`, never the app-owned checkout. Where no
   unit is installed the action is unavailable and the caller says so; a requested restart
   that does not happen fails the update step instead of hanging. Leans on rule 7.
   → [narrative-18.md#rule-18](narrative-18.md#rule-18)

19. **A first-time sign-in with no group mapping gets no access** — when a SAML, OIDC, LDAP or
   Entra App Proxy sign-in creates a NEW user and no group mapping resolves a role,
   `ssoProvisioning → provisionExternalUser()` puts the account on the built-in `Restricted`
   role (`DEFAULT_SSO_ROLE_NAME`), never `Read-Only`, and sets `User.needsRoleReview`. A
   missing `Restricted` row is a mis-seed and a 500, never a fallback to a wider role.
   `Restricted` is protected (`Role.isProtected`: no edit, rename or delete) and its name is
   reserved in any case (`roleService` `RESERVED_NAMES_LC`). Its `permissions` matrix is
   stored EMPTY, so every function key, a future one included, reads `none`
   (`normalizePermissions()`); a seed or migration that writes a key onto every role must skip
   it. An existing user's unmapped sign-in keeps their role; a group-mapped role still wins.
   The dashboard (`public/js/dashboard.js`, keyed on `Charon.isRestrictedRole()`) shows a
   contact-your-administrator notice and makes no further request, and the shell asks no route
   the session cannot read. Signing in a device (`/agent-login`) is unaffected. Ported from
   Polaris rule 214. Leans on rule 10.
   → [narrative-19.md#rule-19](narrative-19.md#rule-19)
20. **A browser is its own cookie, and with the gate on only a registered browser of the
   account sees anything** — every authenticated session request passes
   `middleware/deviceRegistration → registerSessionDevice` (mounted on the API router right
   after `revalidateSessionUser`, skipped for API tokens and agent bearers), never the login
   handler, because a SAML / OIDC callback is a cross-site request that carries no Lax cookie.
   `userDeviceService → attachSessionDevice()` resolves the session's browser under a per-user
   advisory lock — by `lastSessionId`, then by the device cookie (a 43-char base64url token;
   only its SHA-384 `tokenHash` is stored, rule 3, unique per user), else a new `UserDevice`
   row. A new row logs `auth.device.new` at **warning**, or **info** with
   `firstDeviceForAccount` for an account's first browser. Sign out ends a browser's sessions
   and keeps the row; Remove also revokes it (kind `removed`; a row is never deleted). The
   browser you are on is never signed out or removed from a list.
   (a) A browser is shown by its **thumbprint** (`UserDevice.thumbprint`, the first eight hex
   digits of its FIRST token hash, stored at creation so renewal never changes it) and, only to
   a caller with `endpoints:read`, the Endpoint its last address belongs to
   (`resolveDeviceEndpoints` / `pickDeviceEndpoint`: exactly one non-revoked Endpoint whose
   `currentIp` is that address, else nothing).
   (b) **With the gate on a signed-in browser sees nothing unless it is an ACTIVE, unexpired
   browser of that account** — `middleware/deviceGate → requireRegisteredDevice`, mounted
   right after `registerSessionDevice` and before every mount, and `deviceGatePasses` in
   app.ts's protected-page gate (→ `/device.html`), refuse everything but
   `DEVICE_GATE_ALLOWED` (sign-in on every mode, sign-out, `/auth/device*`, `GET /branding`)
   with ONE body, `403 {code:"device_not_registered"}`, whatever the reason. A request with
   no session (API token, agent bearer, the agent WebSocket) is never gated. Off by default
   (`CHARON_DEVICE_GATE`). The token is 32 random bytes in an HttpOnly Lax cookie —
   `__Host-charon_device` (Secure) when Express sees HTTPS, else `charon_device` — so the gate
   works behind any TLS-terminating proxy and NEVER hard-requires `req.secure`; over plain
   HTTP it logs a one-time warning. `deviceGateService`: pending requests (≤ pending max),
   approve / reject / revoke (rule 10's guard on revoke and enrollment codes only, never on
   approve / reject; revoke ends the browser's sessions), one-time enrollment codes (SHA-384,
   one account, 15 min, used once, rate-limited), and renewal at half-life with the old hash
   accepted for the grace period (≤ 3 kept) so a race or a lost response never locks a browser
   out. Host break-glass: `npm run device:enroll-code -- <username>` (Event actor `cli`). On
   that 403 `public/js/app.js` (`window.CharonDeviceGate`, wrapping `window.fetch`) clears
   browser storage and goes to `/device.html`.
   (c) **Who approves is a list** — the `deviceApprovers` Setting (`deviceApproverService`):
   administrators (deselectable), roles and named accounts; no function key. Everyone on it
   approves, rejects, revokes and issues codes (`requireDeviceApprover`; a bearer never),
   approves or rejects any account's browser whatever its own role, and sees the pending dots.
   A save that leaves nobody with an email address is refused (400). Waiting / approved emails
   go through `deviceRegistrationNotifyService` → `deviceRegistrationMailer` →
   `operationNotifyService → deliverOperationEmail()` (one message per address, in the
   reader's zone, the oldest enabled SMTP / Microsoft 365 channel, the letterhead); with no
   such channel `deviceEmailDeliveryAvailable()` is false and nothing is sent; a failed send
   is a `user.device.email_failed` warning; mail never fails a request.
   (d) **Browser Registration settings (admin-equivalent session only: `users` AND `roles`
   fullwrite, never a bearer)** — the `deviceGate` Setting (`deviceGateSettingsService`, 10 s
   cache, last-good fallback, else gate ON); a `CHARON_DEVICE_*` variable wins and locks its
   field, and the tab stores only the default for it (boot clears a stale stored value), so
   removing the line returns the field to its default (gate off). A reported change (gate off,
   Self-Registration on, Auto-Registration on or wider, lifetime or limit up, self-approval
   widened) writes a warning Event and is offered to the approvers by email; turning the gate
   on needs the actor's browser and one approver's registered (else 409
   `gate_enable_refused`). Idle expiry (default 30 days; hourly leader job
   `expireIdleBrowsers`, kind `expired`); at most `maxActive` (default 5) per person;
   Self-Registration by an emailed code only while mail delivery exists (else 503);
   Auto-Registration from the private ranges or Custom typed CIDRs / ranges (≤ 200; never one
   covering every address, never an Entra App Proxy session or source; plain HTTP allowed).
   User-facing text says "browser".
   (e) **An approver never approves their own browser unless `selfApproval` covers them** —
   `"off"` (default), `"admins"` or `"approvers"`; tab-only. At `"off"` approving one's own
   browser and issuing oneself a code are 403. A self-approval writes
   `user.device.self_approved` at warning. Leans on rules 3, 7, 10.
   Pinned by `tests/unit/deviceGate.test.ts`, `deviceGateRouteSweep.test.ts`,
   `deviceGateConfig.test.ts`, `deviceGateSettingsService.test.ts`,
   `deviceApproverService.test.ts`, `userDeviceService.test.ts`,
   `deviceRegistrationMiddleware.test.ts`, `deviceRegistrationNotify.test.ts`,
   `tests/integration/deviceGate.test.ts`.
   → [narrative-20.md#rule-20](narrative-20.md#rule-20)
21. **An account's theme is the account's, and the install picks the default** —
   `User.themePreference` (JSONB, null = never chosen) holds one of three sets: Default
   (`default-dark` / `default-light`, no band), Erdtree (`morning` / `noon` / `nightfall`, the
   band) or Custom (a plain base whose five grounds and text colour are the account's own,
   painted inline on `<html>`; text automatic by contrast with the panels unless chosen, a
   pick under 4.5:1 warned, never refused). Resolution is own choice → the `ui.defaultTheme`
   Setting (`serverSettingsSystem` write; may also follow the device) → none, and `/auth/me`
   carries it. `userThemeService → normalizeThemePreference()` is the one validator; a stored
   value that no longer parses reads as null. The Themes dialog previews live; every way out
   but Save puts back what was showing, and only Save writes `PUT /me/theme`. An Erdtree band
   step is saved unaudited; every other change writes an Event. A bare saved `charon-theme`
   never names a plain id. Leans on rule 7.
   → [narrative-21.md#rule-21](narrative-21.md#rule-21)
22. **Automations and alerts are Polaris's engine, read off Charon's endpoints** — The
   notification engine (`notificationEngine → evaluateAllNotificationRules()`, the
   `notifications/` and `notificationTypes/` modules) is a port of Polaris's, kept as close to
   verbatim as Charon's data allows, so a fix in either can be carried to the other. The
   subject of every rule is an `Endpoint`: `Notification.assetId` / `assetHostname` and
   `NotificationRuleState.assetId` keep Polaris's column names and hold the endpoint's id and
   hostname. Triggers read only what Charon has — current-state endpoint metrics and fields,
   Charon `Event`s and the change-type actions in `CHANGE_TYPE_ACTIONS`; Polaris's telemetry,
   dependency, path-check, script and reboot paths are not carried. Quiet time (22j),
   endpoint maintenance (22k), the address book (22l), the acknowledge scope (22m) and the
   baseline automations (`jobs/seedBaselineAutomations.ts`) are. Code citing a Polaris number
   says "polaris rule N" — or the Charon clause it became, with the Polaris number beside it;
   no bare Polaris number appears in the notification code, tests or UI. Charon's sub-clauses
   below are cited in code as 22(a)…22(m). Leans on rules 3, 5, 7, 10.
   → [narrative-22.md#rule-22](narrative-22.md#rule-22)

22a. **An automation alerts only about an endpoint that can still trigger** (polaris 37) —
   `notifications/scope.ts → isSuppressedForNotifications()` is the one gate: a revoked
   endpoint, or one with an open maintenance window (rule 22(k)), is out of every alerting
   scope and never fires. Revocation retires its live alerts (`notificationService →
   clearSuppressedAlerts()`, ahead of each engine tick); a window retires only its DOWN alerts
   and freezes the rest (they may recover only on evidence the agent reported after the window
   opened).
   → [narrative-22.md#rule-22a](narrative-22.md#rule-22a)

22b. **The more specific automation wins on the same trigger** (polaris 18) — Two enabled
   automations on the same `triggerSignature` both covering an endpoint: the one with the
   narrower scope (`notificationTypes/specificity.ts → scopeRank()`) owns it, and the broader
   one is carved out for that endpoint (`buildShadowIndex` / `isAssetShadowed`, also applied in
   `notificationRuleService → findRulesMatchingAsset()` and the wizard preview). Different
   triggers never shadow each other.
   → [narrative-22.md#rule-22b](narrative-22.md#rule-22b)

22c. **A hold counts readings, and a reading is one engine tick** (polaris 19, 66) — Charon
   keeps no time series: every `asset_metric` / `asset_state` reading is the endpoint's current
   value, resolved once per `evaluateNotificationRules` tick (`notifications/readings.ts`,
   `readingAt` = the tick). A hold of N polls (`triggerHoldPolls`, `advanceRun`) is N
   consecutive ticks meeting the condition; severity bands share the trigger's hold and a band
   is left on the hold it was entered on (`bandDescent`).
   → [narrative-22.md#rule-22c](narrative-22.md#rule-22c)

22d. **The record of a sent alert email never raises or resets an automation** (polaris 106)
   — Each email delivery that leaves writes one `notification.email_sent` Event on its endpoint
   (`notificationDeliveryService → emailSentEventsFor()`), and the event tail
   (`notifications/eventTail.ts → runEventTail()`) skips it as a trigger and as a reset via
   `notificationTypes/scopeConditions.ts → eventFeedsAutomations()` /
   `ALERT_EMAIL_SENT_ACTION`. Without the guard an "any event" automation would mail itself
   forever.
   → [narrative-22.md#rule-22d](narrative-22.md#rule-22d)

22e. **A grouped alert is one live alert per group key; a disabled group governs nothing**
   (polaris 75, 75(b), 193) — Members of an `AlertGroup` fold into one `Notification` per
   `groupKey`; the partial unique index `notifications_group_key_live` (uncleared rows) makes a
   second live alert for the key impossible. The alert ends only when its last member does,
   and a member resetting sends no update (`hasNewFault`). A disabled group governs nothing:
   its members alert ungrouped and its still-live folded alerts are retired
   (`notifications/alertLifecycle.ts → retireDisabledGroupAlerts()`). `minFailingPercent`
   gates OPENING a multi-endpoint fold (`failingPercentMet`).
   → [narrative-22.md#rule-22e](narrative-22.md#rule-22e)

22f. **How a person is reached is theirs, not the automation's** (polaris 39) —
   `User.notificationPreference` (email / push / any; `notificationPreferenceService`) is set
   only by the account itself (`/me/notification-preference`, the caller's own row; `alerts:read`). A notify
   action with `respectUserPreference` only REMOVES a recipient from the transport they did not
   choose, and only when that action offers both an email and a push channel
   (`notificationRecipientService → preferenceWithholds()`); it never adds one. A preference
   routes, it never silences: a recipient whose chosen transport cannot reach them (no push
   subscription, no email address) still gets the other.
   → [narrative-22.md#rule-22f](narrative-22.md#rule-22f)

22g. **Delivery secrets are sealed, masked and follow their destination** (polaris 114(h);
   Charon 3, 11a) — Every secret field of a `NotificationChannel.config` (SMTP / OAuth
   passwords and client secrets, webhook URLs carrying a token, Pushbullet tokens, the VAPID
   private key) is a `crypto.ts` envelope at rest, masked in every response, and restored on a
   masked echo only while the destination is unchanged (`notificationChannelService`,
   `secretDestination`). An `api_call` action's `headers` are sealed on the rule, the group and
   the delivery row's `meta` (`utils/actionHeaderMask.ts → sealActionHeaders()` /
   `openActionHeaders()`), masked on read, and opened only at send.
   → [narrative-22.md#rule-22g](narrative-22.md#rule-22g)

22h. **"My conflicts" is a view preference on the account** (polaris 141(g)) —
   `User.conflictScope` (`all` default, or `mine`) is read and written only by its owner
   (`conflictService → getConflictScope()` / `setConflictScope()`). "Mine" = an endpoint whose
   enrollment code or agent deployment the caller created (`ownedEndpointWhere`), a duplicate
   group with one such endpoint, or a `charon-<name>` policy object whose `Policy.createdBy` is
   the caller. The Events page badge and the sidebar dot count by the same scope; an API token
   (no session account) always counts all. Scope narrows a view; it never grants — the mount
   still needs `events:read`, a retry `enforcement:write`, and a retry never leaves dry-run.
   → [narrative-22.md#rule-22h](narrative-22.md#rule-22h)

22i. **The engine, delivery drain and escalation sweep run once, on the leader** (Charon 5) —
   `evaluateNotificationRulesJob` (60 s), `deliverNotificationsJob` (15 s) and
   `escalateNotificationsJob` (60 s) are built with `jobs/_defineJob.ts → defineJob()`: inert
   until `start()`, started and stopped only in `app.ts` `startSchedulers` /
   `stopSchedulers` on leadership, and a tick still running when the next is due is skipped,
   never overlapped. A web-only or standby node never evaluates, delivers or escalates.
   → [narrative-22.md#rule-22i](narrative-22.md#rule-22i)

22j. **Quiet time withholds the send, never the alert — and what it withheld is reported when it
   ends** (polaris 92, 44, 120) — A quiet-time policy (`utils/quietTime.ts →
   quietTimeConfigSchema`: ≤ 8 recurrence windows, per-severity `held` kinds, `summaryAt`,
   `summaryChannelId`, `recurrenceThreshold`, recipient exceptions; `alertKinds` only on a
   global schedule) lives on a global `QuietTimeSchedule` or on `NotificationRule.quietTime`;
   an automation with its own — or with `{ignoreGlobal: true}` — is exempt from every global
   schedule. `quietTimeHoldService → resolveQuietHold()` is the one decision, asked with the
   kind of send (`fire` | `reminder` | `escalation` | `escalationReminder`) by
   `automationActionService → executeActions()` and `notificationEscalationService`. A held
   fire writes its notify rows `status: "held"` and stamps `quietHeldAt` / `quietSource`; API
   calls and the Event always run; a held tier or reminder does not move `escalationState`
   (one `notification.reminders_paused` Event per hold). With recipient exceptions the send is
   SPLIT per address: live rows for the excepted, held / `deferred` rows for the rest.
   `quietTimeSummaryService` (leader-only, 22(i)) ends the silence with one email per reader,
   cut to the alerts their held rows named, stamps `quietSummarizedAt` (escalation clocks
   restart from it) and releases the newest deferred copy. Held / deferred / superseded rows
   never count as sent. Charon divergence: summaries route to users, roles and addresses only
   (no regions, tags or contacts); scope matches endpoint facts.
   → [narrative-22.md#rule-22j](narrative-22.md#rule-22j)
22k. **Maintenance pauses alerting about an endpoint, and nothing else** (polaris 80) — An
   endpoint is in maintenance while it has an open `AssetMaintenanceWindow` (`endedAt` null),
   opened and closed only by `maintenanceScheduleService → reconcileMaintenance()` (the
   leader-only 30-s `maintenanceScheduler` job, plus inline after every schedule / hold
   change) from `MaintenanceSchedule`s (explicit endpoints ∪ criteria, never `status`) and
   self-expiring `MaintenanceHold`s that `agentDeployService` takes around an upgrade,
   reinstall or uninstall. In a window: nothing new fires (`isSuppressedForNotifications`,
   and the event tail drops an Event stamped inside a window even after it closed); a live
   DOWN alert (offline / not online / minutes since seen) is retired with `clearedBy
   system:maintenance`; every other live alert freezes and may only recover, on evidence the
   agent reported after the window opened; escalation pauses. A window never changes
   `Endpoint.status`, tags, posture, reconcile, Fortinet writes or host enforcement. A revoked
   endpoint is never in maintenance: its windows close `revoked` and its holds are dropped.
   Write-level `maintenanceManagement` reaches only schedules the caller created over
   endpoints it enrolled; only fullwrite saves criteria. Every enter / exit writes
   `maintenance.entered` / `maintenance.exited`.
   → [narrative-22.md#rule-22k](narrative-22.md#rule-22k)
22l. **The address book routes alerts to manual contacts; ownership is per row** (polaris
   43(c)) — a `Contact` is an operator-entered address (`origin` `manual`; no directory sync or
   adopt in Charon), optionally responsible for endpoints through `assetCondition` (the
   automations scope vocabulary) ∪ `assetIds`. A notify action's `recipientAssetContacts`
   reaches the contacts responsible for the TRIGGERING endpoint, email only (push targets
   accounts, a contact is an address). Resolution happens at fire time with no fleet scan: the
   filter-carrying contacts are cached 30 s and the one endpoint is loaded only when a contact
   carries a condition. The all-endpoints marker is written only from the explicit
   All-devices flag; an empty tree means "no filter". `contacts` read browses, write edits the
   rows `createdBy` the caller, fullwrite anyone's — the UI mirrors the gate. Contact events
   carry no details payload. Region and tag recipients are not ported.
   → [narrative-22.md#rule-22l](narrative-22.md#rule-22l)
22m. **Acknowledging or clearing an alert reaches only the endpoints you brought in, below Full
   Read-Write** (polaris 141(e), owner half) — `alerts` fullwrite reaches every alert. At
   `alerts` write (and for clear, `alertClear` write too) a caller reaches an alert whose
   endpoint — the lead `assetId`, or any grouped member (rule 22(e)) — they enrolled: brought
   in by their invitation code or agent deployment (`conflictService → ownedEndpointWhere()`,
   the rule 22(h) "mine"). An alert naming no endpoint is Full Read-Write only; an API token
   owns nothing. `notificationService → alertScopeFlags()` judges a batch in two reads, and
   `assertAlertsInScope()` checks EVERY id before any write, so one out-of-scope alert refuses
   the whole selection (403). `GET /alerts` rows carry `canAcknowledge` / `canClear` for the
   caller. Polaris's tag half (records carrying the caller's tags) is not carried: Charon
   accounts carry no tags. Reads are not scoped.
   → [narrative-22.md#rule-22m](narrative-22.md#rule-22m)

23. **An install may require every enforcement-mode change to email someone, and name who
   always hears — and the policy never changes what is written** (polaris 217) — one Setting
   row, `operationNotifyPolicy` = `{ required, recipients }` (`operationNotifyService →
   getOperationNotifyPolicy` / `saveOperationNotifyPolicy`, 10 s cache, a read failure is
   OFF), edited from the Endpoints page (Enforcement notifications) at `enforcement:fullwrite`
   (`GET` / `PUT /enforcement-notify/policy`; the catalogue only to that level), one
   `setting.operation_notify_policy_updated` Event per real change. It covers an
   integration's `EnforcementMode` and an endpoint's `hostEnforcementMode`, both changed
   through `enforcementModeNotifyService`. In this order: a no-op writes and emails nothing;
   `prepareModeChangeNotify` runs BEFORE the write — with the policy on, a change with no
   recipients takes the policy's To, or is refused 400 when it names nobody, and a refusal
   writes nothing; then the mode is written by the unchanged setter (`setEnforcementMode` /
   `setHostEnforcementMode`); then the email goes, fire-and-forget, with the policy's To / Cc
   / Bcc merged by `targetFor` (one line per address, To before Cc before Bcc; never into a
   send with no readers). A failed send is an `enforcement.mode.email_failed` /
   `host_enforcement.mode.email_failed` warning and never rolls a change back. The dialogs
   lock **Email notifications** on from `GET /enforcement-notify/defaults → policy`. Leans on
   rules 1, 2, 17, 22. Pinned by `tests/unit/operationNotifyService.test.ts`,
   `tests/unit/enforcementModeNotifyService.test.ts`, `tests/unit/operationNotifyDom.test.ts`,
   `tests/integration/enforcementNotifyPolicy.test.ts`.
   → [narrative-23.md#rule-23](narrative-23.md#rule-23)
