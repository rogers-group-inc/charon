# Touches — operator auth, API tokens, user↔device binding, audit log

Per-service touches. verificationService's Owns / Writes / Used by / Invariant moved verbatim
from TOUCHES.md. Code references are `path/file.ts → symbolName()` — grep the symbol.

## services/authService.ts

**What it owns:** operator authentication logic — the local password step, the TOTP / backup-code
login step, the forced and self-service password change, TOTP self-enrollment, the login
lockout bookkeeping and login Events — plus the endpoint agent's sign-in mode (`auth.mode`).
The SESSION (rotate id, stamp identity, park `pendingAuth`) belongs to the route,
`src/api/routes/auth.ts → regenerateSession() / stampLoginSession()`.
**Public API:** `passwordStep`, `totpLoginStep`, `localLogin` (agent path, no session),
`resolveSecondFactors`, `recordLogin`, `recordPasswordChangeDemanded`,
`completeForcedPasswordChange`, `changeOwnPassword`, `totpStatus`, `startTotpEnrollment`,
`confirmTotpEnrollment`, `disableOwnTotp`, `getActiveAuthMode`, `setAgentAuthMode`,
`getAgentAuthConfig`, `loadUserWithRole`; types `AuthMode`, `UserWithRole`, `LoginContext`,
`PasswordStepResult`.
**Cross-service deps:** `src/utils/password.ts`, `src/utils/loginLockout.ts`,
`src/utils/crypto.ts` (TOTP secret envelope), `passwordPolicyService`, `totpService`,
`totpStepService`, `settingsStore` (Setting `auth.mode`), `eventService → logEvent()`.
**Used by:** `src/api/routes/auth.ts`, `src/api/routes/agent.ts` (`GET /agent/auth-config`),
`src/api/routes/agents.ts → /agents/login` (`localLogin`).
**Invariants:** an unknown username costs one argon2 verify like a known one; the per-username
failure counter covers password, LDAP and TOTP steps and is cleared only when no factor is still
owed; a forced password change is offered only after every factor passed; a TOTP code is
accepted once (`totpStepService.claimTotpStep`); the TOTP secret is a `crypto.ts` envelope
(rule 3) — `openTotpSecret()` still reads a legacy plaintext base32.
**When changing this:** the login steps are pinned by `tests/unit/usersAuthRoutes.test.ts`; a new
first factor (LDAP, passkey) must feed the SAME lockout counter and the same pending-auth
hand-off (`src/utils/pendingAuth.ts`), never a parallel one.

---

## services/ssoProvisioning.ts

**What it owns:** the one find-or-provision path for SAML / OIDC / LDAP / App Proxy operators.
**Public API:** `provisionExternalUser`, `deriveUsername`, `normalizeGroupList`,
`DEFAULT_SSO_ROLE_NAME`; types `ExternalUserProfile`, `ExternalProvider`.
**Cross-service deps:** `groupMappingService → resolveGroupsToAccess()`.
**Used by:** `samlAuthService`, `oidcAuthService`, `ldapAuthService`, `entraProxyAuthService`.
**Invariants:** a provisioned account has NO password (`passwordHash` null — the local path can
never sign it in); a login whose groups map nothing keeps an existing user's role (a manual
assignment is never clobbered) and gives a NEW user the built-in `Restricted` role (every key
`none`) + `needsRoleReview` — business rule 19; a missing `Restricted` row is a 500, never a
fallback to a wider role; SAML and App Proxy share `azureOid`, and the last login path owns
`authProvider` + `ssoGroups`.
**When changing this:** the `Restricted` row comes from migration
`20261210141200_restricted_role` AND `src/cli/seed.ts` — keep both, the in-app updater runs only
migrations. Never point the fallback at a role with any grant (rule 19).

---

## services/samlAuthService.ts

**What it owns:** SAML 2.0 operator SSO (`@node-saml`) and the `saml` Setting.
**Public API:** `getSamlSettings`, `updateSamlSettings`, `defaultSamlSettings`,
`parseSamlSettings`, `samlBaseUrl`, `isSamlEnabled`, `getSamlLoginUrl`, `validateSamlResponse`,
`getSamlLogoutUrl`, `findOrProvisionSamlUser`, `testSamlSettings`, `resetSamlForTests`,
`SAML_CALLBACK_PATH`.
**Cross-service deps:** `settingsStore`, `ssoProvisioning`, `ssoProbe`,
`src/utils/samlReplayCache.ts`.
**Used by:** `src/api/routes/authSso.ts`, `authService` (`getAgentAuthConfig`,
`skipLoginSsoTarget`).
**Invariants:** assertions must be signed; a response naming InResponseTo is bound to its
request; every assertion id is accepted once (process-local cache). The SP base is the
operator's Application URL, else `CHARON_PUBLIC_URL` — with neither, SAML refuses rather than
trusting a Host header.
**When changing this:** the ACS path `/api/v1/auth/saml/callback` is configured at the IdP and
is CSRF-exempt by prefix (`csrf.ts`); the callback is a cross-site POST, so the session cookie is
usually absent there.

