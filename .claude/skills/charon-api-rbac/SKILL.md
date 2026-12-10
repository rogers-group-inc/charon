---
name: charon-api-rbac
description: "Charon REST API under /api/v1 and its permission model: every route file and mount, which surfaces are public (operator login, agent auth-config, agent enroll + bearer-guarded telemetry, the agent WebSocket, HA node enrollment /ha/enroll), the Server Settings tab routers (src/api/routes/settings/*) and their per-route gates and which sit behind requireAuth, the automations / alerts / delivery-channel / push-subscription / conflicts / maintenance-schedule / contacts routes, Zod schema placement, the 21 function keys (endpoints, invitationCodes, tags, policies, groups, integrations, enforcement, directory, credentials, events, apiTokens, users, roles, authentication, serverSettingsSystem, serverSettingsData, automationManagement, alerts, alertClear, maintenanceManagement, contacts), requirePermission levels (none/read/write/fullwrite), built-in roles (Administrator / Operator / Read-Only / Restricted — the no-access role a first-time unmapped SSO / LDAP user lands on), session role snapshots, SSO group mapping (highest privilege wins), the users / roles / group-mappings routes and their escalation guards, session rotation / revocation / idle timeout, role-bound API tokens with trusted hosts and agent bearers, CSRF (incl. session-less bearer exemption), the Local Login Access IP gate, and the login / enroll rate limiters. Load when adding or changing an endpoint or route gate, adding a permission key, debugging a 401/403 or CSRF failure, asking who can do X, minting tokens, anything about login, TOTP, passkeys, LDAP, SAML/OIDC, Entra App Proxy, password policy, group mappings, idle timeout, or touching src/api/."
---

# Charon API and RBAC

Every route lives under `/api/v1` (`src/api/router.ts`). Public surfaces mount BEFORE the
blanket `requireAuth`; everything after it needs a session or an API bearer, and each mount
applies its own `requirePermission(functionKey, level)`. Handlers are thin: validate with Zod
(schema at the top of the route file), call a service, return a response; errors are
`AppError` (`src/utils/errors.ts`) with an `httpStatus`, passed to `next(err)`.

## Which file

| You need… | Read |
|---|---|
| the RBAC model: function keys, levels, built-in roles, session snapshot + refresh, group mapping, the three auth surfaces, CSRF, rate limits; the touches entry for `permissions.ts` | [references/auth-rbac.md](references/auth-rbac.md) |
| the mount order, which mount carries which gate, public vs authenticated | [references/routes-overview.md](references/routes-overview.md) |
| every endpoint, its method, path and gate | [references/endpoints.md](references/endpoints.md) |

## The rules every route obeys

- **Declare the gate on the route.** The mount gives `read`; each mutating route adds its own
  `requirePermission(key, "write" | "fullwrite")`. An unknown key throws at boot
  (`requirePermission` validates against `FUNCTION_KEYS`). Exception: the Server Settings tab
  routers (`src/api/routes/settings/*.ts`) share the `/server-settings` mount with NO mount
  gate — every route there, reads included, declares its own `requirePermission`; never add a
  `router.use()` gate inside one (it would fire for every `/server-settings` path).
- **Public surfaces are few and named**: `/auth`, `/agent`, `/agents/enroll`, `/agents`
  (bearer), and `/ha/enroll` (single-use HA token; business rule 9). API tokens act through
  their bound role (business rule 8).
- **`enforcement` is its own key** — live Fortinet writes are fullwrite-only and need human
  review (business rule 2). Never fold it into `integrations`.
- **Coerce `req.params.id` with `String()`** — Express 5 types it `string | string[]`. Express 5
  also rejects `:param(regex)` route syntax AT BOOT; keep paths plain and literal paths before
  `/:id`.
- **Untyped input never reaches a Prisma `where`** — parse with Zod first.
- **New endpoints go through a service** — never raw Prisma in a handler; any audit-worthy
  mutation writes an `Event`. Several route files still carry inline Prisma (`endpoints.ts`,
  `integrations.ts`, `serverSettings.ts`, `agents.ts`, `agentsWs.ts`, `auth.ts`,
  `directory.ts`, `events.ts`); extract opportunistically when you touch one, and until then any
  audit-worthy mutation there still writes its Event inline.
- **Agents never hold a session.** Agent routes are bearer-guarded (`requireAgentBearer`) and
  CSRF-exempt (`/api/v1/agents/`); never mount an agent route behind `requireAuth`.
- **Adding a function key** = an entry in `FUNCTION_KEYS` + seed it on built-in roles
  (`src/cli/seed.ts` matrix) + **a migration that backfills it onto the existing built-in
  roles** + guard the routes + add it to the nav map / any `Charon.can()` checks in the
  frontend. Stored Role matrices missing the key read as `none` (`normalizePermissions`), and
  the in-app updater runs migrations, never the seed — without the backfill an updated
  install's Administrator cannot reach the new surface. Copy
  `20261210000500_builtin_role_key_backfill` (adds only missing keys, skips `Restricted`, bumps
  `updatedAt`, writes `role.permissions.backfilled`); `tests/unit/functionKeyBackfill.test.ts`
  fails for a key no migration names.

## Built-in roles (seeded by `src/cli/seed.ts → seedDatabase()`)

| Role | Matrix |
|---|---|
| Administrator | fullwrite everywhere; `isProtected` |
| Operator | write everywhere except: `roles` none; `enforcement`, `users`, `authentication`, `apiTokens`, `serverSettingsData` read |
| Read-Only | read everywhere |
| Restricted | none everywhere — matrix stored EMPTY so future keys read `none` too; `isProtected`; where a NEW SSO / LDAP / App Proxy user with no group mapping lands (business rule 19) |

The automation keys (business rule 22) follow the generic matrix: Administrator fullwrite,
Operator write, Read-Only read on `automationManagement`, `alerts`, `alertClear`,
`maintenanceManagement` and `contacts` — so an Operator can acknowledge (`alerts` write) and
clear (`alertClear` write) alerts on the endpoints it enrolled; any alert, or one naming no
endpoint, needs `alerts` fullwrite (rule 22(m)). `maintenanceManagement` (rule 22(k)) adds an ownership
split: write reaches only schedules the caller created, naming only endpoints the caller
enrolled; fullwrite reaches every schedule and is the only level that may save endpoint filters
(criteria). `contacts` (rule 22(l)) likewise: write edits the address-book contacts the caller
created, anyone's needs fullwrite.

Related: `charon-change-impact` (services behind each route), `charon-agent` (the agent
protocol over the public routes), `charon-ui-canon` (page → gate table).
