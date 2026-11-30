# Domain model — Server Settings registries (identification, HA enrollment, manufacturer aliases)

The models ported from polaris with the Server Settings page. Charon has **no asset inventory**:
nothing references these rows from an Endpoint yet, so every device count, usage panel and
match preview reads zero. Charon's own `Tag` (the ZTNA tag pushed to Fortinet) is a different
model — see tags-enforcement.md.

## Definitions and invariants

- **AssetTag** — the Identification tab's asset-tag registry (`asset_tags`), NOT the ZTNA `Tag`.
  `color` is `#rrggbb` or `severity:<level>`, written only via
  `src/services/assetTagService.ts → normalizeTagColor()`. `assetCondition` is the auto-assign
  device filter (validated by `src/utils/deviceFilterCondition.ts`); an empty tree is collapsed
  to NULL on write — never "all devices". A starter set of 18 manual tags (categories Ownership,
  Device Role, Platform, Location, Access Level) is seeded by migration
  `20261130000016_seed_starter_asset_tags` with `ON CONFLICT (name) DO NOTHING`, so an
  operator's own tag of the same name is never overwritten.
- **AssetTypeDef** — the device-type registry behind Identification → Device Types. Built-ins
  are seeded by migration `20261028000005_settings_identification` (and
  `src/services/assetTypeService.ts → seedBuiltInAssetTypes()` when the table is empty) with
  `isBuiltIn` + `isProtected`: they cannot be renamed, relabelled or deleted, but their
  `matchRules` stay editable. `matchRules` is the AND/OR tree `src/utils/assetTypeMatch.ts`
  validates; null = never inferred.
- **DeviceIcon** — an operator-uploaded icon, bytes in the DB (so HA nodes serve the same image
  with no shared filesystem), unique on `(scope, key)`; `scope` is `manufacturer-type` or
  `manufacturer-model`. SVG is stored as-is and served under a sandboxing CSP
  (`src/api/routes/settings/identification.ts → deviceIconsRouter`).
- **HaEnrollment** — one HA node enrollment (`src/services/haEnrollmentService.ts`). Only
  SHA-384 digests are stored: `tokenHash` (the single-use token, prefix-indexed by
  `tokenPrefix`) and `requestIdHash` (the node's poll handle). `status` walks
  issued → pending (token spent) → approved (operator) → delivered (bundle downloaded once,
  terminal), or → rejected / expired; `expireStaleEnrollments()` expires rows past their window
  before every lookup. Business rule 9.
- **ManufacturerAlias** — lowercased + trimmed `alias` → `canonical` manufacturer spelling,
  cached by `src/services/credentials/manufacturerNormalize.ts`.
- polaris's MIB database and manufacturer profiles (`MibFile`, `ManufacturerProfile`,
  `…Metric`, `…MetricOverride`, `ManufacturerCustomWidget`) are NOT carried — Charon is
  agent-based and polls no devices; migration `20261130000015_drop_mib_manufacturer_profiles`
  dropped the tables an earlier port created.

## Schema

