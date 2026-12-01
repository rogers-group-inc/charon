/**
 * tests/unit/autoBuildAgents.test.ts — the boot-time auto-build gates.
 *
 * Each gate is a way of NOT spending a minute of CPU (or failing noisily) on
 * an install that should not build: no prior build, nothing changed, no
 * source, switched off, no usable Go.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  manifest: null as null | { version: string; files: unknown[] },
  sourceVersion: "0.2.0" as string | null,
  go: { ok: true, meetsMinimum: true, track: "1.26" } as { ok: boolean; meetsMinimum?: boolean; track?: string; error?: string },
  setting: null as null | { value: unknown },
  startBuild: vi.fn(async () => ({ buildId: "b", version: "0.2.0", queuePosition: 0 })),
  events: [] as any[],
}));

vi.mock("../../src/db.js", () => ({ prisma: { setting: { findUnique: vi.fn(async () => h.setting) } } }));
vi.mock("../../src/services/agentDistService.js", () => ({ getManifest: () => h.manifest }));
vi.mock("../../src/services/agentBuildService.js", () => ({
  getAgentVersion: () => h.sourceVersion,
  goAvailable: vi.fn(async () => h.go),
  startBuild: h.startBuild,
  GO_MINIMUM: "1.26",
}));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async (e: any) => { h.events.push(e); }) }));

import { autoBuildIfStale, AUTO_BUILD_ACTOR, AUTO_BUILD_SETTING_KEY, scheduleAutoBuildAgents, stopAutoBuildAgents } from "../../src/jobs/autoBuildAgents.js";

beforeEach(() => {
  h.manifest = { version: "0.1.9", files: [] };
  h.sourceVersion = "0.2.0";
  h.go = { ok: true, meetsMinimum: true, track: "1.26" };
  h.setting = null;
  h.startBuild.mockClear();
  h.startBuild.mockResolvedValue({ buildId: "b", version: "0.2.0", queuePosition: 0 });
  h.events.length = 0;
});

describe("autoBuildIfStale", () => {
  it("never builds on an install that has not built before", async () => {
    h.manifest = null;
    expect(await autoBuildIfStale()).toBe("no-manifest");
    expect(h.startBuild).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
  });

  it("does nothing when the manifest already matches agent/VERSION", async () => {
    h.manifest = { version: "0.2.0", files: [] };
    expect(await autoBuildIfStale()).toBe("current");
    expect(h.startBuild).not.toHaveBeenCalled();
  });

  it("does nothing without the agent source", async () => {
    h.sourceVersion = null;
    expect(await autoBuildIfStale()).toBe("no-source");
    expect(h.startBuild).not.toHaveBeenCalled();
  });

  it("honours the off switch, and is on by default", async () => {
    h.setting = { value: { enabled: false } };
    expect(await autoBuildIfStale()).toBe("disabled");
    expect(h.startBuild).not.toHaveBeenCalled();
    h.setting = { value: { enabled: true } };
    expect(await autoBuildIfStale()).toBe("started");
    expect(AUTO_BUILD_SETTING_KEY).toBe("agent.autoBuildOnVersionMismatch");
  });

  it("skips with a warning Event when Go is missing or too old", async () => {
    h.go = { ok: false, meetsMinimum: false, error: "go not found on PATH" };
    expect(await autoBuildIfStale()).toBe("no-go");
    h.go = { ok: true, meetsMinimum: false, track: "1.24" };
    expect(await autoBuildIfStale()).toBe("no-go");
    expect(h.startBuild).not.toHaveBeenCalled();
    expect(h.events.map((e) => [e.action, e.level])).toEqual([["agent.build.auto_skipped", "warning"], ["agent.build.auto_skipped", "warning"]]);
    expect(h.events[1].message).toContain("Go 1.24 is installed but the build requires Go 1.26");
  });

  it("starts a build as the system actor when the version moved", async () => {
    expect(await autoBuildIfStale()).toBe("started");
    expect(h.startBuild).toHaveBeenCalledWith({ actor: AUTO_BUILD_ACTOR });
    expect(h.events[0]).toMatchObject({ action: "agent.build.auto_started", actor: "system:auto-build", details: { from: "0.1.9", to: "0.2.0" } });
  });

  it("a refused kickoff is reported, not thrown", async () => {
    h.startBuild.mockRejectedValue(new Error("queue full"));
    expect(await autoBuildIfStale()).toBe("start-failed");
  });
});

describe("scheduling", () => {
  it("arms one timer per leadership term and can be stopped", () => {
    vi.useFakeTimers();
    try {
      scheduleAutoBuildAgents();
      scheduleAutoBuildAgents(); // idempotent
      expect(vi.getTimerCount()).toBe(1);
      stopAutoBuildAgents();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(120_000);
      expect(h.startBuild).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
