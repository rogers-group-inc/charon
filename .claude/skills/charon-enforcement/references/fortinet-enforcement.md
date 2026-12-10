# Fortinet enforcement architecture

Moved verbatim from ARCHITECTURE.md § 6.

- One `charon-<tag>` dynamic address group per tag; one `charon-ep-<shortId>`
  address per endpoint (its current IP); membership = endpoint holds tag.
  Policies reference `charon-<tag>` groups.
- `applyEndpointDelta(endpointId, added, removed)` iterates enforcement-capable
  integrations. `dry_run` records EnforcementState (status `dry_run`) + Event +
  metrics, writes nothing. `enforce` (direct FortiGate) reads the charon-owned
  group's member set, applies the new set idempotently, records `in_sync`/`error`.
- **FMG enforce stays dry-run** for now (no half-applied policy package).
- Ownership invariant: only `charon-*` objects are created/edited.
- Concurrency/scale: direct-FortiGate ~20 concurrent; FMG-proxied serialized
  (~1). Retry/backoff + TLS-verify toggle in `httpClient.ts`.

## Turning enforcement on

`PATCH /integrations/:id/enforcement` (`enforcement` fullwrite) →
`src/services/enforcementModeNotifyService.ts → changeIntegrationEnforcementMode()` →
`src/services/fortinetEnforcementService.ts → setEnforcementMode()`. Both directions open the
mode-change dialog with an **Email notifications** box; the install's notification policy
(business rule 23, Endpoints → Enforcement notifications) can require an email — a change sent
with no recipients takes the policy's list or is refused 400 before anything is written — and
never changes what is written; the email goes after the write and a failed send never rolls it
back. The host switch (`PATCH /endpoints/:id/host-enforcement`) goes the same way through
`changeHostEnforcementMode()`. The UI confirms loudly;
**flipping a production integration to `enforce` requires human review** (rule 2). The drift
surface on the Integrations page reads EnforcementState `status`
(`GET /integrations/:id/enforcement-state`) and `refreshDriftCounts()` feeds
`charon_enforcement_drift`.

## FortiManager ↔ standalone FortiGate

The two integrations are paired surfaces talking to the same FortiOS fleet over different
transports. A feature added to one path is evaluated for the other in the same change; skip
parity only when the feature is structurally FMG-only (ADOM scoping, policy-package install,
FMG-proxy concurrency).

## Events the automation engine reads (business rule 22)

Automations (the notification engine) trigger on Events, so enforcement and endpoint Events
are part of its contract — renaming or dropping one breaks `CHANGE_TYPE_ACTIONS`
(`src/services/notificationTypes/triggers.ts`):

- `enforcement.error` carries `details.endpointId` (`fortinetEnforcementService`), so an error
  on an endpoint's address object is attributed to that endpoint.
- `endpoint.posture.changed` — logged by `postureService` when an evaluation moves
  `postureState`.
- `endpoint.hostname_changed` — after it, `agentHeartbeatService` renames the endpoint's live
  alerts (`alertRenameService → followAssetRename()`).
- `conflict.retry` — an operator re-queued a drifted / failed enforcement object from the
  Events page conflicts (`conflictService → retryEnforcementConflict()`; never leaves dry-run).
- `notification.*` (triggered, acknowledged, cleared, auto_cleared, escalated, email_sent, …),
  `notification_rule.*`, `alert_group.*`, `notification_channel.*` — the engine's own audit;
  `notification.email_sent` never feeds an automation (rule 22d).

The Events page conflicts view reads `EnforcementState` (`status` drift / error) live; nothing
is stored about a conflict.
