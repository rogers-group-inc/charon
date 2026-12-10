/**
 * src/jobs/deliverNotifications.ts
 *
 * Drains pending NotificationDelivery rows every ~15s and dispatches them to
 * email / webhook / web push / Pushbullet / api_call (ported from polaris;
 * Charon business rule 22). Best-effort — a failed tick logs and retries next
 * interval; per-delivery failures are retried (≤3 attempts) by the drain
 * itself.
 *
 * Inert until `start()`: app.ts starts it from the leader-only
 * startSchedulers() and stops it on leadership loss (rules 5, 6), so two nodes
 * never drain the same rows.
 */

import { drainPendingDeliveries } from "../services/notificationDeliveryService.js";
import { defineJob } from "./_defineJob.js";

const INTERVAL_MS = 15 * 1000;

export const deliverNotificationsJob = defineJob({
  name: "deliverNotifications",
  intervalMs: INTERVAL_MS,
  // Boot delay so the engine has produced deliveries to drain.
  firstRunDelayMs: 35_000,
  run: async () => {
    await drainPendingDeliveries();
  },
});
