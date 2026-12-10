/**
 * tests/unit/triggerSummary.test.ts
 *
 * "What fired, and what the reading was" — the sentence that leads the alert
 * email, in the same words the automation builder uses (ported from polaris
 * and re-pinned to Charon's endpoint vocabulary).
 */

import { describe, it, expect, vi } from "vitest";
import {
  triggerSummary,
  triggerSubject,
  humanDuration,
  recoveredConditionSuffix,
  triggerTokenParts,
} from "../../src/utils/triggerSummary.js";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

describe("humanDuration", () => {
  it("matches the wizard's wording", () => {
    expect(humanDuration(300)).toBe("5 minutes");
    expect(humanDuration(60)).toBe("1 minute");
    expect(humanDuration(3600)).toBe("1 hour");
    expect(humanDuration(7200)).toBe("2 hours");
    expect(humanDuration(45)).toBe("45 seconds");
    expect(humanDuration(0)).toBe("");
    expect(humanDuration(null)).toBe("");
  });
});

describe("triggerSubject", () => {
  it("names the metric by its builder label", () => {
    expect(triggerSubject({ type: "asset_metric", metric: "minutesSinceSeen" })).toBe("Minutes since last seen");
  });

  it("names the aggregation window, as the builder does", () => {
    expect(triggerSubject({ type: "asset_metric", metric: "enforcementDriftCount", aggregation: "max", windowSec: 300 }))
      .toBe("Fortinet objects in drift (max over 5 minutes)");
  });

  it("names a COUNT window as readings, never as the seconds mirror beside it", () => {
    expect(triggerSubject({ type: "asset_metric", metric: "tagCount", aggregation: "avg", windowSec: 900, windowPolls: 3 }))
      .toBe("ZTNA tags held (avg over the last 3 readings)");
  });

  it("omits the parenthetical for a latest-value trigger", () => {
    expect(triggerSubject({ type: "asset_metric", metric: "minutesSinceSeen", aggregation: "latest", windowSec: 300 }))
      .toBe("Minutes since last seen");
  });

  it("names the member the reading belongs to", () => {
    expect(triggerSubject({ type: "asset_metric", metric: "tagCount" }, "contractors")).toBe("ZTNA tags held on contractors");
  });

  it("falls back to the raw metric name for an unknown metric", () => {
    expect(triggerSubject({ type: "asset_metric", metric: "mysteryMetric" })).toBe("mysteryMetric");
  });
});

describe("triggerSummary", () => {
  it("produces the sentence the operator asked for, with the unit", () => {
    expect(triggerSummary({ trigger: { type: "asset_metric", metric: "minutesSinceSeen", operator: ">", threshold: 30 }, value: 42 }))
      .toBe("Minutes since last seen is 42 min");
  });

  it("rounds for reading rather than dumping a float", () => {
    expect(triggerSummary({ trigger: { type: "asset_metric", metric: "postureAgeMinutes" }, value: 93.8421 }))
      .toBe("Minutes since posture evaluated is 93.8 min");
    expect(triggerSummary({ trigger: { type: "asset_metric", metric: "tagCount" }, value: 4.0 })).toBe("ZTNA tags held is 4");
  });

  it("states the CONDITION when there's no reading to quote — never a fragment", () => {
    expect(triggerSummary({ trigger: { type: "asset_metric", metric: "minutesSinceSeen", operator: ">", threshold: 30 }, value: null }))
      .toBe("Minutes since last seen is above 30 min");
    expect(triggerSummary({ trigger: { type: "asset_metric", metric: "enforcementErrorCount", operator: ">=", threshold: 1 } }))
      .toBe("Fortinet objects in error is at or above 1");
  });

  it("falls back to the bare subject only when there's no threshold either", () => {
    expect(triggerSummary({ trigger: { type: "asset_metric", metric: "tagCount" } })).toBe("ZTNA tags held");
  });

  it("names a state field the way the builder does, not by its column name", () => {
    expect(triggerSummary({ trigger: { type: "asset_state", field: "status", operator: "==", value: "offline" }, value: "offline" }))
      .toBe("Endpoint status is offline");
    expect(triggerSummary({ trigger: { type: "asset_state", field: "postureState", operator: "==", value: "noncompliant" } }))
      .toBe("Posture is noncompliant");
  });

  it("prefers the reading over the configured value for a state trigger", () => {
    expect(triggerSummary({ trigger: { type: "asset_state", field: "status", operator: "!=", value: "online" }, value: "revoked" }))
      .toBe("Endpoint status is revoked");
  });

  it("reads a boolean state as yes / no", () => {
    expect(triggerSummary({ trigger: { type: "asset_state", field: "userBound", operator: "==", value: false }, value: false }))
      .toBe("User bound is no");
  });

  it("says whether the endpoint holds the tag, never 'Holds ZTNA tag is …'", () => {
    const trigger = { type: "asset_state", field: "tag", operator: "==", value: "contractors" };
    expect(triggerSummary({ trigger, value: "contractors" })).toBe('Endpoint holds the tag "contractors"');
    expect(triggerSummary({ trigger, value: "" })).toBe('Endpoint does not hold the tag "contractors"');
    expect(triggerSummary({ trigger, value: null })).toBe('Endpoint does not hold the tag "contractors"');
  });

  it("names the real event instead of restating the pattern", () => {
    const trigger = { type: "event", actionPattern: "integration.*" };
    expect(triggerSummary({ trigger, eventAction: "integration.discovery.failed", eventResource: "Example AD" }))
      .toBe("integration.discovery.failed on Example AD");
    expect(triggerSummary({ trigger })).toBe("integration.*");
  });

  it("names a change by its builder label", () => {
    expect(triggerSummary({ trigger: { type: "change", changeType: "endpoint_revoked" } })).toBe("Endpoint revoked was detected");
    expect(triggerSummary({ trigger: { type: "change", changeType: "something_new" } })).toBe("something_new was detected");
  });

  it("has something to say for every trigger type", () => {
    for (const type of ["asset_metric", "asset_state", "change", "event", "composite"]) {
      expect(triggerSummary({ trigger: { type } }).length).toBeGreaterThan(0);
    }
    expect(triggerSummary({ trigger: { type: "composite" } })).toBe("Several conditions were met together");
  });
});

