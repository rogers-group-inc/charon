---
name: charon-business-rules
description: "The numbered Charon business rules — each invariant and the incident that forced it. Load BEFORE changing any behavior around Fortinet writes and the charon-* ownership namespace, outbound SSH / TLS trust-on-first-use pins (SshHostKey, TlsCertPin) and a stored secret following its destination, agent push deployment (install scripts, the enrollment preseed, installer SHA-256), the dry-run / enforce toggle (EnforcementMode), at-rest secrets and their masking, bearer / API-token / invitation-code hashing, CHARON_DATA_KEY, agent trust (leaf-cert pin, dual-pin rotation, bearer revocation), leader election and which schedulers run where, API-token role binding, HA node enrollment, Credentials-tab secrets, process roles and roleConfig() flags, anything that needs root on the Charon host (restart of charon.target, nginx apply, sudoers, polkit, NoNewPrivileges, the charon-*.path host-action units), which theme an account paints with (the Themes dialog, User.themePreference, the ui.defaultTheme default theme), automations and alerts (the notification engine ported from Polaris: scope, holds, carve-outs, grouped alerts, recipient preference, delivery-channel and api_call header secrets, My / All conflicts, quiet time and its summaries, endpoint maintenance schedules and holds, the address book and contacts, who may acknowledge or clear an alert, the baseline automations, the engine / delivery / escalation jobs), the enforcement-change notification policy (require an email for every enforcement-mode change, the always-notify list, the mode-change dialogs' Email notifications box), or anything that could put secrets, hostnames or real data into this public repo; whenever code, a commit or a doc cites 'business rule N' / 'rule N' / 'rule Na'; and when asked to add or retire a rule, or which rule number is free next."
user-invocable: false
---

# Charon business rules

A business rule is an invariant the code must keep, with the reason it exists. Each rule has a
stable number; code comments, tests, commits and other skills cite it as "rule N".

## Numbering

- **Rule numbers are a stable citation key.** Never renumber. Retire a rule in place ("retired
  YYYY-MM-DD, see rule M") and give a new rule the next free number. A retired number is never
  re-used.
- **The next free number is derived, never stated**: `npm run rules:next`
  (`scripts/next-rule-number.mjs`) scans `main` and every `worktree-*` branch, because two open
  worktrees each taking "the next free number" off main alone collide. Run it **before the
  first citation**, not at merge.
- **Sub-clauses**: a new PRINCIPLE gets a new number; a new CONSEQUENCE of an existing principle
  gets a letter on that rule (`4a`). A lettered clause large enough to carry its own narrative
  gets its own `## Rule Na` heading and index row.

## How to read

| Layer | Where | What it is | Length |
|---|---|---|---|
| **title** | the index below | the aphorism a commit or comment cites beside the number | one line |
| **invariant** | [references/invariants.md](references/invariants.md) | the CONTRACT as it stands today: what must hold, the functions and columns that hold it, and pointers to the rules it leans on. No dated history | about 150 words; 250 is the ceiling |
| **narrative** | `references/narrative-N.md`, one file per rule | the incident, the reasoning, the alternatives rejected, the dated history — verbatim, never summarized | as long as it needs |

Rules 1–7 are the founding invariants carried over from the project's original design (the
"global invariants" list); they have **no narrative by design** — no incident forced them. Every
rule from 8 on has a narrative file.

