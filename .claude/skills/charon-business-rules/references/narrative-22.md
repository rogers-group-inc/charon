<a id="rule-22"></a>
## Rule 22 — Automations and alerts are Polaris's engine, read off Charon's endpoints

### What happened

2026-12-10. Charon recorded every audit-worthy act as an `Event`, but nothing watched those
events or the fleet on an operator's behalf: an endpoint going silent, a Fortinet object
drifting, an integration test failing were visible only to someone who opened the Events page
at the right moment. Polaris, Charon's sibling, already had a mature automation engine
(scoped rules, severity bands, holds, grouped alerts, escalation, email / Slack / Teams /
Pushbullet / Web Push / api_call delivery, an acknowledgement page) hardened by roughly two
hundred business rules. The owner asked for it to be ported "essentially identical", together
with the Alerts surface (the Automations page, the Events page Alerts slide-in, the sidebar
dot, the alert acknowledgement page) and a conflicts view suited to Charon.

### Why it happened

Writing a second engine would have meant re-learning every incident Polaris's rules record —
alerts that never ended, emails that triggered themselves, a broad rule shouting over a
specific one, a preference that silenced a person. Porting keeps those lessons; it also means
the two engines must stay recognisably the same code so a fix can travel between them.

### The decision

- **Port, do not rewrite.** The engine, rule schema, wizard and delivery code keep Polaris's
  structure, names and comments. Polaris's own rule numbers stay in the comments, prefixed
  "polaris rule N", so they never read as a Charon rule; Charon's clauses are 22a–22m (cited
  in code as 22(a)…22(m)).
- **The asset is the endpoint.** `assetId` / `assetHostname` columns keep their names and hold
  `Endpoint.id` / hostname; scope keys keep Polaris's names (`assetTypes` = the endpoint's
  `deviceFacts.kind`, `tags` = ZTNA tags, `subnetCidrs` over `currentIp`).
- **Only what Charon has.** Triggers: `asset_metric` (minutes since seen, enforcement drift /
  error counts, tag count, posture age — current-state readings), `asset_state` (status,
  posture, host-enforcement mode / status, enforcement sync, user bound, tag), `event`,
  `change` (`CHANGE_TYPE_ACTIONS`) and `composite`. Dropped: host metrics and every telemetry
  series, dependency-down, path checks, script / reboot actions, region / tag recipients,
  priority-tag severity, capacity alert hold, charts in email, component dimensions, the
  mobile app, and Polaris's one-shot migrations. (Maintenance, quiet time and the address book
  were dropped by the first port and restored the same day — see "Parity restored" below.)
- **Events the engine needs were added**: `endpoint.posture.changed` (postureService),
  `endpoint.hostname_changed` now also renames live alerts (`alertRenameService`),
  `enforcement.error` carries `details.endpointId`, `conflict.retry`, and the
  `notification.*` family.
- **Three function keys** (`automationManagement`, `alerts`, `alertClear`; Administrator
  fullwrite, Operator write, Read-Only read). The first port let an acknowledgement at
  `alerts:write` reach every alert, because Polaris's write scope is built from tags Charon
  roles do not carry; rule 22m carries its owner half instead.
- **Conflicts are computed, never stored**: enforcement drift / error rows and duplicate
  endpoints (same hostname, case-insensitive, not revoked), with a My / All view (22h).

Known gaps, carried for a later change: a retry replays the stored desired operation, which may be stale; policy-object conflicts are
not retryable. Human review is required for the crypto (channel secrets, api_call headers),
the conflict retry, the posture event and the heartbeat rename follow.

**Parity restored (2026-12-10).** The owner asked for the port to be "essentially identical,
working the same way" as Polaris, and the first port had dropped features that do not depend on
Polaris-only data. Restored, each as close to verbatim as Charon's data allows: quiet time
(22j), maintenance schedules and holds over endpoints (22k), the address book with contacts as
recipients (22l), the owner half of Polaris's acknowledge scope (22m), the baseline automations
seed (`jobs/seedBaselineAutomations.ts`, re-based on Charon's endpoint conditions and system
events), and the `/integrations.html?id=` deep link a conflict row carries. About three hundred
bare Polaris rule numbers in the ported comments and test titles were rewritten as "polaris
rule N", or as the Charon clause they became with the Polaris number beside it. Still not
carried, for want of Charon data: telemetry / metric triggers, down detection by missed polls,
path checks, forecasts, dependency-down, email charts, script / reboot actions, region and tag
recipients, the directory (GAL) sync of the address book, and the mobile app.

### Tests

