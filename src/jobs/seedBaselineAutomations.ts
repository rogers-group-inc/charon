/**
 * src/jobs/seedBaselineAutomations.ts
 *
 * One-shot that seeds a set of BASELINE automations (NotificationRule rows) —
 * ported from polaris's seedBaselineAutomations (rule 22), re-based on what
 * Charon can actually watch. They exist so a fresh install has sensible
 * alerting out of the box AND so operators have worked examples of every
 * trigger / reset shape to copy from.
 *
 * SEED-ONCE, NOT self-heal: the set is guarded by its marker key in Setting
 * (`seedBaselineAutomationsSeededAt`). Once the marker is stamped the set is
 * never touched again — so a rule the operator edits or DELETES stays
 * edited / deleted. A later set ships behind a NEW marker key (a shipped
 * marker key never changes), which is how existing installs pick up new
 * baseline rules without duplicating the ones they already have. Every rule is
 * fully editable + deletable; none are protected.
 *
 * Rules are built as raw input bodies and run through `ruleInputSchema` +
 * `createRule` — the exact path the Automations API uses — so they carry the
 * canonical v2 shape and can never drift from what the validator accepts.
 * In-app only (no delivery channel required): every rule starts with no
 * actions, so the alert shows on the Events page Alerts panel and the sidebar
 * dot until an operator adds an email / chat / push action.
 *
 * What maps from polaris's sets, and what does not:
 *   - The widget-mirror set (polaris "V1"): its device conditions become the
 *     endpoint conditions Charon reads (rule 22c: current state, one reading
 *     per engine tick) — offline, non-compliant posture, Fortinet objects in
 *     error / drift, host enforcement rolled back. Polaris's CPU / memory /
 *     disk / temperature / response-time / packet-loss / interface / tunnel /
 *     reboot rules have no Charon data and are not seeded.
 *   - The event set (polaris "V2"): one automation per notable system event
 *     Charon writes — discovery failed / aborted, integration test failed,
 *     agent install / upgrade failed, agent build failed, login lockout,
 *     scheduled backup failed, update failed, SSH host key / TLS certificate
 *     mismatch. Each resets on the counterpart event where Charon writes one
 *     (polaris business rule 32(e)), else on a clock; all carry a cooldown so
 *     a burst is one alert.
 *   - Polaris's V3–V9 passes (down-detection mirroring, response-time windows,
 *     loss ceilings, capacity / platform-lifecycle / firmware rules) migrate
 *     Polaris-only data or rules and are not carried; Charon has no installs
 *     that predate this set.
 *
 * Leader-only (rule 5): app.ts runs it from startSchedulers, so two nodes
 * never both seed. To force a re-seed (e.g. to restore a deleted baseline
 * rule): DELETE FROM "settings" WHERE key = 'seedBaselineAutomationsSeededAt';
 * then restart. (That resurrects the ENTIRE set, including rules you deleted.)
 */

import { logger } from "../utils/logger.js";
import { prisma } from "../db.js";
import { ruleInputSchema } from "../services/notificationTypes.js";
import { createRule } from "../services/notificationRuleService.js";

export const MARKER_KEY = "seedBaselineAutomationsSeededAt";
export const SEED_ACTOR = "system:seed-baseline-automations";

