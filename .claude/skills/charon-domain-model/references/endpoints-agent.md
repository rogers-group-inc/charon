# Domain model — invitation codes, endpoints, verification sessions

## Definitions and invariants

- **InvitationCode** — a one-time code that bootstraps an agent enrollment. The plaintext is
  shown once; only `codeHash` (SHA-384) is stored, prefix-indexed by `codePrefix`. Carries a
  use cap (`maxUses` / `useCount`), optional expiry and revocation. Consumed atomically
  (`src/services/invitationCodeService.ts → consumeCode()`).
- **Endpoint** — device + agent enrollment. `bearerHash` is SHA-384 only (wire format
  `charon_<base64url>`). `serverCertFingerprint` + `additionalCertFingerprints` are the agent
  pins (canonical + staged, for dual-pin rotation). `boundUserKey` is the verified directory
  identity (drives tag resolution); `boundVia` records how it was bound — `login` or `os-user`
  — and a login is never displaced by an os-user binding (business rule 15). `osUsers` is the
  agent's last report of interactive OS sessions (`[{name, domain}]`), kept so the os-user
  lookup runs only when it changes. `posture` is the raw blob; `postureState` is the evaluated
  enum. `currentIp` / `currentMac` feed Fortinet dynamic address-group membership (`currentIp`
  is the address the agent reports, else the one its request came from; `lastSeenIp` is always
  the latter). `hostEnforcementMode` (`monitor` | `enforce`, default `monitor`) is the
  host-firewall twin of `Integration.enforcementMode`, set only by
  `hostEnforcementService → setHostEnforcementMode()` (`enforcement` fullwrite; business rule
  17). `hostEnforcementReport` / `hostEnforcementReportAt` hold what the agent last said it
  did (`{ revision, mode, status, backend, rules, sets, elements, detail }`, status
  monitoring | applied | rolled_back | error | unsupported | held) — the agent's own account,
  never fed back into policy.
  `deviceFacts` is `{ kind, domain, managedBy[] }` as the agent reports it (server /
  workstation; the directory domain; intune / ad / satellite / arc) — read through
  `tagService → parseDeviceFacts()`, feeding the device_* tag sources; like `hostname` it is an
  assertion by the device (business rule 16).
- **AgentDeployment** — one push deployment of the agent to a host (polaris ManagedAgent's
  install lifecycle, keyed to a TARGET — `host` is the address dialed; the Endpoint only exists
  after enrollment). `status` pending → uploading → enrolling → active (or failed / upgrading /
  upgrade_failed / uninstalling / uninstalled). `credentialId` is a Credentials-tab `ssh` or
  `winrm` row (SetNull). `invitationCodeId` (unique, SetNull) is the single-use, 10-minute code
  the latest install minted into the host's root / SYSTEM-only preseed; enrolling with it sets
  `endpointId` and `active` (`agentDeployService → markDeploymentEnrolled()`). Business rule 12.
- **VerificationSession** — the short-lived `{user↔device↔IP}` binding created on a successful
  agent user login (`src/services/verificationService.ts → bindVerification()`); logout or
  expiry clears it. Retention prune removes expired/old sessions. An os-user binding opens
  none — it is a device assertion, not an authentication.
- **AgentLoginRequest** — a pending browser sign-in for one endpoint (`charon-agent login`;
  `src/services/agentLoginService.ts`). `deviceCodeHash` is the SHA-384 of the code the agent
  polls with (never stored in clear); `userCode` is the 8-character code the person types into
  `/agent-login.html`. One live request per endpoint, single-use (`completedAt`), ten-minute
  `expiresAt`. Business rule 15.

## Schema

