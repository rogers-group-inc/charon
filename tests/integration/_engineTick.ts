/**
 * tests/integration/_engineTick.ts
 *
 * One engine tick, isolated from the other test FILES. Vitest runs integration
 * files in parallel workers against the one charon_test database, and every
 * evaluateAllNotificationRules() evaluates EVERY enabled rule. Two things go
 * wrong without this:
 *  - two suites ticking at once race the same (rule, endpoint, dimension) key,
 *    both see it clear and both fire it (production never does this — the
 *    evaluate job is leader-only and skips an overlapping tick, rules 5, 6);
 *  - another suite's tick is an extra observation of THIS suite's rules, so a
 *    "fires on the 2nd poll" assertion counts a tick it never ran.
 * So a suite seeds its rules DISABLED, and engineTick enables them, ticks and
 * disables them again while a transaction holds a Postgres advisory lock. The
 * engine itself uses the global client; the lock only orders the ticks.
 */

import { prisma } from "../../src/db.js";
import { evaluateAllNotificationRules } from "../../src/services/notificationEngine.js";

/** An arbitrary constant naming "the test engine tick" lock. */
const ENGINE_TICK_LOCK = 220022;

/** Run `fn` while holding the cross-file engine lock. */
export async function withEngineLock<T>(fn: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ENGINE_TICK_LOCK})`;
      return fn();
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
}

/** One tick over this suite's rules (name prefix), which are disabled between ticks. */
export async function engineTick(rulePrefix: string): Promise<void> {
  await withEngineLock(async () => {
    await prisma.notificationRule.updateMany({ where: { name: { startsWith: rulePrefix } }, data: { enabled: true } });
    try {
      await evaluateAllNotificationRules();
    } finally {
      await prisma.notificationRule.updateMany({ where: { name: { startsWith: rulePrefix } }, data: { enabled: false } });
    }
  });
}
