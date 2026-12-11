---
name: charon-ui-canon
description: "Charon frontend (vanilla JS, no build step, public/): the shared Polaris UI design system (public/css/styles.css is a verbatim copy) plus the additive charon.css overlay, which file is the reference implementation of each UI pattern (table + modal + toast, cards + data-driven modal, tabs, the Server Settings folder tabs + folder card with per-tab modules (settings-api.js / settings-ui.js), the TableSF sortable / filterable / adjustable-column table), the page → permission-gate table, the shared modules never to re-derive (api.js, app.js window.Charon, table-sf.js, theme-init.js), and the Sign in a device page behind charon-agent login. Load for any change under public/, any HTML/CSS/JS/theme work (dark / light mode, the morning / noon / nightfall theme band, the page-change crossfade, the sidebar or login logo, favicon, brand-logo.js), a new page, table, modal, tab, badge or toast, the Users page / Authentication modal / My Account / login and signed-out pages, browser registration (the /device.html screen, the /device-approve.html approval page, the Browsers slide-over, My browsers, the Browser Registration tab), nav or sidebar gating, Charon.can(), or a question about how the UI is built."
---

# Charon UI canon

Charon's UI is vanilla JavaScript + static HTML in `public/`, served as-is (no build step). It
uses the **Polaris UI design system**: `public/css/styles.css` is a verbatim copy of Polaris's
stylesheet, so every class (`.layout`, `.page-header`, `.table-wrapper`, `.modal-overlay`,
`.btn*`, `.card`, `.settings-card`, `.page-tabs`, `.badge-*`) behaves as in Polaris.
`public/css/charon.css` is a small additive overlay — **never redefine a Polaris class there**.

