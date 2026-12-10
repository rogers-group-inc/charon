/**
 * src/jobs/_defineJob.ts — the one shape of a periodic background job (ported
 * from polaris for the notification jobs, business rule 22).
 *
 *   export const evaluateJob = defineJob({
 *     name: "evaluateNotificationRules",
 *     intervalMs: 60_000,
 *     firstRunDelayMs: 30_000,        // 0 = first tick at start(); omit = after one interval
 *     run: async () => { ... },
 *   });
 *
 * It owns what every hand-rolled scheduler repeats: the first-run delay, the
 * fixed interval, the try/catch, and the OVERLAP SKIP — a tick still running
 * when the next fires is skipped, never run twice concurrently (two engine
 * evaluations racing one (rule, endpoint, dimension) key can both see it clear
 * and both fire it).
 *
 * Charon divergence from polaris: polaris starts a job at module import (its
 * app.ts imports the module only in the role that runs it). Charon's
 * schedulers are leader-only and must stop when leadership is lost (rules 5,
 * 6), so the handle is inert until `start()` and `stop()` cancels it; app.ts
 * calls both from startSchedulers() / stopSchedulers().
 */

import { logger } from "../utils/logger.js";

interface JobSpec {
  /** Log field; the job's file name by convention. */
  name: string;
  /** Fixed cadence between tick starts. */
  intervalMs: number;
  /** First tick this many ms after start(); 0 runs it at start(); omitted waits one interval. */
  firstRunDelayMs?: number;
  /** One tick. Throwing is fine — it is logged and the next tick runs. */
  run: () => Promise<void>;
}

export interface JobHandle {
  /** Begin ticking (idempotent). */
  start: () => void;
  /** Cancel the schedule. A tick already running finishes. */
  stop: () => void;
  /** Run one tick now (skipped if one is in flight). For tests and manual triggers. */
  tick: () => Promise<void>;
}

export function defineJob(spec: JobSpec): JobHandle {
  let running = false;
  let first: NodeJS.Timeout | null = null;
  let interval: NodeJS.Timeout | null = null;

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      await spec.run();
    } catch (err) {
      logger.error({ err, job: spec.name }, `${spec.name} tick failed`);
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (interval) return;
      if (spec.firstRunDelayMs === 0) void tick();
      else if (spec.firstRunDelayMs !== undefined) first = setTimeout(() => { first = null; void tick(); }, spec.firstRunDelayMs);
      interval = setInterval(() => { void tick(); }, spec.intervalMs);
    },
    stop() {
      if (first) clearTimeout(first);
      if (interval) clearInterval(interval);
      first = null;
      interval = null;
    },
  };
}
