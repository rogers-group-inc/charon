# Domain model — settings and the audit log

## Definitions and invariants

- **Setting** — a key → JSON value row; the server-wide configuration store. Keys in use are
  listed under Notes. A new key needs a row there.
- **Event** — the audit log. Every meaningful state change (enrollment, login, tag reconcile,
  enforcement apply, integration edit) records one via
  `src/services/eventService.ts → logEvent()`. Best-effort: a failed write never breaks the
  underlying operation. `levelRank` (0 info, 1 warning, 2 error) is the sortable form of
  `level`. Trimmed by `src/jobs/retentionPrune.ts` to the `sampleRetention` Setting's `events` window
  (default 90 days; never 0).

## Schema

```prisma
model Setting {
  key       String   @id
  value     Json     @default("{}")
  updatedAt DateTime @updatedAt

  @@map("settings")
}

model Event {
  id           String   @id @default(uuid())
  timestamp    DateTime @default(now())
  level        String   @default("info") // info, warning, error
  levelRank    Int      @default(0) // 0=info 1=warning 2=error
  action       String // e.g. "endpoint.enrolled", "tag.reconciled", "enforcement.applied"
  resourceType String?
  resourceId   String?
  resourceName String?
  actor        String?
  message      String   @db.Text
  details      Json?

  @@index([timestamp])
  @@index([action])
  @@index([resourceType])
  @@index([level])
  @@index([levelRank, timestamp])
  @@index([actor, timestamp])
  @@map("events")
}
```

## Notes

#### Setting keys in use

