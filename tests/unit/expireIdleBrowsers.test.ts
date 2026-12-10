/**
 * tests/unit/expireIdleBrowsers.test.ts — rule 20(d): the hourly leader job
 * that marks idle registered browsers expired. Runs the service, records the
 * outcome, never throws; schedules once, first run five minutes after boot.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => ({ calls: 0, fail: false, outcomes: [] as string[] }));

vi.mock("../../src/services/deviceGateService.js", () => ({
  expireIdleDevices: async () => {
    h.calls++;
    if (h.fail) throw new Error("db down");
    return 2;
  },
}));
vi.mock("../../src/metrics.js", () => ({
  startJobTimer: () => () => 0,
  recordJobOutcome: (_job: string, outcome: string) => void h.outcomes.push(outcome),
}));

import { runExpireIdleBrowsers, scheduleExpireIdleBrowsers, stopExpireIdleBrowsers } from "../../src/jobs/expireIdleBrowsers.js";

beforeEach(() => Object.assign(h, { calls: 0, fail: false, outcomes: [] }));
afterEach(() => {
  stopExpireIdleBrowsers();
  vi.useRealTimers();
});

describe("runExpireIdleBrowsers", () => {
  it("records success, and a failure without throwing", async () => {
    await runExpireIdleBrowsers();
    h.fail = true;
    await expect(runExpireIdleBrowsers()).resolves.toBeUndefined();
    expect(h.outcomes).toEqual(["success", "failure"]);
  });
});

describe("scheduleExpireIdleBrowsers", () => {
  it("first run after five minutes, then hourly; a second schedule is a no-op; stop ends it", async () => {
    vi.useFakeTimers();
    scheduleExpireIdleBrowsers();
    scheduleExpireIdleBrowsers();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(h.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.calls).toBe(2);
    stopExpireIdleBrowsers();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(h.calls).toBe(2);
  });
});
