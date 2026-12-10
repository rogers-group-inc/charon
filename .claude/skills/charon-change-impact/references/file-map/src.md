# File map — src/ and the top-level directories

The file-by-file map (from ARCHITECTURE.md § 2, corrected: `crypto.ts` and `password.ts` live in
`utils/`, not `services/`; `setup/`, `cli/` and `types/` added). Per-file behaviour is in the
per-service entries under `references/services/`.

```
src/
├── index.ts                  # entry: resolve role + setup state; migrate one-shot; wizard or startApp()
├── app.ts                    # Express app; roleConfig() branches; leader election; consumers; agent WS attach; /health, /metrics
├── db.ts                     # Prisma client singleton (@prisma/adapter-pg)
├── jobs.ts                   # pg-boss bootstrap + QUEUES + publish()
├── metrics.ts                # prom-client registry + typed helpers
├── api/
│   ├── router.ts             # aggregate /api/v1; public mounts before requireAuth; per-mount requirePermission
│   ├── middleware/
│   │   ├── auth.ts           # session + API bearer + agent bearer (requireAuth, requireSessionUser, attachApiToken → 403 untrusted host)
│   │   ├── csrf.ts           # synchronizer token; agent paths, exactly /ha/enroll, session-less bearers exempt
│   │   ├── permissions.ts    # dynamic-role matrix: FUNCTION_KEYS, requirePermission, session / API-token role snapshot, escalation guards
│   │   ├── sessionRevalidate.ts # once a minute per session: user row still exists / role still the same
│   │   ├── deviceRegistration.ts # rule 20: registerSessionDevice / resolveSessionDevice — tie a session to its browser cookie (bearers skipped)
│   │   ├── deviceGate.ts     # rule 20(b): requireRegisteredDevice (403 device_not_registered), DEVICE_GATE_ALLOWED, deviceGatePasses (page gate)
│   │   ├── entraProxyHeaders.ts # strip App Proxy identity headers from untrusted sources
│   │   ├── rateLimits.ts     # login, enroll, agent-login, admin-action, TOTP-code, password-change, passkey, SSO, browser-registration limiters + makeRateLimiter
│   │   └── errorHandler.ts   # AppError → JSON
│   └── routes/
│       ├── auth.ts           # login steps (password / totp / password-change), logout, me, own password + TOTP, password policy, session settings, agent mode
│       ├── authSso.ts        # SAML / OIDC / App Proxy flows + SAML / OIDC / LDAP / App Proxy settings (mounted at /auth)
│       ├── authPasskeys.ts   # passkey sign-in, second factor, self-service, passkey policy (mounted at /auth)
│       ├── authDevices.ts    # rule 20: the registration screen (/auth/device*) + My browsers (/auth/devices*) (mounted at /auth)
│       ├── devices.ts        # /devices: Browser Registration settings + approver list (admin session), approve / reject / revoke, enrollment codes (approver list)
│       ├── userTimezone.ts   # /me/timezone: the caller's own display zone (GET / PUT, POST /detected); requireAuth only
│       ├── userTheme.ts      # /me/theme: the caller's own theme (GET / PUT; business rule 21); requireAuth only
│       ├── users.ts          # operator accounts (Users page)
│       ├── roles.ts          # role CRUD + /roles/functions catalogue
│       ├── groupMappings.ts  # IdP group → role mappings (users:fullwrite)
│       ├── agent.ts          # GET /agent/auth-config (public)
│       ├── agents.ts         # agentsEnrollRouter (POST /agents/enroll) + agentsRouter (heartbeat, posture, config [records delivered pins], state, login [+TOTP], login/start, login/poll, logout)
│       ├── agentLogin.ts     # /agent-login: the browser half of `charon-agent login` (session only; request, confirm)
│       ├── agentsWs.ts       # telemetry WebSocket (/agents/ws)
│       ├── endpoints.ts      # endpoints + /invitations + revoke
│       ├── integrations.ts   # CRUD, test, discover, enforcement toggle + state
│       ├── directory.ts      # read-only DirectoryObject listing
│       ├── groups.ts         # custom groups + members
│       ├── tags.ts           # tags + sources + reconcile
│       ├── policies.ts       # segmentation policies (tag → tag over services)
│       ├── serviceObjects.ts # /service-objects: the protocol/port objects policies reference (policies key)
│       ├── serverSettings.ts # ha (summary), identification
│       ├── maintenance.ts    # agent installers only (/server-settings/maintenance/agents)
│       ├── agentDeploy.ts    # /agent-deployments: list (endpoints read); deploy / retry / upgrade / uninstall / delete (endpoints FULLWRITE)
│       ├── agentBinary.ts    # PUBLIC GET /agents/binary/:file — manifest installers only, rate-limited (Windows pinned download)
│       ├── events.ts         # audit log
│       │   ── automations / alerts (business rule 22, ported from polaris) ──
│       ├── notificationRules.ts   # /automations: schema, scope-options, recipient-users, dimension-values, preview, message-example, test-delivery, CRUD (automationManagement)
│       ├── alertGroups.ts         # /automations/groups: alert-group CRUD, joinable, clone, removal-impact (automationManagement)
│       ├── quietTimeSchedules.ts  # /automations/quiet-times: global quiet-time CRUD + summary list / detail / email / resend (automationManagement; rule 22(j))
│       ├── notificationChannels.ts # /delivery-channels: channel CRUD, test, generate-vapid, web-push on/off + self-test (automationManagement)
│       ├── notifications.ts       # /alerts: list, counts, get, acknowledge (alerts:write), clear (alertClear:write)
│       ├── notificationPreference.ts # /me/notification-preference: the caller's email / push / any (alerts:read per route; session account only)
│       ├── pushSubscriptions.ts   # /push-subscriptions: the caller's browser Web Push subscriptions + VAPID key (alerts:read per route)
│       ├── conflicts.ts           # /conflicts: enforcement drift / error + duplicate endpoints, ?mine=1, /count, /scope, /:id/retry (rule 22(h))
│       ├── enforcementNotify.ts   # /enforcement-notify: the mode-change dialog defaults + the install's notification policy (rule 23; enforcement read / fullwrite)
│       ├── maintenanceSchedules.ts # /maintenance-schedules: CRUD, preview, occurrences, server-time, per-endpoint info + release (maintenanceManagement; rule 22(k))
│       ├── contacts.ts            # /contacts: the address book — list, /search, /preview, /filter-schema, /endpoint-search, CRUD; contacts key, owner-only writes below fullwrite (rule 22(l))
│       └── settings/         # Server Settings tabs ported from polaris; each route declares its own requirePermission
│           ├── identification.ts # tags (asset), dns, oui; deviceIconsRouter (/device-icons), assetTypesRouter (/asset-types)
│           ├── webServer.ts      # trusted CAs, https, proxy (+apply), cert preflight/rotate, agent cert-pins, ipv6, login-access
│           ├── maintenance.ts    # database/backups/restore/schedule, capacity-advisor, pg-tuning, platform-lifecycle, updates, restart, retention, agent-event-log
│           ├── customization.ts  # branding (+logo), reboot, default-theme (business rule 21)
│           ├── credentials.ts    # credentialsRouter (/credentials: winrm / ssh / restapi); manufacturer-aliases
│           ├── apiTokens.ts      # api-docs; apiTokensRouter (/api-tokens)
│           ├── ha.ts             # haRouter (/ha); haEnrollRouter (/ha/enroll, PUBLIC)
│           ├── agentUserBinding.ts # /server-settings/agents/user-binding: login vs os-user binding (authentication key)
│           └── agents.ts         # /server-settings/agents/*: SSH Deployment (windows-ssh), Intune publish, pinned SSH keys / TLS certs, server URL, installed, upgrade-all, auto-upgrade-setting, build, signing (+ keystore upload)
├── services/                 # see references/services/*.md — one entry per file
│   ├── crypto/identity:      apiTokenService, agentTokenService, authService, verificationService, eventService
│   ├── operators/auth:       userService, roleService, groupMappingService, sessionRevocationService, passwordPolicyService,
│   │                         sessionSettingsService, totpService, totpStepService, settingsStore (shared Setting-row cache),
│   │                         userTimezoneService (per-account display timezone),
│   │                         userThemeService (per-account theme + the install default; business rule 21)
│   ├── browser registration: userDeviceService, deviceGateService, deviceGateSettingsService, deviceApproverService,
│   │                         deviceRegistrationNotifyService, deviceRegistrationMailer (the email seam → operationNotifyService)
│   ├── operator SSO:         samlAuthService, oidcAuthService, ldapAuthService, entraProxyAuthService, passkeyService,
│   │                         ssoProvisioning (find-or-provision), ssoProbe (SSRF-guarded IdP reachability)
│   ├── integrations:         httpClient, integrationConfig, integrationService, integrationHealthService,
│   │                         fortimanagerService, fmgWorker, fmgActivityService, fortigateService,
│   │                         activeDirectoryService, ldapClient, entraIdService, directoryTypes,
│   │                         azureArcService (Azure Arc machines over Azure Resource Manager; copied from polaris),
│   │                         discoveryRunState (DiscoveryRun live state)
│   ├── discovery/            directoryDiscovery (trigger / runDiscovery / mirror write / guarded sweep)
│   ├── outbound trust:       sshHostKeyService (SshHostKey TOFU), tlsCertPinService (TlsCertPin TOFU)
│   ├── tags/enforcement:     customGroupService, tagService, tagReconciler, policyService, serviceObjectService, fortinetEnforcementService,
│   │                         hostEnforcementService (host firewall: the enforce switch, peer sets, always-allow, agent reports)
│   ├── agent/posture:        invitationCodeService, agentEnrollmentService, postureService, certPinService,
│   │                         agentHeartbeatService, agentStateService (GET /agents/state), agentLoginService (browser sign-in),
│   │                         osUserBindingService (Setting agent.userBinding)
│   ├── agent deploy:         agentDeployService (push install / upgrade / uninstall lifecycle), agentInstallScripts,
│   │                         agentBuildService (in-app Go build + manifest), agentSigningService (optional Windows signing + the uploaded keystore),
│   │                         sshOffboardingScript
│   │                         (the scripts + preseed, pure), windowsSshOnboardingService + sshOnboardingScript
│   │                         (SSH Deployment card: deployment keypair, onboarding scripts), intunePublishService
│   │                         (publish the onboarding pair to Intune, unassigned), arcPublishService
│   │                         (run the onboarding script on chosen Azure Arc machines via Run Command),
│   │                         agentChannelService (agent WS sessions, refresh-config / refresh-state / revoke over NOTIFY)
│   ├── infra:                leaderElection, certInfo, nginxRenderer, nginxApplyService, hostActionService, backupService, capacityService,
│   │                         updateService, agentDistService
│   ├── settings (web):       webServerService, proxyConfigService, trustedCaService, webAccessSettingsService
│   ├── settings (system):    brandingService, rebootSettingsService, apiDocsAccessService
│   ├── settings (ident):     assetTagService, assetTypeService, deviceIconService, dnsService, ouiService
│   ├── settings (maint):     backupScheduleService, capacityAdvisorService, pgTuningService, dbSizeService,
│   │                         platformLifecycleService, sampleRetentionService, agentEventLogService
│   ├── settings (ha):        haService, haEnrollmentService
│   ├── automations (rule 22, ported from polaris — see services/automations-alerts.md):
│   │                         notificationTypes (+ notificationTypes/: scopeConditions, triggers, actions, ruleSchema,
│   │                         specificity, actionWalk, alertGroups, dimensions, builderVocabulary, metricMeta — the rule
│   │                         vocabulary, pure), notificationEngine (+ notifications/: ruleModel, assetDetail, scope, readings,
│   │                         evaluation, severityBands, alertLifecycle, alertActions, eventTail, preview, templating),
│   │                         notificationService, notificationRuleService, alertGroupService, notificationDimensionService,
│   │                         notificationCadenceService, notificationEscalationService, alertRenameService,
│   │                         maintenanceScheduleService (endpoint maintenance schedules, windows, holds — rule 22(k))
│   │                         quietTimeHoldService, quietTimeScheduleService, quietTimeSummaryService (quiet time, rule 22(j))
│   ├── delivery (rule 22):   notificationChannelService, notificationDeliveryService (+ notificationChannels/: emailChannel,
│   │                         webhookChannel, pushbulletChannel, webPushChannel, apiCallChannel), notificationRecipientService,
│   │                         notificationPreferenceService, pushSubscriptionService, alertPushRecipientsService,
│   │                         alertBrandService, automationActionService, automationTestService, actionReferenceService
│   ├── conflictService       # Alerts-panel conflicts (enforcement drift / error, duplicate endpoints), User.conflictScope (rule 22(h))
│   ├── operation notify (rule 23): operationNotifyService (NotifySpec, deliverOperationEmail, the operationNotifyPolicy Setting),
│   │                         enforcementModeNotifyService (a mode change + its email: policy before the write, email after)
│   ├── contactService        # the address book: Contact CRUD, typeahead (users ∪ contacts), endpoint-filter preview, fire-time responsible contacts (rule 22(l))
│   └── credentials/          credentialService, credentialProbeService, manufacturerAliasService,
│                             manufacturerNormalize, probeTarget (see services/server-settings.md)
├── jobs/
│   ├── autoBuildAgents.ts    # leader-only one-shot: build the agent when agent/VERSION ≠ the manifest
│   ├── integrationHealthCheck.ts  # leader schedules every 10 min; worker consumes
│   ├── directoryDiscoveryJob.ts   # leader: 15-min due-check scheduler + 60-s stale-run reaper; worker: charon.directory-sync consumer
│   ├── tagReconcileJob.ts         # enqueueReconcile(); worker consumer
│   ├── enforcementSyncJob.ts      # enforcer consumer for tag-change deltas
│   ├── retentionPrune.ts          # leader-scheduled (6 h) audit-log + VerificationSession pruning to Setting sampleRetention
│   ├── expireIdleBrowsers.ts      # leader-scheduled hourly (first run +5 min): registered browsers idle past the lifetime → revoked "expired" (rule 20(d))
│   ├── ouiRefresh.ts              # leader-scheduled weekly IEEE OUI database refresh (fetches on first run if missing/stale)
│   ├── scheduledBackup.ts         # leader-scheduled automatic backups (5-min tick, default off), prune + off-host copy
│   ├── _defineJob.ts              # defineJob(): first-run delay + interval + overlap skip; inert until start() (rule 22(i))
│   ├── evaluateNotificationRules.ts # leader 60-s tick: clearSuppressedAlerts → evaluateAllNotificationRules → clearExpiredTestAlerts
│   ├── deliverNotifications.ts    # leader 15-s tick: drain pending NotificationDelivery rows (≤ 3 attempts)
│   ├── escalateNotifications.ts   # leader 60-s tick: escalation tiers + repeats of unhandled alerts
│   ├── maintenanceScheduler.ts    # leader 30-s tick: reconcileMaintenance — open / close endpoint maintenance windows, expire holds (rule 22(k))
│   ├── sendQuietTimeSummaries.ts  # leader 60-s tick: create due quiet-time summaries, email pending ones, release held follow-ups (rule 22(j))
│   ├── seedBaselineAutomations.ts # leader, once per install (Setting marker seedBaselineAutomationsSeededAt): the baseline automations — endpoint conditions + system-event rules, ported from polaris
│   └── endpointSilenceJob.ts      # leader 60-s tick: online endpoints silent for 2 heartbeat intervals → offline (fleet-dark guard)
├── utils/
│   ├── role.ts               # CHARON_ROLE → roleConfig() flags
│   ├── logger.ts             # Pino logger
│   ├── errors.ts             # AppError (httpStatus)
│   ├── crypto.ts             # AES-256-GCM envelopes, SHA-384/512, tokens, constant-time compare, mask sentinel
│   ├── password.ts           # argon2id hash/verify + passwordInputSchema (shape only)
│   ├── passwordPolicy.ts     # password complexity rules, pure (evaluate, describe, parse, clamp)
│   ├── loginLockout.ts       # per-username failure counter / 15-min lockout (process-local)
│   ├── pendingAuth.ts        # half-finished login (second factor / forced change) held in the session
│   ├── settingSecret.ts      # sealed + masked secret inside a Setting row; never follows a changed destination
│   ├── loginRedirect.ts      # post-login landing: charon_next cookie + SAML RelayState
│   ├── safeRedirect.ts       # reduce an untrusted ?next= to a same-origin path
│   ├── samlReplayCache.ts    # each SAML assertion accepted once (process-local)
│   ├── webauthnChallenge.ts  # in-flight passkey ceremonies (single-use, 5 min, process-local)
│   ├── webauthnRp.ts         # WebAuthn relying party from the request (secure context, hostname, override)
│   ├── version.ts            # major.minor + git commit count (CHARON_BUILD_COMMIT_COUNT)
│   ├── paths.ts              # STATE_DIR, ENV_FILE, SETUP_COMPLETE_MARKER, BACKUP_DIR, UPLOADS_DIR, AGENT_DIST_DIR, SIGNING_DIR (uploaded signing keystore; never web-served)
│   ├── metricsServer.ts      # metrics-only listener for enforcer/worker
│   ├── envFile.ts            # set/replace one key in the runtime .env (token generate, advisor stage)
│   ├── deploymentContext.ts  # runtimeIsContainer(), hasSystemd(), DB connection mode — cached heuristics
│   ├── pgClientTools.ts      # pick pg_dump/psql by server MAJOR, never by bare name
│   ├── pgEnv.ts              # DATABASE_URL → libpq PG* env (password never on argv)
│   ├── privateFiles.ts       # owner-only modes for backups / restore temp files
│   ├── backupPassword.ts     # strength floor for backup passphrases
│   ├── imageRegistry.ts      # read a published image's build facts from its OCI registry (Docker update check)
│   ├── ipAllowlist.ts        # IP / CIDR validation + matching (API token trusted hosts, API-docs scope)
│   ├── ipScope.ts            # source-IP scope matching (Local Login Access)
│   ├── addressMatcher.ts     # entrySpan / buildAddressMatcher: CIDR / address / IPv4-range list → fast matcher (Auto-Registration)
│   ├── deviceCookie.ts       # the browser cookie: __Host-charon_device over HTTPS, charon_device otherwise (rule 20(b))
│   ├── deviceGateConfig.ts   # Browser Registration settings shape, defaults, limits, CHARON_DEVICE_* env parsing (throws on a typo)
│   ├── deviceLabel.ts        # "Firefox on Windows" from a User-Agent (display only)
│   ├── deviceRegistrationEmail.ts # the rule 20 email builders (subject / html / text), pure
│   ├── enforcementModeEmail.ts # the rule 23 enforcement-mode change email (subject / html / text), pure
│   ├── haAdvisories.ts       # HA guidance arithmetic (RTT bands, WAL rate, RPO/RTO, install shape)
│   ├── assetTypeMatch.ts     # device-type inference rules (pure; AssetTypeDef.matchRules)
│   ├── deviceFilterCondition.ts # asset-tag auto-assign filter vocabulary + zod schema + guards
│   │   ── ported from polaris: outbound trust + integration plumbing ──
│   ├── tlsDispatcher.ts      # tlsFetch(): per-request undici dispatcher; verify off ⇒ TlsCertPin TOFU dispatcher
│   ├── pinnedTlsAgent.ts     # node:https Agent that checks the leaf against TlsCertPin after handshake, before the request
│   ├── remoteExec.ts         # withSshClient / sshExec / sftpPut / buildHostVerifier (SshHostKey TOFU, fails closed)
│   ├── remoteStaging.ts      # per-run mktemp -d staging dir on a remote host
│   ├── winrm.ts              # WinRS client (pinned TLS when unverified)
│   ├── sshKeygen.ts          # ed25519 keypair generation with retry
│   ├── netGuard.ts           # SSRF guard for operator-supplied outbound hosts (moved from services/credentials/)
│   ├── guardedFetch.ts       # fetch whose DNS lookup goes through netGuard
│   ├── secretMask.ts         # the mask sentinel + isMaskedSecret (moved from services/credentials/)
│   ├── secretDestination.ts  # a stored secret follows its destination (restoreStoredSecrets)
│   ├── configSecretFields.ts # which config keys are secrets, anywhere in a JSON tree
│   ├── integrationFilter.ts  # include/exclude wildcard filtering for discovery
│   ├── wildcard.ts           # compileWildcard / compilePattern (regex mode on RE2)
│   ├── safeRegex.ts          # operator regexes on re2js (moved from services/credentials/)
│   ├── fortiosRequestGate.ts # per-FortiGate request pacing + 401 pause (FortiOS API-key lockout)
│   ├── fortiosEnvelope.ts    # FortiOS response envelope parsing (system status, HA peers)
│   ├── entraClientCredentials.ts # the client-credentials token request shape (Graph, Azure Resource Manager)
│   ├── concurrency.ts        # mapWithConcurrency / mapSettledWithConcurrency: bounded parallel map (polaris)
│   ├── num.ts                # toNonNegativeInt / toFiniteOrNull / parseFiniteOrNull (polaris)
│   ├── sleep.ts              # sleep(ms, signal?) — abort resolves early, never rejects (polaris)
│   ├── graphThrottle.ts      # throttleDelayMs(): Retry-After / quota-reset → backoff ms (polaris azureArcService)
│   ├── mac.ts                # MAC normalization (polaris)
│   ├── maintenanceRecurrence.ts # recurrence math (polaris, verbatim): isInWindow, summaries — maintenance schedules + quiet-time windows
│   ├── agentServerUrl.ts     # the script-safe agent server URL allowlist (polaris)
│   ├── agentUnit.ts          # the Linux agent systemd unit as pure text (root + CAP_NET_ADMIN, Restart=always)
│   ├── agentSilence.ts       # silence window + cutoff with the listening-since / fleet-dark guards (polaris)
│   ├── cidr.ts               # urlHost / bareHost / isIpv6Address (moved from services/credentials/); ipInCidr / parseIpv4Range / ipInIpv4Range (rule 22 scope)
│   │   ── ported from polaris: the notification engine (rule 22) ──
│   ├── notificationTemplate.ts # alert template tokens + context ({asset.*} = the endpoint), message rendering
│   ├── alertEmailTemplate.ts # the alert email HTML / text (letterhead, facts, footer)
│   ├── quietTime.ts          # quiet-time policy schemas + pure window / hold math (rule 22(j), polaris verbatim)
│   ├── quietSummaryEmailTemplate.ts # the quiet-time summary email HTML / text (rule 22(j))
│   ├── alertSeverity.ts      # severity ordering + labels for alerts
│   ├── alertSubject.ts       # alert email / push subject line
│   ├── severityStyle.ts      # severity → colour tokens (email, webhook cards)
│   ├── triggerSummary.ts     # one-line operator wording of a trigger (Charon vocabulary)
│   ├── actionHeaderMask.ts   # api_call headers: seal at rest (crypto.ts), mask in responses, restore on same URL (rule 22(g))
│   ├── assetOpenLink.ts      # the "open endpoint" deep link (/endpoints.html#endpoint=<id>) when a public URL is known
│   ├── publicUrl.ts          # publicBaseUrl(): CHARON_PUBLIC_URL or null (links omitted, never broken)
│   ├── sampleAlertDevice.ts  # the sample endpoint a wizard test delivery / message example renders
│   ├── imageSize.ts          # PNG / JPEG dimensions for the email letterhead logo
│   ├── fetchOr502.ts         # outbound fetch whose network failure becomes AppError 502
│   ├── queryParams.ts        # query-string list / boolean parsing for list routes
│   ├── tagNormalize.ts       # tag-name normalization for scope + recipient matching
│   ├── ttlCache.ts           # small TTL memo (recipient index, rule caches)
│   ├── jsonEqual.ts          # structural JSON equality (alert-group change detection)
│   ├── chunk.ts / object.ts / regex.ts / timeout.ts # array chunking, own-key helpers, regex escaping, withTimeout
│   ├── trimTrailing.ts       # regex-free trailing trim (moved from services/credentials/)
│   ├── text.ts               # truncate()
│   └── sleep.ts              # promise sleep
├── setup/
│   ├── detectSetup.ts        # getSetupState(), markSetupComplete()
│   ├── setupServer.ts        # first-run wizard server
│   └── setupRoutes.ts        # wizard API (unauthenticated, first-run only)
├── cli/
│   ├── seed.ts               # seedDatabase(): built-in roles (incl. protected no-access Restricted, rule 19) + optional first admin (dev + container)
│   └── deviceEnrollCode.ts   # npm run device:enroll-code -- <username>: host break-glass enrollment code (rule 20(b))
├── types/
│   └── express-session.d.ts  # session field typings
└── generated/                # Prisma client (gitignored, regenerated by postinstall)

prisma/      schema.prisma, migrations/, seed.ts (dev entry → src/cli/seed.ts)
public/      vanilla JS + HTML, no build step (see charon-ui-canon)
agent/       Go endpoint agent — service + CLI, forked from the Polaris agent: cmd/charon-agent/, internal/{config,pinned,transport,state,ipc,firewall,posture,osuser,collectors} (see charon-agent)
deploy/      install-rhel.sh, setup-ha.sh, HA.md, systemd/, nginx/, scripts/ (see the `deploy` skill)
scripts/     check-docs.mjs, check-versions.mjs, next-rule-number.mjs, copy-build-assets.mjs
tests/       setup.ts (dotenv), unit/, integration/ (DB-backed; _helpers.ts skips unless DATABASE_URL names a *_test DB), helpers/ (tlsFixtures.ts: throwaway self-signed TLS certs minted in memory — no key is ever committed)
```
