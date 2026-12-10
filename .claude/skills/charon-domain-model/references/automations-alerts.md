# Domain model — automations, alerts, delivery

The notification engine ported from Polaris (business rule 22). Column names keep Polaris's
`asset*` vocabulary; in Charon every `assetId` is an `Endpoint.id` and every `assetHostname` an
`Endpoint.hostname` (no foreign key — an alert outlives its endpoint).

## Definitions and invariants

- **NotificationRule** — an automation: a `trigger` (asset_metric / asset_state / event /
  change / composite; `notificationTypes/triggers.ts`), a `scope` over endpoints (`allAssets`,
  `assetTypes` = `deviceFacts.kind`, `tags` = ZTNA tags via `EndpointTag`, `assetIds`,
  `subnetCidrs` over `currentIp`, `condition` tree — `notificationTypes/scopeConditions.ts`),
  and the v2 action shape (`actions`: notify / api_call / event; `reset`, `severityBands`,
  `bandNotify`, `resetActions`, `repeat`, `escalation`). `clearBehavior`, `channels` and
  `targets` are LEGACY v1 columns read only through `normalizeRuleToV2()`. Written only by
  `notificationRuleService`, which seals api_call `headers` before every write (rule 22g).
  `alertGroupId` (SetNull) puts its alerts under an AlertGroup. A more specific rule on the
  same trigger carves endpoints out of a broader one (rule 22b).
- **NotificationRuleState** — the engine's per-(rule, endpoint, dimension) memory: `state`
  clear | pending | firing, the hold counters `metRun` / `clearRun` (one per engine tick —
  rule 22c), `bandMetSince` for severity bands, and `notificationId` (the live alert it
  raised). Unique on `(ruleId, assetId, dimensionKey)`; `assetId` is `""` for a rule with no
  endpoint. Written only by the engine (`notifications/evaluation.ts`, `alertLifecycle.ts`).
- **AlertGroup** — folds alerts from member automations into one alert per group key
  (`foldBy` device | automation | deviceAutomation). Its own actions / reset / escalation /
  repeat replace the members'. `minFailingPercent` gates opening a multi-endpoint fold. A
  disabled group governs nothing (rule 22e). Written by `alertGroupService` (headers sealed).
- **Notification** — one alert. `cleared = false` = live. `groupKey` + the partial unique
  index `notifications_group_key_live` (on `groupKey` where not cleared) allow one live alert
  per key (rule 22e); `members` lists the folded members. `acknowledged*` and
  `acknowledgedVia.source` (ui | ack_page | web_push_action) record who acknowledged and
  where; `clearedBy` is a username or `system:*`. `testRun` rows are wizard test deliveries,
  expired by `clearExpiredTestAlerts`. `templateCtx` is the fire-time snapshot every later
  email renders from; `assetHostname` and the snapshot follow an endpoint rename
  (`alertRenameService → followAssetRename()`). `regionTags` is always empty (shape parity).
- **NotificationChannel** — a delivery destination (smtp, oauth_m365, pushbullet, slack,
  teams, web_push). Every secret field of `config` is a `crypto.ts` envelope, masked on read,
  restored on echo only while the destination is unchanged (rule 22g). At most one web_push
  channel; its VAPID private key is sealed. Written by `notificationChannelService`.
- **NotificationDelivery** — one send: `transport` email | webhook | web_push | pushbullet |
  api_call, `status` pending → sent | failed, retried by `deliverNotificationsJob` while
  `attempts < 3`. An api_call row has no channel and carries sealed headers in `meta`.
  Cascades with its Notification.
- **PushSubscription** — one browser's Web Push subscription for a User (`endpoint` unique;
  `p256dh` / `auth` are the browser's public key material, not Charon secrets). Created /
  removed only by the signed-in owner (`pushSubscriptionService`); a 404 / 410 from the push
  service prunes it at send time.
- **User.notificationPreference** — `email` (default) | `push` | `any`; set only by the account
  itself (`/me/notification-preference`, `alerts:read`). Honoured only by a notify action with
  `respectUserPreference` in an action group offering both methods (rule 22f).
- **User.conflictScope** — `all` (default) | `mine`; the Events page conflicts view and its
  counts (rule 22h). Set only by the account itself (`PUT /conflicts/scope`).
