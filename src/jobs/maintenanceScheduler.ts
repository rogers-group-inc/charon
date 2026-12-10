/**
 * src/jobs/maintenanceScheduler.ts
 *
 * 30-second reconciler — source of truth for endpoint maintenance-window state
 * (business rule 22(k), ported from polaris).
 *
 * Evaluates every MaintenanceSchedule's recurrence against the wall clock and
 * every live MaintenanceHold, diffs desired (endpoint, holder) pairs against the
 * open AssetMaintenanceWindow rows, opens / closes rows and writes
 * maintenance.entered / maintenance.exited Events. No endpoint column is
 * written — maintenance silences alerting and nothing else. Schedule CRUD and
 * hold open / release reconcile inline; this tick is the safety net for window
 * boundaries, expired holds, revocations and server restarts.
 *
 * Serialization lives inside reconcileMaintenance() (in-flight runs coalesce
 * queued callers); defineJob's overlap skip sits on top of that.
 *
 * Nothing runs on import: src/app.ts starts the returned handle on the leader
 * only (business rules 5 and 6) and stops it when leadership is lost.
 */

import { reconcileMaintenance } from "../services/maintenanceScheduleService.js";
import { defineJob } from "./_defineJob.js";

const INTERVAL_MS = 30 * 1000;

export const maintenanceSchedulerJob = defineJob({
  name: "maintenanceScheduler",
  intervalMs: INTERVAL_MS,
  // Short boot delay so Prisma is connected before the first fleet-wide pass.
  firstRunDelayMs: 15_000,
  run: async () => {
    await reconcileMaintenance();
  },
});