```prisma
// ─── Server Settings: Identification ───
// Ported from polaris (Tag / AssetTypeDef / DeviceIcon). Named Asset* because
// charon's own `Tag` is the ZTNA tag pushed to Fortinet — these are the
// asset/device classification registries behind the Identification tab.
// Charon has no asset inventory yet, so nothing references these rows; the
// registries are kept so charon Endpoints can be classified by them later.
// DNS / OUI config lives in the Setting table (as polaris).

// Asset-tag registry. `assetCondition` is the auto-assign device filter (the
// shared condition-builder tree); NULL = an ordinary manual tag. An empty
// tree is collapsed to NULL on write — it is never "all devices".
model AssetTag {
  id             String   @id @default(uuid())
  name           String   @unique
  category       String   @default("General")
  // "#rrggbb" or "severity:<level>" — written only via normalizeTagColor.
  color          String   @default("#4fc3f7")
  assetCondition Json?    @map("asset_condition")
  createdAt      DateTime @default(now()) @map("created_at")
  updatedAt      DateTime @updatedAt @map("updated_at")

  @@index([category])
  @@map("asset_tags")
}

// Device-type registry (polaris AssetTypeDef). Built-ins are seeded by the
// migration with isBuiltIn + isProtected; their matching rules stay editable.
model AssetTypeDef {
  id            String   @id @default(uuid())
  name          String   @unique // lowercase [a-z0-9_-], 2-32 chars
  label         String
  description   String?
  isBuiltIn     Boolean  @default(false) @map("is_built_in")
  isProtected   Boolean  @default(false) @map("is_protected")
  createdBy     String?  @map("created_by")
  // Nested AND/OR tree validated by src/utils/assetTypeMatch.ts; null = never inferred.
  matchRules    Json?    @map("match_rules")
  matchContexts String[] @default([]) @map("match_contexts")
  matchPriority Int      @default(100) @map("match_priority")
  createdAt     DateTime @default(now()) @map("created_at")
  updatedAt     DateTime @updatedAt @map("updated_at")

  @@map("asset_type_defs")
}

// Operator-uploaded device icons (bytes in the DB, as polaris, so HA replicas
// serve the same images without a shared filesystem).
model DeviceIcon {
  id         String   @id @default(uuid())
  scope      String // "manufacturer-type" | "manufacturer-model"
  key        String // "<manufacturer>/<assetType|model>"
  filename   String
  mimeType   String   @map("mime_type")
  data       Bytes
  size       Int
  uploadedBy String?  @map("uploaded_by")
  uploadedAt DateTime @default(now()) @map("uploaded_at")

  @@unique([scope, key])
  @@index([scope])
  @@map("device_icons")
}

// ─── Server Settings: API Tokens + High Availability ───

// One HA node enrollment (polaris port). The tab mints a single-use token
// embedded in a bootstrap script; the node registers with it (token spent),
// an operator approves, and the node downloads its bundle ONCE. Only SHA-384
// digests of the token and of the poll handle are stored.
model HaEnrollment {
  id       String @id @default(uuid())
  role     String // "primary" | "standby"
  nodeName String @map("node_name")
  nodeAddr String @map("node_addr")

  tokenHash     String   @map("token_hash") // SHA-384 of the raw token
  tokenPrefix   String   @map("token_prefix")
  expiresAt     DateTime @map("expires_at")
  requestIdHash String?  @unique @map("request_id_hash") // SHA-384 of the poll handle

  // issued | pending | approved | delivered | rejected | expired
  status String @default("issued")

  registeredFromIp       String?   @map("registered_from_ip")
  registeredNodeName     String?   @map("registered_node_name")
  sshHostKeyFingerprints String[]  @default([]) @map("ssh_host_key_fingerprints")
  registeredAt           DateTime? @map("registered_at")

  approvedBy  String?   @map("approved_by")
  approvedAt  DateTime? @map("approved_at")
  rejectedBy  String?   @map("rejected_by")
  rejectedAt  DateTime? @map("rejected_at")
  deliveredAt DateTime? @map("delivered_at")

  createdBy String?  @map("created_by")
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  @@index([tokenPrefix])
  @@index([status])
  @@map("ha_enrollments")
}

// ─── Server Settings: manufacturer aliases ───
// Ported from polaris (it lived on the Credentials tab; Charon edits it on the
// Identification tab, where device icons resolve manufacturers through it).
// polaris's MIB database and manufacturer profiles (SNMP device polling) are
// not carried — Charon is agent-based; migration
// 20261130000015_drop_mib_manufacturer_profiles dropped the ported tables.
// Credential.createdBy (the ownership column) was added by migration
// 20261028000006_settings_credentials.

/// Manufacturer alias map: lowercased+trimmed `alias` → canonical spelling.
model ManufacturerAlias {
  id        String   @id @default(uuid())
  alias     String   @unique // lowercased + trimmed input string
  canonical String // canonical manufacturer name (as-typed)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@index([canonical])
  @@map("manufacturer_aliases")
}
```

## Notes

#### What lives in the Setting table instead

DNS, the OUI database + overrides, NTP, branding, proxy controls,
HA config and the other Server Settings scalars are `Setting` rows — see platform.md → Setting
keys in use.

#### Migrations

`20261028000004_settings_apitokens_ha` … `20261028000006_settings_credentials` add these models plus
`ApiToken.roleId` / `trustedHosts` and `Credential.createdBy`. `20261028000007_settings_firmware`
added a firmware repository (`firmware_images`, `firmware_credential_bindings`) that
`20261028000008_drop_firmware` removed again — Charon has no Repository tab.
`20261130000015_drop_mib_manufacturer_profiles` dropped the MIB / manufacturer-profile tables
from `20261028000006` (and any `snmp` / `http` credential rows);
`20261130000016_seed_starter_asset_tags` seeds the starter asset tags. The CHECK constraints and partial
unique indexes Prisma cannot express are hand-written SQL in those migrations — change the
migration SQL, not only the schema.