// Raw input bodies (what a POST to /automations looks like). ruleInputSchema
// fills every default (enabled, aggregation, etc.) and normalizes reset /
// actions to the canonical v2 shape.
const BASELINE_RULES: Record<string, unknown>[] = [
  // ── Endpoint conditions (polaris's widget-mirror set) ──
  {
    name: "Server offline",
    description:
      "Fires when an enrolled server's agent stops reporting (status offline) and clears when it reports again. Scoped to servers: laptops and desktops going offline overnight is ordinary. Baseline example — edit or delete freely.",
    severity: "critical",
    trigger: { type: "asset_state", field: "status", operator: "==", value: "offline" },
    scope: { assetTypes: ["server"] },
    reset: { mode: "auto" },
    messageTemplate: "{asset} is offline",
  },
  {
    name: "Endpoint non-compliant",
    description:
      "Fires when an endpoint's posture evaluates non-compliant and clears when it is compliant again. Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "asset_state", field: "postureState", operator: "==", value: "noncompliant" },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    messageTemplate: "{asset} posture is non-compliant",
  },
  {
    name: "Fortinet objects in error",
    description:
      "Fires when one or more of an endpoint's charon-* Fortinet objects failed to apply and clears when they apply again. Baseline example — edit or delete freely.",
    severity: "serious",
    trigger: { type: "asset_metric", metric: "enforcementErrorCount", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 1 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    messageTemplate: "{asset}: {value} Fortinet object(s) failed to apply",
  },
  {
    name: "Fortinet objects drifted",
    description:
      "Fires when one or more of an endpoint's charon-* Fortinet objects no longer match what Charon wrote and clears when they are back in sync. Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "asset_metric", metric: "enforcementDriftCount", aggregation: "latest", windowSec: 0, operator: ">=", threshold: 1 },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    messageTemplate: "{asset}: {value} Fortinet object(s) drifted",
  },
  {
    name: "Host enforcement rolled back",
    description:
      "Fires when an endpoint's agent rolled its host firewall back because it lost the server after an apply, and clears when enforcement is applied again. Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "asset_state", field: "hostEnforcementStatus", operator: "==", value: "rolled_back" },
    scope: { allAssets: true },
    reset: { mode: "auto" },
    messageTemplate: "{asset} rolled back its host enforcement",
  },
];

// {value} is the event's own message on the event path, so the default
// templates surface the source event's text verbatim. Event rules match an
// Event naming no endpoint only while scoped to All assets.
const EVENT_BASELINE_RULES: Record<string, unknown>[] = [
  {
    name: "Integration discovery failed",
    description:
      "Fires when an integration's directory discovery run fails (integration.discovery.failed) and clears when that same integration completes a run (integration.discovered). One alert per integration per hour. Baseline example — edit or delete freely.",
    severity: "serious",
    trigger: { type: "event", actionPattern: "integration.discovery.failed" },
    reset: { mode: "event", resetEvent: { actionPattern: "integration.discovered" } },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Integration discovery aborted",
    description:
      "Fires when a discovery run is aborted (integration.discovery.aborted). Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "event", actionPattern: "integration.discovery.aborted" },
    reset: { mode: "timed", afterSec: 14400 },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Integration connection test failed",
    description:
      "Fires when the 10-minute integration health check fails (integration.test.failed) and clears when that integration passes again (integration.test.recovered). Baseline example — edit or delete freely.",
    severity: "serious",
    trigger: { type: "event", actionPattern: "integration.test.failed" },
    reset: { mode: "event", resetEvent: { actionPattern: "integration.test.recovered" } },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Agent install failed",
    description:
      "Fires when a push deployment fails to install the Charon Agent (agent.install_failed) and clears when that deployment installs it (agent.installed). Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "event", actionPattern: "agent.install_failed" },
    reset: { mode: "event", resetEvent: { actionPattern: "agent.installed" } },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Agent upgrade failed",
    description:
      "Fires when a Charon Agent upgrade fails (agent.upgrade_failed) and clears when that agent upgrades successfully (agent.upgraded). Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "event", actionPattern: "agent.upgrade_failed" },
    reset: { mode: "event", resetEvent: { actionPattern: "agent.upgraded" } },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Agent build failed",
    description:
      "Fires when building the Charon Agent binaries fails (agent.build.failed) and clears when a build completes (agent.build.completed). Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "event", actionPattern: "agent.build.failed" },
    reset: { mode: "event", resetEvent: { actionPattern: "agent.build.completed" } },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Login lockout engaged",
    description:
      "Fires when repeated failed logins trip the lockout (auth.login.lockout). Baseline example — edit or delete freely.",
    severity: "warning",
    trigger: { type: "event", actionPattern: "auth.login.lockout" },
    reset: { mode: "timed", afterSec: 86400 },
    cooldownSec: 900,
    messageTemplate: "{value}",
  },
  {
    name: "Scheduled backup failed",
    description:
      "Fires when a scheduled database backup fails (server.backup.scheduled_failed). Baseline example — edit or delete freely.",
    severity: "serious",
    trigger: { type: "event", actionPattern: "server.backup.scheduled_failed" },
    reset: { mode: "timed", afterSec: 86400 },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Server update failed",
    description:
      "Fires when an in-app update of the Charon server fails (server.update.failed). Baseline example — edit or delete freely.",
    severity: "serious",
    trigger: { type: "event", actionPattern: "server.update.failed" },
    reset: { mode: "timed", afterSec: 86400 },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
  {
    name: "Pinned key or certificate changed",
    description:
      "Fires when an outbound SSH host key or TLS certificate no longer matches its trust-on-first-use pin (ssh.host_key.mismatch / tls.cert.mismatch) — Charon refused to send the stored secret. Review the change before re-pinning. Baseline example — edit or delete freely.",
    severity: "serious",
    trigger: { type: "event", actionPattern: "*.mismatch" },
    reset: { mode: "timed", afterSec: 86400 },
    cooldownSec: 3600,
    messageTemplate: "{value}",
  },
];

/** True when the marker row exists (the set already seeded on this install). */
async function hasRunMarker(markerKey: string): Promise<boolean> {
  const row = await prisma.setting.findUnique({ where: { key: markerKey }, select: { key: true } });
  return row !== null;
}

/** Stamp the marker. Upsert, not create — safe against a double-boot race. */
async function stampRunMarker(markerKey: string, stats?: Record<string, unknown>): Promise<void> {
  const value = { ranAt: new Date().toISOString(), ...(stats ?? {}) };
  await prisma.setting.upsert({
    where: { key: markerKey },
    update: { value: value as never },
    create: { key: markerKey, value: value as never },
  });
}

async function seedRuleSet(markerKey: string, ruleBodies: Record<string, unknown>[]): Promise<{ created: number; skipped: boolean }> {
  if (await hasRunMarker(markerKey)) {
    return { created: 0, skipped: true };
  }

  let created = 0;
  for (const raw of ruleBodies) {
    try {
      const input = ruleInputSchema.parse(raw);
      await createRule(input, SEED_ACTOR);
      created += 1;
    } catch (err) {
      // A single malformed/edge rule must never abort the rest of the seed.
      logger.warn({ err, rule: (raw as { name?: string }).name }, "Failed to seed baseline automation");
    }
  }

  // Stamp regardless of per-rule failures: this is seed-ONCE. Re-running would
  // re-create rules the operator may have deliberately deleted. A partial seed
  // is recoverable via the documented DELETE-the-marker escape hatch.
  await stampRunMarker(markerKey, { created });
  return { created, skipped: false };
}

export async function seedBaselineAutomations(): Promise<{ created: number; skipped: boolean }> {
  return seedRuleSet(MARKER_KEY, [...BASELINE_RULES, ...EVENT_BASELINE_RULES]);
}

/** app.ts startSchedulers: run once on taking leadership; never throws. */
export async function runSeedBaselineAutomations(): Promise<void> {
  try {
    const result = await seedBaselineAutomations();
    if (!result.skipped) logger.info(result, "Seeded baseline automations");
  } catch (err) {
    logger.error({ err }, "seedBaselineAutomations startup task failed");
  }
}

/** Exported for the seed unit test. */
export { BASELINE_RULES, EVENT_BASELINE_RULES };
