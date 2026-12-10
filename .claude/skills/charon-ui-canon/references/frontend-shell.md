# Frontend shell

From ARCHITECTURE.md § 10 (verbatim first paragraph), expanded.

Vanilla, no build. `api.js` (CSRF-threaded fetch, 401→login), `app.js`
(`Charon.init()` → fetch `/auth/me` → render permission-gated sidebar → page
load; toast; theme), `table-sf.js` + `styles.css` (verbatim from polaris) +
`charon.css` (overlay), `theme-init.js` (polaris theme system, below). Pages: login, index (dashboard), endpoints, tags,
groups, integrations, server-settings (tabbed), events, users, account, agent-login, device-approve,
signed-out, setup, and device (the browser-registration screen, no app shell).

## Nav and permission gating

`public/js/app.js → NAV_ITEMS` is `[href, label, icon, permKey]`; `renderNav()` keeps an item
when `can(permKey, "read")` — `permKey` may be an array, any one of which suffices (Users:
`["users", "authentication"]`) — and shows Server Settings when either `serverSettingsSystem` or
`serverSettingsData` is readable. The user badge (top right) opens the **account menu** (polaris `openUserMenu`, via
`row-menu.js → showRowMenu`). Its rows are:
- **Timezone: <zone>**. This opens app.js's own `#tz-modal` picker, which reads and writes `/me/timezone`.
- **Layout: 16:9 / 16:10 / Auto**. This is per browser: localStorage `charon-layout` sets
  `<html data-layout>`, which styles.css's `--layout-max-width` reads.
- **Themes: Dark / Light / Erdtree / Custom** (business rule 21; Dark / Light name a Default theme). This opens the Themes
  dialog (`public/js/theme-picker.js`, fetched on first use by `app.js → openThemesDialog`),
  which reads and writes `/me/theme`. It is per ACCOUNT, not per browser.
- **My account**.
- **My browsers**. The browsers this account signed in from (business rule 20): app.js loads
  `user-devices.js` on first use and calls `CharonDevices.openMine()` (`/auth/devices`).
- **Logout**.

Unlike polaris, the password, two-factor and passkey setup rows are not in the menu. They live on
My Account, by the user's choice. The Notifications row comes with the push port. There is no
sidebar Logout.

**Display timezone.** `public/js/display-time.js` is loaded in `<head>` on every app page.
- It owns `displayTimeZone`, `setDisplayTimeZone`, `timeZoneOpts`, `timeAgo`, `formatDateTime` and
  `formatShortDateTime`.
- It caches the account's zone in localStorage under `charon-timezone`, and `Charon.init()` corrects
  that cache from `/auth/me`.
