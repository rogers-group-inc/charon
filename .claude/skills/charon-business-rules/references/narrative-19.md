# Business rule 19 — full narrative

<a id="rule-19"></a>
## Rule 19 — A first-time sign-in with no group mapping gets no access

### What happened

2026-12-10: Polaris had just shipped its rule 214 (2026-12-08, "Restricted role") and the
owner asked for it in Charon "as close to identical as possible". Charon's provisioning was a
port of Polaris's from before that change, and had the same gap: when a SAML, OIDC, LDAP or
Entra App Proxy sign-in created a new account and no group mapping resolved a role,
`ssoProvisioning → provisionExternalUser()` put it on the built-in `Read-Only` role
(`DEFAULT_SSO_ROLE_NAME`) and set `needsRoleReview`. `Read-Only` reads every function key:
endpoints, tags and policies, integrations, the directory mirror, events, users, roles, API
tokens, server settings. So anyone the identity provider let through could read the whole
install before an administrator had looked at them.

The gap is wider in Charon than in Polaris. In a ZTNA deployment the people who sign in through
the IdP are not only operators: `charon-agent login` binds END USERS to their devices through
the same SAML / OIDC sign-in, so every employee who signs a device in becomes a Charon user. With
the `Read-Only` fallback each of them could open the console and read the segmentation policy
that is meant to contain them.

### Why it happened

The fallback was chosen when every external sign-in was assumed to be an operator, and the
role that "does nothing harmful" was taken to be the look-only one. Nothing distinguished
"may look at everything" from "may do nothing", because no role meant the latter.

### The decision

1. **A new built-in role, `Restricted`, protected.** It cannot be edited, renamed or deleted,
   like Administrator. An editable "no access" role is one save away from being a second
   Read-Only, and an administrator who wants a different default for a group uses a group
   mapping.
2. **The matrix is stored empty (`{}`).** `normalizePermissions()` reads a missing key as
   `none`, so a key added later is `none` here without anyone remembering this role. The seed
   writes `{}` for it explicitly rather than building the matrix from `FUNCTION_KEYS`. The
   cost: a seed or migration that writes a new key onto EVERY role must skip `Restricted`.
3. **Only the new-user branch changes.** An existing account's sign-in with no group match
   still keeps its role, so an administrator's assignment survives. A group-mapped role still
   wins for a new user. `needsRoleReview` is still set, so the account carries the Users
   page's "Review role" badge where the administrator assigns its real role.
4. **A missing row is a 500, never a wider fallback.** If `Restricted` is absent, Charon is
   mis-seeded. Falling back to `Read-Only` would quietly undo the rule.
5. **The name is reserved.** `roleService` refuses `restricted` in any case for a custom role.
   The role is created twice over: by `src/cli/seed.ts → seedDatabase()` (fresh installs and
   compose stacks run it) and by migration `20261210141200_restricted_role`, because the in-app
   updater runs migrations and not the seed, so an install updated in place would otherwise
   500 on its next first-time SSO sign-in. The migration renames a custom role already called
   `restricted` (any case) to `Restricted-<first 8 of its id>`, keeps its users, tokens and
   matrix, and records a `role.renamed` warning Event (actor `system:migration`, details
   `from` / `to`). It runs before the seed on every install path, so the seed's upsert never
   lands on an operator's role.
6. **The user is told, not shown an empty page.** The Dashboard is the one ungated page, so a
   restricted account lands there. `public/js/dashboard.js → renderRestrictedNotice()` hides
   the tiles and the intro and fills `#dashboard-empty-state` with a card saying the account
   has the Restricted role and to contact the Charon administrator; it makes no further request
   (not even `/health`). It keys on the role NAME (`Charon.isRestrictedRole()` in `app.js`),
   which is safe because the role is protected and its name reserved.
7. **No 403 on every page.** `app.js → init()` used to fetch
   `/server-settings/identification` (gated `serverSettingsSystem:read`) for the sidebar's
   version stamp on every page load; a Restricted session would log a refused request each
   time. It is now asked only when `Charon.can("serverSettingsSystem", "read")`. The other
   boot requests (`/auth/me`, `/me/timezone/detected`, `/server-settings/branding`) are ungated
   behind sign-in, as are My Account's self-service routes and the device sign-in page
   (`/agent-login`), which a Restricted end user must still be able to use.

### Rejected

- *Narrow `Read-Only` instead.* Existing accounts and group mappings hold it as a working
  look-only role; narrowing it would demote them.
- *Make the fallback a setting.* Group mappings already let an install choose the role a
  newcomer gets, by group. A setting would be a second way to say the same thing, and the
  default it guards should be the safe one.
- *Gate the notice on "every key is `none`" instead of the role name.* A custom role an
  administrator built with nothing in it would also say "you have the Restricted role".

### Differences from Polaris rule 214

- Charon's built-in role names are title-case (`Administrator`, `Operator`, `Read-Only`), so
  the role is `Restricted` and a renamed custom role becomes `Restricted-<id8>`.
- The rename Event records the custom role's ORIGINAL name (any case) in its message and
  `details.from`; Polaris writes the fixed string `restricted`.
- Charon seeds roles from `src/cli/seed.ts`, which Polaris does not; the seed carries the role
  too, with the empty matrix.
- Charon's dashboard is a fixed tile page, not Polaris's widget canvas, and Charon has no phone
  app or wallboard: the notice replaces the tiles, and there is no second surface to port.
- Charon sets `needsRoleReview` only when the fallback was used (unchanged by this rule);
  Polaris sets it on every new account.
- The `identification` fetch gate (decision 7) has no Polaris counterpart; Polaris's shell did
  not ask a gated route at boot.

### Upgrade effect

Existing accounts keep their role. Only accounts created after the update land on
`Restricted`. An install whose newcomers relied on getting `Read-Only` should add a group
mapping for those groups.

### Pinned by

`tests/unit/ssoProvisioning.test.ts` (every login path, the 500 on a missing row),
`tests/unit/usersAuthCore.test.ts` (reserved name, empty matrix reads `none`),
`tests/unit/seedRoles.test.ts` (seeded protected with `{}`),
`tests/unit/dashboardRestrictedNotice.test.ts` (the notice, no requests, the identification
gate), `tests/integration/restrictedRole.test.ts` (the migrated row and all four login paths
against a real database).
