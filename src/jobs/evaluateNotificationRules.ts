/**
 * src/jobs/evaluateNotificationRules.ts
 *
 * Drives the notification rule engine every 60s: threshold/state rules +
 * event-tail (ported from Polaris, business rule 22). Leader-only like every
 * Charon scheduler (rules 5, 6): the handle is inert until app.ts calls
 * `start()` from startSchedulers(), and `stop()` on losing leadership.
 * Best-effort — a failed tick logs and retries next interval.
 */

import { logger } from "../utils/logger.js";
import { evaluateAllNotificationRules } from "../services/notificationEngine.js";
import { clearSuppressedAlerts, clearExpiredTestAlerts } from "../services/notificationService.js";
import { defineJob } from "./_defineJob.js";

const INTERVAL_MS = 60 * 1000; // 1 minute

/**
 * The overlap skip is load-bearing here (defineJob gives it to every job).
 *
 * `setInterval` does not wait for the previous run, and a tick that overruns 60
 * seconds — a fleet-wide sweep, a slow database — would otherwise start a
 * second evaluation in the same process while the first is still writing. Two
 * evaluations racing the same `(rule, endpoint, dimension)` key can both see it
 * `clear` and both fire it; grouped alerts (business rule 75 in polaris) make
 * that visible as two alerts for one device. The partial unique index
 * `notifications_group_key_live` is the backstop either way — the skip is the
 * cheap half of the fix.
 */
export const evaluateNotificationRulesJob = defineJob({
  name: "evaluateNotificationRules",
  intervalMs: INTERVAL_MS,
  // Boot delay so the DB and the first agent heartbeats are in.
  firstRunDelayMs: 30_000,
  run: async () => {
    // Before the rules run, not after: an endpoint revoked (or deleted) since
    // the last tick must not carry a live alert into this one — nothing it
    // reports is evidence any more. Best-effort; a failure here must not cost
    // the fleet a tick of evaluation.
    await clearSuppressedAlerts().catch((err: unknown) => {
      logger.warn({ err: (err as Error)?.message }, "clearSuppressedAlerts sweep failed (non-fatal)");
    });
    await evaluateAllNotificationRules();
    // A wizard test alert has no rule and no state row, so no recovery path
    // can ever close it. Swept after the rules for the same reason the
    // revoked-endpoint sweep runs before them: it never affects what the
    // engine decides.
    await clearExpiredTestAlerts().catch((err: unknown) => {
      logger.warn({ err: (err as Error)?.message }, "clearExpiredTestAlerts sweep failed (non-fatal)");
    });
  },
});