- Every absolute timestamp goes through `formatDateTime`, or spreads `timeZoneOpts()` (as
  Maintenance's `formatLocalTime` does). There is no server-clock display or server timezone
  override — the Time & NTP tab was removed.

`Charon.logout()`
signs out (SAML sessions via `/auth/saml/logout`, following the IdP's single-logout URL) and
lands on `/signed-out.html`; a client idle timer mirrors `autoLogoutMinutes` from `/auth/me`. `can(key, level)` ranks the current user's
`permissions[key]` (from `/auth/me`) against the level, defaulting to `read`. A new page needs a
`NAV_ITEMS` row with the key its mount checks (`charon-api-rbac` → routes-overview.md).

The sidebar brand (name, subtitle, optional logo) comes from `GET /server-settings/branding`
(Server Settings → Customization), cached in localStorage (`charon-branding`) so it paints
without a flash; only Charon's fixed `/uploads/custom-logo.(png|jpg|webp)` URLs render as a
logo (`app.js → brandHtml()`). The login page (`login.js`) reads the public trimmed view at
`GET /branding` before sign-in: name, subtitle, and the logo only when "show on login page" is on.

Which mark a surface paints is `public/js/brand-logo.js`'s call (`window.CharonBrandLogo`,
ported from polaris; loaded before `app.js` / `login.js`): a custom upload (per-surface flag)
→ shipped theme-paired art → none, in which case the name shows as text. Charon ships **no art
yet** — `ART` is null. To add it, drop light/dark files into `public/img/brand/` and fill `ART`
(login = horizontal, sidebar = vertical, favicon = symbol; the shape is in the file's
comment); the sidebar, login and favicon pick it up, swapping on a theme-family flip
(`onThemeChange` swaps the `<img>` only — never `renderNav`, which would snap the band).
An uploaded logo also becomes the favicon. `tests/unit/brandLogo.test.ts` covers the resolver
and fails if `ART` names a missing file.

## Registered-browser gate, client half (business rule 20)

With the gate on, the server answers every data request from a browser that is not a
registered browser of the signed-in account with one refusal, 403
`{code:"device_not_registered"}`. `app.js` (top of the file, `window.CharonDeviceGate`) wraps
`window.fetch` once, so both client layers and every raw fetch are covered: on that refusal
it clears sessionStorage, Cache Storage and every localStorage key except
`DEVICE_GATE_KEEP_KEYS` (`charon-theme`, `charon-branding`, `charon-layout`), then
`location.replace("/device.html")`. `Charon.init()` sends the same refusal from `/auth/me` to
the gate instead of the login page. `device.js` keeps its own copy of the keep list (it loads
no app.js); `tests/unit/deviceGateClient.test.ts` runs the real block and holds the two lists
equal. A new appearance-only localStorage key belongs in both lists, or the gate wipes it.

The Users nav item carries `#nav-device-dot` (yellow) while browsers wait for approval:
`refreshDeviceDot()` polls `/devices/pending-count` every 30 s, only for an approver
(`/auth/me → deviceApprover`); `window.refreshDeviceDot` lets the Browsers slide-over
refresh it after an approval.

## Theme system (polaris's, ported whole)

Three theme SETS per account (business rule 21, polaris rule 216), chosen in the Themes dialog
and stored on the User (`/me/theme`; `/auth/me` carries the resolved one):

- **Default** — the plain `default-dark` / `default-light` palettes (no glow, no band). The
  install default may also say "follow the device".
- **Erdtree** — the time-of-day themes: `morning`, `noon` (daylight family) and `nightfall`
  (dark, the fallback), plus `afternoon`, a transit palette the dial fades through but never
  saves. A band click is the account's choice of hour: saved to the account a second after the
  last click, without an Event.
- **Custom** — a Dark or Light base (borders, accent, status) with the five grounds and the text
  colour replaced inline on `<html>` (`themeCustomVars`); text is automatic (light on dark
  Panels, dark on light) unless chosen, with a contrast warning under 4.5:1.

With no choice and no install default, the browser keeps its own time-of-day theme, as before
rule 21. The retired `dark` / `light` ids match nothing and fall back to the OS preference.

| Piece | Where |
|---|---|
| Token blocks (incl. `default-dark` / `default-light`), crossfade, page glows, `.theme-band` / `.theme-banner` / Themes-dialog styles, view-transition types (`polaris-theme*` — keep the name, the CSS keys on it) | `public/css/styles.css` (verbatim polaris) |
| Pre-paint resolve on EVERY page (login, signed-out, setup, agent-login too): `charon-theme-pref` → `data-theme-set`, `charon-theme-vars` → inline tokens (untrusted: custom properties with colour-ish values only), `charon-theme` → `data-theme` (plain ids only with a preference) → else OS; following the OS while nothing is saved or while a Default follows the device | `public/js/theme-init.js` (`KNOWN`, `PLAIN`) |
| The catalogue (`THEMES`, `TRANSIT_THEMES`, `PLAIN_THEMES`, `DEFAULT_THEME`, `_getTheme`, `isLightTheme`) and the account's theme (`normalizeThemePref`, `applyThemePref`, `adoptAccountTheme`, `themeCustomVars`, `themeTextFor`, `saveAccountTheme`, the `themesetchange` event) | `public/js/theme-core.js` (loaded before `app.js`) |
| The dial: `THEME_BAND_POS`, `advanceTheme()`, the sidebar slot (band on Erdtree, a "Dark Theme" / "Light Theme" / "Custom Theme" banner that opens the dialog otherwise), the account menu's Themes row, the `themechange` event, `window.__charonThemeEngine` | `public/js/app.js` |
| The Themes dialog (every pick previews live; Cancel / × / Escape / backdrop revert; Save writes) | `public/js/theme-picker.js` (own overlay — `settings-ui.js` is port-pages only) |
| The install default | Server Settings → Customization → Default Theme card (`server-settings-customization.js`) |
| Band art | `public/img/brand/time-strip-desktop.webp` (from polaris) |

The band sits at the bottom of the sidebar, under Server Settings; one click steps to the next
theme (delegated listener — never wire a second one). Branch on `Charon.isLightTheme()` (also
`window.isLightTheme`), never on an id; anything that caches colours listens for
`themechange`. A preference moves the engine with `setTheme(id, phase, fromPref)` — never as a
band click, because under a view transition the engine applies the id after `applyThemePref`
has returned. Adding a theme = add it in polaris first, re-copy `styles.css`, then one entry in
`THEMES` (theme-core.js) + `THEME_BAND_POS` (app.js) + `KNOWN` (theme-init.js).
`tests/unit/themeSystem.test.ts` fails when the lists disagree or a page that loads `app.js`
lacks `theme-core.js`; `tests/unit/themePrefDom.test.ts` pins the account layer and the dialog.
Login and setup paint no wrapper fill, so the theme's sky glow shows behind the card as on the
app pages.

## Page-change crossfade (polaris's, ported whole)

`public/css/page-transitions.css` (verbatim polaris) opts the app pages into a cross-document
view transition with the sidebar held still. It needs, on every page that loads `app.js`:
`theme-init.js` in `<head>`; `<link rel="expect" href="#polaris-nav-ready" blocking="render">`
in `<head>`; the stylesheet link; and `<span id="polaris-nav-ready" hidden></span>`
immediately after the `app.js` script tag. The marker id keeps polaris's name so the copied
CSS's comments stay true. `app.js` draws the rail before first paint from the cached user
(`charon-user` in localStorage: name, role, permissions, version — UX only, cleared on logout
and on a failed `/auth/me`) via `renderNavFromCache()` at the end of the file. Login and setup
must never link `page-transitions.css` (logging in would crossfade).
`tests/unit/pageTransitionWiring.test.ts` checks every app page — a new page needs all four.

## `window.Charon`

`init`, `toast`, `escapeHtml`, `csrfHeaders`, `can`, `user`, `isRestrictedRole`, `isDeviceApprover`,
`logout`, `setBranding`, `isLightTheme`, `advanceTheme`, `openThemesDialog` — exported by `public/js/app.js`.
Page scripts call `Charon.init()` first and build after it resolves; an unauthenticated
`/auth/me` redirects to `/login.html`.

`isRestrictedRole()` is identity, not capability: true for the built-in no-access `Restricted`
role (business rule 19), and used only by the dashboard to swap its tiles for a
contact-your-administrator notice. Gate controls with `can(key, level)`. Every request
`init()` makes on every page is ungated (`/auth/me`, `/me/timezone/detected`,
`/server-settings/branding`) or wrapped in `can()` (`/server-settings/identification`, the
sidebar version stamp, needs `serverSettingsSystem:read`) — a Restricted session reaches no
gated route, so an unwrapped one is a 403 on every page load.

## Setup wizard

`public/setup.html` + `public/js/setup.js` talk to the unauthenticated first-run API
(`src/setup/setupRoutes.ts`, served by `src/setup/setupServer.ts`) and load no `app.js`. After
finalize the server process exits; the page polls `/health` until the configured app answers,
then redirects to login (`deploy` → cross-cutting-deployment.md → First-run wizard).

## The agent has no GUI

The endpoint agent is a service + CLI (`charon-agent`); the Tauri window and its `agent/ui/`
copies of the stylesheet are gone. The one page the agent leans on is
`public/agent-login.html` (`public/js/agent-login.js`, styles `.agent-login-*` in
`charon.css`) — the browser half of `charon-agent login`, an ordinary Charon page behind the
ordinary sign-in. See `charon-agent`. Form-input note that page relies on: use `type="text"`
(with `inputmode`) rather than `type="url"` / `type="email"` — the polaris stylesheet styles
only text, password, number and datetime-local inputs.

## Alerts in the shell (business rule 22)

- **Nav**: `Automations` (`/automations.html`, icon `zap`) is gated on `automationManagement`
  in `app.js`'s nav table.
- **Events nav dot** (`app.js → refreshConflictDot()`, also `window.refreshConflictDot`):
  polled every 30 s; sums live conflicts (`GET /conflicts/count`, by the account's
  `conflictScope` — rule 22h) and live unacknowledged alerts (two `GET /alerts?acknowledged=false&limit=1` totals, one
  filtered to serious / critical); red when any conflict or serious / critical alert is live,
  amber otherwise, hidden at zero. Each half is fetched only
  when its key (`events:read` / `alerts:read`) is readable.
- **Account menu → notification preference** (Email / Push / Email and push): stored on the
  account (`/me/notification-preference`, rule 22f). Push enrollment is the consequence of the
  choice — `push.js` is loaded on demand, registers `sw.js` and syncs this browser's
  subscription (`/push-subscriptions`). Shown at `alerts:read`.
- **Read-only modals**: `settings-ui.js → openModal({ readOnly: true })` locks a modal for
  viewing (`.modal-readonly`; buttons marked `data-ro-keep` stay).
