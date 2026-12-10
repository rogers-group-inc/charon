/**
 * tests/unit/metricMeta.test.ts — per-metric metadata and the dimension
 * applicability check (src/services/notificationTypes/metricMeta.ts), ported
 * from Polaris.
 *
 * Polaris's forecast / probe-loss / ceiling helpers and its component
 * matchers have no Charon counterpart and their tests are not carried. What
 * remains: the catalogue's internal consistency (every metric / state field
 * has builder metadata, enum and bool fields list their values) and
 * triggerDimensionApplicable (device dimensions on every endpoint metric and
 * field, nothing else). Pure module — no database, no network.
 */

import { describe, it, expect } from "vitest";
import { METRIC_META, FIELD_META, CHANGE_TYPE_META, triggerDimensionApplicable } from "../../src/services/notificationTypes/metricMeta.js";
import { ASSET_METRICS, ASSET_STATE_FIELDS, CHANGE_TYPES } from "../../src/services/notificationTypes/triggers.js";
import { DEVICE_FILTER_DIMENSIONS } from "../../src/services/notificationTypes/specificity.js";

describe("catalogue consistency", () => {
  it("every endpoint metric has a label + unit", () => {
    for (const m of ASSET_METRICS) {
      expect(METRIC_META[m]?.label, m).toEqual(expect.any(String));
      expect(typeof METRIC_META[m]?.unit, m).toBe("string");
    }
  });

  it("every endpoint state field has builder metadata, and enum / bool fields list their values", () => {
    for (const f of ASSET_STATE_FIELDS) {
      const meta = FIELD_META[f];
      expect(meta?.label, f).toEqual(expect.any(String));
      if (meta!.kind === "enum" || meta!.kind === "bool") expect(meta!.values?.length, f).toBeGreaterThan(0);
    }
  });

  it("every change type has a label", () => {
    for (const c of CHANGE_TYPES) expect(CHANGE_TYPE_META[c], c).toEqual(expect.any(String));
  });

  it("no field claims an integral dimension (no Charon field reports per component)", () => {
    for (const f of ASSET_STATE_FIELDS) expect(FIELD_META[f]!.integralDimension, f).toBeUndefined();
  });
});

describe("triggerDimensionApplicable", () => {
  it("accepts every device-identifier dimension on every endpoint metric and state field", () => {
    for (const d of DEVICE_FILTER_DIMENSIONS) {
      for (const m of ASSET_METRICS) expect(triggerDimensionApplicable(m, d), `${m}/${d}`).toBe(true);
      for (const f of ASSET_STATE_FIELDS) expect(triggerDimensionApplicable(f, d), `${f}/${d}`).toBe(true);
    }
  });

  it("refuses Polaris component dimensions and unknown metrics", () => {
    expect(triggerDimensionApplicable("minutesSinceSeen", "ifNamePattern")).toBe(false);
    expect(triggerDimensionApplicable("status", "sensorClass")).toBe(false);
    expect(triggerDimensionApplicable("minutesSinceSeen", "manufacturerPattern")).toBe(false);
    expect(triggerDimensionApplicable("cpuPct", "hostnamePattern")).toBe(false);
    expect(triggerDimensionApplicable("", "hostnamePattern")).toBe(false);
  });
});
