import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// One in-memory Setting row stands in for the database.
let stored: unknown = null;
vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      upsert: vi.fn(async ({ create }: { create: { value: unknown } }) => { stored = JSON.parse(JSON.stringify(create.value)); }),
      findUnique: vi.fn(async () => (stored === null ? null : { value: stored })),
    },
  },
}));

const workers = vi.hoisted(() => [] as Array<{ integrationId: string; proxyInFlightLabel: string | null; proxyQueueDepth: number; nativeInFlightCount: number }>);
vi.mock("../../src/services/fmgWorker.js", () => ({ getAllFmgWorkers: () => workers }));
vi.mock("../../src/utils/role.js", () => ({ getRole: () => "worker" }));

import {
  startFmgActivityHeartbeat,
  stopFmgActivityHeartbeatForTests,
  getFmgActivityForIntegration,
} from "../../src/services/fmgActivityService.js";

async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(2_000);
}

describe("fmgActivityService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stored = null;
    workers.length = 0;
  });
  afterEach(() => {
    stopFmgActivityHeartbeatForTests();
    vi.useRealTimers();
  });

  it("returns a zeroed, stale readout before any heartbeat", async () => {
    const r = await getFmgActivityForIntegration("int-1");
    expect(r).toMatchObject({ proxyQueueDepth: 0, nativeInFlightCount: 0, updatedAt: null, fresh: false });
  });

  it("serves each integration's slice from the heartbeat snapshot", async () => {
    workers.push({ integrationId: "int-1", proxyInFlightLabel: "install", proxyQueueDepth: 3, nativeInFlightCount: 2 });
    startFmgActivityHeartbeat();
    await tick();
    const r = await getFmgActivityForIntegration("int-1");
    expect(r).toMatchObject({ proxyInFlightLabel: "install", proxyQueueDepth: 3, nativeInFlightCount: 2, role: "worker", fresh: true });
  });

  it("stores a hostile integration id as an own key without touching Object.prototype", async () => {
    workers.push({ integrationId: "__proto__", proxyInFlightLabel: null, proxyQueueDepth: 7, nativeInFlightCount: 0 });
    startFmgActivityHeartbeat();
    await tick();
    expect(({} as Record<string, unknown>).proxyQueueDepth).toBeUndefined();
    expect((await getFmgActivityForIntegration("__proto__")).proxyQueueDepth).toBe(7);
  });

  it("never reads an inherited property as an integration slice", async () => {
    workers.push({ integrationId: "int-1", proxyInFlightLabel: null, proxyQueueDepth: 1, nativeInFlightCount: 0 });
    startFmgActivityHeartbeat();
    await tick();
    const r = await getFmgActivityForIntegration("toString");
    expect(r.proxyQueueDepth).toBe(0);
    expect(r.proxyInFlightLabel).toBeNull();
  });
});
