/**
 * tests/unit/notificationCadence.test.ts — notificationCadenceService
 * (ported from polaris's notificationCadence + notificationCadenceService
 * suites).
 *
 * Polaris resolved a per-device, per-collector poll interval; Charon's engine
 * evaluates current endpoint state on one fixed tick, so the stream mapping,
 * the monitor-settings resolver and the scope cadence are gone. What survives:
 * summarizeIntervals (verbatim cases) and resolveAssetCadenceSec, which now
 * answers the evaluation tick for any endpoint.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  summarizeIntervals,
  resolveAssetCadenceSec,
  EVALUATION_CADENCE_SEC,
} from "../../src/services/notificationCadenceService.js";

describe("summarizeIntervals", () => {
  it("reports the most common interval plus the spread behind it", () => {
    expect(summarizeIntervals([60, 60, 60, 300])).toEqual({ mode: 60, min: 60, max: 300 });
  });

  it("breaks a tie toward the SHORTER interval", () => {
    expect(summarizeIntervals([30, 300])).toEqual({ mode: 30, min: 30, max: 300 });
  });

  it("ignores values that aren't a usable cadence rather than dragging the range", () => {
    expect(summarizeIntervals([0, -5, NaN, 120, 120])).toEqual({ mode: 120, min: 120, max: 120 });
    expect(summarizeIntervals([Infinity, 60])).toEqual({ mode: 60, min: 60, max: 60 });
  });

  it("answers null when nothing usable came back, so a caption can admit it", () => {
    expect(summarizeIntervals([])).toBeNull();
    expect(summarizeIntervals([0, NaN])).toBeNull();
  });
});

describe("resolveAssetCadenceSec", () => {
  it("answers the engine's evaluation tick for any endpoint and any metric", async () => {
    expect(await resolveAssetCadenceSec("e1", "postureState")).toBe(EVALUATION_CADENCE_SEC);
    expect(await resolveAssetCadenceSec("e1", "enforcementDriftCount", "dim")).toBe(EVALUATION_CADENCE_SEC);
  });

  it("answers null with no subject, so the caller uses its own fallback", async () => {
    expect(await resolveAssetCadenceSec(null, "postureState")).toBeNull();
    expect(await resolveAssetCadenceSec(undefined, null)).toBeNull();
    expect(await resolveAssetCadenceSec("", null)).toBeNull();
  });

  it("the tick it reports is the evaluate job's real interval", () => {
    const src = readFileSync(new URL("../../src/jobs/evaluateNotificationRules.ts", import.meta.url), "utf8");
    // `const INTERVAL_MS = 60 * 1000;` (or a literal) — evaluated, not parsed by hand.
    const m = /INTERVAL_MS\s*=\s*([\d_ *]+);/.exec(src);
    expect(m).not.toBeNull();
    const ms = m![1].replace(/_/g, "").split("*").reduce((a, x) => a * Number(x.trim()), 1);
    expect(ms).toBe(EVALUATION_CADENCE_SEC * 1000);
  });
});
