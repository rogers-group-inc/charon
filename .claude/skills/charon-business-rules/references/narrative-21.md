<a id="rule-21"></a>
## Rule 21 — An account's theme is the account's, and the install picks the default

### What happened

2026-12-10. Charon carries the Polaris UI design system: `public/css/styles.css` is a verbatim
copy of Polaris's, and its theme system (the morning / noon / nightfall time-of-day themes and
the sliding band at the foot of the sidebar) was ported whole. Polaris then gave each account
its own theme (its business rule 216, 2026-12-08, with a custom text colour added 2026-12-09),
and the next re-copy of `styles.css` brought the new token blocks over. Without the rest of the
feature Charon had the same gap Polaris had closed: only the time-of-day themes, the choice
held in one browser's `localStorage`, no plain dark or light screen, no way to pick one's own
colours, two browsers of one account free to disagree, and no way for an install to say what a
new account sees.

### Why it happened

The theme choice was a property of the browser, not the account, and the only themes on offer
were the time-of-day set. Nothing on the server knew a theme existed.

### The decision

Port Polaris's rule 216 as-is (the owner's decisions there, 2026-12-08 / 09):

1. **Three sets.** *Default* is the plain pair, Dark and Light, with still grounds, no band and
   no page glow. *Erdtree* is the existing morning / noon / nightfall set and its band, kept as
   it is (Charon keeps Polaris's name for the set; it had no name of its own for it). *Custom*
   starts from the Dark or Light base: borders, accent and status colours come from the base,
   and the five background tokens are the account's own.
2. **Text follows the backgrounds.** A custom theme also has a text colour. By default it is
   automatic: light text on dark panels, dark text on light ones (`themeTextFor`, WCAG contrast
   against `bg-primary`). The account can pick its own (`colors.text`); the dialog warns below
   4.5:1 but does not refuse it. The quieter text tones are mixed from it toward the panels.
3. **On the account, not the browser.** `User.themePreference` stores the choice, `/auth/me`
   carries it, and every page adopts it on boot (`adoptAccountTheme`). `localStorage` keeps a
   copy (`charon-theme-pref`, `charon-theme-vars`) only so the first paint, before `/auth/me`
   answers, is already right — `theme-init.js` reads it ahead of the CSS on every page, the
   login, signed-out, setup and agent-login pages included.
4. **The install picks the default.** Server Settings → Customization → Default Theme sets the
   `ui.defaultTheme` Setting (Default with Dark / Light / follow the device, Erdtree with a
   starting hour, or Custom). It applies to every account without a saved choice.
5. **Live preview, Cancel reverts.** Each pick in the Themes dialog paints at once. Cancel, ×,
   Escape and a click off the dialog all put back what was showing; only Save writes.
6. **The banner says which set.** The sidebar keeps the band for Erdtree and shows the words
   Dark Theme, Light Theme or Custom Theme otherwise; a click on the words opens the dialog.
7. **The band still saves.** With Erdtree showing, stepping the band is a choice of hour, so it
   is saved to the account too — debounced one second, and not audited, because one Event per
   click would bury the Events page.

**Why the plain ids need a preference.** The bare `charon-theme` key existed before this rule
and the band still writes it. If it could name `default-dark`, a page loaded with the Erdtree
set showing could land on a plain theme with no band to leave it by. So `_themeExists` accepts
only the band's themes, and the plain pair is reached only through a preference
(`themeIdForPref`).

**Why custom colours go inline on `<html>`.** The glass surfaces (modals, slide-overs, menus)
mix their colour from the grounds at `:root`; overriding them lower down leaves those mixes on
the base's colours. On `<html>` every derived token recomputes from the account's colours.
`theme-init.js` treats the remembered tokens as untrusted: only custom properties, only
colour-ish values.

**Where Charon differs from Polaris, and why.**
- Charon has no phone app and no wallboard, so the phone's Material token ladder and the
  More-tab label are not ported, and the dialog says a saved theme follows the account to
  "every browser you sign in on".
- Polaris's band engine lives in its `theme-core.js`, shared by three surfaces; Charon has one
  surface, so `public/js/theme-core.js` holds the catalogue and the account's theme while the
  engine stays in `public/js/app.js`.
- A preference moves the engine with a `fromPref` flag (`app.js → setTheme`), not only
  Polaris's `_themePreviewing`: under a view transition the engine applies the id after
  `applyThemePref` has returned and cleared that flag, so a dialog preview of an Erdtree hour
  would otherwise be saved to the account as a band step, and a preview's id left behind for
  the next page's first paint.
- The dialog carries its own overlay: Charon's `buildOverlay` is in `settings-ui.js`, which only
  the polaris-port pages load, and the account menu is on every page. It saves with `fetch` and
  the CSRF cookie (`saveAccountTheme`) for the same reason — the precedent is the timezone
  picker.
- `theme-init.js` re-reads the remembered preference whenever the OS colour scheme changes, so
  a Default that follows the device keeps following it after first paint.

### Pinned by

`tests/unit/userThemeService.test.ts` (validator, resolution, auditing, the default's cache),
`tests/unit/themePrefDom.test.ts` (the account layer, the first paint, the dialog's preview /
revert / save), `tests/unit/themeSystem.test.ts` (the catalogue lists agree; every page that
loads `app.js` loads `theme-core.js` first; every page runs `theme-init.js` in `<head>`).