---

## services/oidcAuthService.ts

**What it owns:** OIDC operator SSO (Authorization Code + PKCE, `openid-client` v6) and the
`oidc` Setting.
**Public API:** `getOidcSettings`, `getOidcSettingsForUi`, `updateOidcSettings`,
`defaultOidcSettings`, `isOidcEnabled`, `getRedirectUri`, `buildAuthorizationUrl`,
`handleCallback`, `findOrProvisionOidcUser`, `testOidcConnection`, `resetOidcForTests`,
`OIDC_CALLBACK_PATH`.
**Cross-service deps:** `settingsStore`, `ssoProvisioning`, `src/utils/settingSecret.ts`.
**Used by:** `src/api/routes/authSso.ts`, `authService`.
**Invariants:** `clientSecret` is sealed at rest (rule 3), masked on read, and never reused
after the discovery URL or client id changes. The redirect URI is `CHARON_PUBLIC_URL`-based when
set, else the request origin (the IdP only honours registered URIs). state / nonce / PKCE live
in the session between login and callback.
**When changing this:** the callback rebuilds the URL on the redirect URI's base — the library
compares the two.

---

## services/ldapAuthService.ts

**What it owns:** operator sign-in by binding AS the user against LDAP / AD, group lookup, and
the `ldap` Setting.
**Public API:** `getLdapSettings`, `getLdapSettingsMasked`, `updateLdapSettings`,
`defaultLdapSettings`, `isLdapEnabled`, `authenticateLdapUser`, `findOrProvisionLdapUser`,
`testLdapConnection`, `resetLdapForTests`.
**Cross-service deps:** `ldapClient` (shared with `activeDirectoryService`), `settingsStore`,
`ssoProvisioning`, `src/utils/settingSecret.ts`.
**Used by:** `authService → passwordStep()` (LDAP accounts, and unknown names while LDAP is on),
`src/api/routes/authSso.ts` (settings / test).
**Invariants:** empty passwords are refused before any bind; the username is RFC 4515-escaped;
an unknown name pays a dummy bind (timing); exactly one search match or fail closed;
`bindPassword` sealed at rest and never reused after the URL or certificate check changes.
**When changing this:** `tests/unit/ldapLoginTiming.test.ts` pins the bind count.

---

## services/entraProxyAuthService.ts

**What it owns:** Entra Application Proxy header SSO and the `entraProxy` Setting.
**Public API:** `getEntraProxySettings`, `updateEntraProxySettings`, `isEntraProxyEnabled`,
`isTrustedEntraProxySource`, `isEntraProxyLoginAvailable`, `extractEntraProxyIdentity`,
`findOrProvisionEntraProxyUser`, `testEntraProxyRequest`, `identityHeaderNames`,
`defaultIdentityHeaderNames`, `clearEntraProxySettingsCache`.
**Cross-service deps:** `settingsStore`, `src/utils/ipAllowlist.ts`, `ssoProvisioning`.
**Used by:** `src/api/routes/authSso.ts`, `src/api/middleware/entraProxyHeaders.ts`,
`src/app.ts → sendToSignIn()` (silent auto-login).
**Invariants:** the headers are UNSIGNED — honoured only from an allowlisted connector source IP
(`req.ip`, trust-proxy resolved); no allowlist = no header login; untrusted requests have the
headers stripped (fail closed on a settings read error); duplicate headers are refused; header
names can never be infrastructure headers.
**When changing this:** behind a second proxy, `req.ip` is that proxy — the allowlist must name
what Charon sees.

---

## services/passkeyService.ts

**What it owns:** WebAuthn passkeys for local accounts (`@simplewebauthn/server`) — the
`passkeyConfig` policy, the register / passwordless-login / second-factor ceremonies, and
credential CRUD.
**Public API:** `getPasskeySettings`, `savePasskeySettings`, `defaultPasskeySettings`,
`normalizeRpId`, `passkeyLoginEnabled`, `passkeySecondFactorEnabled`, `requireRelyingParty`,
`getPasskeyAvailability`, `anyLoginPasskeyRegistered`, `listPasskeys`, `countPasskeysByUser`,
`renamePasskey`, `deletePasskey`, `deleteAllPasskeys`, `startRegistration`,
`finishRegistration`, `startLogin`, `startSecondFactor`, `finishAuthentication`,
`userHasPasskey`, `invalidatePasskeyCache`, `PASSKEY_SETTING_KEY`.
**Cross-service deps:** `settingsStore`, `src/utils/webauthnChallenge.ts`,
`src/utils/webauthnRp.ts`.
**Used by:** `src/api/routes/authPasskeys.ts`, `src/api/routes/auth.ts` (second-factor check),
`userService` (admin revoke).
**Invariants:** a read failure answers mode "off" (never lets a credential sign someone in);
never provisions a user; passwordless login names no credentials before the assertion
(no enumeration); a counter going backwards refuses the login (clone signal); RP ID + origin
are pinned at challenge issue time.
**When changing this:** passkeys need a secure context and a hostname — `webauthnRp.ts` explains
the refusals; the default mode is "both" (offering a stronger login refuses nothing).

