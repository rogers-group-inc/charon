# Domain model — tags, tag sources, effective tags, policies, enforcement state

## Definitions and invariants

- **Tag** — a named ZTNA tag. Membership = union of its **TagSource** rows + posture. `name`
  never carries the `charon-` prefix; it is applied only at the Fortinet boundary (business
  rule 1).
- **TagSource** — maps a source to a Tag: `kind` ∈ TagSourceKind. Unique on `(tagId, kind,
  ref)`. Two families:
  - **user** sources resolve through the endpoint's bound user — `directory_group` /
    `directory_ou` (`ref` = the DirectoryObject.externalId or DN), `custom_group` (`ref` = the
    customGroupId) — plus `posture` (`ref` = a PostureState).
  - **device** sources resolve from the endpoint itself, so a server nobody signs in to can be
    tagged: `device_hostname` (a glob), `device_os` (a platform or a glob on the OS name),
    `device_kind` (server | workstation), `device_managed_by` (intune | ad | satellite | arc |
    none), `device_directory_group` / `device_directory_ou` (the device's computer object,
    matched by short hostname), `device_manual` (`ref` = an Endpoint id), and the two Azure
    Arc sources: `device_arc_tag` (`ref` = `key=value`, or `key` alone for "has the tag" —
    the key compared case-insensitively, the value exactly) and `device_arc_resource_group`
    (`ref` = the resource group name, case-insensitive). The Arc sources read the machine's
    mirrored Arc record (a DirectoryObject of kind `device` with `attributes.source =
    "azurearc"`), matched by short hostname, and only when exactly ONE Arc record carries the
    name. All but `device_manual` rest on what the agent reports (business rule 16) — for the
    Arc sources the VALUE is Azure's, but the join to the record is still the reported
    hostname. Refs are validated and canonicalized when added (`tagService →
    normalizeSourceRef()`).
- **EndpointTag** — the materialized effective tag set for an endpoint, with `reasons` (audit
  breadcrumb of contributing sources). The row exists while the endpoint holds the tag. It is
  written only by the reconciler (`src/services/tagReconciler.ts → reconcileEndpoint()`) —
  always reconcile after a trigger rather than mutating it directly.
