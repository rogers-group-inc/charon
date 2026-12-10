# Touches — tags, reconcile, custom groups, policies, posture, enforcement

Per-service touches (What it owns / Public API / Cross-service deps / Used by / Invariants /
When changing this). Owns / Reads / Used by / Invariant / When-changing text moved verbatim
from TOUCHES.md. Code references are `path/file.ts → symbolName()` — grep the symbol.

## services/tagService.ts

**What it owns:** Tag, TagSource, EndpointTag; effective-tag computation (shared with
tagReconciler), including the device_* source matching and source-ref validation.
**Public API:** `computeEffectiveTags`, `listTags`, `createTag`, `updateTag`, `deleteTag`,
`addSource`, `removeSource`, `matchDeviceSource`, `normalizeSourceRef`, `parseDeviceFacts`,
`shortHostname`, `isDeviceSourceKind`, `TAG_SOURCE_KINDS`, `USER_SOURCE_KINDS`,
`DEVICE_SOURCE_KINDS`, `MANAGED_BY_VALUES`; types `EffectiveTag`, `DeviceFacts`,
`DeviceContext`, `DeviceKind`, `ManagedBy`, `DeviceSourceKind`, `TagSourceKindName`.
**Cross-service deps:** Reads Endpoint (boundUserKey, postureState, hostname, osPlatform,
osVersion, deviceFacts), DirectoryObject (users and devices), CustomGroup;
`customGroupService → resolveGroupMembers()`; `utils/wildcard → compileGlob()`;
`eventService → logEvent()`.
**Used by:** `src/api/routes/tags.ts` (CRUD + sources), `src/services/tagReconciler.ts`,
`agentHeartbeatService` (`parseDeviceFacts`), `src/api/routes/agents.ts` (`MANAGED_BY_VALUES`);
enforcement via the enforcement-sync payload.
**Invariants:**
- EndpointTag is the materialized truth; always reconcile after a trigger rather than mutating
  it directly.
- The `charon-` Fortinet prefix is never stored on a Tag name (rule 1).
- The Azure Arc sources (`device_arc_tag`, `device_arc_resource_group`) read the endpoint's
  mirrored Arc record in the same single lookup as the computer object
  (`gatherDeviceDirectory()`); two Arc records with one name match nothing.
- Device sources trust what the agent reports, except `device_manual` (rule 16); a user's
  directory group never tags through a device source or the reverse.
- The device directory lookup runs only when an enabled tag has a directory device source.
**When changing this:**
- A new TagSourceKind needs the enum + migration, `matchDeviceSource` / `computeEffectiveTags`,
  `normalizeSourceRef`, `TAG_SOURCE_KINDS` (the route schema reads it), the UI source modal
  (`public/tags.html`, `public/js/tags.js → REF_TEXT` / `srcLabel`), and the matching table in
  `charon-enforcement` → tag-pipeline.md.
- A new device FACT also needs `agent/internal/devicefacts`, the heartbeat schema in
  `src/api/routes/agents.ts`, `parseDeviceFacts`, and an `agent/VERSION` bump.
- `computeEffectiveTags` runs per endpoint inside `reconcileAll` — at 2000 endpoints anything
  added here runs 2000 times per tag edit; keep it to indexed lookups.
---

## services/tagReconciler.ts

**What it owns:** recomputing one endpoint's effective tag set and applying the delta to
EndpointTag.
**Public API:** `reconcileEndpoint`, `reconcileAll`; type `ReconcileResult`.
**Cross-service deps:** `tagService → computeEffectiveTags()`; `eventService → logEvent()`
(breadcrumb); publishes `QUEUES.enforcementSync` (`src/jobs.ts → publish()`);
`agentChannelService → publishStateRefresh()`.
**Used by:** `src/jobs/tagReconcileJob.ts` (worker consumer), `src/api/routes/tags.ts`
(`POST /tags/reconcile`), `src/services/integrationService.ts` (after directory discovery).
**Invariants:**
- Idempotent: diff desired vs stored EndpointTag, apply the delta, publish `enforcementSync`
  only on change.