`tests/unit/notificationEngine.test.ts`, `tests/integration/notificationEngine.test.ts`,
`tests/unit/notificationChangeTypes.test.ts`, `tests/unit/postureChangeEvent.test.ts`,
`tests/integration/alertRenameFollow.test.ts`, `tests/unit/seedBaselineAutomations.test.ts`,
`tests/unit/integrationsDeepLinkDom.test.ts`.

<a id="rule-22a"></a>
## Rule 22a — An automation alerts only about an endpoint that can still trigger

### The decision

Polaris rule 37 makes "is this device being polled?" the one alerting gate. Charon has no
polling, maintenance or silence; the only state in which an endpoint can no longer produce a
fresh reading or event of its own is `revoked`. `isSuppressedForNotifications()` therefore
reads `status === "revoked"`, and `clearSuppressedAlerts()` runs at the start of every tick so
a revoked endpoint's live alerts end rather than escalate forever.

2026-12-10, with endpoint maintenance restored (rule 22k): an open maintenance window is the
second state in which an endpoint is out of scope — Polaris's own maintenance half of rule 37.
`isSuppressedForNotifications()` reads revoked OR an open `AssetMaintenanceWindow`; a window
retires only the endpoint's DOWN alerts (being down is the plan) and freezes the rest, which
may recover only on evidence the agent reported after the window opened.

### Tests

`tests/unit/notificationSuppressionSweep.test.ts`, `tests/unit/notificationEngine.test.ts`,
`tests/unit/maintenanceScheduleService.test.ts`.

<a id="rule-22b"></a>
## Rule 22b — The more specific automation wins on the same trigger

### The decision

Carried verbatim from polaris rule 18: a fleet-wide "endpoint offline" rule and a
"Linux servers offline" rule must not both mail about the same server. Specificity is
`scopeRank()` over the `SCOPE_RANK` ladder (all endpoints < device kind < OS < device manager
< domain < tag < subnet < bound user < hostname); only automations with
the same `triggerSignature` shadow each other.

### Tests

`tests/unit/notificationCarveOut.test.ts`, `tests/unit/notificationSpecificity.test.ts`,
`tests/unit/specificity.test.ts`, `tests/unit/rulesMatchingAssetCarveOut.test.ts`.

<a id="rule-22c"></a>
## Rule 22c — A hold counts readings, and a reading is one engine tick

### The decision

Polaris counts holds in polls (rules 19, 66) because it samples devices. Charon keeps no
series, so "for 3 polls" had to mean something: it means three consecutive engine ticks
(60 s each) on which the current-state value met the condition. Severity bands keep Polaris's
shared hold and its descent rule (19(a)).

### Tests

`tests/unit/notificationSeverityBands.test.ts`, `tests/unit/notificationCadence.test.ts`,
`tests/unit/metricSeverityTiers.test.ts`.

<a id="rule-22d"></a>
## Rule 22d — The record of a sent alert email never raises or resets an automation

### The decision

Carried from polaris rule 106. Every sent email is filed as a `notification.email_sent` Event
on the endpoint (To / Cc named, Bcc counted), and that action is excluded from the event tail,
so an "any event on this endpoint" automation cannot feed on its own mail.

### Tests

`tests/unit/notificationDeliveryService.test.ts`, `tests/unit/notificationEngine.test.ts`.

<a id="rule-22e"></a>
## Rule 22e — A grouped alert is one live alert per group key; a disabled group governs nothing

### The decision

Carried from polaris rules 75, 75(b) and 193. The partial unique index
`notifications_group_key_live` (migration `20261210000000_notifications`) is the database's
guarantee of one live alert per group key, so two engine ticks racing cannot open two. A
disabled group's folded alerts are retired and its members alert alone; `minFailingPercent`
only gates opening.

### Tests

`tests/unit/alertGrouping.test.ts`, `tests/unit/alertGroups.test.ts`,
`tests/integration/alertGroupEngine.test.ts`, `tests/integration/alertGroupDisabled.test.ts`,
`tests/integration/alertGroupClone.test.ts`.

<a id="rule-22f"></a>
## Rule 22f — How a person is reached is theirs, not the automation's

### The decision

Carried from polaris rule 39. The preference lives on the account (`User.notificationPreference`),
is set from the account menu, and touches only the caller's own row (the routes need just
`alerts:read`, the same key push enrollment needs). An automation can only opt in to
honouring it; it routes between transports and never silences a recipient.

### Tests

`tests/unit/notificationPreference.test.ts`, `tests/unit/notificationPreferenceService.test.ts`,
`tests/unit/notificationRecipientService.test.ts`, `tests/unit/pushEmailFallback.test.ts`.

<a id="rule-22g"></a>
## Rule 22g — Delivery secrets are sealed, masked and follow their destination