| Key | Shape / meaning | Written by | Read by |
|---|---|---|---|
| `agent.cert_pins` | `{ canonical, staged[] }` — leaf-cert SHA-256 pins handed to agents | `src/services/certPinService.ts` | enrollment, `GET /agents/config` |
| `cert.leaf` | `{ pem, certPath, keyPath }` — the served leaf certificate (the key stays on disk, 0600) | `src/services/webServerService.ts → rotateCertAndKey()` | `webServerService.ts` (HTTPS facts, rotate) |
| `agent.autoBuildOnVersionMismatch` | `{ enabled }` (default on) — rebuild the agent at boot when `agent/VERSION` moved | `PUT /server-settings/agents/auto-build` | `src/jobs/autoBuildAgents.ts` |
| `agent.autoUpgradeOnNewBuild` | `{ enabled }` (default **off**; only an exact `true` enables) — after a build publishes a new manifest, upgrade every outdated push-deployed agent | `PUT /server-settings/agents/auto-upgrade-setting` (key: `agentDeployService → AGENT_AUTO_UPGRADE_SETTING_KEY`) | `src/services/agentBuildService.ts → runBuild()` |
| `agent.codeSigning` | `{ enabled, keystorePath, keystorePassword (sealed), alias, tsaUrl }` — optional Windows signing; `keystorePath` is the operator's own path or `agentSigningService → MANAGED_KEYSTORE_PATH` after an upload | `src/services/agentSigningService.ts → updateSigningConfig()`, `installKeystore()`, `removeManagedKeystore()` | the in-app build |
| `agent.signing.lastFailure` | the last signing failure, for the card's alert | `agentSigningService → recordSigningFailure()` | `getSigningAlert()` |
| `hostEnforcement.alwaysAllow` | `{ cidrs[] }` — networks every ENFORCING agent accepts ahead of any policy (≤ 64; a network covering every address is refused) | `src/services/hostEnforcementService.ts → setAlwaysAllow()` (`PUT /endpoints/host-enforcement/always-allow`, `enforcement` fullwrite) | `agentStateService → getEndpointState()` (every state fetch) |
| `notificationEngine.lastEventCursor` | `{ lastTimestamp }` (ISO) — the newest `Event.timestamp` the automation event tail has evaluated (≤ 1000 events a tick) (business rule 22) | `src/services/notifications/eventTail.ts → runEventTail()` | the same (each `evaluateNotificationRules` tick) |
| `seedBaselineAutomationsSeededAt` | `{ ranAt, created }` — run-once marker: the baseline automations were seeded on this install; delete it and restart to re-seed the whole set (business rule 22) | `src/jobs/seedBaselineAutomations.ts → seedBaselineAutomations()` | the same (leader start) |
| `agent.userBinding` | `{ mode }` — `login` (default) or `os-user`: whether the agent's OS-session report may bind a user (business rule 15) | `src/services/osUserBindingService.ts → updateUserBindingSettings()` (`PUT /server-settings/agents/user-binding`) | `osUserBindingService → applyOsUsers()` (every heartbeat) |
| `auth.mode` | `{ mode }` — the endpoint agent's sign-in mode (local / saml / oidc) | `src/services/authService.ts → setAgentAuthMode()` (`PUT /auth/agent-mode`) | `authService.ts → getActiveAuthMode()` (`GET /agent/auth-config`, `/agents/login`) |
| `passwordPolicyConfig` | `{ minLength (8–128), requireLowercase/Uppercase/Number/Special, forceChangeOnLogin }` | `src/services/passwordPolicyService.ts` | every password write, the login re-check |
| `saml` | `{ enabled, applicationUrl, idpEntityId, idpLoginUrl, idpLogoutUrl, idpCertificate, wantResponseSigned }` — no secret | `src/services/samlAuthService.ts` | SAML sign-in, `/auth/saml/config` |
| `oidc` | `{ enabled, discoveryUrl, clientId, clientSecret (envelope), scopes, groupsClaim, usernameClaim, emailClaim, displayNameClaim }` | `src/services/oidcAuthService.ts` | OIDC sign-in |
| `ldap` | `{ enabled, url, bindDn, bindPassword (envelope), searchBase, searchFilter, tlsVerify, displayNameAttr, emailAttr, userIdAttribute, groupAttribute, groupBaseDn, groupFilter }` | `src/services/ldapAuthService.ts` | `authService → passwordStep()` |
| `entraProxy` | `{ enabled, trustedSourceIps[], objectIdHeader, usernameHeader, emailHeader, displayNameHeader, groupsHeader }` | `src/services/entraProxyAuthService.ts` | App Proxy login, the header-strip middleware |
| `passkeyConfig` | `{ mode: off / login / second-factor / both, rpId, requireUserVerification }` | `src/services/passkeyService.ts` | passkey ceremonies, the password step's second-factor choice |
| `sessionConfig` | `{ autoLogoutMinutes (0–1440, 0 = off), skipLoginPage }` | `src/services/sessionSettingsService.ts` | `src/app.ts` idle timeout, `/auth/me`, the login-page redirect |
| `deviceGate` | Browser Registration settings (rule 20(d)): `{ enabled, lifetimeDays, graceSeconds, pendingMax, enrollCodeMinutes, maxActive, selfRegistration, autoRegister { enabled, scope rfc1918 / custom, cidrs[] }, selfApproval off / admins / approvers }`; a `CHARON_DEVICE_*` variable wins and its field is stored at the default | `src/services/deviceGateSettingsService.ts → saveDeviceGateSettings()` (`PUT /devices/settings`, admin-equivalent session) | `deviceGateSettingsService → deviceGateConfig()` (10 s cache; every gated request) |
| `deviceApprovers` | `{ admins, roleIds[], userIds[] }` — who approves browsers (rule 20(c)) | `src/services/deviceApproverService.ts → saveDeviceApproverConfig()` (`PUT /devices/approvers`) | `deviceApproverService → resolveDeviceApprovers()` / `isDeviceApprover()` |
| `identification.name` | the server's display name | TODO: populate when a writer exists | `serverSettings.ts` (`GET /identification`) |
| `posture.policy` | the operator-configured posture policy | `src/services/postureService.ts → setPosturePolicy()` | `postureService.ts → evaluatePosture()` |
| `retention.eventDays` | LEGACY audit-log window; only seeds `sampleRetention.events` when that row is absent | none | `src/services/sampleRetentionService.ts` |
| `sampleRetention` | `{ events, verificationSessions }` day windows (-1 = forever; events never 0) | `src/services/sampleRetentionService.ts` (Retention tab) | `src/jobs/retentionPrune.ts`, `src/services/capacityService.ts` |
| `agentEventLog` | agent OS event-log switch + filter (persist-only; no agent consumer yet) | `src/services/agentEventLogService.ts` | Retention tab |
| `backupSchedule` | scheduled-backup cadence, retain count, optional passphrase (envelope), off-host dir | `src/services/backupScheduleService.ts` | `src/jobs/scheduledBackup.ts` |
| `backup_history` | backup records, newest last, capped at 50 | `src/services/backupService.ts` | Maintenance tab |
| `update.train` / `update.skip_backup` | updater channel / skip the pre-update backup | `src/services/updateService.ts` | `updateService.ts` |
| `branding` | app name / subtitle / logo URL + placement flags | `src/services/brandingService.ts` | `public/js/app.js` sidebar (`GET /server-settings/branding`) |
| `operationNotifyPolicy` | `{ required, recipients: { to, cc, bcc } \| null }` — business rule 23: every enforcement-mode change must email someone, and who always hears (only a literal `true` is on; a read failure is off) | `src/services/operationNotifyService.ts → saveOperationNotifyPolicy()` (`PUT /enforcement-notify/policy`, `enforcement` fullwrite) | `operationNotifyService → getOperationNotifyPolicy()` (10 s cache; every mode change, the dialogs' defaults) |
| `rebootConfig` | reboot-reason requirement (persist-only; no consumer yet) | `src/services/rebootSettingsService.ts` | Customization tab |
| `ui.defaultTheme` | the theme an account that never chose one paints with (business rule 21): a theme preference, whose Default set may also say `variant: "auto"` (follow the device); absent = none | `src/services/userThemeService.ts → setServerDefaultTheme()` (`PUT /server-settings/default-theme`, `serverSettingsSystem` write) | `userThemeService → getServerDefaultTheme()` (`/auth/me` on every boot, 30 s in-process cache), the Customization tab's Default Theme card |
| `proxyConfig` | nginx controls (TLS 1.3 only, HSTS, HTTP/3, metrics allow-list, managed mode) | `src/services/proxyConfigService.ts` | `src/services/nginxRenderer.ts`, `src/services/webServerService.ts` |
| `trustedCertificates` | operator-uploaded trusted CA records (CA certs only, private keys refused) | `src/services/trustedCaService.ts` | `src/services/httpClient.ts` (outbound TLS verify) |
| `loginAccessConfig` | `{ enabled, ipScope, allowedCidrs }` for the local credential paths (password, TOTP, forced change) | `src/services/webAccessSettingsService.ts` | `src/api/routes/auth.ts` |
| `ipv6Config` | IPv6 switch (persist-only) | `src/services/webAccessSettingsService.ts` | Web Server tab |
| `apiDocsConfig` | API-docs page source-IP scope (loopback / rfc1918 / custom; never public) | `src/services/apiDocsAccessService.ts` | API Tokens tab (no docs page is served yet) |
| `ha.config` | HA nodes, load-balancer figures, replication password (envelope; never in a response) | `src/services/haService.ts` | `haService.ts`, `src/services/haEnrollmentService.ts` |
| `dnsSettings` | resolver mode (standard / DoT / DoH) + servers | `src/services/dnsService.ts` | Identification tab |
| `oui_database` / `oui_overrides` | IEEE OUI prefix → vendor map / operator overrides | `src/services/ouiService.ts` (+ `src/jobs/ouiRefresh.ts`) | `ouiService.ts` lookups |
| `tagSettings` | asset-tag registry options | `src/services/assetTagService.ts` | Identification tab |

#### Event action names

Dotted `<resource>.<verb>` (`auth.login`, `agent.login`, `cert.pin.staged`, `auth.mode.changed`,
…). Grep `logEvent(` for the current set rather than trusting a list here.
