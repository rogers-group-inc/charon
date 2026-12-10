import { describe, it, expect } from "vitest";
import { CHANGE_TYPE_ACTIONS, CHANGE_TYPE_META, FIELD_META, METRIC_META } from "../../src/services/notificationTypes.js";
import { CHANGE_TYPES, ASSET_STATE_FIELDS, ASSET_METRICS } from "../../src/services/notificationTypes/triggers.js";

// The change-trigger vocabulary is three parallel structures: the enum the
// rule schema validates against, the action string the engine's event tail
// matches on, and the label the wizard renders. A key missing from either map
// produces an automation that silently never fires (no action) or an unlabeled
// picker row — neither fails loudly on its own. (Ported from Polaris.)

describe("change trigger vocabulary", () => {
  it("maps every change type to an action", () => {
    for (const key of CHANGE_TYPES) {
      expect(CHANGE_TYPE_ACTIONS[key], `missing action for "${key}"`).toBeTruthy();
    }
  });

  it("labels every change type for the wizard", () => {
    for (const key of CHANGE_TYPES) {
      expect(CHANGE_TYPE_META[key], `missing label for "${key}"`).toBeTruthy();
    }
  });

  it("labels nothing that isn't a declared change type", () => {
    const declared = new Set<string>(CHANGE_TYPES);
    for (const key of Object.keys(CHANGE_TYPE_META)) {
      expect(declared.has(key), `orphan label "${key}"`).toBe(true);
    }
  });

  it("maps each change type to a distinct action", () => {
    const actions = CHANGE_TYPES.map((k) => CHANGE_TYPE_ACTIONS[k]);
    expect(new Set(actions).size).toBe(actions.length);
  });

  it("carries no action key that isn't a declared change type", () => {
    const declared = new Set<string>(CHANGE_TYPES);
    for (const key of Object.keys(CHANGE_TYPE_ACTIONS)) {
      expect(declared.has(key), `orphan action key "${key}"`).toBe(true);
    }
  });
});

describe("asset_state field vocabulary", () => {
  it("gives every state field a wizard label", () => {
    // A field in the enum but missing from FIELD_META validates at the API and
    // renders as a blank picker row.
    for (const key of ASSET_STATE_FIELDS) {
      expect(FIELD_META[key], `missing FIELD_META for "${key}"`).toBeTruthy();
    }
  });

  it("states the closed value sets the endpoint columns can hold", () => {
    expect(FIELD_META.status!.values).toEqual(["pending", "enrolled", "online", "offline", "revoked"]);
    expect(FIELD_META.postureState!.values).toEqual(["unknown", "compliant", "noncompliant"]);
    expect(FIELD_META.hostEnforcementMode!.values).toEqual(["monitor", "enforce"]);
    expect(FIELD_META.enforcementSyncStatus!.values).toEqual(["in_sync", "dry_run", "pending", "drift", "error"]);
    expect(FIELD_META.userBound!.values).toEqual(["yes", "no"]);
    for (const k of ["status", "postureState", "hostEnforcementMode", "hostEnforcementStatus", "enforcementSyncStatus"]) {
      expect(FIELD_META[k]!.kind, k).toBe("enum");
    }
  });

  it("offers the tag field as a live list, not a closed enum", () => {
    expect(FIELD_META.tag!.kind).toBe("dynamic");
  });
});

describe("asset_metric vocabulary", () => {
  it("labels every metric, and nothing else", () => {
    for (const key of ASSET_METRICS) expect(METRIC_META[key], `missing METRIC_META for "${key}"`).toBeTruthy();
    expect(Object.keys(METRIC_META).sort()).toEqual([...ASSET_METRICS].sort());
  });
});