```prisma
/// One-time invitation code that bootstraps an agent enrollment. The plaintext
/// is shown once at issuance; only its SHA-384 hash is stored.
model InvitationCode {
  id         String    @id @default(uuid())
  label      String? // operator note ("Q3 laptop rollout")
  codeHash   String    @map("code_hash") // SHA-384 of the one-time code
  codePrefix String    @map("code_prefix") // first chars for UI display
  maxUses    Int       @default(1) @map("max_uses")
  useCount   Int       @default(0) @map("use_count")
  expiresAt  DateTime? @map("expires_at")
  createdBy  String    @map("created_by")
  createdAt  DateTime  @default(now())
  revokedAt  DateTime? @map("revoked_at")

  endpoints Endpoint[]

  @@index([codePrefix])
  @@map("invitation_codes")
}

model AgentDeployment {
  id                String           @id @default(uuid())
  host              String           // the address dialed
  osPlatform        String           @map("os_platform") // windows | linux | darwin
  arch              String?          // detected at install time
  transport         String           // ssh | winrm (winrm Windows-only)
  credentialId      String?          @map("credential_id")
  credential        Credential?      @relation(fields: [credentialId], references: [id], onDelete: SetNull)
  directoryObjectId String?          @map("directory_object_id")
  status            String           @default("pending")
  lastError         String?          @map("last_error")
  installerFilename String?          @map("installer_filename")
  agentVersion      String?          @map("agent_version")
  invitationCodeId  String?          @unique @map("invitation_code_id")
  invitationCode    InvitationCode?  @relation(fields: [invitationCodeId], references: [id], onDelete: SetNull)
  endpointId        String?          @unique @map("endpoint_id")
  endpoint          Endpoint?        @relation(fields: [endpointId], references: [id], onDelete: SetNull)
  createdBy         String           @map("created_by")
  lastAttemptAt     DateTime?        @map("last_attempt_at")
  createdAt         DateTime         @default(now())
  updatedAt         DateTime         @updatedAt

  @@index([status])
  @@index([host])
  @@map("agent_deployments")
}

/// An enrolled endpoint: the device + its agent enrollment, telemetry state,
/// posture, current user binding, IP/MAC, and effective tags. Mirrors polaris's
/// ManagedAgent security model (one-time-token→bearer swap, leaf-cert pin).
model Endpoint {
  id           String         @id @default(uuid())
  hostname     String?
  status       EndpointStatus @default(pending)

  osPlatform   String? @map("os_platform") // "windows" | "macos" | "linux"
  osVersion    String? @map("os_version")
  arch         String?
  agentVersion String? @map("agent_version")

  // Current network identity (updated by telemetry). These feed Fortinet
  // dynamic address-group membership.
  currentIp  String? @map("current_ip")
  currentMac String? @map("current_mac")

  // Current verified user binding {user ↔ device ↔ IP}. boundUserKey is the
  // directory identity (UPN / sub), set on a successful agent login.
  boundUserKey  String?   @map("bound_user_key")
  boundUserName String?   @map("bound_user_name")
  boundAt       DateTime? @map("bound_at")
  /// How the binding was made: "login" (the person authenticated — CLI or
  /// browser) or "os-user" (the agent reported who is signed in to the OS and
  /// the operator opted in to trusting that). Null when unbound. A login
  /// binding is never replaced by an os-user one.
  boundVia      String?   @map("bound_via")
  /// Interactive OS sessions the agent last reported ([{name, domain}]). Kept
  /// so the os-user resolution only runs when the set changes.
  osUsers       Json      @default("[]") @map("os_users")

  /// What the agent reports about the device itself: `{ kind, domain,
  /// managedBy[] }` — server or workstation, the directory domain it is joined
  /// to, and which management systems own it (intune / ad / satellite / arc).
  /// Agent-asserted, like the hostname. Feeds the device_* tag sources.
  deviceFacts   Json      @default("{}") @map("device_facts")

  /// Host-firewall enforcement for this endpoint (micro-segmentation).
  hostEnforcementMode HostEnforcementMode @default(monitor) @map("host_enforcement_mode")
  /// What the agent last said it did with its policies: `{ revision, mode,
  /// status, backend, rules, sets, elements, detail }` — status is monitoring |
  /// applied | rolled_back | error | unsupported | held. Agent-reported.
  hostEnforcementReport   Json      @default("{}") @map("host_enforcement_report")
  hostEnforcementReportAt DateTime? @map("host_enforcement_report_at")

  // Posture: raw telemetry blob + the evaluated state.
  posture      Json         @default("{}") // OS/patch, disk encryption, AV/EDR, firewall, ...
  postureState PostureState @default(unknown) @map("posture_state")
  postureAt    DateTime?    @map("posture_at")

  // Enrollment: invitation → one-time enrollment token → long-lived bearer.
  invitationCodeId String?         @map("invitation_code_id")
  invitationCode   InvitationCode? @relation(fields: [invitationCodeId], references: [id], onDelete: SetNull)
  /// The push deployment that installed this endpoint's agent, if it was push-deployed.
  deployment       AgentDeployment?

  // Long-lived per-agent bearer, stored ONLY as SHA-384. Wire format
  // `charon_<base64url>`. Bound at issuance; rotated on revoke+re-enroll.
  bearerHash      String?   @map("bearer_hash")
  bearerPrefix    String?   @map("bearer_prefix")
  bearerIssuedAt  DateTime? @map("bearer_issued_at")
  bearerRevokedAt DateTime? @map("bearer_revoked_at")

  // Server leaf-cert pin(s) the agent trusts (SHA-256 hex). canonical + staged
  // for dual-pin rotation (agents accept old+new during rollover).
  serverCertFingerprint  String?  @map("server_cert_fingerprint")
  additionalCertFingerprints String[] @default([]) @map("additional_cert_fingerprints")

  lastSeenAt       DateTime? @map("last_seen_at")
  lastSeenIp       String?   @map("last_seen_ip")
  wsConnectedAt    DateTime? @map("ws_connected_at")
  wsDisconnectedAt DateTime? @map("ws_disconnected_at")

  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  tags             EndpointTag[]
  enforcementState EnforcementState[]
  loginRequests    AgentLoginRequest[]

  @@index([status])
  @@index([bearerPrefix])
  @@index([currentIp])
  @@index([boundUserKey])
  @@map("endpoints")
}

