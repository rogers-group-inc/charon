# Touches — automations, alerts, delivery, conflicts

Per-service touches for the notification engine ported from Polaris (business rule 22) and
the Events page conflicts. Code references are `path/file.ts → symbolName()` — grep the
symbol. Helper folders, documented under their owning service: `services/notificationTypes/`
(the rule vocabulary, pure — under notificationTypes.ts), `services/notifications/` (the engine
modules — under notificationEngine.ts), `services/notificationChannels/` (the transports —
under notificationDeliveryService.ts).

Shared invariants for this whole group: an `assetId` is an `Endpoint.id`; Polaris rule numbers
in comments read "polaris rule N"; the three jobs are leader-only (rule 22i); every
create / update / delete writes an Event.

## services/notificationTypes.ts

**What it owns:** the barrel over `services/notificationTypes/` — the automation vocabulary:
scope conditions (`scopeConditions.ts`: `evaluateScopeCondition`, `scopeSchema`,
`ALERT_EMAIL_SENT_ACTION`, `eventFeedsAutomations`), triggers (`triggers.ts`: the trigger
union, `CHANGE_TYPE_ACTIONS`, holds `advanceRun` / `triggerHoldPolls`, severity ladders
`bandDescent`), actions (`actions.ts`: channel types and their metadata, `actionSchema`),
rule input (`ruleSchema.ts`: `ruleInputSchema`, `normalizeRuleToV2`), specificity
(`specificity.ts`: `scopeRank`, `buildShadowIndex`), action walking (`actionWalk.ts`), alert
groups (`alertGroups.ts`: `groupKeyOf`, `failingPercentMet`, `hasNewFault`), dimensions,
builder vocabulary and metric metadata (`metricMeta.ts`: `METRIC_META`, `FIELD_META`).
**Public API:** re-exports only (see the barrel's `export { … } from` lists).
**Cross-service deps:** `src/utils/cidr.ts` (subnet scope), `src/utils/tagNormalize.ts`. No
database access — pure.
**Used by:** every service in this group, the routes `notificationRules.ts` / `alertGroups.ts`
(Zod schemas), `src/utils/triggerSummary.ts`, the wizard's `/automations/schema` catalog.
**Invariants:** the single source of the trigger / scope / action vocabulary — the wizard reads
it through `buildSchemaCatalog()`, never a copy. A metric or field added here must have a
reading in `notifications/readings.ts`.
**When changing this:** a new trigger metric / state field → `METRIC_META` / `FIELD_META`, a
resolver in `readings.ts`, `triggerSummary.ts`, the wizard sentences, and a test. A new change
type → `CHANGE_TYPE_ACTIONS` and the service that logs that Event.

---

## services/notificationEngine.ts

**What it owns:** one evaluation pass over every enabled automation —
`evaluateAllNotificationRules()` — composed from `services/notifications/`: `ruleModel.ts` (rule
shape, caches), `assetDetail.ts`, `scope.ts` (`loadScopeAssetIds`,
`isSuppressedForNotifications` — rule 22a), `readings.ts` (current-state readings, one batched
`EnforcementState` aggregate per tick — rule 22c), `evaluation.ts` (holds, bands, state rows),
`severityBands.ts`, `alertLifecycle.ts` (fire / reset / recover, grouped alerts,
`retireDisabledGroupAlerts` — rule 22e), `alertActions.ts`, `eventTail.ts` (event / change
triggers off the `Event` table, cursor Setting `notificationEngine.lastEventCursor` — rule
22d), `preview.ts` (the wizard preview), `templating.ts`.
**Public API:** `evaluateAllNotificationRules`; re-exports `previewRule`,
`previewAlertMessage`, `loadScopeAssetIds`, `isSuppressedForNotifications`,
`buildComposedEmail`, `buildShadowIndex`, `isAssetShadowed`.
**Cross-service deps:** reads `Endpoint`, `EndpointTag`, `EnforcementState`, `Event`,
`NotificationRule`, `AlertGroup`; writes `NotificationRuleState`, `Notification`,
`NotificationDelivery` (through `automationActionService`), Events via `eventService`;
`notificationRuleService`, `notificationRecipientService`, `notificationCadenceService`.
**Used by:** `src/jobs/evaluateNotificationRules.ts`, `src/api/routes/notificationRules.ts`
(preview, message example).
**Invariants:** runs only on the leader, one tick at a time (rule 22i). Carve-out by
specificity (22b). Scale: per tick, one scoped endpoint load with a tight select
(`ENDPOINT_SCOPE_SELECT`), one `EnforcementState` groupBy, batched state upserts — never a
per-endpoint query.
**When changing this:** keep it diffable against Polaris's `notificationEngine` /
`notifications/`; port a Polaris fix rather than re-deriving it. Run
`tests/integration/notificationEngine.test.ts` and `alertGroupEngine.test.ts` (charon_test).

---

## services/notificationRuleService.ts

**What it owns:** automation CRUD, scope matching and the wizard catalogs.
**Public API:** `listRules`, `getRule`, `createRule`, `updateRule`, `deleteRule`,
`triggerIdentityOf`, `findRulesMatchingAsset`, `endpointScopeAsset`, `ENDPOINT_SCOPE_SELECT`,
`scopeMatchesAsset`, `getMetricSeverityTiers`, `getMetricSeverityTierResolver`,
`listScopeOptions`, `listRecipientCatalog`, `isChangeActionSubscribed`, `assertResetLinks`,
`applyResetSnapshots`, `assertActionRefs`.
**Cross-service deps:** `tagService` (tag names), `eventService`, `src/utils/actionHeaderMask.ts`
(seal on write, mask on read — rule 22g), `src/utils/netGuard.ts` (api_call URL SSRF check),
`src/utils/ttlCache.ts`.
**Used by:** `src/api/routes/notificationRules.ts`, `alertGroupService`,
`notificationDimensionService`, `notificationService`, the `notifications/` engine modules.
**Invariants:** api_call headers are sealed before every write and masked in every response;
an api_call URL is SSRF-checked at save (and again at send). A save validates every channel /
action reference (`assertActionRefs`). Writes `notification_rule.*` Events.
**When changing this:** a new scope dimension → `notificationTypes/scopeConditions.ts`,
`specificity.ts` (`SCOPE_RANK`), `ENDPOINT_SCOPE_SELECT`, `listScopeOptions`, the wizard's
`public/js/scope-vocabulary.js`.

---

## services/alertGroupService.ts

**What it owns:** AlertGroup CRUD, clone and removal impact.
**Public API:** `listGroups`, `getGroup`, `listJoinableRules`, `createGroup`, `updateGroup`,
`cloneGroup`, `deleteGroup`, `groupRemovalImpact`; type `AlertGroupInput`.
**Cross-service deps:** `notificationRuleService`, `eventService`,
`src/utils/actionHeaderMask.ts`, `src/utils/jsonEqual.ts`; writes `AlertGroup`,
`NotificationRule.alertGroupId`, reads `Notification` / `NotificationRuleState`.
**Used by:** `src/api/routes/alertGroups.ts`.
**Invariants:** rule 22e — disabling a group makes it govern nothing (the engine retires its
folded alerts on the next tick); only triggers that can join a group
(`triggerCanJoinGroup`) are offered. Headers sealed / masked (22g).
**When changing this:** a new group field → schema, migration, `notificationTypes/alertGroups.ts`,
`public/js/alert-groups.js`, `public/js/automations-portability.js`.

---

## services/notificationService.ts

**What it owns:** the alert list and lifecycle the operator drives — list, view, acknowledge,
clear — plus the per-tick sweeps.
**Public API:** `listNotifications`, `getNotificationForViewer`, `withAckPolicy`,
`ackNoteProblem`, `acknowledgeNotifications` (`AckSource` ui | ack_page | web_push_action),
`clearNotifications`, `clearSuppressedAlerts`, `clearExpiredTestAlerts`, `TEST_ALERT_TTL_MS`,
`activeAlertSummaryByAsset`, `getAssetNotifications`, `summarizeMatchingRule`,
`clearedSubjectParts`, `liveAlertCounts`, `alertScopeFlags`, `assertAlertsInScope`
(`AlertWriteCaller`).
**Cross-service deps:** `notificationRuleService`, `automationActionService` (reset actions on
clear), `eventService`, `conflictService` (`ownedEndpointWhere`, rule 22(m)); `src/utils/alertSeverity.ts`, `src/utils/triggerSummary.ts`.
**Used by:** `src/api/routes/notifications.ts`, `src/jobs/evaluateNotificationRules.ts`.
**Invariants:** acknowledging needs `alerts:write`, clearing `alertClear:write`; below `alerts`
fullwrite both reach only alerts whose endpoint (lead or grouped member) the caller enrolled,
every id judged before any write (rule 22(m)) — two reads per batch, fleet-size independent. A required ack note is enforced server-side
(`ackNoteProblem`). `liveAlertCounts` is one groupBy — fleet-size independent (rule 22h).
`clearSuppressedAlerts` implements rule 22a.
**When changing this:** a new ack source → `AckSource`, the route's Zod enum,
`public/js/alert-ack.js` / `public/sw.js`.

---

## services/notificationRecipientService.ts

**What it owns:** who a notify action reaches and the composed email.
**Public API:** `expandDeliveries`, `buildComposedEmail`, `defaultBodyContext`,
`fillComposedAckUrl`, `resolveUsersByRoles`, `resolveAllUsers`, `resolveRecipientUsersByIds`,
`listRecipientUsers`, `dedupeEmailRecipients`, `preferenceWithholds`, `bumpRecipientIndex`.
**Cross-service deps:** `notificationPreferenceService`, `src/api/middleware/permissions.ts`
(who may receive), `src/utils/notificationTemplate.ts`, `src/utils/alertEmailTemplate.ts`,
`src/utils/ttlCache.ts`; reads `User`, `PushSubscription`, `NotificationChannel`; writes
`NotificationDelivery`.
**Used by:** `automationActionService`, `notificationEngine`, `notificationPreferenceService`,
`notifications/preview.ts`, `src/api/routes/notificationRules.ts`.
**Invariants:** recipients are users, roles, free addresses or the all-users broadcast (no
contacts / regions in Charon). A preference only removes, never adds, and never silences
(rule 22f).
**When changing this:** recipient kinds → `notificationTypes/actions.ts`,
`public/js/recipient-picker.js`, `public/js/automations-wizard-recipients.js`.

---

## services/notificationPreferenceService.ts

**What it owns:** `User.notificationPreference`.
**Public API:** `NOTIFICATION_PREFERENCES`, `DEFAULT_NOTIFICATION_PREFERENCE`,
`NOTIFICATION_PREFERENCE_LABELS`, `normalizeNotificationPreference`,
`preferenceAllowsTransport`, `getNotificationPreference`, `setNotificationPreference`.
**Cross-service deps:** `notificationRecipientService` (index bump), `eventService`.
**Used by:** `src/api/routes/notificationPreference.ts`, `notificationRecipientService`.
**Invariants:** set only by the account itself — the route reads `req.session.userId`, never a body id; gated at `alerts:read` (rule 22f). Writes `user.notification_preference.changed`.
**When changing this:** a new preference value → the account menu in `public/js/app.js`.

---

## services/automationActionService.ts

**What it owns:** turning an alert's actions into delivery rows.
**Public API:** `executeActions`; type `ActionExecContext`.
**Cross-service deps:** `notificationRecipientService`, `eventService`,
`src/utils/notificationTemplate.ts`, `src/utils/alertEmailTemplate.ts`,
`src/utils/actionHeaderMask.ts`; reads `NotificationChannel`, writes `NotificationDelivery`.
**Used by:** `notifications/alertActions.ts`, `notificationEscalationService`,
`notificationService`, `automationTestService`.
**Invariants:** notify → one row per (channel, recipient); api_call → one row, no channel,
headers sealed in `meta` (rule 22g); event → nothing here (the engine logs it). Script /
reboot actions do not exist in Charon. Nothing is sent inline — the drain sends.
**When changing this:** a new action type → `notificationTypes/actions.ts`, the drain, the
wizard's action step.

---

## services/notificationDeliveryService.ts

**What it owns:** the delivery drain and every transport, via `services/notificationChannels/`:
`emailChannel.ts` (SMTP / OAuth M365 with nodemailer), `webhookChannel.ts` (Slack / Teams
cards), `pushbulletChannel.ts`, `webPushChannel.ts` (web-push, VAPID), `apiCallChannel.ts`.
**Public API:** `drainPendingDeliveries`, `sendEmailThroughChannel`, `applyBrandLetterhead`,
`readPushFallback`, `pushStillInPlay`, `alreadyEmailedOnChannel`, `emailSentEventsFor`.
**Cross-service deps:** `notificationChannelService` (opens sealed config),
`alertBrandService`, `alertPushRecipientsService`, `eventService`,
`src/utils/actionHeaderMask.ts`, `src/utils/chunk.ts`; reads / writes `NotificationDelivery`,
prunes `PushSubscription` on 404 / 410.
**Used by:** `src/jobs/deliverNotifications.ts`, `automationTestService`.
**Invariants:** a bounded batch (200) per pass; a row retries until `attempts` = 3; secrets are
opened only at send. Every sent email writes `notification.email_sent`, which never feeds
an automation (rule 22d). Every outbound host is SSRF-checked (`netGuard`) at send.
**When changing this:** a new transport → a `notificationChannels/` module, `CHANNEL_TYPES`
in `notificationTypes/actions.ts`, `notificationChannelService` (secret fields), the channel
modal in `public/js/settings-ui.js`.

---

## services/notificationChannelService.ts

**What it owns:** NotificationChannel CRUD, channel tests and the Web Push keypair.
**Public API:** `listChannels`, `getChannel`, `getChannelRaw`, `openChannelConfig`,
`createChannel`, `updateChannel`, `deleteChannel`, `sendChannelTest`, `generateWebPushKeys`,
`getWebPushChannel`, `getWebPushState`, `setWebPushEnabled`, `sendWebPushTest`.
**Cross-service deps:** `actionReferenceService` (refuse deleting a referenced channel),
`eventService`, the `notificationChannels/` transports, `src/utils/crypto.ts`,
`src/utils/secretMask.ts`, `src/utils/secretDestination.ts`, `src/utils/publicUrl.ts`.
**Used by:** `src/api/routes/notificationChannels.ts`, `src/api/routes/pushSubscriptions.ts`,
`notificationDeliveryService`.
**Invariants:** rule 22g — secret fields sealed, masked, restored on echo only for an unchanged
destination (rule 11a). web_push is a singleton. A channel an automation or group still
references is not deleted.
**When changing this:** a new secret field → the type's field list here and its test.

---

## services/pushSubscriptionService.ts

**What it owns:** the caller's PushSubscription rows.
**Public API:** `savePushSubscription`, `deletePushSubscription`.
**Cross-service deps:** none beyond `PushSubscription`.
**Used by:** `src/api/routes/pushSubscriptions.ts`.
**Invariants:** a subscription belongs to the session's user; an endpoint re-registered by
another user moves to that user.
**When changing this:** `public/js/push.js` and `public/sw.js`.

---

## services/alertPushRecipientsService.ts

**What it owns:** the "who else received this" footer of a push / email alert.
**Public API:** `buildRecipientBlocks`, `renderPushRecipients`, `renderEmailRecipients`,
`pushRecipientTokensIn`, `substitutePushRecipientTokens`, `emailRecipientTokensIn`,
`substituteEmailRecipientTokens`, `recipientName`, `toAddressesOf`, `ccAddressesOf`,
`MAX_NAMED_RECIPIENTS`.
**Cross-service deps:** reads `NotificationDelivery`, `PushSubscription`, `User`;
`src/utils/notificationTemplate.ts`.
**Used by:** `notificationDeliveryService`.
**Invariants:** Bcc recipients are never named.
**When changing this:** the template token list in `src/utils/notificationTemplate.ts`.

---

## services/alertBrandService.ts

**What it owns:** the alert email letterhead (brand logo inline as a CID image, brand tokens).
**Public API:** `buildAlertBrandBlock`, `renderBrandBlock`, `brandTokensIn`,
`substituteBrandTokens`, `fitLogo`, `BRAND_LOGO_CID`, `MAX_LOGO_WIDTH`, `MAX_LOGO_HEIGHT`.
**Cross-service deps:** `brandingService` (the Server Settings logo), `src/utils/imageSize.ts`,
`src/utils/notificationTemplate.ts`.
**Used by:** `notificationDeliveryService`, `src/utils/alertEmailTemplate.ts`.
**Invariants:** a missing or unreadable logo omits the letterhead; it never fails a send.
**When changing this:** `brandingService` if the logo storage moves.

---

## services/alertRenameService.ts

**What it owns:** following an endpoint rename into its live alerts.
**Public API:** `followAssetRename`, `renameInTemplateCtx`, `replaceDeviceName`.
**Cross-service deps:** `src/utils/regex.ts`; writes `Notification.assetHostname` /
`templateCtx`.
**Used by:** `agentHeartbeatService` (after `endpoint.hostname_changed`).
**Invariants:** only live alerts change; a cleared alert keeps the name it was raised under.
A failure is logged, never fails the heartbeat.
**When changing this:** `tests/integration/alertRenameFollow.test.ts`.

---

## services/automationTestService.ts

**What it owns:** the wizard's "send a test" — a real delivery of a sample alert.
**Public API:** `runTestDelivery`, `selectTestActions`; types `TestActionPath`,
`SkippedAction`, `TestDeliveryResult`.
**Cross-service deps:** `automationActionService`, `notificationDeliveryService`,
`eventService`, `src/utils/sampleAlertDevice.ts`, `src/utils/triggerSummary.ts`,
`src/utils/publicUrl.ts`, `src/utils/timeout.ts`.
**Used by:** `src/api/routes/notificationRules.ts` (`POST /automations/test-delivery`).
**Invariants:** test alerts are `testRun` rows, excluded from counts and expired by
`clearExpiredTestAlerts`; api_call test sends go to the configured URL (SSRF-checked).
**When changing this:** a new action type needs a test path here.

---

## services/actionReferenceService.ts

**What it owns:** which automations / groups reference a channel, and broken references.
**Public API:** `findActionReferrers`, `channelReferrers`, `brokenReferencesByRule`,
`withBrokenReferences`, `summarizeReferrers`.
**Cross-service deps:** reads `NotificationRule`, `AlertGroup`, `NotificationChannel`.
**Used by:** `src/api/routes/notificationRules.ts`, `notificationChannelService`.
**Invariants:** read-only.
**When changing this:** a new place an action can live → `notificationTypes/actionWalk.ts`.

---

## services/notificationDimensionService.ts

**What it owns:** the dimension-value picker (hostnames / IPs / MACs) for device filters.
**Public API:** `listDimensionValues`, `dimensionPickerMeta`, `foldValuePairs`.
**Cross-service deps:** `notificationRuleService`; reads `Endpoint` (tight select).
**Used by:** `src/api/routes/notificationRules.ts` (`GET /automations/dimension-values`).
**Invariants:** read-only; bounded result.
**When changing this:** `DEVICE_FILTER_DIMENSIONS` in `notificationTypes/`.

---

## services/notificationCadenceService.ts

**What it owns:** the engine's evaluation cadence for grouped-alert timing.
**Public API:** `EVALUATION_CADENCE_SEC`, `summarizeIntervals`, `resolveAssetCadenceSec`.
**Cross-service deps:** none (pure).
**Used by:** `notifications/alertLifecycle.ts`.
**Invariants:** Charon has no per-device poll interval; every endpoint's cadence is the engine
tick (rule 22c).
**When changing this:** the interval of `evaluateNotificationRulesJob`.

---

## services/notificationEscalationService.ts

**What it owns:** escalation tiers and repeats of unhandled alerts.
**Public API:** `runEscalationSweep`, `tierIsDue`, `repeatIsDue`.
**Cross-service deps:** `automationActionService`, `eventService`; reads `Notification`,
`NotificationRule`, `AlertGroup`, `Endpoint`; writes `Notification.escalation*`.
**Used by:** `src/jobs/escalateNotifications.ts`.
**Invariants:** leader-only (22i); each tier sends once per alert; an acknowledged or cleared
alert stops escalating; one `notification.escalated` Event on the first tier send.
**When changing this:** `tests/unit/notificationEscalationService.test.ts`,
`tests/integration/resetMatchEscalation.test.ts`.

---

## services/operationNotifyService.ts

**What it owns:** the operation-email sender and the install's enforcement-change notification
policy (business rule 23; ported from polaris `operationNotifyService`, rules 93 / 217 there):
the `NotifySpec` (To / Cc / Bcc of accounts, roles, addresses + email `channelIds`), the
`operationNotifyPolicy` Setting, and `deliverOperationEmail` (per channel, one message per To
address in the reader's zone, or one message to the To line with a Cc / Bcc).
**Public API:** `notifySpecSchema`, `prepareNotify`, `prepareModeChangeNotify`,
`enforceRunNotifyPolicy`, `targetFor`, `resolveNotifyRecipients`, `deliverOperationEmail`,
`emailDeliveryAvailable`, `listNotifyChannels`, `assertNotifyChannels`,
`getOperationNotifyPolicy`, `saveOperationNotifyPolicy`, `parseOperationNotifyPolicy`,
`invalidateOperationNotifyPolicyCache`, `operationNotifyPolicyInputSchema`,
`recipientsNameAnyone`, `mergeNotifyTargets`, `policyRecipients`, `notifyPickerCatalog`,
`defaultNotifyFor`, `notifyDialogDefaults`, `NO_NOTIFY`, `POLICY_REFUSAL`,
`OPERATION_NOTIFY_POLICY_KEY`; types `NotifySpec`, `NotifyTarget`, `PreparedNotify`,
`OperationNotifyPolicy`.
**Cross-service deps:** `notificationRecipientService → resolveRecipientUsersByIds()` /
`resolveUsersByRoles()` / `listRecipientUsers()`, `notificationRuleService →
listRecipientCatalog()`, `notificationDeliveryService → applyBrandLetterhead()` /
`sendEmailThroughChannel()`, `notificationChannelService → openChannelConfig()` (sealed
secrets opened for the send only), `userTimezoneService`, `settingsStore`, `eventService`.
Reads NotificationChannel, User, Setting; writes Setting.
**Used by:** `enforcementModeNotifyService`, `deviceRegistrationMailer`,
`src/api/routes/enforcementNotify.ts`, `src/api/routes/integrations.ts` and
`src/api/routes/endpoints.ts` (`notifySpecSchema`).
**Invariants:** rule 23 — a policy read failure is OFF; a refusal (400) only ever happens in
`enforceRunNotifyPolicy`, before a write; the policy adds recipients only to a send that has
readers; `deliverOperationEmail` never throws and returns why it did not send.
**When changing this:** the browser-registration emails (rule 20) ride the same sender — a
change to channel choice or zones reaches them too. Never return an opened channel config.

---

## services/enforcementModeNotifyService.ts

**What it owns:** an enforcement-mode change with its email (business rule 23):
`changeIntegrationEnforcementMode` (dry_run ⇄ enforce) and `changeHostEnforcementMode`
(monitor ⇄ enforce), each in the fixed order no-op check → `prepareModeChangeNotify` (may
refuse 400) → the unchanged setter → fire-and-forget `sendModeChangeEmail`.
**Public API:** `changeIntegrationEnforcementMode`, `changeHostEnforcementMode`,
`sendModeChangeEmail`.
**Cross-service deps:** `fortinetEnforcementService → setEnforcementMode()`,
`hostEnforcementService → setHostEnforcementMode()`, `operationNotifyService`,
`src/utils/enforcementModeEmail.ts`, `eventService → logEvent()`
(`enforcement.mode.email_failed`, `host_enforcement.mode.email_failed`). Reads Integration,
Endpoint.
**Used by:** `src/api/routes/integrations.ts` (`PATCH /:id/enforcement`),
`src/api/routes/endpoints.ts` (`PATCH /:id/host-enforcement`).
**Invariants:** rules 1, 2, 17, 23 — the policy never alters the write; a failed send never
rolls a change back; a no-op writes nothing.
**When changing this:** never move the email before the write or make the write wait on it;
keep both surfaces (Fortinet and host) symmetric.

---

## services/conflictService.ts

**What it owns:** the Events page conflicts — enforcement drift / error rows and duplicate
endpoints — and `User.conflictScope`.
**Public API:** `listConflicts`, `countConflicts`, `retryEnforcementConflict`, `isRetryable`,
`getConflictScope`, `setConflictScope`, `normalizeConflictScope`, `ownedEndpointWhere`,
`duplicateGroupIsMine`, `CONFLICT_SCOPES`, `LIST_CAP`.
**Cross-service deps:** reads `EnforcementState`, `Endpoint`, `Policy`, `User`;
`eventService`; enqueues through `src/jobs/` (enforcement sync).
**Used by:** `src/api/routes/conflicts.ts`.
**Invariants:** rule 22h — scope is a view preference; a bearer counts all. A retry re-queues
the enforcement sync and never flips dry-run to enforce (rule 2); writes `conflict.retry`.
Nothing is stored about a conflict.
**When changing this:** a new conflict kind → `ConflictKind`, the slide-in in
`public/js/events.js`, `countConflicts`.

---

## services/maintenanceScheduleService.ts

**What it owns:** endpoint maintenance (business rule 22(k), ported from polaris rule 80):
`MaintenanceSchedule` CRUD, the realized `AssetMaintenanceWindow` rows, `MaintenanceHold`
rows, and `reconcileMaintenance` — the one writer that opens and closes windows.
**Public API:** `createSchedule`, `updateSchedule`, `deleteSchedule`, `listSchedules`,
`getSchedule`, `previewTargets`, `listOccurrences`, `normalizeMaintenanceCriteria`,
`buildCriteriaMatcher`, `MAINTENANCE_CRITERIA_FIELDS`, `assertScheduleInScope`,
`assertEndpointsOwned`, `scheduleCanEditMap`, `maintenanceStateFor`,
`getAssetMaintenanceInfo`, `operatorReleaseAsset`, `openMaintenanceHold(s)`,
`releaseMaintenanceHold`, `releaseAgentHoldsOnReattach`, `MAINTENANCE_HOLD_KINDS`,
`holdTtlMinutes`, `reconcileMaintenance`.
**Cross-service deps:** `utils/maintenanceRecurrence.ts` (isInWindow, occurrences),
`notificationRuleService` (`ENDPOINT_SCOPE_SELECT` / `endpointScopeAsset`, the endpoint vocabulary for criteria), `conflictService →
ownedEndpointWhere` (write-level ownership), `eventService`. Reads `Endpoint`; writes the three
maintenance models.
**Used by:** `src/api/routes/maintenanceSchedules.ts`, `src/jobs/maintenanceScheduler.ts`
(leader, 30 s), `agentDeployService` (holds around upgrade / reinstall / uninstall),
`src/api/routes/agentsWs.ts` (release on reattach), `src/api/routes/endpoints.ts`
(`inMaintenance` / `maintenanceSince` on the list). The engine reads open windows directly:
`notifications/scope.ts` (`isSuppressedForNotifications`, frozen freshness),
`notifications/evaluation.ts`, `notifications/eventTail.ts` (event-time spans),
`notificationService.clearSuppressedAlerts` (down alerts retired, `clearedBy
system:maintenance`), `notificationEscalationService` (no escalation in a window).
**Invariants:** rule 22(k) — alerting only, never status / tags / posture / Fortinet / host
enforcement; revoked endpoints are never eligible and their windows close `revoked`; criteria
never match on `status`; a write-level caller edits only schedules it created over endpoints it
enrolled, and only fullwrite may save criteria; reconciles are serialized and coalesced in-process;
every enter / exit writes `maintenance.entered` / `maintenance.exited` (actor
`system:maintenance`); a hold is best-effort and never blocks the operation; an operator release
is suppressed for the rest of that occurrence.
**When changing this:** `tests/unit/maintenanceScheduleService.test.ts`,
`tests/unit/agentDeployMaintenanceHold.test.ts`, `tests/unit/notificationSuppressionSweep.test.ts`,
`tests/unit/assetsMaintenanceEditMode.test.ts`, `tests/integration/maintenanceSchedules.test.ts`;
a new criteria field → `MAINTENANCE_CRITERIA_FIELDS`, the matcher and the modal's field list in
`public/js/assets-maintenance.js`; a new hold kind → `MAINTENANCE_HOLD_KINDS` + its TTL.

---

## services/contactService.ts

**What it owns:** the address book (rule 22(l)) — `Contact` rows (manual email recipients, each
optionally responsible for endpoints via `assetCondition` ∪ `assetIds`), the unified recipient
typeahead, the editor's endpoint preview / pin search, and the fire-time "contacts responsible
for this endpoint" lookup.
**Public API:** `normalizeContactEmail`, `normalizeContactCondition`, `conditionMeansAllDevices`,
`listContacts`, `getContact`, `createContact`, `updateContact`, `deleteContact`,
`describeTargets`, `previewContactAssets`, `resolveContactsForAsset`,
`resolveContactEmailsForAsset`, `searchEndpointsForPin`, `searchAddressBook`,
`entryMatchesTerms`, `bumpContactCache`, `CONTACT_PAGE_DEFAULT`, `CONTACT_PAGE_MAX`.
**Cross-service deps:** `notificationRecipientService` (`listRecipientUsers`),
`notificationRuleService` (`ENDPOINT_SCOPE_SELECT`, `endpointScopeAsset`),
`notificationTypes` (scope-condition schema + evaluator), `notifications/scope.ts`
(`isSuppressedForNotifications`), `eventService`; reads `Endpoint`, `User`,
`PushSubscription`; writes `Contact`.
**Used by:** `src/api/routes/contacts.ts`; `automationActionService` (resolves
`recipientAssetContacts` and hands the addresses to `expandDeliveries` as
`assetContactEmails` — the expander must not import this service: it would close an import
cycle). UI: `public/js/automations-address-book.js` (Address Book tab + picker),
`public/js/recipient-picker.js` (typeahead, save-to-book, the "Asset’s Responsible Contacts" pill).
**Invariants:** rule 22(l). Fire path never scans the fleet — the filter-carrying contacts are
cached 30 s and the ONE triggering endpoint is loaded only when some contact carries a condition
(cost scales with contacts, same at 100 and 2000 endpoints); the preview is operator-triggered and
reads the fleet once with the narrow scope select. The all-devices marker (`and([])`) is produced
only from the explicit `assetAllDevices` flag; an empty posted tree means "no filter". Emails are
lower-cased (unique index). Writes are owner-only below `contacts:fullwrite` (enforced in the
route; `createdBy` = actor). `contact.*` Events carry name + address in the message only, no
details. `origin` keeps polaris's provenance vocabulary but Charon writes only `manual` (no
directory sync, no adopt).
**When changing this:** the scope vocabulary (`notificationTypes/scopeConditions.ts`) changes
what a contact filter can say — `tests/unit/contactService.test.ts`,
`tests/unit/addressBookDom.test.ts`, `tests/unit/notificationAssetContacts.test.ts`.

---

## services/quietTimeHoldService.ts

**What it owns:** the ONE quiet-time decision (rule 22(j), polaris 92 / 44 / 120): given a rule,
an alert's severity / metric / endpoint and the KIND of send (`fire` | `reminder` |
`escalation` | `escalationReminder`), is it held, by which source, until when, and for whom.
**Public API:** `resolveQuietHold`, `resolveQuietWindow`, `quietSourceConfig`,
`parseQuietTimeConfig`, `bumpQuietTimeCache`, `newQuietHoldMemo`, `primeQuietHoldAssets`;
types `QuietHold`, `QuietSource`, `QuietHoldQuestion`, `QuietHoldMemo`.
**Cross-service deps:** reads `QuietTimeSchedule`, `NotificationRule.quietTime`, `Endpoint`
(scope facts through `notificationRuleService → ENDPOINT_SCOPE_SELECT` / `endpointScopeAsset`
— imported both ways, so read the select at call time, never alias it at module top);
`utils/quietTime.ts`, `utils/maintenanceRecurrence.ts`.
**Used by:** `automationActionService.executeActions` (fire / growth), `notificationEscalationService`
(tiers, reminders), `quietTimeSummaryService`; `notificationRuleService` and
`quietTimeScheduleService` bump its cache on every write.
**Invariants:** rule 22(j) — an automation's own `quietTime` (policy or `{ignoreGlobal: true}`)
exempts it from every global schedule; an unreadable policy / row is "not quiet"; a test
delivery is never held. Memoised per sweep (`QuietHoldMemo`) — prime endpoints in one
`findMany`, never one query per alert (scale: 2000 endpoints).
**When changing this:** `tests/unit/quietTimeHoldService.test.ts`,
`quietTimeHoldResolve.test.ts`, `quietTimeHoldAtFire.test.ts`, `notificationRepeat.test.ts`.

