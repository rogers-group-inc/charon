# Dependency audit

## The feeds

- **Dependabot** — `.github/dependabot.yml`; opens PRs for npm (and the ecosystems it lists).
- **CodeQL** — GitHub **default setup** (Settings → Code security), query suite `extended`;
  scans JavaScript/TypeScript, Go and Actions on push, PR and weekly. There is deliberately no
  `.github/workflows/codeql.yml`: an advanced workflow alongside default setup has its SARIF
  upload rejected ("advanced configurations cannot be processed when the default setup is
  enabled") and fails every PR. Change the suite or languages in the settings, not in a file.
- **`npm audit` / `npm outdated`** — run locally in a worktree.

## Procedure

1. In a worktree: `npm outdated` and `npm audit --audit-level=high`.
2. For each finding, decide: patch/minor within range (take it), a major (it is an upgrade —
   check whether it is architectural; see version-pin-inventory.md "Things that are NOT pins"),
   or not reachable (record why).
3. **Never `npm audit fix --force`.** Bump deliberately, one dependency or one family per commit.
4. `npm ci` from clean, `npx prisma generate`, typecheck, unit suite. A dependency change that
   only fails under a clean `npm ci` is real — CI runs `npm ci`.
5. Security-relevant packages (`@node-rs/argon2`, `@node-saml/node-saml`, `openid-client`,
   `ldapts`, `undici`, `ws`, `express-session`, `helmet`) get a changelog read, not just a green
   suite.

## Reviewing a Dependabot backlog

Old Dependabot PRs go stale: their lockfile is from a previous `main`, and their target majors
age (a PR for setup-node 6 when 7 is current). Rather than merging the PR branches, re-apply
each bump in a worktree on current `main`, verify it (step 4), commit it with "supersedes
Dependabot #N", and close the PR with a comment naming the commit. A grouped minor/patch PR is
re-applied at its versions in one commit.

Bumps that stay held, and why (as of 2026-10-28):

| Bump | Held because | Unblocked by |
|---|---|---|
| `@types/node` above 22 | tracks the Node **floor** (22), not the pin — it is a `node-major` floor site, so newer typings would let code use APIs a floor host lacks. `dependabot.yml` ignores its semver-major updates, so no PR is opened for it | a floor raise, in the same commit (drop or move the ignore with it) |
| `typescript` 7 | the native-port rewrite; a toolchain change, not a refresh | its own worktree: typecheck + build + test parity |
| `prisma` / `@prisma/*` 8 | release candidate only (8.0.0-rc) | a GA release, then the Prisma playbook check (driver adapter, generated client path) |
| agent Go modules (`agent/go.mod`) | — | Dependabot `gomod` PRs; the **Agent** workflow (`.github/workflows/agent.yml`) vets and tests every agent PR on Linux and Windows. A bump needs `agent/VERSION` + `make winres` |

Traps seen:
- `eslint.config.mjs` imports `@eslint/js`; it must be a declared devDependency at the same
  major as `eslint` (it used to resolve only through eslint 9).
- zod 4: `ZodError.errors` → `.issues` (tsc misses it where the caught error is untyped), and
  `z.record()` needs an explicit key schema.

## `overrides` policy

`package.json → overrides` floors a TRANSITIVE dependency at a fixed version when an advisory
lands in a package we do not depend on directly. Each entry is a caret floor in the SAME major
as what its parent asks for (never a major jump), mirrors the Polaris override when the advisory
is shared, and is dropped once every parent's own range excludes the vulnerable versions. Current
entries (2026-12-10, ported from Polaris):

| Override | Why | Parent |
|---|---|---|
| `effect` `^3.22.1` | GHSA-7589-6fvf-x4pw (Schema.TemplateLiteral ReDoS); `@prisma/config` exact-pins 3.20.0. Re-check `npx prisma validate` after moving it — the Prisma config loads through it | `prisma` (dev only) |
| `minimatch` `^11.0.10` | GHSA-3924-r96c-gp9w (a `__proto__` options key poisons the shared matcher cache) | `eslint`, `typescript-eslint` (dev only) |
