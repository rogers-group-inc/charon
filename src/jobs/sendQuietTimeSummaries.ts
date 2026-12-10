/**
 * src/jobs/sendQuietTimeSummaries.ts
 *
 * Every 60 s: create the quiet-time summaries that have come due (a quiet
 * window ended, its send time arrived) and email the pending ones (rule
 * 22(j), polaris 92). The summaries are the other half of a hold the engine
 * took, so the job runs where the engine does. Best-effort: a failed tick
 * logs and retries next interval; per-recipient failures are retried by the
 * service itself (≤ SUMMARY_MAX_ATTEMPTS).
 *
 * Nothing runs on import: src/app.ts starts the returned handle on the leader
 * only (rules 5, 6 and 22(i)) and stops it when leadership is lost.
 */

import { runQuietTimeSummaries } from "../services/quietTimeSummaryService.js";
import { defineJob } from "./_defineJob.js";

export const sendQuietTimeSummariesJob = defineJob({
  name: "sendQuietTimeSummaries",
  intervalMs: 60_000,
  // Boot delay so the DB is ready; offset from the escalation tick.
  // defineJob's overlap skip is what keeps an SMTP stall from stacking ticks.
  firstRunDelayMs: 50_000,
  run: async () => {
    await runQuietTimeSummaries();
  },
});