- **Quiet time** (rule 22(j), polaris 92 / 120) — `NotificationRule.quietTime` is null (the
  global schedules apply), `{ignoreGlobal: true}` (never quiet) or the automation's own policy
  (`utils/quietTime.ts → quietTimeConfigSchema`). **QuietTimeSchedule** is a global policy
  (`scope` over endpoints + `quiet`, which alone may carry `alertKinds`), written by
  `quietTimeScheduleService`. A held fire stamps `Notification.quietHeldAt` + `quietSource`;
  a fire let through an open window stamps `quietSource` alone; the summary stamps
  `quietSummarizedAt`, and the escalation clocks restart from it. Held delivery rows are
  `status` `held` (fire) or `deferred` (split reminder / tier copy, later sent or
  `superseded`) and never count as sent. **QuietTimeSummary** is one summary run per
  (source, stretch): covered alert ids, listed counts and per-recipient status in
  `recipients`; written only by `quietTimeSummaryService`.

## Schema

```prisma
model NotificationRule {
  id               String   @id @default(uuid())
  name             String
  description      String?  @db.Text
  enabled          Boolean  @default(true)
  severity         String   @default("warning") // notice | informational | warning | serious | critical
  trigger          Json // discriminated union — see notificationTypes/triggers.ts
  scope            Json     @default("{}") // { allAssets?, assetTypes?, tags?, assetIds?, subnetCidrs?, condition? } over endpoints
  clearBehavior    String   @default("manual") // LEGACY (shape v1): manual | auto | timed — `reset` supersedes
  clearAfterSec    Int?
  cooldownSec      Int? // suppress re-fire window
  messageTemplate  String?  @db.Text
  requireAckNote   Boolean  @default(false)
  channels         String[] @default(["in_app"]) // LEGACY (shape v1)
  targets          Json     @default("[]") // LEGACY (shape v1): DeliveryTarget[] — `actions` supersedes
  emailComposition Json?
  escalation       Json?
  reset            Json? // v2: how the alert ends (auto / timed / manual + sustain)
  actions          Json? // v2: unified action list (notify / api_call / event)
  severityBands    Json? // numeric triggers only: value-driven severity tiers
  bandNotify       Json?
  resetActions     Json?
  repeat           Json? // re-send while unhandled
  groupByAsset     Boolean  @default(false) // one alert per endpoint across its dimensions (rule 22(e))
  alertGroupId     String?
  alertGroup       AlertGroup? @relation(fields: [alertGroupId], references: [id], onDelete: SetNull)
  createdBy        String?
  createdAt        DateTime @default(now())
  updatedAt        DateTime @updatedAt

  notifications Notification[]
  states        NotificationRuleState[]

  @@index([enabled])
  @@map("notification_rules")
}

model NotificationRuleState {
  id     String           @id @default(uuid())
  ruleId String
  rule   NotificationRule @relation(fields: [ruleId], references: [id], onDelete: Cascade)

  assetId           String    @default("") // Endpoint.id ("" for a rule with no endpoint)
  dimensionKey      String    @default("")
  state             String    @default("clear") // clear | pending | firing
  conditionMetSince DateTime?
  recoveredSince    DateTime?
  firedAt           DateTime?
  lastValue         Float?
  notificationId    String? // the active alert, for auto-resolve
  firingSeverity    String?
  bandMetSince      Json?
  metRun            Int       @default(0)
  clearRun          Int       @default(0)
  lastReadingAt     DateTime?
  updatedAt         DateTime  @updatedAt

  @@unique([ruleId, assetId, dimensionKey])
  @@index([ruleId])
  @@index([notificationId])
  @@map("notification_rule_states")
}

model AlertGroup {
  id          String  @id @default(uuid())
  name        String  @unique
  description String? @db.Text
  enabled     Boolean @default(true)

  scope Json?

  foldBy String @default("device") // device | automation | deviceAutomation

  minFailingPercent Int?

  messageTemplate  String? @db.Text
  requireAckNote   Boolean @default(false)
  emailComposition Json?
  actions          Json?
  resetActions     Json?
  escalation       Json?
  repeat           Json?

  createdBy String?
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  rules         NotificationRule[]
  notifications Notification[]

  @@index([enabled])
  @@map("alert_groups")
}

model Notification {
  id     String            @id @default(uuid())
  ruleId String?
  rule   NotificationRule? @relation(fields: [ruleId], references: [id], onDelete: SetNull)

  assetId       String? // Endpoint.id
  assetHostname String? // Endpoint.hostname at fire time (followed on rename)
  severity      String   @default("warning")
  message       String   @db.Text
  regionTags    String[] @default([]) // carried for shape parity; Charon has no regions
  triggeredAt   DateTime @default(now())

  acknowledged    Boolean   @default(false)
  acknowledgedBy  String?
  acknowledgedAt  DateTime?
  acknowledgeNote String?   @db.Text
  acknowledgedVia Json? // { source, ... } provenance of the acknowledgement

  cleared   Boolean   @default(false)
  clearedBy String? // username, or "system:auto-resolve" / "system:timed"
  clearedAt DateTime?

  templateCtx     Json? // the fire-time template context snapshot
  escalationState Json?
  escalationFired Json?
  escalationTier  Int?
  escalatedAt     DateTime?

  testRun Boolean @default(false) // a wizard test delivery, not a real alert

  dimension String? // the component the alert is about (dimension key)
  metric    String? // the trigger metric / field the alert measured

  groupKey       String? // grouped alerts (rule 22(e)): one live alert per key
  members        Json?
  dimensionCount Int?

  alertGroupId String?
  alertGroup   AlertGroup? @relation(fields: [alertGroupId], references: [id], onDelete: SetNull)

  firstSendDueAt DateTime? // grouped alert first-send hold
  firstSentAt    DateTime?

  sendIntervalSec Int? // grouped alert update cadence
  pendingChanges  Json?
  nextUpdateDueAt DateTime?

  deliveries NotificationDelivery[]

  @@index([assetId])
  @@index([cleared, acknowledged])
  @@index([triggeredAt])
  @@index([alertGroupId])
  @@map("notifications")
}

model NotificationChannel {
  id        String   @id @default(uuid())
  name      String
  type      String // smtp | oauth_m365 | pushbullet | slack | teams | web_push
  enabled   Boolean  @default(true)
  config    Json     @default("{}") // type-specific; secrets sealed + masked
  createdBy String?
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  deliveries NotificationDelivery[]

  @@index([type])
  @@map("notification_channels")
}

model NotificationDelivery {
  id             String               @id @default(uuid())
  notificationId String
  notification   Notification         @relation(fields: [notificationId], references: [id], onDelete: Cascade)
  channelId      String?
  channel        NotificationChannel? @relation(fields: [channelId], references: [id], onDelete: SetNull)
  transport      String // email | webhook | web_push | pushbullet | api_call
  target         String               @db.Text // email address / push endpoint; "" for fixed-destination channels
  meta           Json?
  status         String               @default("pending") // pending | sent | failed
  attempts       Int                  @default(0)
  lastAttemptAt  DateTime?
  error          String?              @db.Text
  createdAt      DateTime             @default(now())

  @@index([status])
  @@index([notificationId])
  @@index([channelId])
  @@map("notification_deliveries")
}

model PushSubscription {
  id         String   @id @default(uuid())
  userId     String
  user       User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  endpoint   String   @unique @db.Text
  p256dh     String   @db.Text
  auth       String
  userAgent  String?
  surface    String   @default("desktop")
  createdAt  DateTime @default(now())
  lastSeenAt DateTime @default(now())

  @@index([userId])
  @@map("push_subscriptions")
}

model QuietTimeSchedule {
  id        String   @id @default(uuid())
  name      String
  enabled   Boolean  @default(true)
  // notificationTypes.scopeSchema — which devices this schedule covers. {} /
  // allAssets = every device.
  scope     Json     @default("{}")
  // utils/quietTime.quietTimeConfigSchema — windows, severities, alertKinds,
  // summaryAt, summaryChannelId, recurrenceThreshold.
  quiet     Json
  createdBy String?
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@index([enabled])
  @@map("quiet_time_schedules")
}

// One quiet-time summary email run (rule 22(j), polaris 92): the alerts a quiet
// window held for one source — a global schedule or an automation — and the
// per-recipient sends that reported them. Its own table rather than
// NotificationDelivery rows because a summary is not an alert: it has no
// notification behind it for the drain to render, and it reaches each reader
// as their own message (per-reader zone) rather than one To line.
//
// `recipients` is [{ address, userId?, status: "pending"|"sent"|"failed",
// attempts, error? }]; the quiet-time summary job retries the pending ones
// until MAX attempts. `notificationIds` is every alert the run covered,
// listed in the email or not, so a later reader can reconstruct what a
// summary said from the alerts themselves. `status` rolls the recipients up:
// pending | sent | partial | failed | empty (nothing to report, no email).
model QuietTimeSummary {
  id              String    @id @default(uuid())
  sourceKind      String // automation | global
  sourceId        String
  sourceName      String
  coveredFrom     DateTime
  coveredTo       DateTime
  notificationIds String[]  @default([])
  listedCount     Int       @default(0)
  recurringCount  Int       @default(0)
  // What the email says — { outstanding: [...], recurring: [...] } as computed
  // at creation (which IS the send time; a retry re-renders the same facts for
  // the same reader rather than re-deciding what was outstanding).
  details         Json      @default("{}")
  recipients      Json      @default("[]")
  channelId       String?
  status          String    @default("pending")
  createdAt       DateTime  @default(now())
  sentAt          DateTime?

  @@index([status])
  @@index([createdAt])
  @@map("quiet_time_summaries")
}
```

