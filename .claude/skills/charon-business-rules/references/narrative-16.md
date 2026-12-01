<a id="rule-16"></a>
## Rule 16 — A device's facts are its own assertions

### What happened

The first live push deployment of the Go agent (2026-12-01, two Linux hosts on the dev stack)
showed that servers could not be segmented at all: every tag source resolved through the
BOUND USER (directory group, OU, custom group) or posture, and a server has no bound user. A
web server and a database server could only ever hold the same posture tag, so a policy
"web → db" could not be written.

Device-based tag sources were added (branch `worktree-dev`): hostname pattern, operating
system, server / workstation, managed-by (Intune / AD / Satellite / Arc), the device's
directory computer object (group, OU), and manual assignment. The agent gained
`agent/internal/devicefacts` and reports `{ kind, domain, managedBy }` on its heartbeat.

### Why it matters

A tag is network access. A user-derived tag rests on an authentication (rule 15). A
device-derived tag rests on what the agent SAYS — and the agent runs on a machine whose
administrator can rename it, edit a registry value or drop a file. Root on `web01` can make
it report `db01`. So a hostname-sourced tag hands the decision to whoever administers the
host, which is acceptable for most server fleets (root on a server already owns that
server's network identity) and is not acceptable everywhere.

The directory computer object does not escape this: it is found by the reported hostname.

### The decision

- **Say so, in the code and the UI path**: `matchDeviceSource()` documents that only
  `device_manual` is not asserted. Manual assignment — an operator naming one enrolled
  endpoint — is the source to use where a host must not be able to claim a tag.
- **A rename is visible.** `recordHeartbeat()` writes a warning Event when an enrolled
  endpoint's hostname changes, with the old and new names and the source address.
  Legitimate renames happen; silent ones must not.
- **A tag never outlives its fact.** A changed hostname, OS or fact set reconciles the
  endpoint at once.
- **Refs are validated at the door** (`normalizeSourceRef()`): a hostname pattern is letters,
  digits, dot, hyphen, underscore, `*`, `?`; one that matches every host is refused; kind and
  managed-by are closed lists. Patterns are globs matched by the linear matcher in
  `utils/wildcard.ts`, never compiled to a regex.
- **Facts are closed vocabularies on the wire too**: the heartbeat schema accepts only the
  known kinds and managers, and `parseDeviceFacts()` drops anything else on read.
- Rejected: pinning the hostname at enrollment and ignoring later changes. It breaks
  legitimate renames and re-imaging, and the enrollment hostname is asserted too.
- Not done yet: cross-checking the reported identity against something the server learned
  independently (the push-deployment target, an Arc or Intune inventory record). That is the
  natural next strengthening.

### Tests

- `tests/unit/deviceTagSources.test.ts` — each kind's match and non-match, ref validation,
  a device source needs no bound user, user and device group sources never cross, the
  directory lookup runs only when used, a rename is audited, unchanged facts change nothing.
- `agent/internal/devicefacts/*_test.go` — only known values are sent; "unmanaged" is an
  empty array.

**2026-12-01 — Azure Arc sources.** `device_arc_tag` and `device_arc_resource_group` take
their VALUE from Azure: an administrator on the host cannot edit the machine's Azure tags or
move it to another resource group. That makes them stronger than `device_kind` or
`device_managed_by`, but not independent of the agent — the endpoint is joined to its Arc
record by the hostname it reports (`tagService → gatherDeviceDirectory()`), so a host that
reports another machine's name takes that machine's Arc tags, exactly as it would take its
directory group. The rule therefore still applies to them. Two Arc machines with the same
short name match nothing rather than merging.
