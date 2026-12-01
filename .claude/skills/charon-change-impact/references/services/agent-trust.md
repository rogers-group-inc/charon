# Touches — enrollment, agent bearers, invitation codes, cert pins, installers

Per-service touches. The shared Owns / Reads / Used by / Invariants block below moved verbatim
from TOUCHES.md ("agentEnrollmentService / agentTokenService / invitationCodeService /
certPinService"); each service then has its own entry. Code references are
`path/file.ts → symbolName()` — grep the symbol.

**Shared (verbatim):**
- **Owns:** Endpoint enrollment, bearer issue/verify/revoke, invitation codes, cert pins.
- **Reads:** Setting `agent.cert_pins`.
- **Used by:** routes/agents(+enroll), routes/endpoints, agentsWs, serverSettings certificates.
  (Since the Server Settings port the certificate routes live in
  `src/api/routes/settings/webServer.ts`, driven by `src/services/webServerService.ts`.)
- **Invariants:** #3 (hashed storage), #4 (pin trust). Revoking a bearer sets status=revoked and
  locks WS + HTTP.

## services/agentEnrollmentService.ts

**What it owns:** invitation → bearer enrollment: consume the code, create/attach the Endpoint,
issue the bearer, return the leaf-cert pin(s).
**Public API:** `enroll`; types `EnrollInput`, `EnrollResult`.
**Cross-service deps:** `invitationCodeService → consumeCode()`,
`agentTokenService → issueBearer()`, `certPinService → getAgentCertPins()`,
`eventService → logEvent()`.
**Used by:** `src/api/routes/agents.ts` (`agentsEnrollRouter`, `POST /agents/enroll`,
rate-limited by `enrollLimiter`).
**Invariants:** rules 3 and 4; the agent trusts only the returned pins, never system roots.
**When changing this:** the agent's `enroll()` (`agent/cmd/charon-agent/main.go`, through
`agent/internal/transport/client.go → EnrollResponse`) parses this response — change both
together.

---

## services/agentTokenService.ts

**What it owns:** endpoint-agent bearers (`charon_<base64url>`, SHA-384 stored,
prefix-indexed), separate from ApiToken.
**Public API:** `issueBearer`, `revokeBearer`, `verifyBearer`; type `VerifiedAgent`.
**Cross-service deps:** `src/utils/crypto.ts → generateToken()` / `sha384hex()` /
`timingSafeHexEqual()`.
**Used by:** `src/api/middleware/auth.ts` (agent bearer), `src/api/routes/agentsWs.ts`,
`src/api/routes/endpoints.ts` (`POST /:id/revoke`), `src/services/agentEnrollmentService.ts`.
**Invariants:** shared block above.
**When changing this:** a revoke must close both the WS and HTTP paths.

---

## services/invitationCodeService.ts

**What it owns:** one-time enrollment codes (hash-only storage, use cap, expiry, revoke).
**Public API:** `issueCode`, `listCodes`, `revokeCode`, `consumeCode`; type `IssuedCode`.
**Cross-service deps:** `src/utils/crypto.ts`; `eventService → logEvent()`.
**Used by:** `src/api/routes/endpoints.ts` (`/endpoints/invitations`),
`src/services/agentEnrollmentService.ts`.
**Invariants:** `consumeCode` is atomic and capped — two agents racing one code cannot both
enroll.
**When changing this:** keep the plaintext shown exactly once (issuance response).

---

## services/certPinService.ts