`User` gains (see `identity-rbac.md` for the rest of the model):

```prisma
  notificationPreference String @default("email") @map("notification_preference")
  conflictScope String @default("all") @map("conflict_scope")
  pushSubscriptions PushSubscription[]
```

Migration `prisma/migrations/20261210000000_notifications/migration.sql` also creates three
partial indexes Prisma cannot express: `notifications_group_key_live` (unique, live grouped
alerts), `notifications_first_send_held` and `notifications_group_update_due` (the grouped
alert first-send hold and update cadence scans).
`prisma/migrations/20261210000200_quiet_time/migration.sql` adds the quiet-time columns and
tables plus the partial index `notifications_quiet_pending` (on `quietHeldAt` where held and
not yet summarised) the summary scan reads.

## Notes

- **Conflicts are not stored.** The Events page conflicts (`conflictService`) are computed on
  each request from `EnforcementState` (drift / error) and from non-revoked endpoints sharing
  a hostname (case-insensitive). Only the viewer's `conflictScope` is persisted.
- **Events the engine reads**: any `Event` whose `resourceType` is `endpoint` is about that
  endpoint (`resourceId`); `enforcement.error` names its endpoint in `details.endpointId`. The
  change-type vocabulary is `CHANGE_TYPE_ACTIONS` (`notificationTypes/triggers.ts`).
  `notification.email_sent` never feeds an automation (rule 22d).