describe("recoveredConditionSuffix", () => {
  it("turns down into up, keeping the count's verb", () => {
    expect(recoveredConditionSuffix(" is down")).toBe(" is up");
    expect(recoveredConditionSuffix(" are down")).toBe(" are up");
  });

  it("says recovered for every other problem — repeating it would read as still broken", () => {
    expect(recoveredConditionSuffix(" is offline")).toBe(" recovered");
    expect(recoveredConditionSuffix(" is up")).toBe(" recovered");
  });

  it("stays blank on an alert whose subject carries no problem", () => {
    expect(recoveredConditionSuffix("")).toBe("");
    expect(recoveredConditionSuffix(undefined)).toBe("");
    expect(recoveredConditionSuffix(null)).toBe("");
  });
});

describe("triggerTokenParts", () => {
  it("splits a metric into label, value with unit, and comparison with unit", () => {
    expect(triggerTokenParts({ type: "asset_metric", metric: "minutesSinceSeen", operator: ">", threshold: 30 }, 42))
      .toEqual({ metricLabel: "Minutes since last seen", valueDisplay: "42 min", thresholdDisplay: "above 30 min" });
  });

  it("leaves a missing value blank rather than printing a dangling unit", () => {
    expect(triggerTokenParts({ type: "asset_metric", metric: "minutesSinceSeen" }, null))
      .toEqual({ metricLabel: "Minutes since last seen", valueDisplay: "", thresholdDisplay: "" });
  });

  it("reads a state comparison as 'is' / 'is not', never 'equals'", () => {
    expect(triggerTokenParts({ type: "asset_state", field: "status", operator: "==", value: "offline" }, "offline"))
      .toEqual({ metricLabel: "Endpoint status", valueDisplay: "offline", thresholdDisplay: "is offline" });
    expect(triggerTokenParts({ type: "asset_state", field: "status", operator: "!=", value: "online" }, "revoked").thresholdDisplay)
      .toBe("is not online");
  });

  it("names a change, and says nothing for event / composite", () => {
    expect(triggerTokenParts({ type: "change", changeType: "discovery_failed" }).metricLabel).toBe("Directory discovery failed");
    expect(triggerTokenParts({ type: "event" })).toEqual({ metricLabel: "", valueDisplay: "", thresholdDisplay: "" });
    expect(triggerTokenParts({ type: "composite" })).toEqual({ metricLabel: "", valueDisplay: "", thresholdDisplay: "" });
  });
});
