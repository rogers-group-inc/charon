# Routes overview — mount order and gates

`src/app.ts` mounts `/api/v1` → `src/api/router.ts` (after the login / enroll limiters), plus
`/health` and `/metrics` (each optionally bearer-gated by `HEALTH_TOKEN` / `METRICS_TOKEN`) and
`/uploads` static. The agent telemetry WebSocket (`/api/v1/agents/ws`) is an HTTP upgrade
handler attached in `src/app.ts` on agent-comms roles, not an Express route.

Order inside `router.ts` matters:

| Order | Mount | Router file | Gate |
|---|---|---|---|
| 0 | (all) | — | `attachApiToken` resolves any bearer first |
| 0a | (all) | — | `revalidateSessionUser` (`src/api/middleware/sessionRevalidate.ts`): once a minute per session, the user row must still exist (else the session is emptied) and a changed role is adopted |
| 0b | (all) | — | `registerSessionDevice` (`src/api/middleware/deviceRegistration.ts`): ties a signed-in session to its browser cookie (business rule 20); bearers and session-less requests skipped |
| 0c | (all) | — | `requireRegisteredDevice` (`src/api/middleware/deviceGate.ts`): with the browser gate on, a signed-in browser that is not an active browser of its account gets `403 {code:"device_not_registered"}` on everything but `DEVICE_GATE_ALLOWED`; API tokens, agent bearers and session-less requests are never gated |
| 1 | `/auth` | `src/api/routes/auth.ts` | public |
| 1a | `/auth` | `src/api/routes/authSso.ts`, `authPasskeys.ts`, `authDevices.ts` | self-gated per route (`authDevices.ts`: the registration screen + My browsers) |
| 2 | `/agent` | `src/api/routes/agent.ts` | public |
| 2a | `/branding` | `src/api/routes/settings/customization.ts` (`publicBrandingRouter`) | public (login-page branding; rate-limited; trimmed view) |
| 3 | `/agents/enroll` | `src/api/routes/agents.ts` (`agentsEnrollRouter`) | public (invitation code; `enrollLimiter`) |
| 4 | `/agents` | `src/api/routes/agents.ts` (`agentsRouter`) | agent bearer |
| 4a | `/ha/enroll` | `src/api/routes/settings/ha.ts` (`haEnrollRouter`) | public (single-use HA enrollment token; `haEnrollLimiter`; CSRF-exempt at exactly this path) |
| — | (all below) | — | `requireAuth` |
| 4b | `/me/timezone` | `src/api/routes/userTimezone.ts` | none beyond `requireAuth` (the caller's own display zone) |
| 4c | `/me/theme` | `src/api/routes/userTheme.ts` | none beyond `requireAuth` (the caller's own theme; business rule 21) |
| 5 | `/endpoints` | `src/api/routes/endpoints.ts` | `endpoints` read |
| 6 | `/integrations` | `src/api/routes/integrations.ts` | `integrations` read |
| 7 | `/directory` | `src/api/routes/directory.ts` | `directory` read |
| 8 | `/groups` | `src/api/routes/groups.ts` | `groups` read |
| 9 | `/tags` | `src/api/routes/tags.ts` | `tags` read |
| 10 | `/policies` | `src/api/routes/policies.ts` | `policies` read |
| 10a | `/service-objects` | `src/api/routes/serviceObjects.ts` | `policies` read (writes `policies` write) |
| 10b | `/agent-login` | `src/api/routes/agentLogin.ts` | none beyond a signed-in SESSION (`requireSessionUser`; an API token is refused) — the browser half of `charon-agent login`, binds the caller's own identity (business rule 15) |
| 11 | `/server-settings/maintenance` | `src/api/routes/maintenance.ts` | `serverSettingsData` read (inside the router) — mounted BEFORE `/server-settings` so its guard applies instead of serverSettingsSystem |
| 11a | `/server-settings` | `src/api/routes/settings/{identification,webServer,maintenance,customization,credentials,apiTokens,ha,agents,agentUserBinding}.ts` (default exports) | none at the mount — each route declares its own `requirePermission` (`serverSettingsSystem` / `serverSettingsData` / `credentials` / `apiTokens`). Mounted BEFORE the blanket `/server-settings` gate; a `router.use()` gate inside one of them would fire for every `/server-settings` path passing through it |
| 11b | `/credentials` | `src/api/routes/settings/credentials.ts` (`credentialsRouter`) | per route (`credentials`) |
| 11c | `/api-tokens` | `src/api/routes/settings/apiTokens.ts` (`apiTokensRouter`) | per route (`apiTokens`) |
| 11d | `/ha` | `src/api/routes/settings/ha.ts` (`haRouter`) | per route (`serverSettingsSystem` read / fullwrite) |
| 11e | `/device-icons` | `src/api/routes/settings/identification.ts` (`deviceIconsRouter`) | per route (`serverSettingsSystem`); `GET /:id/image` auth-only |
| 11f | `/asset-types` | `src/api/routes/settings/identification.ts` (`assetTypesRouter`) | per route (`serverSettingsSystem`) |
| 12 | `/server-settings` | `src/api/routes/serverSettings.ts` | `serverSettingsSystem` read |
| 13 | `/events` | `src/api/routes/events.ts` | `events` read |
| 14 | `/users` | `src/api/routes/users.ts` | `users` read (mutations add write) |
| 15 | `/roles` | `src/api/routes/roles.ts` | none at the mount — per route `roles` read / write |
| 16 | `/group-mappings` | `src/api/routes/groupMappings.ts` | `users` fullwrite |
| 17 | `/me/notification-preference` | `src/api/routes/notificationPreference.ts` | none at the mount — per route `alerts` read; the caller's own row only (rule 22f) |
| 18 | `/automations/groups` | `src/api/routes/alertGroups.ts` | per route `automationManagement` read / write — mounted ABOVE `/automations` so the literal path is never taken for an `:id` |
| 18a | `/automations/quiet-times` | `src/api/routes/quietTimeSchedules.ts` | per route `automationManagement` read / write — mounted ABOVE `/automations` like groups (rule 22(j)) |
| 19 | `/automations` | `src/api/routes/notificationRules.ts` | per route `automationManagement` read / write |
| 20 | `/delivery-channels` | `src/api/routes/notificationChannels.ts` | per route `automationManagement` read / write |
| 21 | `/alerts` | `src/api/routes/notifications.ts` | per route `alerts` read / write; clear `alertClear` write |
| 22 | `/maintenance-schedules` | `src/api/routes/maintenanceSchedules.ts` | per route `maintenanceManagement` read / write; write callers are scoped to their own schedules and endpoints (rule 22(k)) |
| 23 | `/push-subscriptions` | `src/api/routes/pushSubscriptions.ts` | per route `alerts` read; the caller's own subscriptions |
| 24 | `/contacts` | `src/api/routes/contacts.ts` | per route `contacts` read / write; PUT / DELETE owner-only below fullwrite; `/endpoint-search` adds `endpoints` read (rule 22(l)) |
| 25 | `/conflicts` | `src/api/routes/conflicts.ts` | `events` read at the mount; retry adds `enforcement` write (rule 22h) |
| 25a | `/enforcement-notify` | `src/api/routes/enforcementNotify.ts` | none at the mount — per route `enforcement` read / fullwrite (rule 23) |
| 26 | `/devices` | `src/api/routes/devices.ts` | none at the mount — admin-equivalent session for settings / approvers, the approver list (`requireDeviceApprover`) for the rest (rule 20(c)/(d)) |

The telemetry WebSocket handler lives in `src/api/routes/agentsWs.ts` (bearer in
`Sec-WebSocket-Protocol`).

Three routes carry no permission key on purpose (auth-only): `GET /server-settings/branding`
(the sidebar paints it for every user), `GET /server-settings/updates/activity` (a redacted
"an update is restarting the app" notice) and `GET /device-icons/:id/image`.

`GET /agents/config` also records the pin set it hands each agent
(`src/services/certPinService.ts → recordDeliveredPins()`, best-effort) — the source of the Web
Server tab's pin-uptake summary.

`src/app.ts` also runs, before the router: the CSRF middleware, the idle-timeout middleware
(`sessionConfig.autoLogoutMinutes`; an API request after the limit gets 401, a page load a
redirect to `/signed-out.html?reason=inactivity`), and the login limiter on the `/api/v1/auth/login`
prefix (the `/password-change` step is skipped — it carries its own limiter).

`src/app.ts`'s protected-page gate also runs `deviceGate → deviceGatePasses()` after the
signed-in check: a signed-in browser the gate refuses is redirected to `/device.html` (no-store),
which is not itself protected. `/device-approve.html` (the approval email's link),
`/automations.html` and `/alert-ack.html` (the alert email's Acknowledge link; a signed-out visit
comes back to the same alert) are protected pages. Every `public/*.html` is either on that list
or named public on purpose (`login`, `signed-out`, `setup`, `device`) —
`tests/unit/protectedPages.test.ts` fails for a new page that is neither. The gate never
hard-requires `req.secure` (TLS may terminate in front of the app).