### The decision

Polaris seals channel secrets and api_call headers in a Prisma extension (polaris 114(h)).
Charon seals explicitly with `crypto.ts`, as for every other secret (rule 3): the channel
service seals its config's secret fields, and `actionHeaderMask` seals api_call headers on
the rule, the group and the delivery row. A masked value echoed back is restored only while
the destination (SMTP host, webhook / api URL) is unchanged (rule 11a).

### Tests

`tests/unit/notificationChannelService.test.ts`, `tests/unit/actionHeaderMask.test.ts`,
`tests/unit/apiCallChannel.test.ts`.

<a id="rule-22h"></a>
## Rule 22h — "My conflicts" is a view preference on the account

### The decision

Polaris 141(g) scopes "my conflicts" by the caller's tags. Charon roles carry no tags, so
ownership is what the caller created: the enrollment code or push deployment that brought an
endpoint in, or the policy behind a `charon-<name>` object. The choice is stored on the account
so the Events badge, the sidebar dot and the slide-in agree; an API token has no account and
counts everything.

### Tests

`tests/unit/conflictService.test.ts`, `tests/integration/conflictService.test.ts`,
`tests/unit/eventsAlertsPanelDom.test.ts`.

<a id="rule-22i"></a>
## Rule 22i — The engine, delivery drain and escalation sweep run once, on the leader

### The decision

Rule 5 applied to the three new jobs. Two nodes evaluating would open duplicate alerts and send
every email twice; an overlapping tick would do the same on one node. `defineJob()` gives each
job a first-run delay, an interval and an in-flight skip, and does nothing until `app.ts`
starts it on leadership.

### Tests

`tests/integration/notificationEngine.test.ts` (ticks through `tests/integration/_engineTick.ts`),
`tests/unit/notificationDelivery.test.ts`, `tests/unit/notificationEscalationService.test.ts`.


<a id="rule-22j"></a>
## Rule 22j — Quiet time withholds the send, never the alert — and what it withheld is reported when it ends

### The decision

Restored from Polaris (polaris 92, with its hold mechanics 44 and recipient exceptions 120)
as close to verbatim as Charon's data allows. An operator wants nights and weekends without
pages for alerts that can wait, without losing the alerts: the alert is still raised and shows
in the Alerts panel, only who hears about it — and when — changes. Each kind of
people-facing send is held on its own (the fire, its reminders, an escalation tier, its
reminders), so a critical automation can page live while a warning waits for morning; an
automation can ignore the global schedules entirely. When the stretch ends one summary email
per reader lists what is still outstanding (or confirms nothing was), so silence is never
mistaken for health.

Charon's divergences: the scope a global schedule matches is the endpoint's facts
(`ENDPOINT_SCOPE_SELECT`), not Polaris's asset relations; summary recipients are users, roles
and addresses only, since Charon has no regions, tag routing or address book; the summary
channel's sealed config is opened at send (rule 22g); Polaris's legacy `repeat.quiet`
promotion and its migration are not carried — Charon never stored that shape.

### Tests

`tests/unit/quietTime.test.ts`, `tests/unit/quietTimeConfig.test.ts`,
`tests/unit/quietTimeHoldService.test.ts`, `tests/unit/quietTimeHoldResolve.test.ts`,
`tests/unit/quietTimeHoldAtFire.test.ts`, `tests/unit/quietTimeRecipientExceptions.test.ts`,
`tests/unit/quietTimeSummary.test.ts`, `tests/unit/quietTimeSummaryService.test.ts`,
`tests/unit/notificationRepeat.test.ts`, `tests/unit/notificationEscalationService.test.ts`,
`tests/unit/quietTimeEditorDom.test.ts`, `tests/unit/quietTimeSettingsDom.test.ts`.

<a id="rule-22k"></a>
## Rule 22k — Maintenance pauses alerting about an endpoint, and nothing else

### The decision

Polaris rule 80 lets an operator say "this device is being worked on" so planned downtime does
not page anyone. Charon carries the schedules, realized windows and holds close to verbatim,
scoped to endpoints, with three deliberate cuts:

- **Alerting only.** Polaris parked a device's status for the window; Charon's
  `Endpoint.status` drives tags, posture and enforcement, so a window must never touch it —
  maintenance is read only by the notification engine (scope gate, freeze, event-time gate,
  down-alert retirement) and the escalation sweep.
- **No dependents, path checks or status criteria.** Charon has no topology, so
  `suppressChildren` and path checks are gone; criteria over `status` would let a window
  select on the very state it is meant to silence, so it is refused.