---

## services/quietTimeScheduleService.ts

**What it owns:** the global quiet-time schedules (Automations → Settings → Global Quiet Times)
and the read side of the summary log.
**Public API:** `listQuietTimeSchedules`, `getQuietTimeSchedule`, `createQuietTimeSchedule`,
`updateQuietTimeSchedule`, `deleteQuietTimeSchedule`, `listQuietTimeSummaries`,
`getQuietTimeSummary`.
**Cross-service deps:** writes `QuietTimeSchedule`; reads `QuietTimeSummary`, `Notification`;
`eventService` (`quiet_time.created` / `updated` / `deleted`); bumps `quietTimeHoldService`'s
cache.
**Used by:** `src/api/routes/quietTimeSchedules.ts`.
**Invariants:** rule 22(j) — a schedule's `quiet` is `quietTimeConfigSchema` (≤ 8 windows,
`alertKinds` allowed only here, never on an automation's own policy); deleting a schedule
flushes its held alerts into a summary at once.
**When changing this:** `tests/unit/quietTimeScheduleService.test.ts`,
`tests/unit/quietTimeSettingsDom.test.ts`.

---

## services/quietTimeSummaryService.ts

**What it owns:** what happens when a quiet stretch ends: creating the `QuietTimeSummary` rows
(held alerts still uncleared + recurrences + live-sent alerts), emailing one copy per reader
cut to what their held rows named, the all-quiet email, resend, and releasing split
(recipient-exception) follow-ups whose window ended.
**Public API:** `runQuietTimeSummaries`, `createDueSummaries`, `drainPendingSummaries`,
`releaseHeldFollowUps`, `resendSummary`, `renderSentSummaryEmail`, `resolveSummaryChannel`,
`summaryDue`, `buildSummaryDetails`, `recipientsFromHeldRows`, `detailsForRecipient`,
`SUMMARY_MAX_ATTEMPTS`.
**Cross-service deps:** reads `Notification`, `NotificationDelivery`, `NotificationRule`,
`QuietTimeSchedule`, `NotificationChannel` (config opened with
`notificationChannelService → openChannelConfig()` before any send — rule 22(g));
`notificationRecipientService` (users / roles / ids only); `notificationDeliveryService →
sendEmailThroughChannel`; `utils/quietSummaryEmailTemplate.ts`; writes `QuietTimeSummary`,
`Notification.quietSummarizedAt`, delivery `status` (`deferred` → sent / `superseded`);
`eventService` (`quiet_time.summary_*`).
**Used by:** `src/jobs/sendQuietTimeSummaries.ts` (leader-only, rule 22(i)),
`src/api/routes/quietTimeSchedules.ts` (detail / email / resend).
**Invariants:** rule 22(j) — the summary ends the silence: every held alert is stamped covered
whether listed or not; each reader sees only alerts their held rows named; a reader is retried
≤ `SUMMARY_MAX_ATTEMPTS`. Charon divergence: no region / tag / contact recipient arms (Charon
has none), so the all-quiet audience is the covered automations' static users / roles /
addresses.
**When changing this:** `tests/unit/quietTimeSummary.test.ts`,
`tests/unit/quietTimeSummaryService.test.ts`, `tests/unit/quietSummaryEmailTemplate.test.ts`,
`tests/unit/quietTimeRecipientExceptions.test.ts`.