---

## services/ssoProbe.ts

**What it owns:** the SSRF-guarded "is this IdP URL reachable" probe for the Test buttons.
**Public API:** `probeIdpUrl`; type `ProbeResult`.
**Cross-service deps:** `src/utils/netGuard.ts → isBlockedOutboundHost()`.
**Used by:** `samlAuthService → testSamlSettings()`.
**Invariants:** http(s) only, never a blocked range; any HTTP status = reachable; no redirects
followed.
**When changing this:** keep the guard ahead of the fetch.

---

## services/userService.ts

**What it owns:** operator account management for the Users page — list (online dot and
browser counts from `userDeviceService → deviceSummaryByUser()`, TOTP and passkey status, the
pending-browser count for an approver with the gate on), create a local account, reset password, change role,
dismiss the SSO role-review flag, reset TOTP, list / revoke passkeys, delete.
**Public API:** `listUsers`, `createLocalUser`, `resetPassword`, `changeRole`,
`dismissRoleReview`, `resetTotp`, `listUserPasskeys`, `revokePasskeys`, `deleteUser`,
`getUserForAction`, `getRoleForAssignment`; types `UserListRow`, `Actor`.
**Cross-service deps:** `passwordPolicyService`, `roleService` (`countAdminEquivalentUsers`,
`isAdminEquivalentRole`), `sessionRevocationService`, `userDeviceService`
(`deviceSummaryByUser`), `deviceGateService` (`pendingDevicesByUser`, only with `showPending`), `src/utils/loginLockout.ts`,
`eventService → logEvent()`.
**Used by:** `src/api/routes/users.ts`.
**Invariants:** lastAdminEquivalent — no action leaves zero users on an admin-equivalent role
(409); every change that should cut an account off revokes its sessions (the caller's own is
kept when acting on themselves). The escalation checks need the caller's Request, so the ROUTE
runs them (`permissions.ts → assertNoPrivilegeEscalation / assertGrantWithinCaller`) on the
account / role this service loads.
**When changing this:** `listUsers` is three queries regardless of row count — keep it that way
at 2000 operators (no per-row passkey or session lookups).

---

## services/roleService.ts

**What it owns:** Role CRUD and the admin-equivalence guards. Administrator and Restricted are
protected (no edit / rename / delete; Restricted is the no-access SSO fallback, rule 19);
Operator and Read-Only are built-in (editable, not renamable, not deletable); custom roles are
free.
**Public API:** `listRoles`, `getRole`, `createRole`, `updateRole`, `deleteRole`,
`validateRoleName`, `normalizeRoleColor`, `countAdminEquivalentUsers`, `isAdminEquivalentRole`,
`assertRoleDemotionAllowed`; types `RoleSummary`, `CreateRoleInput`, `UpdateRoleInput`.
**Cross-service deps:** `permissions.ts` (`bumpRoleVersion`, `normalizePermissions`,
`isAdminEquivalentPermissions`, `FUNCTION_KEYS`), `eventService → logEvent()`.
**Used by:** `src/api/routes/roles.ts`, `userService`.
**Invariants:** every write calls `bumpRoleVersion()` so live session snapshots refresh; delete
refuses while a user or API token holds the role (group mappings cascade); a built-in name
cannot be taken by a custom role in any case (`RESERVED_NAMES_LC`, `restricted` included).
**When changing this:** a new function key needs no change here (matrices are normalized), but
DOES need seeding in `src/cli/seed.ts`.

---

## services/groupMappingService.ts

**What it owns:** IdP group → Role mappings (provider `saml` / `oidc` / `ldap` / `entra-proxy`)
and the login-time resolver.
**Public API:** `resolveGroupsToAccess`, `normalizeGroupKey`, `isGroupMappingProvider`,
`listGroupMappings`, `getGroupMapping`, `createGroupMapping`, `updateGroupMapping`,
`deleteGroupMapping`, `roleGrantFor`, `mappingGrantState`, `invalidateGroupMappingCache`,
`GROUP_MAPPING_PROVIDERS`.
**Cross-service deps:** `permissions.ts → pickHighestPrivilegeRoleId()`,
`eventService → logEvent()`.
**Used by:** `src/api/routes/groupMappings.ts`; the SSO provisioning path.
**Invariants:** highest privilege wins across matched groups; `normalizeGroupKey()` runs on write
AND on incoming claims (LDAP / Entra lowercased, SAML / OIDC trimmed only); a mapping onto an
admin-equivalent role is allowed but logged at `warning`; the route refuses a mapping whose role
exceeds the caller. The enabled-mappings cache is 30 s per process.
**When changing this:** a new provider is a new `GROUP_MAPPING_PROVIDERS` entry and a decision
in `normalizeGroupKey()` about case.