- Ownership-scoped by construction: only Charon's own EndpointTag/Tag rows are touched here.
- On a change it also pushes `refresh-state` to that endpoint's agent
  (`agentChannelService → publishStateRefresh()`), after the enforcement publish.
**When changing this:** keep the "enqueue only on change" property — an unconditional publish
turns every login into a Fortinet write attempt.

---

## services/customGroupService.ts

**What it owns:** CustomGroup CRUD and membership resolution (explicit members ∪ rule matches
over DirectoryObject attributes).
**Public API:** `userMatchesRules`, `resolveGroupMembers`, `listGroups`, `createGroup`,
`updateGroup`, `deleteGroup`; types `RuleOp`, `Condition`, `RuleSet`.
**Cross-service deps:** `eventService → logEvent()`.
**Used by:** `src/api/routes/groups.ts`, `src/services/tagService.ts` (custom_group sources).
**Invariants:** `userMatchesRules` is pure (no DB) — it is what `tests/unit/customGroupRules.test.ts`
pins.
**When changing this:** a new rule `op` needs `RuleOp`, `userMatchesRules`, the route Zod
schema and the groups UI rule builder. A membership change should be followed by a reconcile of
affected endpoints — TODO: populate when the group-edit → reconcile trigger is wired.

---

## services/policyService.ts

**What it owns:** segmentation-policy CRUD and resolving which policies involve an endpoint.
**Public API:** `listPolicies`, `createPolicy`, `updatePolicy`, `deletePolicy`, `policyRole`,
`resolvePoliciesForTags`, `resolveEndpointPolicies`; types `PolicyInput`, `PolicyUpdate`,
`PolicyAction`, `PolicyTargets`, `PolicyRole`, `ResolvedPolicy`.
**Cross-service deps:** `eventService → logEvent()`;
`agentChannelService → publishStateRefreshForTags()`.
**Used by:** `src/api/routes/policies.ts`; `agentStateService → getEndpointState()`.
**Invariants:**
- Intent only — nothing here writes a firewall (rules 2, 14). Namespaced `charon-*` at the
  Fortinet boundary only (rule 1).
- A policy names a tag on at least one side; never "any → any".
- Only a NAMED tag involves an endpoint (`policyRole()`): `any → db` does not fan out to the
  fleet.
- Every write notifies the endpoints of the tags the policy LEFT as well as the ones it holds.
**When changing this:** a new field an agent must see goes into `ResolvedPolicy`,
`agentStateService → computeRevision()` and `agent/internal/transport/client.go → StatePolicy`
together (bump `agent/VERSION`). `tests/unit/segmentationPolicy.test.ts`.

---

## services/serviceObjectService.ts

**What it owns:** the named protocol/port sets policies reference.
**Public API:** `listServiceObjects`, `createServiceObject`, `updateServiceObject`,
`deleteServiceObject`, `normalizePorts`, `resolvePorts`; types `ServiceObjectInput`,
`ServiceProtocol`.
**Cross-service deps:** `eventService → logEvent()`;
`agentChannelService → publishStateRefreshForTags()`.
**Used by:** `src/api/routes/serviceObjects.ts`.
**Invariants:** `ports` is canonical — digits, commas, hyphens — because it is rendered into
firewall rules; tcp / udp need ports, icmp / any have none; an object a policy uses cannot be
deleted; a protocol / port change notifies the endpoints of every policy using it.
**When changing this:** a new protocol needs the `ServiceProtocol` enum, the agent's
`StateService`, and both enforcement renderers.
---

## services/postureService.ts