- **Policy** — a segmentation policy: who may talk to whom, by tag. `srcTagId` → `dstTagId`
  over `services` (ServiceObjects; empty = any service), `action` allow | deny, `priority`
  (lowest first, ties on name). A null tag is "any" on that side; at least one side names a tag
  (`src/services/policyService.ts → createPolicy()` / `updatePolicy()` refuse otherwise).
  `targets` says where it is enforced: `host` (the agent's host firewall), `fortinet`, or
  `both`. It is INTENT — nothing here writes a firewall: agents receive and report it (business
  rule 14) and the Fortinet render is a later phase, dry-run by default (rule 2). Namespaced
  `charon-*` at the Fortinet boundary only (rule 1). Deleting a Tag cascades to the policies
  that name it.
- **ServiceObject** — a named protocol/port set a Policy references (`https` = tcp/443).
  `protocol` ∈ ServiceProtocol; `ports` is the canonical destination-port list for tcp / udp
  ("443", "80,443", "8000-8100") and null for icmp / any
  (`src/services/serviceObjectService.ts → normalizePorts()` — digits, commas and hyphens only,
  because the string is rendered into firewall rules). `builtin` marks the seeded starter set;
  those rows are editable like any other. A service a policy uses cannot be deleted (that
  would widen the policy to "any service").
- **EnforcementState** — the desired-vs-actual record per Charon-owned Fortinet object, unique
  on `(integrationId, objectType, objectName)`; `objectType` is `addrgrp | address | policy`;
  `status` drives drift. ownerScope is implicitly "charon" (only `charon-*` objects exist here).

## Schema

```prisma
/// A named ZTNA tag. Its membership is the union of its TagSources, combined
/// with device posture. The reconciler computes each endpoint's effective tag
/// set and the enforcer mirrors it into Fortinet as `charon-<tag>` objects.
model Tag {
  id          String   @id @default(uuid())
  name        String   @unique // ZTNA tag name (the `charon-` prefix is added at the Fortinet boundary)
  description String?
  color       String?
  enabled     Boolean  @default(true)
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  sources         TagSource[]
  endpointTags    EndpointTag[]
  policiesAsSrc   Policy[]      @relation("PolicySrcTag")
  policiesAsDst   Policy[]      @relation("PolicyDstTag")

  @@map("tags")
}

/// Maps a source ({directory group | OU | custom group | posture state}) → a Tag.
model TagSource {
  id            String        @id @default(uuid())
  tagId         String        @map("tag_id")
  tag           Tag           @relation(fields: [tagId], references: [id], onDelete: Cascade)
  kind          TagSourceKind
  // For directory_group/ou: the DirectoryObject.externalId (or DN). For
  // custom_group: customGroupId. For posture: the PostureState value. For the
  // device_* kinds: see TagSourceKind.
  ref           String
  customGroupId String?       @map("custom_group_id")
  customGroup   CustomGroup?  @relation(fields: [customGroupId], references: [id], onDelete: Cascade)
  createdAt     DateTime      @default(now())

  @@unique([tagId, kind, ref])
  @@index([kind, ref])
  @@map("tag_sources")
}

/// Effective tag membership for an endpoint, computed by the reconciler. The
/// row exists while the endpoint holds the tag; removed when it no longer does.
model EndpointTag {
  id         String   @id @default(uuid())
  endpointId String   @map("endpoint_id")
  endpoint   Endpoint @relation(fields: [endpointId], references: [id], onDelete: Cascade)
  tagId      String   @map("tag_id")
  tag        Tag      @relation(fields: [tagId], references: [id], onDelete: Cascade)
  // Why the endpoint has this tag (audit breadcrumb): list of contributing
  // source descriptions.
  reasons    Json     @default("[]")
  assignedAt DateTime @default(now()) @map("assigned_at")

  @@unique([endpointId, tagId])
  @@index([tagId])
  @@map("endpoint_tags")
}

/// A Charon-managed dynamic firewall policy. Always namespaced `charon-*` at the
/// Fortinet boundary so Charon never touches operator-authored policies.
model Policy {
  id          String  @id @default(uuid())
  name        String  @unique // Charon-side name; `charon-` prefix applied on push
  description String?

  // Who may talk to whom. A null tag means "any" on that side; at least one
  // side names a tag (policyService enforces it). The tag's members are the
  // endpoints that hold it — resolved to addresses at each enforcement point.
  srcTagId String? @map("src_tag_id")
  srcTag   Tag?    @relation("PolicySrcTag", fields: [srcTagId], references: [id], onDelete: Cascade)
  dstTagId String? @map("dst_tag_id")
  dstTag   Tag?    @relation("PolicyDstTag", fields: [dstTagId], references: [id], onDelete: Cascade)

  /// The protocol/port objects the policy covers. Empty = any service.
  services ServiceObject[]

  action   PolicyAction  @default(allow)
  /// Where it is enforced (host firewall via the agent / Fortinet / both).
  targets  PolicyTargets @default(both)
  /// Evaluation order, lowest first. Ties break on name.
  priority Int           @default(100)
  enabled  Boolean       @default(true)

  createdBy String   @map("created_by")
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@index([srcTagId])
  @@index([dstTagId])
  @@map("policies")
}
/// A named protocol/port set a Policy references ("https" = tcp/443). One
/// definition feeds both enforcement surfaces: the agent's host-firewall
/// rules and (later) a `charon-*` custom service object on Fortinet.
model ServiceObject {
  id          String          @id @default(uuid())
  name        String          @unique // `charon-` prefix applied at the Fortinet boundary
  description String?
  protocol    ServiceProtocol
  /// Destination ports for tcp/udp: "443", "80,443", "8000-8100" or a mix.
  /// Null for icmp / any.
  ports       String?
  /// Seeded starter object. Editable and deletable like any other.
  builtin     Boolean         @default(false)
  createdAt   DateTime        @default(now())
  updatedAt   DateTime        @updatedAt

  policies Policy[]

  @@map("service_objects")
}

/// Desired-vs-actual sync record for a Charon-owned Fortinet object on a given
/// integration. Drives the drift surface on the Integrations page and the
/// enforcer's idempotent delta application. ownerScope is always "charon" — the
/// ownership invariant that keeps Charon from rewriting operator objects.
model EnforcementState {
  id            String      @id @default(uuid())
  integrationId String      @map("integration_id")
  integration   Integration @relation(fields: [integrationId], references: [id], onDelete: Cascade)
  // What kind of object: "addrgrp" | "address" | "policy".
  objectType    String      @map("object_type")
  // Charon-managed object name (always charon-*).
  objectName    String      @map("object_name")
  endpointId    String?     @map("endpoint_id")
  endpoint      Endpoint?   @relation(fields: [endpointId], references: [id], onDelete: SetNull)
  desired       Json        @default("{}")
  actual        Json        @default("{}")
  status        SyncStatus  @default(pending)
  lastError     String?     @map("last_error")
  lastAppliedAt DateTime?   @map("last_applied_at")
  createdAt     DateTime    @default(now())
  updatedAt     DateTime    @updatedAt

  @@unique([integrationId, objectType, objectName])
  @@index([status])
  @@index([integrationId])
  @@map("enforcement_state")
}
```

## Notes

#### Fortinet object naming

One `charon-<tag>` dynamic address group per tag; one `charon-ep-<shortId>` address per endpoint
(its current IP) — `src/services/fortinetEnforcementService.ts → addrGroupName()` /
`endpointAddressName()`. An endpoint holding a tag ⇒ its address is a member of that tag's
group.

#### EnforcementState in dry-run

A `dry_run` integration still records EnforcementState rows (status `dry_run`) plus an Event and
metrics — and writes nothing to the firewall (business rule 2).