| You are about to… | Read |
|---|---|
| write to a Fortinet device, name a Fortinet object, add a policy push | 1, 2 |
| touch a secret field, a token, a code, `CHARON_DATA_KEY` | 3, 3a, 9 |
| change enrollment, the agent's TLS trust, cert upload or rotation | 4, 4a |
| change API-token auth, token roles, CSRF for bearers | 8 |
| change who may create / re-role / reset an account, edit a role matrix, or map an IdP group | 10 |
| change the role a first-time SSO / LDAP / App Proxy user gets, a built-in role, or a seed / migration that writes onto every role | 19, 10 |
| store a provider secret (OIDC, LDAP) in a Setting row | 3, 3b |
| open an outbound SSH / HTTPS connection that carries a secret; edit an integration's host / TLS | 11, 11a |
| push-deploy, upgrade or uninstall the agent; change an install script or the enrollment preseed | 12 |
| add an agent CLI command or change the agent's local IPC | 13 |
| change what an agent is told about itself (`/agents/state`, `refresh-state`), or a segmentation policy's shape | 14, 1, 2 |
| change how a user is bound to an endpoint (agent login, the browser confirmation, OS-user binding) | 15 |
| add or change a tag source, especially one fed by what the agent reports about the device | 16 |
| change anything that writes, or decides to write, a HOST firewall (the agent's `inet charon` table, the enforce switch, peer sets, always-allow networks) | 17, 1, 2 |
| change HA node enrollment or the `/ha/enroll` surface | 9 |
| add a scheduler, a periodic job, anything that must run exactly once | 5 |
| gate code on the process role | 6 |
| add a fixture, seed, migration, test data, example config | 7 |
| need root on the Charon host (restart, nginx, any system file or unit), add a sudoers / polkit rule, or loosen a unit's hardening | 18 |
| touch which theme an account paints with — the Themes dialog, the sidebar theme banner, `User.themePreference`, `/me/theme`, the Default Theme card (`ui.defaultTheme`), the plain `default-dark` / `default-light` pair, a custom theme's colours | 21 |
| change an automation, the notification engine, alert groups, recipients, a delivery channel, the alert / conflict counts, quiet time, endpoint maintenance, the address book, who may acknowledge an alert, or port another piece of Polaris's alerting | 22, 22a–22m, 3, 5 |
| change an enforcement-mode switch (integration dry-run / enforce, endpoint monitor / enforce), its dialog, or who is emailed about it | 23, 1, 2, 17 |

## Add or retire a rule

1. `npm run rules:next` for the number. Never take one listed as claimed by another branch.
2. **Invariant**: one paragraph appended to [references/invariants.md](references/invariants.md)
   (the filename is a stable citation key and keeps its name), in the contract shape above —
   about 150 words, the functions and columns named, no dated history — ending with the pointer
   `→ [narrative-N.md#rule-N](narrative-N.md#rule-N)`.
3. **Narrative**: a new file `references/narrative-N.md` headed `## Rule N — <title>` (with an
   `<a id="rule-N"></a>` anchor above it), holding `### What happened`, `### Why it happened`,
   `### The decision` and the tests that pin it. Link it from the reference list below.
4. **Index row** in the table below, and the number cited from the code and the test that pins
   it. `npm run check:docs` (`rule-anchors`) fails on a pointer that does not resolve, an index
   row with no invariant, or a narrative heading with no invariant.
5. **Retiring**: leave the number in every table with "retired YYYY-MM-DD, see rule M"; never
   delete or renumber.

## Reference files

- [references/invariants.md](references/invariants.md) — every rule's invariant, in number order.
- Narratives (rules 1–7 and lettered clauses on them have none by design):
  [references/narrative-8.md](references/narrative-8.md) (rule 8),
  [references/narrative-9.md](references/narrative-9.md) (rule 9),
  [references/narrative-10.md](references/narrative-10.md) (rule 10),
  [references/narrative-11.md](references/narrative-11.md) (rule 11),
  [references/narrative-12.md](references/narrative-12.md) (rule 12),
  [references/narrative-13.md](references/narrative-13.md) (rule 13),
  [references/narrative-14.md](references/narrative-14.md) (rule 14),
  [references/narrative-15.md](references/narrative-15.md) (rule 15),
  [references/narrative-16.md](references/narrative-16.md) (rule 16),
  [references/narrative-17.md](references/narrative-17.md) (rule 17),
  [references/narrative-18.md](references/narrative-18.md) (rule 18),
  [references/narrative-19.md](references/narrative-19.md) (rule 19),
  [references/narrative-20.md](references/narrative-20.md) (rule 20),
  [references/narrative-21.md](references/narrative-21.md) (rule 21),
  [references/narrative-22.md](references/narrative-22.md) (rule 22 and 22a–22m),
  [references/narrative-23.md](references/narrative-23.md) (rule 23).

## Index

| # | Rule | Invariant | Narrative |
|---|---|---|---|
| 1 | Fortinet ownership scoping — Charon only creates/edits `charon-*` objects | invariants | — |
| 2 | Enforcement is dry-run by default | invariants | — |
| 3 | Secrets never leave plaintext | invariants | — |
| 3a | Credentials-tab secrets are sealed and never returned; integration-owned rows are invisible to the tab | invariants | — |
| 3b | A stored sign-in secret never follows a changed destination | invariants | — |
| 4 | Agent trust = pin + bearer | invariants | — |
| 4a | A pin rotation can never strand the fleet (unstaged pin refused; last / served pin never retired) | invariants | — |
| 5 | Leader-only singletons | invariants | — |
| 6 | Roles branch on flags, never the role string | invariants | — |
| 7 | The repo is public — no secrets, real hostnames, PII/COI/CIM | invariants | — |
| 8 | API tokens act only through their bound role | invariants | narrative-8 |
| 9 | An HA enrollment token buys only the right to ask | invariants | narrative-9 |
| 10 | Nobody grants authority they do not hold | invariants | narrative-10 |
| 11 | A secret is never sent to an unauthenticated server (SSH host key / TLS cert TOFU pins) | invariants | narrative-11 |
| 11a | A stored secret follows its destination | invariants | narrative-11 |
| 12 | A push deploy runs as root only behind fullwrite, a pinned transport, a verified installer and a sealed single-use code | invariants | narrative-12 |
| 13 | The agent CLI's privilege is the operating system's (two endpoints; the bearer never crosses the channel) | invariants | narrative-13 |
| 14 | An endpoint's state is server-authoritative and bearer-scoped (names only; delivery is not enforcement) | invariants | narrative-14 |
| 15 | A user binding is only as strong as the way it was made (login outranks os-user; the browser code is typed and confirmed) | invariants | narrative-15 |
| 16 | A device's facts are its own assertions (device_* tag sources trust the host's administrator; a rename is audited; manual assignment is the exception) | invariants | narrative-16 |
| 17 | Host enforcement only restricts, in its own table, and watches by default (monitor default; enforce is fullwrite-gated per endpoint; rollback and local hold) | invariants | narrative-17 |
| 18 | The app never holds root; a privileged host action is a request root answers (NoNewPrivileges kept; root `.path` units with one fixed job; spool read as the app; root runs only root-owned files) | invariants | narrative-18 |
| 19 | A first-time sign-in with no group mapping gets no access (built-in protected `Restricted`, empty matrix; never a wider fallback; the dashboard says to contact an administrator) | invariants | narrative-19 |
| 20 | A browser is its own cookie; with the gate on only a registered browser of the account sees anything (thumbprint + Endpoint; one 403 `device_not_registered`, bearers never gated, no `req.secure` requirement; approvers are a list; settings `.env`-locked; self-approval off by default) | invariants | narrative-20 |
| 21 | An account's theme is the account's, and the install picks the default (Default dark/light, Erdtree band, or Custom grounds + text inline on `<html>`; own → `ui.defaultTheme` → none; the dialog previews live, only Save writes; band steps saved unaudited; plain ids only via a preference) | invariants | narrative-21 |
| 22 | Automations and alerts are Polaris's engine, read off Charon's endpoints (`assetId` = `Endpoint.id`; cited in code as 22(a)…22(m) for the clauses) | invariants | narrative-22 |
| 22a | An automation alerts only about an endpoint that can still trigger (revoked or in a maintenance window = out of scope; polaris 37) | invariants | narrative-22 |
| 22b | The more specific automation wins on the same trigger (carve-out; polaris 18) | invariants | narrative-22 |
| 22c | A hold counts readings, and a reading is one engine tick (polaris 19, 66) | invariants | narrative-22 |
| 22d | The record of a sent alert email never raises or resets an automation (`notification.email_sent`; polaris 106) | invariants | narrative-22 |
| 22e | A grouped alert is one live alert per group key; a disabled group governs nothing; a percent threshold gates opening (polaris 75, 75(b), 193) | invariants | narrative-22 |
| 22f | How a person is reached is theirs, not the automation's (`User.notificationPreference`; polaris 39) | invariants | narrative-22 |
| 22g | Delivery secrets are sealed, masked and follow their destination (channel config, api_call headers; polaris 114(h), Charon 3, 11a) | invariants | narrative-22 |
| 22h | "My conflicts" is a view preference on the account (`User.conflictScope`; badge and dot count by it; a bearer counts all; polaris 141(g)) | invariants | narrative-22 |
| 22i | The engine, delivery drain and escalation sweep run once, on the leader, never overlapped (Charon 5) | invariants | narrative-22 |
| 22j | Quiet time withholds the send, never the alert; held sends are summarised when it ends (polaris 92, 44, 120) | invariants | narrative-22 |
| 22k | Maintenance pauses alerting about an endpoint, and nothing else: no fire in a window, down alerts retired, others frozen; holds around agent upgrade / reinstall / uninstall; write = own schedules (polaris 80) | invariants | narrative-22 |
| 22l | The address book routes alerts to manual contacts responsible for the triggering endpoint, resolved at fire time with no fleet scan; writes owner-only below `contacts` fullwrite (polaris 43(c)) | invariants | narrative-22 |
| 22m | Acknowledging or clearing an alert reaches only the endpoints you brought in, below Full Read-Write (owner half of polaris 141(e); no tag half) | invariants | narrative-22 |
| 23 | An install may require every enforcement-mode change to email someone, and name who always hears — and the policy never changes what is written (`operationNotifyPolicy`; refusal before the write; polaris 217) | invariants | narrative-23 |

Related: `charon-change-impact` (where each rule is enforced in code),
`charon-enforcement` (rules 1, 2, 5 in the pipeline), `charon-agent` (rules 4, 13, 14, 15, 16).