/// A short-lived verification binding {user ↔ device ↔ IP} established when a
/// user authenticates through the agent login GUI. Drives tag reconciliation.
model VerificationSession {
  id         String    @id @default(uuid())
  endpointId String    @map("endpoint_id")
  userKey    String    @map("user_key") // directory identity (UPN/sub)
  userName   String?   @map("user_name")
  ip         String?
  mode       AuthMode
  issuedAt   DateTime  @default(now()) @map("issued_at")
  expiresAt  DateTime  @map("expires_at")
  revokedAt  DateTime? @map("revoked_at")

  @@index([endpointId])
  @@index([userKey])
  @@map("verification_sessions")
}
/// A pending browser sign-in for one endpoint (`charon-agent login` when the
/// active auth mode is SAML / OIDC). The agent holds the device code (stored
/// here only as SHA-384) and polls with it; the person types the short user
/// code into the signed-in confirmation page. Single-use, ten-minute life.
model AgentLoginRequest {
  id             String    @id @default(uuid())
  endpointId     String    @map("endpoint_id")
  endpoint       Endpoint  @relation(fields: [endpointId], references: [id], onDelete: Cascade)
  /// SHA-384 of the device code the agent polls with. Never stored in clear.
  deviceCodeHash String    @unique @map("device_code_hash")
  /// Short code the person reads off the terminal and types into the browser.
  userCode       String    @unique @map("user_code")
  /// Address the agent's start request came from (shown on the confirm page).
  requestIp      String?   @map("request_ip")
  expiresAt      DateTime  @map("expires_at")
  /// Set when a signed-in person confirmed the code; the binding is made then.
  completedAt    DateTime? @map("completed_at")
  userKey        String?   @map("user_key")
  createdAt      DateTime  @default(now()) @map("created_at")

  @@index([endpointId])
  @@index([expiresAt])
  @@map("agent_login_requests")
}
```

## Notes

#### Endpoint.status

Set to `online` / `offline` by the telemetry WebSocket open/close
(`src/api/routes/agentsWs.ts`), `revoked` by bearer revocation
(`src/services/agentTokenService.ts → revokeBearer()`), which locks out both WS and HTTP.

#### Binding changes reconcile

Changing `boundUserKey` (login, logout, expiry) MUST trigger a tag reconcile — user-derived tags
depend on it (`charon-change-impact` → `services/verificationService.ts`).