**What it owns:** the `agent.cert_pins` Setting `{ canonical, staged[] }`, the dual-pin
rotation API, and the per-Endpoint record of the pins each agent was last handed
(`Endpoint.serverCertFingerprint` / `additionalCertFingerprints`).
**Public API:** `getAgentCertPins`, `getPinStore`, `stageNewPin`, `swapCanonicalPin`,
`retirePin`, `recordDeliveredPins`, `listActiveDeliveredPins`; pure `normalizePin`,
`computeSwap`, `computeRetire`, `computeBootstrap`, `tallyPins`, `rowHasPin`; `adoptBootstrapPin`
(fresh install only — never replaces a canonical pin; called via
`webServerService.adoptBootstrapAgentPin()` when the leader acquires); types `PinStore`, `RetireOutcome`,
`DeliveredPinRow`. `setCanonicalPin` / `promoteStagedPin` are still exported but no longer
called by any route.
**Cross-service deps:** Setting `agent.cert_pins`; Prisma `Endpoint`.
**Used by:** `src/api/routes/agents.ts` (`GET /agents/config` → `getAgentCertPins`,
`recordDeliveredPins`), `src/api/routes/settings/webServer.ts` (`/agents/cert-pins/summary`,
`bulk-add` → `stageNewPin`, `bulk-remove` → `retirePin`), `src/services/webServerService.ts`
(`rotateCertAndKey` → `getPinStore`, `swapCanonicalPin`), `src/services/agentEnrollmentService.ts`,
`src/services/haEnrollmentService.ts` (`getAgentCertPins` for node scripts).
**Invariants:** rule 4 — stage the new pin before rotating the cert; rule 4a — the swap keeps the
old pin accepted, the last pin is never retired (`computeRetire` → `last_pin`), and the route
refuses the served cert's pin. Pins are bare lowercase-hex SHA-256. `recordDeliveredPins` writes
only when the set changed (no write per config poll) and never fails the config response.
**When changing this:** see `charon-agent` → enrollment-pinning.md for the rotation order;
`tests/unit/webServerSettings.test.ts` pins swap / retire / tally.

---

## services/certInfo.ts

**What it owns:** leaf-certificate inspection — the SHA-256 leaf fingerprint (THE agent pin)
plus subject / SAN / validity for display.
**Public API:** `parseCert`, `leafPin`, `isValidCertPem`; type `CertSummary`.
**Cross-service deps:** none (Node `X509Certificate`).
**Used by:** `src/services/haEnrollmentService.ts` (`leafPin` — the pin the HA node scripts
check). Server Settings → Web Server computes the same fingerprint itself
(`src/services/webServerService.ts → certFacts()`).
**Invariants:** the first cert's swap sets the canonical agent pin. The pin is the fingerprint, not
the key type, so it survives a classical → PQC certificate transition.
**When changing this:** the agent compares the same value
(`agent/internal/pinned/tls.go → VerifyPeerCertificate()`).

---

## services/agentDistService.ts

**What it owns:** reading `data/agents/manifest.json` and serving the agent binaries it names
from `data/agents/<version>/`.
**Public API:** `getManifest`, `resolveInstaller`, `listInstallers`, `VERSION_RE`; types
`AgentFile`, `AgentManifest`.
**Cross-service deps:** `src/utils/paths.ts → AGENT_DIST_DIR`.
**Used by:** `src/api/routes/maintenance.ts` (`/server-settings/maintenance/agents`),
`src/api/routes/agentBinary.ts` (PUBLIC `/agents/binary/:file`, the Windows pinned download),
`agentDeployService` (binary selection + bytes), `agentBuildService` (inventory),
`src/services/platformLifecycleService.ts` (agent version facts).
**Invariants:** binaries are served strictly from the manifest allowlist (no path traversal);
a manifest of the wrong shape is treated as absent; only a file with a `sha256` may be deployed.
**When changing this:** `agentBuildService` writes the manifest — change both together.

---

## services/agentDeployService.ts