- **Holds cover the agent's own operations.** An upgrade, reinstall or uninstall stops the
  agent on purpose. The hold is taken in the synchronous half (before the runner stops the
  service), released when the agent reattaches or the operation ends, and expires on its own if
  that release is lost. A hold is best-effort; failing to take one never blocks the operation.

Down alerts retire because being down is the plan; anything else freezes, because a posture
or tag fault reported before the window is still a fault — it may recover only on a reading the
agent sent after the window opened (`lastSeenAt` ≥ window start), never on stale state. An
Event the agent emitted inside a window is dropped even when the tail reads it after the window
closed (event-time spans, inclusive, no grace).

Ownership follows rule 22(h)'s "mine": a write-level operator edits only the schedules they
created over endpoints they enrolled; endpoint filters (criteria) can reach endpoints the
caller does not own, so saving one needs fullwrite.

### Tests

`tests/unit/maintenanceScheduleService.test.ts`, `tests/unit/agentDeployMaintenanceHold.test.ts`,
`tests/unit/notificationSuppressionSweep.test.ts`, `tests/unit/assetsMaintenanceEditMode.test.ts`,
`tests/integration/maintenanceSchedules.test.ts`.

<a id="rule-22l"></a>
## Rule 22l — The address book routes alerts to manual contacts; ownership is per row

### The decision

Polaris's address book is restored so an automation can page an address that has no Charon
account — a distribution list, an on-call rotation, a vendor NOC — and, through
`recipientAssetContacts`, "whoever is responsible for this endpoint" instead of a hand-picked
list. Polaris also syncs the organization's directory (GAL) into the book and lets an operator
adopt a synced row; Charon does not port that (no `DirectoryContactSource`, no live directory
lookup), but keeps the `origin` column and its provenance vocabulary so a sync could slot in
without a reshape. Region and tag recipient kinds are left out because Charon operators carry no
region or scope tags.

The fire path was designed for 2000 endpoints: resolving "responsible contacts" scales with the
number of contacts that own something, never with the fleet — one cached contact read and at
most one endpoint read per alert, and only for an action that opted in. The editor's preview is
the one fleet read, operator-triggered and debounced.

Ownership follows polaris 43(c): `contacts` write lets a caller curate the rows they created;
Full Read-Write curates anyone's. The client hides Edit / Delete on rows the server would 403.

### Tests

`tests/unit/contactService.test.ts`, `tests/unit/notificationAssetContacts.test.ts`,
`tests/unit/addressBookDom.test.ts`, `tests/unit/automationRecipientPills.test.ts`,
`tests/unit/automationRecipientGroups.test.ts`, `tests/unit/notificationTypesActions.test.ts`.

<a id="rule-22m"></a>
## Rule 22m — Acknowledging or clearing an alert reaches only the endpoints you brought in, below Full Read-Write

### What happened

2026-12-10. The first port let any `alerts:write` caller acknowledge or clear every alert,
because Polaris's write scope (polaris rule 141(e)) is built from the caller's tags and Charon
accounts carry none. The owner asked for the closest faithful equivalent rather than dropping
the scope.

### Why it happened

Polaris's 141(e) has two halves: Read-Write reaches the records the caller OWNS, widened by
the records that carry one of the caller's tags; Full Read-Write reaches everything. Only the
tag half depends on something Charon lacks. Charon already has a notion of ownership for
endpoints — the invitation code or agent deployment that brought an endpoint in names its
creator, and rule 22(h)'s "My conflicts" is built on it.

### The decision

Carry the owner half verbatim and drop the tag half. Alternatives considered and rejected:

- **The bound user's own endpoints.** The person bound to a laptop is the end user, not the
  operator acknowledging its alert; an operator account and a directory user are different
  identities in Charon.
- **Directory-group / custom-group scope.** Charon's directory groups produce ZTNA tags on
  endpoints, but an operator account has no group membership of its own (SSO group mappings
  only choose a role), so there is nothing to intersect with.
- **A role-only scope (keep `alerts:write` = every alert).** Faithful to nothing: it is the
  divergence this clause removes.

Consequences: the built-in Operator role (alerts write) can acknowledge and clear alerts on the
endpoints it enrolled or push-deployed; acknowledging anything else, or an alert naming no
endpoint (an integration or user event), needs Full Read-Write (Administrator). An API token
owns nothing (the 22(h) convention), so only a token whose role holds `alerts` fullwrite can
acknowledge. The ack page shows its existing "your account can't acknowledge" card on a 403,
and the Alerts slide-in hides the verbs on rows the caller cannot reach.

### Tests

`tests/unit/alertAckScope.test.ts`, `tests/integration/alertAckRoute.test.ts`.
