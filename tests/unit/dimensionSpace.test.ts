/**
 * tests/unit/dimensionSpace.test.ts — what KIND of component a trigger reports
 * about (`dimensionSpaceOf`), and what to call it (`dimensionNounOf`).
 * Ported from Polaris.
 *
 * Every Charon metric and state field is whole-endpoint (dimensions.ts carries
 * no per-component entry), so both answers are "none" throughout — pinned here
 * so a per-component field added later has to state its space deliberately.
 */

import { describe, it, expect } from "vitest";
import { dimensionSpaceOf, dimensionNounOf } from "../../src/services/notificationTypes.js";
import { ASSET_METRICS, ASSET_STATE_FIELDS } from "../../src/services/notificationTypes/triggers.js";

describe("dimensionSpaceOf", () => {
  it("is null for every Charon metric and state field — there is no component to be about", () => {
    for (const metric of ASSET_METRICS) expect(dimensionSpaceOf({ type: "asset_metric", metric })).toBeNull();
    for (const field of ASSET_STATE_FIELDS) expect(dimensionSpaceOf({ type: "asset_state", field })).toBeNull();
  });

  it("is null for composites, events and missing triggers", () => {
    expect(dimensionSpaceOf({ type: "composite" })).toBeNull();
    expect(dimensionSpaceOf({ type: "event" })).toBeNull();
    expect(dimensionSpaceOf(null)).toBeNull();
    expect(dimensionSpaceOf(undefined)).toBeNull();
  });

  it("is null for an unknown metric rather than throwing", () => {
    expect(dimensionSpaceOf({ type: "asset_metric", metric: "somethingWeAddNextYear" })).toBeNull();
    expect(dimensionSpaceOf({ type: "asset_state", field: "" })).toBeNull();
  });
});

describe("dimensionNounOf", () => {
  it("is blank for a whole-endpoint trigger, so the email row prunes away", () => {
    expect(dimensionNounOf({ type: "asset_metric", metric: "minutesSinceSeen" })).toBe("");
    expect(dimensionNounOf({ type: "asset_state", field: "status" })).toBe("");
    expect(dimensionNounOf({ type: "event" })).toBe("");
    expect(dimensionNounOf(null)).toBe("");
  });
});
