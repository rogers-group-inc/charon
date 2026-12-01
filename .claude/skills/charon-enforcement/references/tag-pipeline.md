# The tag pipeline

Moved verbatim from ARCHITECTURE.md § 5.

1. **Discover** (integrationService.discoverDirectory) writes DirectoryObject
   rows from AD/Entra (read-only).
2. **Define** Tags + TagSources (and CustomGroups) via the UI.
3. **Bind** a user to a device on agent login (verificationService) → sets
   `endpoint.boundUserKey`.
4. **Reconcile** (tagReconciler.reconcileEndpoint): `computeEffectiveTags()`
   resolves the endpoint's tags from facts (user memberOf / OU / custom-group
   membership / posture, and the device's own hostname / OS / kind / manager /
   directory computer object / manual assignment), diffs against EndpointTag, applies the delta, and
   enqueues `enforcementSync` on change.
5. **Enforce** (fortinetEnforcementService): renders the delta into FortiGate
   CMDB ops (dry-run unless the integration's enforce toggle is ON).

Triggers for reconcile: agent login/logout, posture change, a heartbeat whose hostname / OS /
device facts changed, directory sync, tag/source edit (fleet-wide), manual `/tags/reconcile`.

## Source matching (`src/services/tagService.ts → computeEffectiveTags()`)

| Source kind | Matches when |
|---|---|
| `directory_group` | the bound user is a member of the group (memberOf DN / group externalId) |
| `directory_ou` | the bound user's DN sits under the OU's DN |
| `custom_group` | the bound user is in the resolved custom-group member set |
| `posture` | the endpoint's PostureState equals the source ref |
| `device_hostname` | the reported hostname (or its first label) matches the glob, case-insensitively |
| `device_os` | the ref is a platform (`linux` / `windows` / `darwin`) equal to `osPlatform`, or a glob matching `osVersion` ("AlmaLinux 9*") |
| `device_kind` | `deviceFacts.kind` equals `server` / `workstation` |
| `device_managed_by` | `deviceFacts.managedBy` contains the ref; `none` matches a host with no manager detected |
| `device_directory_group` / `device_directory_ou` | the device's computer object (DirectoryObject kind `device`, matched by short hostname) is in the group / under the OU |
| `device_manual` | the ref is this endpoint's id (an operator's explicit assignment) |
| `device_arc_tag` | the endpoint's Azure Arc record carries the Azure tag: `key=value` (key case-insensitive, value exact) or `key` alone (any value) |
| `device_arc_resource_group` | the endpoint's Azure Arc record sits in that resource group (case-insensitive) |

The device sources need no bound user — they are what tells one server from another. All but
`device_manual` rest on what the agent reports (business rule 16). The directory lookup runs
only when some enabled tag has a directory or Arc device source, and it is one query for
both (`tagService → gatherDeviceDirectory()`).

The Arc record is the mirrored Arc machine (DirectoryObject kind `device`,
`attributes.source = "azurearc"`) whose name equals the endpoint's short hostname. Exactly one
must match: two Arc machines with one name match nothing, so one machine's Azure tags are
never applied to another. An Arc record is never read as a computer object, and a computer
object never as an Arc record.

Each effective tag carries `reasons[]` — the audit breadcrumb stored on EndpointTag.

## Segmentation policies and the agent's own view

Tags are also the vocabulary of **micro-segmentation**. A `Policy` is source tag → destination
tag over `ServiceObject`s, allow or deny (`src/services/policyService.ts`), with `targets`
saying where it is enforced: the endpoints' host firewalls (via the agent), Fortinet, or both.

| Stage | What happens | State today |
|---|---|---|
| define | policy / service-object CRUD (`/policies`, `/service-objects`, `policies` key) | live |
| resolve | `policyService → resolvePoliciesForTags()` — the enabled policies naming a tag the endpoint holds; an "any" side never pulls an endpoint in | live |
| deliver | `GET /agents/state` (`agentStateService`) + the `refresh-state` WebSocket nudge after a reconcile change, a policy / service edit, or a binding change | live |
| show | `charon-agent tags` / `policies` on the host | live |
| enforce on the host | Linux: the agent writes its own `inet charon` nftables table from the policies it is the DESTINATION of — a service named by an allow policy is reachable only by the allowed tags' addresses (`peers`), everything else is untouched; inbound only | live on Linux, **per endpoint and off by default** (`hostEnforcementMode = monitor`; `PATCH /endpoints/:id/host-enforcement`, `enforcement` fullwrite). Windows / macOS report `unsupported` |
| enforce on Fortinet | `charon-*` policy / service objects | **not built** |

Delivering a policy enforces nothing (business rule 14); enforcing is a separate, per-endpoint
switch with its own guards — own table only, restrict-never-open, always-allow networks,
rollback, a local hold (business rule 17). When a tag's membership or a member's address
changes, the destination hosts enforcing against that tag are nudged once
(`hostEnforcementService → schedulePeerRefresh()`). The agent can already READ the host
firewall (`charon-agent firewall show`; nftables on Linux, Windows Defender Firewall on
Windows) and marks which objects are Charon's — the same ownership boundary rule 1 draws on
Fortinet.
