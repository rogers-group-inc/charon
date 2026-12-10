/**
 * src/jobs/escalateNotifications.ts
 *
 * Drives the notification escalation sweep every 60s: unhandled notifications
 * of rules (or alert groups) with escalation tiers or reminders get their due
 * follow-ups executed through automationActionService (notify actions queue
 * NotificationDelivery rows, drained by deliverNotifications). Best-effort — a
 * failed tick logs and retries next interval.
 *
 * Nothing runs on import: src/app.ts starts the returned handle on the leader
 * only (business rules 5 and 6) and stops it when leadership is lost.
 */

import { runEscalationSweep } from "../services/notificationEscalationService.js";
import { defineJob } from "./_defineJob.js";

export const escalateNotificationsJob = defineJob({
  name: "escalateNotifications",
  intervalMs: 60_000,
  // Boot delay so the DB is ready; offset from the evaluate tick.
  firstRunDelayMs: 45_000,
  run: async () => {
    await runEscalationSweep();
  },
});
