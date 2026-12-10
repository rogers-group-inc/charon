# Domain model — operators, roles, SSO group mapping, API tokens

## Definitions and invariants

- **Role** — a named permission set. `permissions` is a function-key → access-level JSON matrix
  (`src/api/middleware/permissions.ts → FUNCTION_KEYS`, levels none < read < write < fullwrite).
  `isProtected` blocks delete/rename of built-ins. Built-in roles (Administrator / Operator /
  Read-Only / Restricted) are seeded by `src/cli/seed.ts → seedDatabase()`. `Restricted`
  (protected, `permissions` stored `{}` so every key reads `none`) is where a new unmapped SSO /
  LDAP / App Proxy user lands; migration `20261210141200_restricted_role` also creates it
  (business rule 19) — a seed or migration that writes a key onto every role must skip it.
- **User** — an operator. `passwordHash` is null for SSO-only operators. `ssoGroups` caches the
  last-seen IdP group keys for re-resolution. TOTP enrollment is "in progress" when
  `totpSecret` set but `totpEnabledAt` null; `totpSecret` is a `crypto.ts` envelope (rule 3);
  `totpLastStep` is the last accepted TOTP time-step (replay guard,
  `totpStepService → claimTotpStep()`). `timezone` is the display zone (an IANA name or
  `"auto"` = the browser's own; read through `userTimezoneService.normalizeUserTimezone`), and
  `detectedTimezone` is the zone the browser last reported (not a choice, not audited).
  `themePreference` is the theme the account chose in the Themes dialog (business rule 21):
  `{ set: "default", variant }`, `{ set: "erdtree", hour }` or `{ set: "custom", base, colors }`
  (five `#rrggbb` grounds, optional `text`); NULL = never chosen, so the `ui.defaultTheme`
  Setting applies. Every read and write goes through
  `userThemeService → normalizeThemePreference()`.
  `authProvider` is
  `local | saml | oidc | ldap | entra-proxy`; `azureOid` holds the Entra object id (SAML
  objectidentifier claim, else NameID) and is shared by SAML and App Proxy. The account action
  invariants (last admin-equivalent, escalation, session revocation) are in
  `src/services/userService.ts`.
- **UserPasskey** — a WebAuthn credential registered by a local operator (passwordless sign-in
  and/or a second factor, per the `passkeyConfig` Setting). `credentialId` is unique across the
  install; `counter` is the authenticator's signature counter; cascades with its user.
- **GroupMapping** — maps one IdP group, scoped by `provider` (`saml` / `oidc` / `ldap` /
  `entra-proxy`), → a Charon Role for SSO-provisioned operators. `groupKey` is normalized
  (`groupMappingService → normalizeGroupKey()`), `groupLabel` keeps the operator's spelling.
  Only `enabled` rows match. Highest-privilege match wins
  (`permissions.ts → pickHighestPrivilegeRoleId()`). Unique on `(provider, groupKey)`.
- **ApiToken** — a long-lived bearer for external callers. `tokenHash` is SHA-384 of the raw
  token (plaintext shown once at mint); lookup is prefix-indexed then constant-time compared
  (`src/services/apiTokenService.ts`). `roleId` binds the token to a Role whose matrix it acts
  with (business rule 8); a role cannot be bound if it outranks the minting caller
  (`apiTokenService.ts → grantExceedsCaller()`), and a referenced role cannot be deleted
  (`onDelete: Restrict`). `roleId` null = a legacy token: no role-gated access. `scopes` is the
  legacy fixed-scope list, read only for role-less tokens. `trustedHosts` (IPs / CIDRs matched
  against `req.ip`, ≤ 64) limits source addresses; empty = any.

## Schema

```prisma
model Role {
  id          String   @id @default(uuid())
  name        String   @unique
  description String?
  color       String?
  permissions Json     @default("{}") // function-key → access-level matrix (see permissions.ts)
  isBuiltIn   Boolean  @default(false) @map("is_built_in")
  isProtected Boolean  @default(false) @map("is_protected")
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  users         User[]
  groupMappings GroupMapping[]
  apiTokens     ApiToken[]

  @@map("roles")
}

model User {
  id           String  @id @default(uuid())
  username     String  @unique
  passwordHash String? @map("password_hash") // null for SSO-only operators
  roleId       String  @map("role_id")
  role         Role    @relation(fields: [roleId], references: [id], onDelete: Restrict)

  authProvider String  @default("local") @map("auth_provider") // "local" | "saml" | "oidc" | "ldap" | "entra-proxy"
  azureOid     String? @unique @map("azure_oid") // Entra object id (SAML objectidentifier claim, else NameID; App Proxy shares it)
  oidcSubject  String? @unique @map("oidc_subject")
  ldapUid      String? @unique @map("ldap_uid")
  ssoGroups    String[] @default([]) @map("sso_groups")
  displayName  String? @map("display_name")
  email        String?
  lastLogin    DateTime? @map("last_login")

  // TOTP second factor — local accounts only. The secret is a crypto.ts
  // envelope (rule 3), never plaintext base32.
  totpSecret      String?   @map("totp_secret")
  totpEnabledAt   DateTime? @map("totp_enabled_at")
  totpBackupCodes String[]  @default([]) @map("totp_backup_codes")
  // Last accepted TOTP time-step: a code is refused unless its step is newer
  // (replay protection, totpStepService).
  totpLastStep    Int?      @map("totp_last_step")

  // Set on a first SSO provisioning; cleared when an operator assigns a role.
  needsRoleReview Boolean @default(false) @map("needs_role_review")

  // Display timezone (polaris): an IANA zone, or "auto" = the browser's own.
  // Read-side normalized by userTimezoneService; the UI renders in it.
  timezone         String  @default("auto")
  // The zone this account's browser last reported — how a server-side render
  // with no browser resolves "auto" (userTimezoneService.resolveTimeZone).
  detectedTimezone String? @map("detected_timezone")

  // The theme this account chose in the account menu's Themes dialog
  // (business rule 21, polaris rule 216): { set: "default", variant:
  // "dark"|"light" }, { set: "erdtree", hour: "morning"|"noon"|"nightfall" } or
  // { set: "custom", base: "dark"|"light", colors: { five #rrggbb, optional
  // text } }. On the USER, not per browser, so every browser the account signs
  // in on paints the same theme. NULL = never chosen: the server default (the
  // `ui.defaultTheme` setting) applies, and with none set the browser's own
  // time-of-day theme does. Validation is normalizeThemePreference() in
  // userThemeService.
  themePreference Json? @map("theme_preference")

  passkeys UserPasskey[]

  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@index([roleId])
  @@map("users")
}

/// A WebAuthn passkey registered by an operator (passwordless sign-in and/or a
/// second factor, per the passkeyConfig Setting). Local accounts only.
model UserPasskey {
  id           String    @id @default(uuid())
  userId       String    @map("user_id")
  user         User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  credentialId String    @unique @map("credential_id")
  publicKey    Bytes     @map("public_key")
  counter      BigInt    @default(0)
  transports   String[]  @default([])
  name         String // operator-set label; defaults to a User-Agent guess
  aaguid       String? // authenticator model id; all-zero when undisclosed
  deviceType   String?   @map("device_type") // "singleDevice" | "multiDevice"
  backedUp     Boolean   @default(false) @map("backed_up")
  lastUsedAt   DateTime? @map("last_used_at")
  createdAt    DateTime  @default(now()) @map("created_at")

  @@index([userId])
  @@map("user_passkeys")
}

/// Maps one IdP group (scoped by provider) → a Charon Role for SSO-provisioned
/// operators. At SAML / OIDC / LDAP / App Proxy login the user's group claims
/// are matched against the enabled mappings; highest-privilege match wins
/// (permissions.ts → pickHighestPrivilegeRoleId).
model GroupMapping {
  id          String   @id @default(uuid())
  provider    String // "saml" | "oidc" | "ldap" | "entra-proxy"
  groupKey    String   @map("group_key") // normalized match key (groupMappingService.normalizeGroupKey)
  groupLabel  String?  @map("group_label") // as entered, for display
  roleId      String   @map("role_id")
  role        Role     @relation(fields: [roleId], references: [id], onDelete: Cascade)
  enabled     Boolean  @default(true)
  description String?
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  @@unique([provider, groupKey])
  @@index([provider, enabled])
  @@index([roleId])
  @@map("group_mappings")
}

model ApiToken {
  id          String    @id @default(uuid())
  name        String    @unique
  tokenHash   String    @map("token_hash") // SHA-384 of the raw token
  tokenPrefix String    @map("token_prefix")
  scopes      String[]  @default([]) // legacy fixed-scope list; role binding supersedes it
  // Role whose permission matrix this token acts with (polaris port). Null only
  // for tokens minted before role binding existed — those reach nothing gated
  // by requirePermission. Restrict: a role referenced by a token can't be deleted.
  roleId      String?   @map("role_id")
  role        Role?     @relation(fields: [roleId], references: [id], onDelete: Restrict)
  // Source addresses (bare IPs / CIDRs, matched against req.ip) the token is
  // accepted from. Empty = any source.
  trustedHosts String[] @default([]) @map("trusted_hosts")
  createdBy   String    @map("created_by")
  createdAt   DateTime  @default(now())
  expiresAt   DateTime?
  lastUsedAt  DateTime?
  lastUsedIp  String?
  revokedAt   DateTime?
  revokedBy   String?

  @@index([roleId])
  @@index([tokenPrefix])
  @@index([revokedAt])
  @@map("api_tokens")
}
```

## Notes

#### Role

Sessions carry a denormalized snapshot of the Role (`SessionRoleSnapshot`); it refreshes when
the role's `updatedAt` moves past the snapshot (`permissions.ts → bumpRoleVersion()`). A role
holding `users` AND `roles` at fullwrite ranks as admin-equivalent
(`permissions.ts → isAdminEquivalentPermissions()`).

#### User

`needsRoleReview` — set when SSO provisioning creates the account on the `Restricted` fallback
because no group mapping resolved a role (rule 19);
cleared by `userService → changeRole()` / `dismissRoleReview()`. The Users page badges it.