**What it owns:** the push-deployment lifecycle on `AgentDeployment` (polaris
agentInstallService orchestration): create (bulk, BULK_POOL = 5 at a time), install, retry /
reinstall, upgrade, upgrade-all, uninstall, delete; the per-run single-use invitation code; the
agent server-URL resolution and its override Setting (`agent.serverUrlOverride`); the
enrollment hook; the fleet counts behind the Charon Agent card; the key of the auto-upgrade
Setting (`agent.autoUpgradeOnNewBuild`, read by `agentBuildService`).
**Public API:** `createDeployments`, `listDeployments`, `getDeployment`, `retryDeployment`,
`startUpgrade`, `upgradeAllOutdated`, `startUninstall`, `deleteDeployment`,
`markDeploymentEnrolled`, `inferAgentServerUrl`, `deriveAgentServerUrl`,
`setAgentServerUrlOverride`, `installedSummary`, `__setDeployTransportsForTests`, `BULK_POOL`,
`DEPLOY_CODE_TTL_MINUTES`, `AGENT_SERVER_URL_SETTING_KEY`, `AGENT_AUTO_UPGRADE_SETTING_KEY`,
`UPGRADEABLE_STATUSES`; types `DeployTransports`, `HostFacts`, `InstalledSummary`.
**Cross-service deps:** `credentials/credentialService → getCredential()` (ssh / winrm
credentials, secrets opened server-side only); `agentDistService`; `certPinService →
getAgentCertPins()`; `invitationCodeService → issueCode()`; `agentTokenService →
revokeBearer()`; `agentInstallScripts`; `utils/remoteExec`, `utils/remoteStaging`,
`utils/winrm`, `utils/agentServerUrl`; `webServerService → getHttpsInfo()` (URL fallback).
**Used by:** `src/api/routes/agentDeploy.ts`, `src/api/routes/settings/agents.ts`,
`agentEnrollmentService → enroll()` (`markDeploymentEnrolled`), `agentBuildService → runBuild()`
(the opt-in post-build `upgradeAllOutdated()`, imported lazily).
**Invariants:** rule 12 — fullwrite-gated routes, pinned transports (rule 11), manifest SHA-256
required, re-checked on the server before upload and verified on the host, a root /
SYSTEM-only `agent.conf` carrying the code, one fresh code per install
(`maxUses: 1`, 10 min), uninstall revokes the bearer. Runs are detached and bounded.
`invitationCodeId` is never returned by `listDeployments`. `installedSummary()` is two grouped
counts, never a row scan — the card polls it every 2.5 s while an upgrade runs.
**When changing this:** `tests/integration/agentDeploy.test.ts` (fake transports; needs a
`*_test` DB); a new status → the UI badges and `UPGRADEABLE_STATUSES` / the busy list, and
`installedSummary()`'s `totalActive`; a renamed `installedSummary` / `listDeployments` field →
`public/js/agent-build.js` (`_renderInstalledSummaryHTML`, `_normAgent`) and
`tests/unit/agentCardWiring.test.ts`.

---

## services/agentInstallScripts.ts

**What it owns:** everything a push deployment runs on a host — the Linux / macOS install,
upgrade and uninstall scripts, the Windows PowerShell equivalents, the host probes, binary
selection, `agent.conf`, and the allowlists for every substituted value. Pure.
**Public API:** `selectAgentBinary`, `agentBinaryFilename`, `normalizeArch`, `renderAgentConf`,
`unixInstallScript`, `unixUpgradeScript`, `unixUninstallScript`, `windowsInstallPs`,
`windowsUpgradePs`, `windowsUninstallPs`, `parseUnixProbe`, `UNIX_PROBE_COMMAND`,
`WINDOWS_PROBE_PS`, `assertPins`, `assertBinaryFilename`, `assertSha256`, `AGENT_CONF_PATHS`,
`AGENT_SERVICE_NAME`, `AGENT_PRODUCT_NAME`, `AGENT_OS_PLATFORMS`, `AGENT_ARCHES`; types
`AgentOsPlatform`, `AgentTransport`, `AgentArch`, `ManifestFile`, `AgentConfInput`, `UnixProbe`,
`WindowsBinaryParams`, `WindowsInstallParams`.
**Cross-service deps:** `utils/remoteStaging → STAGED_SCRIPT_PRELUDE`,
`utils/agentServerUrl → assertScriptSafeServerUrl()`, `utils/agentUnit → linuxUnitFile()`.
**Used by:** `agentDeployService`.
**Invariants:** the digest check precedes the install step in every script; the Windows
download accepts only an agent pin and is hash-checked too; the config directory is created
root / SYSTEM-only BEFORE `agent.conf` is written; no unchecked string reaches a script. Paths
and the service name must match what the agent expects (`agent/internal/config/config.go →
DefaultPath()`, `agent/cmd/charon-agent/service_windows.go`).
**When changing this:** `tests/unit/agentInstallScripts.test.ts`; `bash -n` the shell output
and parse the PowerShell output.