- **One Setting key**: `notificationEngine.lastEventCursor`, the event tail's position in the
  `Event` table (`notifications/eventTail.ts → runEventTail()`; listed in `platform.md`). The
  public base URL for ack / open links comes from `CHARON_PUBLIC_URL` (`utils/publicUrl.ts`);
  the links are omitted when it is unset.

## Maintenance — schedules, windows, holds (business rule 22(k))

Ported from polaris (polaris rule 80), scoped to endpoints. Maintenance affects **alerting
only**: it never changes `Endpoint.status`, tags, posture, reconcile, Fortinet writes or host
enforcement.

- **MaintenanceSchedule** — a named recurrence (`schedule`, the `utils/maintenanceRecurrence.ts`
  shape: ad-hoc, daily, weekly, monthly…) over a target set: explicit `assetIds` (Endpoint ids)
  unioned with optional `criteria` (`{ version: 1, match, rules }` over hostname, os, osVersion,
  assetType, tag, domain, managedBy, boundUser, agentVersion, subnet — **never `status`**).
  Revoked endpoints are never targeted. `createdBy` drives the write-level ownership check.
  A spent ad-hoc schedule deletes itself.
- **AssetMaintenanceWindow** — one realized window per (endpoint, schedule-or-hold). An open
  row (`endedAt` null) IS "in maintenance"; there is no flag on `Endpoint`. Exactly one of
  `scheduleId` / `holdKind` names the holder; a row whose holder is gone closes `deleted`.
  `scheduleName` is snapshotted so history survives the schedule. `endReason` is one of
  schedule / operator / disabled / deleted / criteria / revoked / released / expired. Rows
  older than 400 days are pruned by the reconcile.
- **MaintenanceHold** — a system-taken, self-expiring window for an agent operation that stops
  the agent on purpose (`agent-upgrade` 20 min, `agent-reinstall` 30 min, `agent-uninstall`
  20 min). Unique per (endpoint, kind): re-running extends, never stacks. Released when the
  agent reattaches (upgrade / reinstall), when the operation fails or finishes, or by expiry
  (the self-heal for a lost release).