---

## services/sessionRevocationService.ts

**What it owns:** ending an account's live sessions, and the online-user set — raw SQL on the
`session` table owned by connect-pg-simple.
**Public API:** `revokeUserSessions(userId, keepSid?)`, `getOnlineUserIds()` (no caller since
`userService → listUsers()` moved to `userDeviceService → deviceSummaryByUser()`; kept for the
next consumer).
**Cross-service deps:** none (raw SQL).
**Used by:** `userService`, `src/api/routes/auth.ts` (self password change).
**Invariants:** best effort — the triggering change is already committed, so a failure returns
0, never throws; deletes signed-in sessions AND half-finished logins (`pendingAuth.userId`); the
backstop for paths that don't revoke is `src/api/middleware/sessionRevalidate.ts`.
**When changing this:** a renamed session field (`userId`, `pendingAuth`) breaks the JSON path
here silently.

---

## services/passwordPolicyService.ts

**What it owns:** the `passwordPolicyConfig` Setting (Users → Authentication → Settings); the
pure rules are `src/utils/passwordPolicy.ts`.
**Public API:** `getPasswordPolicy`, `savePasswordPolicy`, `assertPasswordMeetsPolicy`,
`passwordNeedsPolicyChange`, `invalidatePasswordPolicyCache`, `PASSWORD_POLICY_SETTING_KEY`.
**Cross-service deps:** `settingsStore`.
**Used by:** `userService` (create / reset), `authService` (forced and self change, login
re-check), `src/api/routes/auth.ts` (`/password-policy`).
**Invariants:** fails to the DEFAULT policy, never to "no policy"; `minLength` floor 8. The setup
wizard (`src/setup/setupRoutes.ts`) validates against `defaultPasswordPolicy()` with the same
evaluator.
**When changing this:** `forceChangeOnLogin` is evaluated against the plaintext at login only —
there is no other moment a hash can be checked.

---

## services/sessionSettingsService.ts

**What it owns:** the `sessionConfig` Setting — `autoLogoutMinutes` (server-side idle timeout in
`src/app.ts`, mirrored by the client) and `skipLoginPage`.
**Public API:** `getSessionSettings`, `peekSessionSettings`, `saveSessionSettings`,
`parseSessionSettings`, `clampAutoLogout`, `invalidateSessionSettingsCache`,
`AUTO_LOGOUT_MAX_MINUTES`.
**Cross-service deps:** `settingsStore`.
**Used by:** `src/app.ts` (idle-timeout middleware), `src/api/routes/auth.ts`
(`/session-settings`, `/me`).
**Invariants:** a failed read answers the defaults (no timeout) — settings trouble never signs
anyone out.
**When changing this:** the idle check runs on every request; keep it on the cached `peek()`.

---

## services/userTimezoneService.ts