**What it owns:** posture evaluation + ingest.
**Public API:** `getPosturePolicy`, `setPosturePolicy`, `evaluatePosture`, `ingestPosture`;
types `PostureState`, `PostureRaw`, `PosturePolicy`.
**Cross-service deps:** Reads/writes Endpoint.posture/postureState; Setting `posture.policy`.
**Used by:** `src/api/routes/agents.ts` (`POST /agents/posture`), `src/api/routes/agentsWs.ts`.
**Invariants:** `evaluatePosture` is what `tests/unit/posture.test.ts` pins.
**When changing this:** a posture state change must enqueue a reconcile (the posture tag source
depends on it).

---

## services/fortinetEnforcementService.ts

**What it owns:** EnforcementState; all Fortinet CMDB writes.
**Public API:** `addrGroupName`, `endpointAddressName`, `applyEndpointDelta`,
`refreshDriftCounts`, `setEnforcementMode`.
**Cross-service deps:** Reads Integration (enforcementMode + decrypted config via
`integrationConfig → decryptConfig()`), Endpoint.currentIp; `fortigateService → fgGet()` /
`fgWrite()`; `eventService → logEvent()`; metrics `recordEnforcementApply`,
`setEnforcementDrift`.
**Used by:** `src/jobs/enforcementSyncJob.ts` (enforcer role), `enforcementModeNotifyService →
changeIntegrationEnforcementMode()` (`PATCH /integrations/:id/enforcement`, with its rule 23
email).
**Invariants:** ownership scoping (rule 1), dry-run default (rule 2). FMG enforce is
intentionally dry-run-only until the policy-package install is completed.
**When changing this:** keep dry-run and enforce branches symmetric (same
EnforcementState/Event/metrics shape); never widen scope past `charon-*`. FortiManager and
standalone FortiGate are paired surfaces — a feature added to one path is evaluated for the
other in the same change.

---

## services/hostEnforcementService.ts

**What it owns:** the server side of host-firewall enforcement — the per-endpoint switch
(`Endpoint.hostEnforcementMode`), the always-allow networks (Setting
`hostEnforcement.alwaysAllow`), the peer address sets a destination host needs, the debounced
fan-out when memberships or addresses change, and the agent's enforcement reports.
**Public API:** `setHostEnforcementMode`, `getAlwaysAllow`, `setAlwaysAllow`,
`invalidateAlwaysAllow`, `normalizeCidr`, `parseAlwaysAllow`, `resolvePeerAddresses`,
`peerTagsOf`, `endpointsDependingOnTags`, `schedulePeerRefresh`, `flushPeerRefresh`,
`schedulePeerRefreshForEndpoint`, `recordEnforcementReport`, `ALWAYS_ALLOW_SETTING_KEY`,
`MAX_ALWAYS_ALLOW`, `MAX_PEERS_PER_TAG`, `ENFORCEMENT_STATUSES`; types `HostEnforcementMode`,
`EnforcementStatus`, `EnforcementReport`.
**Cross-service deps:** `agentChannelService → publishStateRefresh()`;
`settingsStore → createSettingStore()`; `eventService → logEvent()`
(`host_enforcement.mode.changed`, `.always_allow.changed`, `.applied`, `.rolled_back`,
`.error`, `.held`). Reads EndpointTag, Policy; writes Endpoint, Setting.
**Used by:** `enforcementModeNotifyService → changeHostEnforcementMode()` (the switch, with its
rule 23 email), `src/api/routes/endpoints.ts` (always-allow),
`src/api/routes/agents.ts` (`POST /enforcement`; an address change on heartbeat),
`agentStateService → getEndpointState()` (peers, always-allow), `tagReconciler` (membership
changes).
**Invariants:** business rule 17. Monitor is the default and only the fullwrite-gated switch
changes it; only literal addresses become peers; an allow-everything network is refused; a
report never changes mode or policy; an outage reading always-allow answers none.
**When changing this:** the state shape is hand-mirrored in
`agent/internal/transport/client.go → StateResponse` and consumed by the agent's planner
(`agent/internal/firewall`) — change both and bump `agent/VERSION`. Scale-check the fan-out:
`schedulePeerRefresh` exists because a fleet reconcile changes thousands of memberships.
`tests/unit/hostEnforcement.test.ts`.
