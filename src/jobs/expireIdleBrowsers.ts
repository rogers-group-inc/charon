/**
 * src/jobs/expireIdleBrowsers.ts — business rule 20(d) idle expiry.
 *
 * Hourly on the leader: a registered browser not seen for the Browser
 * Registration settings' "Expire a browser not seen for (days)" is marked
 * expired (status revoked, revokeKind "expired") and stays listed. Its cookie
 * already stopped working the moment it went past the limit
 * (deviceGateService.resolveDevice); this makes the lists say so and ends any
 * session still bound to it.
 *
 * Scale: one indexed select (bounded at 5000) and one UPDATE per tick, plus
 * one batched session DELETE; nothing per row.
 */

import { startJobTimer, recordJobOutcome } from "../metrics.js";
import { logger } from "../utils/logger.js";
import { expireIdleDevices } from "../services/deviceGateService.js";

const INTERVAL_MS = 60 * 60 * 1000; // hourly
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;
let first: NodeJS.Timeout | null = null;

export async function runExpireIdleBrowsers(): Promise<void> {
  const end = startJobTimer("expireIdleBrowsers");
  try {
    const count = await expireIdleDevices();
    if (count > 0) logger.info({ count }, "Expired registered browsers not seen within the idle limit");
    recordJobOutcome("expireIdleBrowsers", "success");
  } catch (err: any) {
    recordJobOutcome("expireIdleBrowsers", "failure");
    logger.warn({ err: err?.message }, "registered-browser idle expiry failed");
  } finally {
    end();
  }
}

/** Leader-only: start the hourly expiry (first run five minutes after boot). */
export function scheduleExpireIdleBrowsers(): void {
  if (timer || first) return;
  first = setTimeout(() => {
    first = null;
    void runExpireIdleBrowsers();
    timer = setInterval(() => void runExpireIdleBrowsers(), INTERVAL_MS);
    if (typeof timer.unref === "function") timer.unref();
  }, FIRST_RUN_DELAY_MS);
  if (typeof first.unref === "function") first.unref();
}

export function stopExpireIdleBrowsers(): void {
  if (first) { clearTimeout(first); first = null; }
  if (timer) { clearInterval(timer); timer = null; }
}