```prisma
model MaintenanceSchedule {
  id        String   @id @default(uuid())
  name      String
  enabled   Boolean  @default(true)
  criteria  Json? // { version: 1, match: "all", rules: [...] }; null = explicit endpoints only
  assetIds  String[] @default([]) // explicit Endpoint ids, unioned with criteria matches
  schedule  Json // recurrence shape (see maintenanceRecurrence.ts)
  createdBy String?
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  windows AssetMaintenanceWindow[]

  @@index([enabled])
  @@map("maintenance_schedules")
}

model AssetMaintenanceWindow {
  id           String    @id @default(uuid())
  assetId      String // Endpoint.id
  scheduleId   String? // SetNull on schedule delete — history survives
  // The MaintenanceHold kind holding this window open; null = schedule-driven.
  // Both are null on a window whose holder is gone, which is what the reconcile
  // closes as "deleted" — so a hold row MUST carry this or the next 30s tick
  // tears the hold down as an orphan.
  holdKind     String?
  scheduleName String // snapshot for labels after delete
  startedAt    DateTime  @default(now())
  endedAt      DateTime? // null = window currently open
  // "schedule" | "operator" | "disabled" | "deleted" | "criteria" |
  // "revoked" (the endpoint was revoked mid-window) | "released" (a hold's
  // operation finished) | "expired" (a hold outlived its cap)
  endReason    String?

  asset    Endpoint             @relation(fields: [assetId], references: [id], onDelete: Cascade)
  schedule MaintenanceSchedule? @relation(fields: [scheduleId], references: [id], onDelete: SetNull)

  @@index([assetId, startedAt])
  @@index([endedAt])
  @@map("asset_maintenance_windows")
}

model MaintenanceHold {
  id        String   @id @default(uuid())
  assetId   String // Endpoint.id
  // "agent-upgrade" | "agent-reinstall" | "agent-uninstall". Part of the
  // uniqueness so two operations on one endpoint cannot lose each other's
  // hold, and re-running the same one extends rather than stacks.
  kind      String
  label     String // snapshotted onto the window's scheduleName
  startedAt DateTime @default(now())
  expiresAt DateTime
  createdBy String?

  asset Endpoint @relation(fields: [assetId], references: [id], onDelete: Cascade)

  @@unique([assetId, kind])
  @@index([expiresAt])
  @@map("maintenance_holds")
}
```

`Endpoint` gains `maintenanceWindows AssetMaintenanceWindow[]` and
`maintenanceHolds MaintenanceHold[]` (both cascade on endpoint delete). Migration
`prisma/migrations/20261210000300_maintenance/migration.sql`.
## Contact (the address book, rule 22(l))

- **Contact** — a named email address an automation can route alerts to (a distribution list,
  an on-call rotation, a vendor NOC), optionally **responsible for endpoints**: `assetCondition`
  (the automations scope-condition tree over the endpoint vocabulary; null = no filter, the empty
  AND group = every endpoint — written only from the editor's explicit All-devices flag) unioned
  with `assetIds` (explicit `Endpoint.id` pins, no FK — a deleted endpoint's pin is inert). A
  notify action with `recipientAssetContacts` emails the contacts responsible for the triggering
  endpoint, resolved at fire time (`contactService → resolveContactEmailsForAsset()`). `email`
  is unique and lower-cased on write. `origin` keeps Polaris's provenance vocabulary (`manual`;
  its directory sync wrote `entra` / `ad`) but Charon writes only `manual`; `kind` is `person` |
  `group`. `createdBy` is the creating actor (username, or `api:<token name>`) and decides
  ownership: below `contacts:fullwrite` a caller edits only their own rows. Holds PII (name,
  address, phone) — tests use `example.test` addresses only.

```prisma
model Contact {
  id          String  @id @default(uuid())
  email       String  @unique // normalized: trimmed + lower-cased on write
  name        String?
  description String?
  origin         String   @default("manual")
  kind           String   @default("person")
  jobTitle       String?
  department     String?
  phone          String?
  assetCondition Json?
  assetIds       String[] @default([]) // explicit pins, unioned with filter matches
  createdBy      String?
  createdAt      DateTime @default(now())
  updatedAt      DateTime @updatedAt

  @@index([origin])
  @@index([name, email])
  @@map("contacts")
}
```

Migration `prisma/migrations/20261210000400_contacts/migration.sql`. Plain b-tree indexes —
Polaris adds trigram indexes for the typeahead, but Charon does not use `pg_trgm` anywhere, so
the search is a bounded `ILIKE` over a small table instead.