**What it owns:** the per-account display timezone, ported from polaris. It owns
`User.timezone` (an IANA zone or `"auto"`) and `User.detectedTimezone` (the zone the account's
browser last reported).
**Public API:** `AUTO_TIMEZONE`, `serverTimeZone`, `isValidTimeZone`, `normalizeUserTimezone`,
`resolveTimeZone`, `listTimeZones`, `getUserTimezone`, `recordDetectedTimezone`,
`setUserTimezone`.
**Cross-service deps:** `eventService`. `setUserTimezone` writes `user.timezone.changed`.
**Used by:**
- `src/api/routes/userTimezone.ts` (`/me/timezone`, the account menu's Timezone row).
- `src/api/routes/auth.ts`: `/me` echoes `timezone`, `detectedTimezone` and `serverTimezone`.
- `public/js/display-time.js` caches the zone per browser and applies it through
  `timeZoneOpts()` / `formatDateTime()`.

**Invariants:**
- `normalizeUserTimezone` is the lenient read side, and unknown values become `"auto"`. The route's
  Zod schema is the strict write side: a bogus zone gets a 400.
- In the browser, `"auto"` means "pass no `timeZone` option", never a resolved name.
  `resolveTimeZone` (explicit → detected → server) is for server-side renders only.
- `recordDetectedTimezone` is best-effort and is not audited. It writes only on a change.

**When changing this:** a new absolute-time display in `public/` goes through `formatDateTime`
or spreads `timeZoneOpts()`. Otherwise it ignores the account's choice.

---

## services/userThemeService.ts

**What it owns:** the per-account theme and the install's default (business rule 21), ported
from polaris (its rule 216). It owns `User.themePreference` and the `ui.defaultTheme` Setting.
**Public API:** `normalizeThemePreference`, `describeThemePreference`, `resolveTheme`,
`getServerDefaultTheme`, `setServerDefaultTheme`, `getUserTheme`, `setUserTheme`,
`_resetDefaultThemeCache` (tests), `DEFAULT_THEME_SETTING_KEY`; types `ThemePreference`,
`ThemeSource`.
**Cross-service deps:** `eventService`. `setUserTheme` writes `user.theme.changed`;
`setServerDefaultTheme` writes `server.default_theme.changed`.
**Used by:**
- `src/api/routes/userTheme.ts` (`/me/theme`, the Themes dialog and the band's hour steps).
- `src/api/routes/settings/customization.ts` (`/server-settings/default-theme`, the Default Theme
  card).
- `src/api/routes/auth.ts`: `/me` echoes the resolved `theme` and `themeSource`.
- `public/js/theme-core.js` mirrors the normalizer (`normalizeThemePref`) and the custom colour
  keys (`THEME_CUSTOM_KEYS`); `public/js/theme-init.js` paints the remembered result.

**Invariants:**
- `normalizeThemePreference` is the one validator: both PUTs refuse what it refuses (400), and
  every read runs stored JSON through it, so a malformed row reads as "no choice".
- `variant: "auto"` (follow the device) is the server default's alone (`allowAuto`).
- Resolution is own choice → server default → none (`resolveTheme`); none = the browser keeps
  its own time-of-day theme.
- A band step (erdtree → erdtree) is saved without an Event; every other change is audited. An
  unchanged value writes nothing.
- `getServerDefaultTheme` is read on every `/auth/me`; it is cached in-process for 30 s and
  replaced on this process's own write (another web process sees a change within 30 s).

**When changing this:** a new field in the preference changes `normalizeThemePref` in
`public/js/theme-core.js` in the same commit, and `themeCustomVars` if it paints. Polaris owns
the design (`styles.css` token blocks are its); port from there.

---

## services/totpService.ts

**What it owns:** pure RFC 6238 helpers — secret generation, the otpauth URI + QR SVG, code →
time-step verification (±1 step), backup codes (argon2id-hashed).
**Public API:** `generateSecret`, `buildEnrollment`, `verifyCode`, `verifyCodeStep`,
`generateBackupCodes`, `consumeBackupCode`.
**Cross-service deps:** `src/utils/password.ts`.
**Used by:** `authService`.
**Invariants:** SHA1 / 6 digits / 30 s — changing them invalidates every enrollment.
**When changing this:** pure; replay protection is `totpStepService`.

---

## services/totpStepService.ts

**What it owns:** one-time use of a TOTP code — `User.totpLastStep`.
**Public API:** `claimTotpStep(userId, step)`.
**Cross-service deps:** none.
**Used by:** `authService` (login step, self-disable).
**Invariants:** one conditional UPDATE, so two concurrent submissions of a code cannot both win.
**When changing this:** the enrollment confirm records its step too, so the confirming code
cannot be replayed at login.

---

## services/settingsStore.ts

**What it owns:** the TTL-cached "JSON blob in a Setting row" accessor.
**Public API:** `createSettingStore({ key, ttlMs, parse })` → `get` / `peek` / `save` /
`invalidate`; type `SettingStore`.
**Cross-service deps:** none.
**Used by:** `webAccessSettingsService`, `passwordPolicyService`, `sessionSettingsService`,
`authService` (`auth.mode`), `windowsSshOnboardingService` (the SSH Deployment card's config).
**Invariants:** the cache is per process — a write reaches other processes / the HA peer within
`ttlMs`; the store has no read-failure opinion (each caller picks its own fallback).
**When changing this:** none of its adopters may rely on read-after-write across processes.

---

## services/apiTokenService.ts

**What it owns:** long-lived bearer tokens for external callers (`charon_<base64url>`, SHA-384
stored, shown once), each bound to a Role and an optional trusted-host list.
**Public API:** `createToken`, `listTokens`, `listRoleChoices`, `updateTrustedHosts`,
`revokeToken`, `deleteToken`, `verifyToken` (returns `TokenVerification`: ok + token, or a
reason such as `untrusted_host`), `normalizeTrustedHosts`, `grantExceedsCaller`,
`getPublicApiBaseUrl`, `MAX_TRUSTED_HOSTS`; types `AuthenticatedToken`, `ApiTokenSummary`,
`CreateTokenInput`, `CreateTokenResult`.
**Cross-service deps:** `src/utils/crypto.ts`; `src/utils/ipAllowlist.ts` (trusted-host
match); `src/api/middleware/permissions.ts` (`FUNCTION_KEYS`, `normalizePermissions`,
`isAdminEquivalentPermissions`); `eventService → logEvent()`.
**Used by:** `src/api/middleware/auth.ts → attachApiToken` (403 on `untrusted_host`),
`src/api/routes/settings/apiTokens.ts` (`/api-tokens`).
**Invariants:** rule 3 (hash-only, shown once; prefix-indexed then constant-time compared);
rule 8 (a token acts only through its bound role; a role outranking the minting caller is
refused; role-less legacy tokens reach nothing role-gated). The source-address check runs AFTER
the hash matches, so only a real token holder learns its address was refused; that refusal's
Event is throttled.
**When changing this:** `requirePermission → resolveSnapshot()` reads `apiToken.roleId` — keep
`attachApiToken`'s `req.apiToken` shape (`src/types/express-session.d.ts`) in step;
`tests/unit/apiTokensSettings.test.ts`.

---

## services/verificationService.ts

**What it owns:** the `{user↔device↔IP}` binding + VerificationSession, and its provenance
(`Endpoint.boundVia`).
**Public API:** `bindVerification` (a login), `bindOsUser` (the agent's OS-session report),
`clearBinding(endpointId, only?)`; type `BindingSource`.
**Cross-service deps:** Writes Endpoint.boundUser* / boundVia, VerificationSession;
`eventService → logEvent()` (`agent.login` / `agent.os_user_bound` / `agent.logout`).
**Used by:** `src/api/routes/agents.ts` (login / logout), `agentLoginService → confirmLogin()`,
`osUserBindingService → applyOsUsers()`.
**Invariants:** changing the binding MUST trigger a reconcile (user-derived tags depend on
boundUserKey). A login binding is never displaced or cleared by an os-user one — `bindOsUser()`
and `clearBinding(id, "os-user")` are conditional writes (business rule 15).
**When changing this:** expiry handling must clear the binding the same way logout does.

---

## services/agentLoginService.ts

**What it owns:** the browser sign-in behind `charon-agent login` (AgentLoginRequest): device
code + typed user code, describe, confirm, poll.
**Public API:** `startLogin`, `describeLogin`, `confirmLogin`, `pollLogin`, `normalizeUserCode`,
`formatUserCode`, `LOGIN_REQUEST_TTL_MS`, `LOGIN_POLL_INTERVAL_SEC`; types `LoginStart`,
`LoginRequestView`, `LoginPoll`.
**Cross-service deps:** `verificationService → bindVerification()`; `eventService → logEvent()`
(`agent.login.browser_confirmed`, with both addresses); `src/utils/crypto.ts → sha384hex()`.
**Used by:** `src/api/routes/agents.ts` (`/login/start`, `/login/poll`),
`src/api/routes/agentLogin.ts` (`/agent-login/request`, `/confirm`).
**Invariants:** business rule 15 — hash-only device code, single use, ten minutes, one live
request per endpoint, identical failures for unknown / expired / used codes, the bound user is
the session's.
**When changing this:** never put the user code in the link, and never let
`public/js/agent-login.js` read it from the address bar. `tests/unit/agentLogin.test.ts`.

---

## services/osUserBindingService.ts

**What it owns:** Setting `agent.userBinding` and binding a user from the agent's OS-session
report.
**Public API:** `getUserBindingSettings`, `updateUserBindingSettings`,
`invalidateUserBindingSettings`, `parseUserBindingSettings`, `applyOsUsers`, `normalizeOsUsers`,
`identifierCandidates`, `USER_BINDING_SETTING_KEY`, `MAX_OS_USERS`; types `UserBindingMode`,
`UserBindingSettings`, `OsUser`.
**Cross-service deps:** `settingsStore → createSettingStore()`;
`verificationService → bindOsUser()` / `clearBinding()`; `eventService → logEvent()`
(`agent.user_binding.mode_changed`); reads DirectoryObject.
**Used by:** `agentHeartbeatService → recordHeartbeat()`,
`src/api/routes/settings/agentUserBinding.ts`.
**Invariants:** off by default; an outage reading the setting answers `login`; resolves only
to a mirrored directory user; ambiguity binds nobody; the directory lookup runs only when the
reported set changed (it is on the heartbeat path of every endpoint).
**When changing this:** scale-check at 2000 endpoints × one heartbeat a minute.
`tests/unit/osUserBinding.test.ts`.
---

## services/eventService.ts

**What it owns:** appending to the audit log (Event).
**Public API:** `logEvent`; types `EventLevel`, `EventInput`.
**Cross-service deps:** none.
**Used by:** nearly every writer — `src/api/routes/auth.ts`, `endpoints.ts`, `maintenance.ts`,
`serverSettings.ts`, every `src/api/routes/settings/*.ts` mutation; services agentEnrollment,
apiToken, assetTag, backup, customGroup, fortinetEnforcement, integration,
invitationCode, policy, rebootSettings, tagReconciler, tag, update, userTheme, userTimezone,
verification.
**Invariants:** best-effort — a failed write never breaks the underlying operation. Every
audit-worthy mutation writes one.
**When changing this:** a test that counts Event rows a request wrote must poll when the
writer does not await `logEvent()`.

---

## services/userDeviceService.ts

**What it owns:** an operator's browsers (business rule 20) — the `UserDevice` row a signed-in
session attaches to, the token helpers, the per-user browser lists and the Users-page summary.
**Public API:** `newDeviceToken`, `isWellFormedDeviceToken`, `hashDeviceToken` (SHA-384),
`deviceThumbprint`, `attachSessionDevice`, `touchDevice`, `pickDeviceEndpoint`,
`resolveDeviceEndpoints`, `listUserDevices` (`{ withEndpoints }`), `deviceSummaryByUser`,
`endDeviceSessions`, `signOutDevice`, `removeDevice`, `renameDevice`, `signOutOtherDevices`,
`DEVICE_TOUCH_MS`.
**Cross-service deps:** `eventService → logEvent()`, `src/utils/deviceLabel.ts`; raw SQL on the
`session` table (connect-pg-simple) to end a browser's sessions.
**Used by:** `src/api/middleware/deviceRegistration.ts`, `deviceGateService`,
`src/api/routes/authDevices.ts` (My browsers), `src/api/routes/users.ts` (a user's browsers),
`userService → listUsers()`.
**Invariants:** `attachSessionDevice` runs under a per-user `pg_advisory_xact_lock` and looks up
by `lastSessionId` first, so one sign-in's parallel first requests share one row and one
`auth.device.new` Event (info + `firstDeviceForAccount` for the first, else warning). A row is
never deleted — Remove revokes (kind `removed`). The Endpoint column needs exactly ONE
non-revoked `Endpoint.currentIp` match (`pickDeviceEndpoint`), else nothing.
**When changing this:** `resolveDeviceEndpoints` and `deviceSummaryByUser` are one query each
for the whole page — keep them batched at 2000 operators. A renamed session JSON field breaks
the raw SQL here silently (as in `sessionRevocationService`).

---

## services/deviceGateService.ts

**What it owns:** the registered-browser gate's state machine (rule 20(b)–(e)) — resolving a
cookie to a browser state, token renewal with grace, registration requests, one-time
enrollment codes (issue, email, redeem), Auto-Registration, self-approval, approve / reject /
revoke, idle expiry, and the pending counts and caches.
**Public API:** `matchToken`, `planRenewal`, `rotateTokenState`, `isIdleExpired`,
`resolveDevice`, `requestRegistration`, `hashEnrollmentCode`, `issueEnrollmentCode`,
`registrationOffer`, `logRegistrationNeeded`, `selfApproveBrowser`, `emailSelfRegisterCode`,
`redeemEnrollmentCode`, `autoRegisterDevice`, `expireIdleDevices`, `deviceOwnerForAct`,
`accountForEnrollmentCode`, `approveDevice`, `getDeviceForApproval`, `revokeDevice`,
`cachedActiveDevice`, `rememberActiveDevice`, `listAllDevices`, `pendingDeviceCount`,
`pendingRequestFor`, `pendingDevicesByUser`, `approversWithActiveDevice`, `SELF_APPROVE_REFUSED`.
**Cross-service deps:** `userDeviceService`, `deviceGateSettingsService → deviceGateConfig()`,
`deviceApproverService`, `deviceRegistrationNotifyService`, `eventService → logEvent()`.
**Used by:** the device middlewares, `src/api/routes/authDevices.ts`,
`src/api/routes/devices.ts`, `src/api/routes/users.ts`, `userService`,
`src/jobs/expireIdleBrowsers.ts`, `src/cli/deviceEnrollCode.ts`, `src/app.ts` (boot check).
**Invariants:** one refusal body (`403 device_not_registered`) whatever the reason; codes and
tokens stored as SHA-384 only (rule 3); a browser belongs to one account; at most
`maxActive` active browsers per person (the host CLI's code is exempt at issue, never at
redeem); approve / reject skip the escalation guard, revoke and codes keep it (rule 10);
self-approval only as `selfApproval` allows (20(e)).
**When changing this:** renewal keeps ≤ 3 previous hashes under a row lock — a change that
drops the grace path locks browsers out on a lost response. `expireIdleDevices` is one bounded
select + one UPDATE + one batched session DELETE per tick.

---

## services/deviceGateSettingsService.ts

**What it owns:** the `deviceGate` Setting (rule 20(d)) — the merged config (stored + `.env`
overrides), its admin view with locked fields, validation, the reported-change diff, the
gate-enable checks, and boot clean-up of stored values the `.env` now pins.
**Public API:** `deviceGateConfig`, `getDeviceGateSettingsView`, `withEnvFieldsDefaulted`,
`resetEnvLockedStoredFields`, `rangesWithin`, `reportedChanges`, `gateEnableChecks`,
`validateDeviceGateInput`, `saveDeviceGateSettings`, `GateEnableRefused`,
`resetDeviceGateSettingsForTests`.
**Cross-service deps:** `settingsStore`, `src/utils/deviceGateConfig.ts`,
`deviceApproverService`, `deviceRegistrationNotifyService → notifyGateSettingsChanged()`,
`eventService → logEvent()`.
**Used by:** every gated request (through `deviceGateConfig`), `src/api/routes/devices.ts`,
`src/api/routes/auth.ts` (`/me`), `src/app.ts` (boot).
**Invariants:** 10 s per-process cache; a failed read falls back to the last good value, else
gate ON (fail closed); a locked field is stored at its default; turning the gate on is refused
(409 `gate_enable_refused`) unless the actor's browser and one approver's are registered; a
covering-everything Auto-Registration range is refused.
**When changing this:** a new setting needs its `DEVICE_GATE_ENV_VARS` entry (if lockable), its
`reportedChanges` rule (if it lets more in), and the Browser Registration tab in
`public/js/users-device-registration.js`.

---

## services/deviceApproverService.ts

**What it owns:** the `deviceApprovers` Setting (rule 20(c)) — who may approve browsers:
administrators, roles and named accounts.
**Public API:** `parseDeviceApproverConfig`, `getDeviceApproverConfig`,
`resolveDeviceApprovers`, `isDeviceApprover`, `mayApproveOwnBrowser`,
`summarizeDeviceApprovers`, `saveDeviceApproverConfig`, `listApproverChoices`,
`invalidateDeviceApproverCache`.
**Cross-service deps:** `settingsStore`, `permissions.ts → isAdminEquivalentPermissions()`,
`eventService → logEvent()`.
**Used by:** `deviceGateService`, `deviceGateSettingsService`, `deviceRegistrationNotifyService`,
`src/api/routes/devices.ts`, `src/api/routes/users.ts`, `src/api/routes/auth.ts` (`/me`).
**Invariants:** resolution is one `user.findMany` (OR on role / id); a save that leaves nobody
with an email address is refused 400; the list is the authority (no function key).
**When changing this:** a role or user delete simply drops out of resolution — no clean-up
needed.

---

## services/deviceRegistrationNotifyService.ts

**What it owns:** the rule 20 emails — "a browser is waiting", registered (approved / code /
self / auto), not approved, replaced, the Self-Registration code, and "settings changed" —
recipients (the owner always; the approvers per message) and Events.
**Public API:** `deviceApproveUrl`, `userBrowsersUrl`, `maskEmail`, `notifyDeviceRequested`,
`notifyDeviceRegistered`, `notifyDeviceRejected`, `notifyDeviceReplaced`,
`sendSelfRegisterCode`, `notifyGateSettingsChanged`.
**Cross-service deps:** `deviceRegistrationMailer`, `deviceApproverService`,
`src/utils/deviceRegistrationEmail.ts` (the builders), `eventService → logEvent()`.
**Used by:** `deviceGateService`, `deviceGateSettingsService`.
**Invariants:** mail never fails a request; while
`deviceRegistrationMailer → deviceEmailDeliveryAvailable()` is false (no enabled email
channel) every notify returns early (debug log) and `sendSelfRegisterCode` returns a reason. Links need `CHARON_PUBLIC_URL`;
without it the email has no button. Approving is a POST, so a mail scanner's prefetch of the
link approves nothing.
**When changing this:** wire delivery in the mailer, not here.

---

## services/deviceRegistrationMailer.ts

**What it owns:** the email seam for rule 20. `deliverDeviceRegistrationEmail()` is
`operationNotifyService → deliverOperationEmail()` with no Cc / Bcc on the default channel
(one message per address in the reader's time zone, the oldest enabled SMTP / Microsoft 365
channel, the `{brand.header}` letterhead); `deviceEmailDeliveryAvailable()` is
`operationNotifyService → emailDeliveryAvailable()` (a Charon addition: polaris just tries).
**Public API:** `deviceEmailDeliveryAvailable`, `deliverDeviceRegistrationEmail`; types
`DeviceEmailTarget`, `DeviceEmailRender`.
**Cross-service deps:** `operationNotifyService`.
**Used by:** `deviceRegistrationNotifyService`, `deviceGateService` (Self-Registration 503),
`src/api/routes/devices.ts` (`emailAvailable` on `GET /devices/settings`).
**Invariants:** never throws into a request; a delivery failure is returned as a string.
**When changing this:** turning delivery on lights up Self-Registration in the UI and every
notify at once — read rule 20(c)/(d) first, and keep secrets for any transport in env / Key
Vault, sealed at rest (rule 3).
