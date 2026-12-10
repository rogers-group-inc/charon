/**
 * src/api/router.ts — Aggregate API routes under /api/v1.
 *
 * Order matters: public surfaces (auth, agent config, agent enroll/comms) mount
 * BEFORE the blanket requireAuth gate. Everything below requireAuth needs a
 * session OR a bearer token; per-resource role gates are applied at each mount
 * via requirePermission.
 *
 * Resource routers are added per milestone (integrations, endpoints, tags,
 * policies, groups, users, server-settings…). The scaffold wires auth + agent
 * config + the audit log to exercise the full middleware chain end-to-end.
 */

import { Router } from "express";
import authRouter from "./routes/auth.js";
import authSsoRouter from "./routes/authSso.js";
import authPasskeysRouter from "./routes/authPasskeys.js";
import authDevicesRouter from "./routes/authDevices.js";
import devicesRouter from "./routes/devices.js";
import agentRouter from "./routes/agent.js";
import eventsRouter from "./routes/events.js";
import integrationsRouter from "./routes/integrations.js";
import tagsRouter from "./routes/tags.js";
import groupsRouter from "./routes/groups.js";
import directoryRouter from "./routes/directory.js";
import endpointsRouter from "./routes/endpoints.js";
import policiesRouter from "./routes/policies.js";
import serverSettingsRouter from "./routes/serverSettings.js";
import maintenanceRouter from "./routes/maintenance.js";
import settingsIdentificationRouter, { deviceIconsRouter, assetTypesRouter } from "./routes/settings/identification.js";
import settingsWebServerRouter from "./routes/settings/webServer.js";
import settingsMaintenanceRouter from "./routes/settings/maintenance.js";
import settingsCustomizationRouter, { publicBrandingRouter } from "./routes/settings/customization.js";
import settingsCredentialsRouter, { credentialsRouter } from "./routes/settings/credentials.js";
import settingsApiTokensRouter, { apiTokensRouter } from "./routes/settings/apiTokens.js";
import settingsHaRouter, { haRouter, haEnrollRouter } from "./routes/settings/ha.js";
import usersRouter from "./routes/users.js";
import rolesRouter from "./routes/roles.js";
import groupMappingsRouter from "./routes/groupMappings.js";
import { agentsEnrollRouter, agentsRouter } from "./routes/agents.js";
import agentBinaryRouter from "./routes/agentBinary.js";
import agentDeployRouter from "./routes/agentDeploy.js";
import settingsAgentsRouter from "./routes/settings/agents.js";
import settingsAgentUserBindingRouter from "./routes/settings/agentUserBinding.js";
import agentLoginRouter from "./routes/agentLogin.js";
import serviceObjectsRouter from "./routes/serviceObjects.js";
import userTimezoneRouter from "./routes/userTimezone.js";
import userThemeRouter from "./routes/userTheme.js";
// Business rule 22 — the notification engine + alerts surface, ported from polaris.
import notificationRulesRouter from "./routes/notificationRules.js";
import maintenanceSchedulesRouter from "./routes/maintenanceSchedules.js";
import alertGroupsRouter from "./routes/alertGroups.js";
import quietTimeSchedulesRouter from "./routes/quietTimeSchedules.js";
import notificationChannelsRouter from "./routes/notificationChannels.js";
import notificationsRouter from "./routes/notifications.js";
import notificationPreferenceRouter from "./routes/notificationPreference.js";
import pushSubscriptionsRouter from "./routes/pushSubscriptions.js";
import conflictsRouter from "./routes/conflicts.js";
import enforcementNotifyRouter from "./routes/enforcementNotify.js";
import contactsRouter from "./routes/contacts.js";
import { requireAuth, attachApiToken } from "./middleware/auth.js";
import { requirePermission } from "./middleware/permissions.js";
import { revalidateSessionUser } from "./middleware/sessionRevalidate.js";
import { registerSessionDevice } from "./middleware/deviceRegistration.js";
import { requireRegisteredDevice } from "./middleware/deviceGate.js";

export const router = Router();

// Resolve any presented bearer token before any auth gate runs, then confirm
// (once a minute per session) that the session's account still exists.
router.use(attachApiToken);
router.use(revalidateSessionUser);
// Tie a signed-in session to the browser it is on (business rule 20). After
// the revalidation, so an ended session never registers a browser. Bearer
// callers (API tokens, agents) are skipped inside.
router.use(registerSessionDevice);
// The registered-browser gate (rule 20(b)): with it on, a signed-in browser
// that is not an active browser of its account gets 403 device_not_registered
// on everything but sign-in, sign-out and the registration screen's own
// routes. Here, ahead of every mount, so no route can skip it; bearer
// callers and session-less requests pass through untouched.
router.use(requireRegisteredDevice);

// ─── Public surfaces ─────────────────────────────────────────────────────────
// Operator auth (login/logout/me) and the agent's public auth-config probe.
router.use("/auth", authRouter);
router.use("/auth", authSsoRouter); // SAML / OIDC / App Proxy flows + provider settings (self-gated)
router.use("/auth", authPasskeysRouter); // passkey sign-in, second factor, self-service, policy (self-gated)
router.use("/auth", authDevicesRouter); // the registration screen + My browsers (rule 20; self-gated)
router.use("/agent", agentRouter);
// Login-page branding (name, subtitle, opt-in logo) — read before sign-in.
router.use("/branding", publicBrandingRouter);