**Design system.** Before building a new pattern, check whether Polaris UI already has it (the
Polaris repo's `design/` sources and its published Polaris UI design-system artifact). Reuse its
markup and class names; add only what is genuinely Charon-specific to `charon.css`. Charon has
no design system or design-sync of its own; if `styles.css` is re-copied from Polaris, diff it
first — a local edit there is lost on the next copy.

## Which file

| You are building or changing… | Read |
|---|---|
| a table, modal, toast, card grid, tabs, or the TableSF sortable / filterable table | [references/canon-patterns.md](references/canon-patterns.md) |
| the shell: `Charon.init()`, nav + permission gating, `api.js`, theme, page list | [references/frontend-shell.md](references/frontend-shell.md) |

Every pattern section names the canonical file and the conventions to match. If your change
replaces a canonical, moves its file, or invalidates a convention, fix the canon file in the same
commit (`/charon-docs-sync`).

## Page → gate

| Page | File | Gate (`Charon.can`) |
|---|---|---|
| Dashboard | `public/index.html` + `public/js/dashboard.js` (a `Restricted` session — `Charon.isRestrictedRole()` — gets a contact-your-administrator notice in `#dashboard-empty-state` instead of the tiles, and no further request; business rule 19) | — |
| Endpoints | `public/endpoints.html` (+ Deployments section: deploy modal and row actions at `endpoints:fullwrite`; the credential picker needs `credentials:read`, discovered devices `directory:read`; the Host firewall column shows at `enforcement:read`, its Enforce / Stop enforcing action and the Always-allow networks modal's save at `enforcement:fullwrite`; the **Enforcement notifications** header button (business rule 23, `CharonOperationNotify.openPolicyModal`) opens the install's policy at `enforcement:read`, editable at fullwrite; the toolbar Maintenance button and the in-maintenance badge at `maintenanceManagement:read`, the row Maintenance / End maintenance actions and schedule edits at `maintenanceManagement:write` — rule 22(k)) | `endpoints:read` |
| Tags & Policies | `public/tags.html` | `tags:read` |
| Groups | `public/groups.html` | `groups:read` |
| Integrations | `public/integrations.html` — folder tabs Integrations · Agents (`integrations.js → wirePageTabs`). The Agents tab (polaris "Polaris Agents", minus its Discovery Rules card) holds the Charon Agent card (shell: `agent-cards.js`; body: `agent-build.js`, polaris's card ported whole — binaries, Build, fleet line + Upgrade all, Installed agents slide-in, Clean up, server URL, auto-upgrade, cert pin rotation, code signing; pane order pinned by `tests/unit/agentCardWiring.test.ts`) and the SSH Deployment card (`agent-ssh-onboarding.js` + `pinned-tls-certs.js`). Every control is gated on its own route's key: `serverSettingsSystem` read for the card and the SSH card, write for Build / Clean up / server URL / signing, **fullwrite** for staging or retiring a pin; `endpoints` read for the fleet line and the Installed agents list, fullwrite for per-host actions; Upgrade all and the auto-upgrade switch need `serverSettingsSystem` write **and** `endpoints` fullwrite. The tab shows when `serverSettingsSystem` or `endpoints` is readable (`CharonAgentCards.anyVisible`) | `integrations:read` |
| Mode-change dialog | `public/js/operation-notify.js` (`window.CharonOperationNotify`; needs `recipient-picker.js` loaded first, supplies its bare `escapeHtml` on the app.js layer) — `confirmModeChange()` is the one dialog for an integration's dry-run ⇄ enforce and an endpoint's monitor ⇄ enforce: the change in words, an **Email notifications** box locked on while the install's policy requires it, To / Cc / Bcc and email channels (polaris `notifyEditor`); `openPolicyModal()` is the policy (business rule 23). Loaded by `endpoints.html` and `integrations.html` (`tests/unit/operationNotifyDom.test.ts`) | `enforcement:fullwrite` (defaults) |
| Events | `public/events.html` + `public/js/events.js` — plus the **Alerts slide-in** (business rule 22, polaris port): the Alerts button + badge, a view select Alerts · Acknowledged · Conflicts, and a My / All conflicts select (`User.conflictScope`, rule 22h). Alerts views need `alerts:read`; Acknowledge `alerts:write`, Clear `alertClear:write`; conflicts need `events:read`, Retry `enforcement:write`. Endpoint links land on `endpoints.html?id=` / `#endpoint=` (`highlightLinkedEndpoint`) | `events:read` |
| Automations | `public/automations.html` + `public/js/automations.js` — a protected page (`src/app.ts` `protectedPages`); folder tabs Manage (`automations-ui.js` list, `automations-wizard*.js` the rule wizard, `scope-vocabulary.js`, `recipient-picker.js`, `automations-portability.js` import / export) · Delivery (channels: smtp / M365 / Slack / Teams / Pushbullet / Web Push) · Groups (`alert-groups.js`, `alert-members-modal.js`) · Address Book (`automations-address-book.js`, shown with `contacts:read`; rule 22(l)). Polaris's page ported whole; it runs on `settings-api.js` / `settings-ui.js` (polaris's api.js / ui.js layer). A reader without `automationManagement:write` gets every modal read-only (`openModal({ readOnly })`) | `automationManagement:read` |
| Acknowledge alert | `public/alert-ack.html` + `public/js/alert-ack.js` / `alert-ack-view.js` — the page an alert email's Acknowledge link opens. Not in the nav; a protected page (sign-in bounces back). A reader with only `alerts:read` sees the alert and is told why they cannot acknowledge (polaris rule 25) | `alerts:read` (acknowledge: `alerts:write`) |
| Service worker | `public/sw.js` + `public/js/push.js` (`window.polarisPush`) — Web Push receipt and the notification's Acknowledge action (`source: web_push_action`); registered only when the account's preference includes push | — (`alerts:read` to enroll) |
| Users | `public/users.html` + `public/js/users.js` (polaris port) | nav: `users:read` OR `authentication:read`; Roles section `roles:read`; Group Mappings `users:fullwrite`; Authentication settings button (a gear icon, `#btn-auth-settings`, like the other pages' settings buttons) `authentication:read` (Save / Test at write) |
| My Account | `public/account.html` + `public/js/account.js` (account menu → My account; the only place to set up password / 2FA / passkeys) | — (any signed-in operator; own password / 2FA / passkeys) |
| Sign in a device | `public/agent-login.html` + `public/js/agent-login.js` — the browser half of `charon-agent login`: type the code the device shows, see which device asked, confirm. Not in the nav; a protected page, so an unauthenticated visit bounces through sign-in and returns. The code is typed, never read from the address bar (business rule 15) | — (any signed-in user; binds their own identity) |
| Approve a browser | `public/device-approve.html` + `public/js/device-approve.js` — the page a browser-waiting email links to (`?id=<deviceId>` and nothing else). An app page (sidebar, account menu); loading is a GET of `/devices/:id`, only a button POSTs; the server answers 403 to anyone off the approver list and the page says so. Not in the nav | protected page; approver list (server-side) |
| Register this browser | `public/device.html` + `public/js/device.js` — where the registered-browser gate (rule 20) sends a signed-in browser that is not registered: name it (prefilled once with the server's User-Agent guess, `suggestedName`) and request approval, self-approve, Email me a code (Self-Registration + mail + an address), or redeem an enrollment code; a pending request shows its thumbprint and re-checks every 15 s. Login-card shell; loads **no** `app.js` (the gate refuses its reads) — only `/auth/device*`, `/auth/logout`, `GET /branding` (`tests/unit/devicePageDom.test.ts`). Plain HTTP is a note, never a block | signed in (any account) |
| Signed out | `public/signed-out.html` | public — every logout lands here (no form) |
| Server Settings | `public/server-settings.html` | nav: `serverSettingsSystem:read` or `serverSettingsData:read`; each tab gated separately (below) |
| Login | `public/login.html` + `public/js/login.js` | public — password, passkey, SSO buttons (shown per `/auth/*/config` probe), second-factor and forced-change steps; `?local=1` / `?error` bypass "skip login page" |
| First-run setup | `public/setup.html` | public, only before setup completes |

### Server Settings tab → gate (`public/js/server-settings.js → SETTINGS_TAB_PERMS`, read level)

| Tab (data-tab) | Module | Gate |
|---|---|---|
| Identification (`identification`) | `server-settings-identification.js` | `serverSettingsSystem` |
| Credentials (`credentials`) | `server-settings-credentials.js` | `credentials` |
| Customization (`customization`) | `server-settings-customization.js` (branding, logo, the Default Theme card of business rule 21 — its Save needs `serverSettingsSystem` write, reboots) | `serverSettingsSystem` |
| Web Server (`certificates`) | `server-settings-webserver.js` (+ `pinned-tls-certs.js`, mounted: the Pinned server identities card, `window.CharonPinnedTlsCerts`) | `serverSettingsSystem` |
| Maintenance (`maintenance`) | `server-settings-maintenance.js` (the agent cards moved to Integrations → Agents) | `serverSettingsData` |
| Retention (`retention`) | `server-settings-maintenance.js` | `serverSettingsData` |
| API Tokens (`api-tokens`) | `server-settings-api-tokens.js` | `apiTokens` |
| High Availability (`ha`) | `server-settings-ha.js` | `serverSettingsSystem` |

The tab hide is UX only — every route checks its own key (`charon-api-rbac` → endpoints.md),
and a tab's mutating controls need the route's write / fullwrite level. Known gap: a user with
only `credentials` or `apiTokens` read gets no sidebar link (the nav checks the two
`serverSettings*` keys).

## Frontend conventions (always apply)

- **Shared modules, never re-derived**: `public/js/api.js` (`window.api.{get,post,put,patch,del}`,
  CSRF-threaded, 401 → login), `public/js/app.js` (`window.Charon.{init,toast,escapeHtml,
  csrfHeaders,can,user,isRestrictedRole}`), `public/js/table-sf.js` (`TableSF`, `setupColumnLayout`),
  `public/js/theme-init.js` (loaded first in `<head>`), `public/js/theme-core.js` (the theme
  catalogue and the account's theme).
- **Themes are polaris's** — per account (business rule 21): Default (plain `default-dark` /
  `default-light`), Erdtree (`morning` / `noon` / `nightfall`, stepped by the sidebar band) or
  Custom (a base + five grounds + text, inline on `<html>`), chosen in the Themes dialog, with an
  install default on Customization (frontend-shell.md → Theme system). Branch on
  `Charon.isLightTheme()`, never on a theme id; the old `dark` / `light` ids are retired.
- **Script order** on an app page: `theme-init.js` → `display-time.js` (both head) → `api.js` → `brand-logo.js` →
  `theme-core.js` → `app.js` → the `#polaris-nav-ready` marker → `row-menu.js` (every app page: the user badge's
  account menu; `tests/unit/accountMenuWiring.test.ts`) → `table-sf.js` when used → the page script. The
  head also carries the render-blocking `#polaris-nav-ready` expect link and
  `page-transitions.css` (frontend-shell.md → Page-change crossfade).
- **The polaris-port pages have their own client layer**: `settings-api.js` (polaris
  `api.<namespace>.*`) and `settings-ui.js` (polaris `openModal` / `showConfirm` / slide-overs /
  `permAtLeast` / `val` / `revealOverlay` / `PolarisPrefs`) are loaded ONLY by
  `public/server-settings.html`, `public/users.html` and `public/account.html`, where
  `settings-api.js` replaces Charon's `api.js` (not loaded there). Never mix the two layers on
  one page; code on a port page calls `settings-api.js`, not `window.api`. The one sanctioned
  crossing is `agent-tab-bridge.js` on `integrations.html`: it defines exactly the port globals
  the agent modules call (`api.serverSettings.*` and `api.agentDeployments.*` over
  `window.api`, `permAtLeast`, `showToast`, `showConfirm`, `escapeHtml`, `formatBytes`, and
  the slide-over helpers incl. polaris's `buildSlideover`) — an `api.serverSettings`
  method those modules start calling must be added there too, or the Agents tab breaks
  silently while Server Settings keeps working (`tests/unit/agentCardWiring.test.ts` checks
  every call `agent-build.js` makes against the bridge). The second crossing is
  `public/js/user-devices.js` (`window.CharonDevices`): it runs on users.html (port layer)
  AND on every Charon-layer page (app.js lazy-loads it for the account menu's My browsers),
  so it carries its own HTTP helper (fetch + `charon_csrf`, errors with `.status` / `.data`)
  and feature-detects each UI helper (`buildOverlay`, `showConfirm`, `buildSlideover`,
  `showToast` / `Charon.toast`), falling back to a local copy — never call a port global
  bare in it (`tests/unit/userDevicesDom.test.ts`). The polaris
  row-context menu is `public/js/row-menu.js` (`showRowMenu`) — polaris's row gestures ride a
  `<tr data-row-menu-row>`: right-click anywhere on the row shows its menu, double-click
  anywhere replays its trigger (the primary verb, else the menu); fields, buttons, labels and
  real links keep their own double-click (`tests/unit/rowMenuGestures.test.ts` pins the
  opted-in tables); the self-service modals are
  `password-self.js`, `totp-self.js`, `passkeys-self.js` (+ `webauthn.js`, which `login.js` also
  loads standalone).
- **Escape everything interpolated into HTML** with `Charon.escapeHtml`.
- **Gate controls with the key the route actually checks** — a client gate naming another
  page's key fails silently (the control never renders).
- **Menu entries never end in "…"** ("Edit", not "Edit…"), even when they open a dialog.
- `public/` scripts share one global scope and have no typecheck: after a merge that touched
  `public/js`, open the page and read the console.

Related: `charon-api-rbac` (the gates behind each page), `charon-agent` (the agent has no GUI;
`public/agent-login.html` is its one page).