---

## services/windowsSshOnboardingService.ts

**What it owns:** the SSH Deployment card (ported from polaris): the onboarding config Setting
(account mode, user name, `charonServerIp`), the managed ed25519 deployment keypair stored as
one Credentials-tab `ssh` credential per platform ("Windows SSH (Charon-managed)" / "Linux SSH
(Charon-managed)"), and rendering the onboarding remediation / detection scripts.
**Public API:** `getOnboardingState`, `saveOnboardingConfig`, `generateKeypair`,
`getOnboardingScript`, `sshPublicKeyFingerprint`, `MANAGED_CREDENTIAL_NAMES`, `_invalidateCache`.
**Cross-service deps:** `settingsStore`, `credentials/credentialService` (create / update — the
key is sealed by rule 3a), `utils/sshKeygen`, `sshOnboardingScript`, `eventService`.
**Used by:** `src/api/routes/settings/agents.ts`, `intunePublishService`.
**Invariants:** the private key is never returned (the state read and the credential list mask
it); regenerating rotates IN PLACE and is a warning Event — every host must re-run the onboarding
script. The generate route chains `credentials` write.
**When changing this:** `tests/unit/windowsSshOnboarding.test.ts`.

---

## services/sshOnboardingScript.ts

**What it owns:** the onboarding scripts (polaris, rebranded): Windows (OpenSSH server, local or
existing account, authorized key, firewall rule scoped to `charonServerIp`) and Linux (account,
authorized key, passwordless sudo for the deploy account), each with a detection script —
the scripts that make a host reachable for a push deploy. Pure.
**Public API:** `buildWindowsOnboardingScript`, `buildWindowsOnboardingDetectionScript`,
`buildLinuxOnboardingScript`, `buildLinuxOnboardingDetectionScript`, `assertValidServerIp`,
`assertValidUsername`, `assertValidLinuxUsername`; type `SshOnboardingAccountMode`.
**Cross-service deps:** `utils/cidr → isValidIpv4()` / `isValidCidr()`.
**Used by:** `windowsSshOnboardingService`.
**Invariants:** every value written into script text is validated as one clean line (no control
or line-separator characters, no zone-indexed IPv6); these scripts GRANT ADMINISTRATIVE SSH —
human review before any change ships.
**When changing this:** `tests/unit/sshOnboardingScript.test.ts`,
`tests/unit/sshOnboardingLinuxInjection.test.ts`.

---

## services/intunePublishService.ts

**What it owns:** publishing the Windows onboarding pair to Intune as a Remediation
(deviceHealthScripts) through an `entraid` integration with `publishToIntune` on — always
UNASSIGNED; a human assigns it in Intune.
**Public API:** `listPublishTargets`, `publishOnboardingScripts`; type `IntunePublishResult`.
**Cross-service deps:** `entraIdService → graphApiRequest()`, `integrationConfig →
decryptConfig()` (the client secret is an envelope), `windowsSshOnboardingService →
getOnboardingScript()`, Prisma `Integration`.
**Used by:** `src/api/routes/settings/agents.ts` (chained `integrations` fullwrite).
**Invariants:** never assigns the policy; idempotent by display name; needs
`DeviceManagementScripts.ReadWrite.All` on the app registration.
**When changing this:** `tests/unit/intunePublish.test.ts`.

---

## services/arcPublishService.ts

**What it owns:** running the SSH onboarding script on Azure Arc machines through Run Command
(ported from polaris) — the Arc twin of `intunePublishService`, shaped differently because a
run command EXECUTES on creation: the review gate is the operator's explicit machine list.
**Public API:** `listPublishTargets`, `listMachines`, `runOnboardingOnMachines`,
`getMachineResult`; `ARC_RUN_COMMAND_NAME` (`charon-ssh-onboarding`),
`MAX_TARGETS_PER_DISPATCH` (200).
**Cross-service deps:** `azureArcService → listRunCommandTargets()` / `dispatchRunCommand()` /
`readRunCommandResult()`, `integrationConfig → decryptConfig()`, `windowsSshOnboardingService →
getOnboardingScript()`, `eventService → logEvent()`; Prisma `Integration` (read), `Endpoint`
(read — the picker's Agent column, one query for the roster).
**Used by:** `src/api/routes/settings/agents.ts` (dispatch: chained `integrations` fullwrite).
**Invariants:** refuses unless the integration is `azurearc` with `allowRunCommand === true`;
takes explicit ARM ids only, at most 200, each machine once; ids are resolved against the LIVE
roster, never trusted from the request; writes ONE warning Event
(`arc.run_command_executed`) per batch with the per-machine roll-up and never the script body;
the Agent column is a hostname match for display — nothing is dispatched or skipped on it
(rule 16).
**When changing this:** `tests/unit/arcPublish.test.ts`, `arcPublishService.test.ts`,
`arcPublishRoutes.test.ts`.

---

## services/agentChannelService.ts

**What it owns:** the agent WebSocket session map for THIS process (ported from polaris, keyed
by Endpoint id): attach (`hello`, 30 s ping / pong, newest attach wins), session-scoped detach,
the `refresh-config` verb, and the cross-process NOTIFY channel `charon_agent_cfg_refresh`
(payload: endpoint ids, `*`, or `revoke:<ids>`).
**Public API:** `attach`, `detach`, `isAttached`, `refreshConfig`, `refreshAllConfigs`,
`disconnect`, `publishConfigRefresh`, `publishDisconnect`, `startConfigRefreshListener`,
`shutdownAllSessions`, `liveSessionCount`, `asFrame`, `CFG_REFRESH_CHANNEL`; types `Session`,
`Frame`, `FrameHandler`.
**Cross-service deps:** `ws` (type only), `pg` (the LISTEN client on `CHARON_DB_DIRECT_URL` ||
`DATABASE_URL`), Prisma `$executeRaw` (`pg_notify`).
**Used by:** `src/api/routes/agentsWs.ts` (attach + frame dispatch + listener),
`certPinService → write()` (refresh all), `agentTokenService → revokeBearer()` (disconnect),
`src/app.ts` (shutdown).
**Invariants:** a replaced socket's late close never tears down its replacement (session-scoped
detach); a non-JSON frame closes only that socket; every verb is best-effort — the agent's
`/agents/config` poll is the guaranteed floor. LISTEN needs a session-pinned connection (never a
transaction pooler).
**When changing this:** `tests/unit/agentChannel.test.ts`; a new server → agent frame must be
handled by the agent (bump `agent/VERSION`).

**Side effects added to existing entries:** `certPinService` — every pin-store write pushes
`refresh-config` to all agents; `agentTokenService → revokeBearer()` — also closes the endpoint's
live WebSocket in every process; `agentEnrollmentService → enroll()` — refuses an
`observedFingerprint` that is not an agent pin (code left spent) and links push deployments.

---

## services/agentStateService.ts

**What it owns:** what an endpoint is told about itself — `GET /agents/state`.
**Public API:** `getEndpointState`, `computeRevision`, `revisionMatches`; types
`EndpointState`, `EndpointStateTag`.
**Cross-service deps:** `policyService → resolvePoliciesForTags()`;
`hostEnforcementService → peerTagsOf()` / `resolvePeerAddresses()` / `getAlwaysAllow()`;
`src/utils/crypto.ts → sha256hex()`. Reads Endpoint, EndpointTag, Tag.
**Used by:** `src/api/routes/agents.ts` (`GET /state`).
**Invariants:** business rule 14 — bearer-scoped, names only, a disabled tag is not in force,
the revision is a content hash served as the ETag.
**When changing this:** a field added to the state must enter `computeRevision()` (or agents
never see it change) and `agent/internal/transport/client.go → StateResponse`; bump
`agent/VERSION`. `tests/unit/agentState.test.ts`.

---

## services/agentHeartbeatService.ts

**What it owns:** one agent heartbeat — online, address, OS / agent version, the device facts
— detecting a change to the hostname / OS / facts (and auditing a rename, rule 16), and handing
the OS-session report to the os-user binding.
**Public API:** `recordHeartbeat`; types `HeartbeatInput`, `HeartbeatResult`.
**Cross-service deps:** `osUserBindingService → applyOsUsers()`;
`tagService → parseDeviceFacts()`; `eventService → logEvent()` (`endpoint.hostname_changed`).
Writes Endpoint.
**Used by:** `src/api/routes/agents.ts` (`POST /heartbeat`), which reconciles on
`bindingChanged` or `factsChanged`.
**Invariants:** one read and one write by primary key plus the binding service's single read per heartbeat; a field the
agent omits is left as it was; `lastSeenIp` is always the request's source address.
**When changing this:** it runs once a minute for every endpoint — nothing here may scan.

**agentChannelService additions:** the `refresh-state` verb — `refreshState`,
`publishStateRefresh(ids)` (NOTIFY payload `state:<ids>`) and
`publishStateRefreshForTags(tagIds)` (one query, chunked NOTIFY). Callers: `tagReconciler`,
`policyService`, `serviceObjectService`, the agent login / logout / heartbeat routes,
`routes/agentLogin.ts`.

---

## services/agentBuildService.ts

**What it owns:** building the Go agent on the server — preconditions (source present, Go
installed and new enough), the serial six-target build, hashing, the atomic manifest swap, the
build queue and its in-memory state, version pruning, and the opt-in post-build auto-upgrade
kickoff.
**Public API:** `startBuild`, `cancelBuild`, `getBuild`, `getCurrentBuildAndQueue`,
`getInventory`, `pruneOldAgentVersions`, `keepLastN`, `goAvailable`, `evaluateGoVersion`,
`parseGoVersion`, `compareVersions`, `getAgentVersion`, `getAgentSourceDir`, `buildOutputName`,
`BUILD_PLATFORMS`, `GO_MINIMUM`, `__resetBuildStateForTests`; types `BuildState`,
`GoAvailability`, `StartBuildResult`, `InventoryResult`, `PruneResult`.
**Cross-service deps:** `agentSigningService → signFile()`; `agentDistService`;
`agentDeployService → upgradeAllOutdated()` + `AGENT_AUTO_UPGRADE_SETTING_KEY` (lazy import,
only after a published build, only when the Setting is exactly `{ enabled: true }`);
`eventService → logEvent()` (`agent.build.*`, `agent.versions.pruned`,
`agent.upgrade_all_auto_kickoff`); spawns `go`.
**Used by:** `src/api/routes/settings/agents.ts` (`/agents/build*`, `/agents/prune`),
`src/jobs/autoBuildAgents.ts`.
**Invariants:** a failed or cancelled build publishes nothing; the manifest digest is computed
from the bytes that will be served (after signing); `GO_MINIMUM` equals the `go` line of
`agent/go.mod` (`check:versions` family `go`); a host without Go degrades to a stated
refusal, never a crash; pruning never removes a version a live deployment reports; the
auto-upgrade is default off, runs after the manifest swap only, never fails the build, and is
bounded by `BULK_POOL`.
**When changing this:** `tests/unit/agentBuildService.test.ts`; build state is per process —
do not assume another node sees it.

---

## services/agentSigningService.ts

**What it owns:** optional code signing of the Windows agent binaries with jsign, its Setting
(`agent.codeSigning`, password sealed), the last-failure alert, and the operator-uploaded
("managed") keystore under `src/utils/paths.ts → SIGNING_DIR`.
**Public API:** `getSigningConfigMasked`, `getSigningConfigRaw`, `updateSigningConfig`,
`mergeSigningConfig`, `maskSigningConfig`, `normalizeTsaUrl`, `signFile`, `testSigningSetup`,
`signingAvailability`, `isSigningConfigured`, `resolveJsignJar`, `jsignJarCandidates`,
`buildJsignArgs`, `scrubSecrets`, `recordSigningFailure`, `clearSigningFailure`,
`getSigningAlert`, `parseKeytoolAliases`, `parseJavaHome`, `isKeytoolMissing`, `aliasAdvisory`,
`installKeystore`, `removeManagedKeystore`, `keystoreCertInfo`, `parseKeytoolCertInfo`,
`looksLikePkcs12`, `MANAGED_KEYSTORE_PATH`,
`AGENT_SIGNING_SETTING_KEY`, `SIGNING_FAILURE_SETTING_KEY`, `SIGNING_PASSWORD_ENV`,
`DEFAULT_TSA_URL`, `JSIGN_JAR_CANDIDATES`, `SigningCancelledError`; types
`AgentSigningConfig`, `MaskedSigningConfig`, `SigningFailure`, `SigningAvailability`,
`SigningProcessSlot`, `KeystoreCertInfo`, `InstallKeystoreResult`.
**Cross-service deps:** `src/utils/settingSecret.ts` (sealed password);
`src/utils/privateFiles.ts → ensurePrivateDir()`; `src/utils/paths.ts → SIGNING_DIR`;
`eventService → logEvent()`; spawns `java` / `keytool`.
**Used by:** `agentBuildService`, `src/api/routes/settings/agents.ts` (`/agents/signing*`).
**Invariants:** off by default and fail-open (an unsigned build still ships, loudly); the
keystore password reaches the child process only through `CHARON_SIGNING_PASSWORD`, never
argv, and is scrubbed from captured output; the jar path is never settable from the UI (fixed
candidates or `CHARON_JSIGN_JAR`); a stored password is refused when the keystore path changes
in the same save (rule 3b's shape). An uploaded keystore is validated on a temp file in the
same directory (opens with the supplied password, holds a private key) BEFORE it replaces the
installed one — a refused upload changes neither the file nor the config; it is stored
owner-only (directory 0700, file 0400) outside every static mount; an upload always carries its
own password (never the stored one); `removeManagedKeystore()` touches only
`MANAGED_KEYSTORE_PATH` and clears the config only when it points there. The Events
(`agent.signing.keystore_uploaded` / `_removed`) are the route's and never carry the password.
**When changing this:** `tests/unit/agentSigningService.test.ts`,
`tests/unit/agentSigningKeystore.test.ts` (fake keytool, temp state dir),
`tests/unit/agentBuildRoutes.test.ts`.

---

## services/sshOffboardingScript.ts

**What it owns:** the Windows and Linux scripts that undo SSH onboarding on a host.
**Public API:** `buildWindowsOffboardingScript`, `buildLinuxOffboardingScript`,
`assertValidRetiredKeys`, `LINUX_ACCOUNT_COMMENT`; type `OffboardingScriptOptions`.
**Cross-service deps:** `sshOnboardingScript` (shared validators and markers).
**Used by:** `windowsSshOnboardingService` (`GET
/server-settings/agents/windows-ssh/script?kind=offboarding`).
**Invariants:** removes only what carries the onboarding marker — never an account, key or
firewall rule the operator made; every substituted value is validated.
**When changing this:** `tests/unit/sshOffboardingScript.test.ts`.