// Agent protocol — enrollment (invitation code) + bearer-guarded telemetry.
// Mounted BEFORE requireAuth: agents present a one-shot code or a per-agent
// bearer, never a session. The WS upgrade (/agents/ws) is handled separately in
// app.ts on the HTTP server.
router.use("/agents/enroll", agentsEnrollRouter);
// Installer download for Windows push installs (pinned + SHA-256-checked on the
// host; manifest files only). Before /agents, whose router demands a bearer.
router.use("/agents/binary", agentBinaryRouter);
router.use("/agents", agentsRouter);

// HA node enrollment (the node scripts the High Availability tab mints).
// Public by design: the caller holds a single-use, SHA-384-hashed enrollment
// token, then waits for an operator to approve it in the UI before it can
// download its bundle (src/services/haEnrollmentService.ts). Rate-limited and
// CSRF-exempt at exactly this path (middleware/csrf.ts).
router.use("/ha/enroll", haEnrollRouter);

// ─── Authenticated surfaces ────────────────────────────────────────────────
router.use(requireAuth);
// The caller's own display timezone — no function-key gate (see the route file).
router.use("/me/timezone", userTimezoneRouter);
// The caller's own theme (business rule 21) — no function-key gate, like /me/timezone.
router.use("/me/theme", userThemeRouter);
// How THIS account wants to be alerted (email / push / any) — no mount gate;
// each route needs alerts:read and touches only the caller's own row (rule 22(f)).
router.use("/me/notification-preference", notificationPreferenceRouter);
router.use("/endpoints", requirePermission("endpoints", "read"), endpointsRouter);
router.use("/agent-deployments", requirePermission("endpoints", "read"), agentDeployRouter);
router.use("/integrations", requirePermission("integrations", "read"), integrationsRouter);
router.use("/directory", requirePermission("directory", "read"), directoryRouter);
router.use("/groups", requirePermission("groups", "read"), groupsRouter);
router.use("/tags", requirePermission("tags", "read"), tagsRouter);
router.use("/policies", requirePermission("policies", "read"), policiesRouter);
// The protocol/port objects policies reference ride the same function key.
router.use("/service-objects", requirePermission("policies", "read"), serviceObjectsRouter);
// The browser half of `charon-agent login`: a signed-in person confirms the
// code their terminal shows. No function key — it binds the caller's OWN
// identity to a device, so every signed-in user may do it (session only; the
// route file refuses API tokens).
router.use("/agent-login", agentLoginRouter);
// Maintenance mounts BEFORE the blanket /server-settings gate so its
// serverSettingsData guard applies instead of serverSettingsSystem.
router.use("/server-settings/maintenance", maintenanceRouter);
// Server Settings tabs ported from polaris (public/js/server-settings-*.js),
// at polaris's paths. Also BEFORE the blanket gate, because the tabs ride
// different keys (credentials, apiTokens, serverSettingsData) — each route
// in these files declares its own requirePermission().
for (const r of [
  settingsIdentificationRouter, settingsWebServerRouter,
  settingsMaintenanceRouter, settingsCustomizationRouter, settingsCredentialsRouter,
  settingsApiTokensRouter, settingsHaRouter, settingsAgentsRouter, settingsAgentUserBindingRouter,
]) router.use("/server-settings", r);
router.use("/credentials", credentialsRouter);
router.use("/api-tokens", apiTokensRouter);
router.use("/ha", haRouter);
router.use("/device-icons", deviceIconsRouter);
router.use("/asset-types", assetTypesRouter);
router.use("/server-settings", requirePermission("serverSettingsSystem", "read"), serverSettingsRouter);
router.use("/events", requirePermission("events", "read"), eventsRouter);
// ─── Automations / alerts (business rule 22, ported from polaris) ──────────
// Alert groups mount ABOVE /automations so the literal path is never captured
// as a rule id. Every route in these files declares its own gate
// (automationManagement / alerts / alertClear), as polaris does.
router.use("/automations/groups", alertGroupsRouter);
// Global quiet times (rule 22(j)) — above /automations for the same reason.
router.use("/automations/quiet-times", quietTimeSchedulesRouter);
router.use("/automations", notificationRulesRouter);
router.use("/delivery-channels", notificationChannelsRouter);
router.use("/alerts", notificationsRouter);
// Endpoint maintenance windows (rule 22(k)) — maintenanceManagement per route.
router.use("/maintenance-schedules", maintenanceSchedulesRouter);
// The caller's own browser push subscriptions — session-scoped; alerts:read per route.
router.use("/push-subscriptions", pushSubscriptionsRouter);
// The address book — contacts as alert recipients (rule 22(l)); `contacts` per route.
router.use("/contacts", contactsRouter);
// The Events page Alerts panel's conflicts (enforcement drift / errors,
// duplicate endpoints) — rule 22(h). events:read at the mount.
router.use("/conflicts", requirePermission("events", "read"), conflictsRouter);
// The enforcement-change notification policy and the mode-change dialogs'
// defaults (business rule 23). Gated per route on `enforcement`.
router.use("/enforcement-notify", enforcementNotifyRouter);
router.use("/users", requirePermission("users", "read"), usersRouter);
// Roles gate per route (roles:read / roles:write) — no mount gate.
router.use("/roles", rolesRouter);
router.use("/group-mappings", requirePermission("users", "fullwrite"), groupMappingsRouter);
// Browser registration (rules 20(b)-(d)): the settings and approver list
// (admin-equivalent session), approve / reject / revoke, enrollment codes.
// Gated INSIDE the file: the approver list, not a function key.
router.use("/devices", devicesRouter);
