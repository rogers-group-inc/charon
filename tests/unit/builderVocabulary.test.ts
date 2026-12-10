/**
 * tests/unit/builderVocabulary.test.ts — the condition-tree builder catalog
 * published to the UI (ported from Polaris). Every operator a field offers
 * must have a label, every group op a label, and `specificity` rides only the
 * automations vocabulary.
 */

import { describe, it, expect } from "vitest";
import { scopeConditionMeta } from "../../src/services/notificationTypes/builderVocabulary.js";
import {
  SCOPE_FIELD_OPS,
  SCOPE_GROUP_OPS,
  SCOPE_CONDITION_MAX_DEPTH,
  SCOPE_CONDITION_MAX_RULES,
} from "../../src/services/notificationTypes/scopeConditions.js";
import { SCOPE_RANK_LADDER } from "../../src/services/notificationTypes/specificity.js";

describe("scopeConditionMeta — automations vocabulary", () => {
  const meta = scopeConditionMeta(SCOPE_FIELD_OPS);

  it("publishes every SCOPE_FIELD_OPS field except assetId, in declaration order", () => {
    expect(meta.fields.map((f) => f.field)).toEqual(Object.keys(SCOPE_FIELD_OPS).filter((f) => f !== "assetId"));
  });

  it("deliberately omits assetId even though saved rules may use it", () => {
    expect(meta.fields.some((f) => f.field === "assetId")).toBe(false);
  });

  it("each field carries the vocabulary's own ops array", () => {
    for (const f of meta.fields) expect(f.ops).toBe(SCOPE_FIELD_OPS[f.field]);
  });

  it("carries the specificity ladder", () => {
    expect(meta.specificity).toBe(SCOPE_RANK_LADDER);
  });

  it("publishes the limits and group ops", () => {
    expect(meta.groupOps).toBe(SCOPE_GROUP_OPS);
    expect(meta.maxDepth).toBe(SCOPE_CONDITION_MAX_DEPTH);
    expect(meta.maxRules).toBe(SCOPE_CONDITION_MAX_RULES);
  });

  it("an equal-but-different map object gets no specificity (identity, not shape)", () => {
    expect(scopeConditionMeta({ ...SCOPE_FIELD_OPS })).not.toHaveProperty("specificity");
  });
});

describe("scopeConditionMeta — label coverage", () => {
  it("every operator SCOPE_FIELD_OPS offers has a label", () => {
    const meta = scopeConditionMeta(SCOPE_FIELD_OPS);
    const labels = meta.operatorLabels as Record<string, string>;
    for (const f of meta.fields) for (const op of f.ops) expect(labels[op], `${f.field}.${op}`).toEqual(expect.any(String));
  });

  it("every group op has a label", () => {
    const meta = scopeConditionMeta(SCOPE_FIELD_OPS);
    for (const g of SCOPE_GROUP_OPS) expect((meta.groupOpLabels as Record<string, string>)[g]).toEqual(expect.any(String));
  });

  it("every operatorValueKinds key is a labelled operator", () => {
    const meta = scopeConditionMeta(SCOPE_FIELD_OPS);
    for (const op of Object.keys(meta.operatorValueKinds)) expect(Object.keys(meta.operatorLabels)).toContain(op);
    expect(meta.operatorValueKinds).toEqual({
      inCidr: "cidr",
      notInCidr: "cidr",
      inRange: "ipRange",
      notInRange: "ipRange",
    });
  });
});

describe("scopeConditionMeta — field presentation", () => {
  const byField = Object.fromEntries(scopeConditionMeta(SCOPE_FIELD_OPS).fields.map((f) => [f.field, f as Record<string, unknown>]));

  it("closed endpoint fields publish `values`; free-text ones do not carry the key", () => {
    expect(byField.assetType?.values).toEqual(["server", "workstation"]);
    expect(byField.status?.values).toEqual(["pending", "enrolled", "online", "offline", "revoked"]);
    expect(byField.postureState?.values).toEqual(["unknown", "compliant", "noncompliant"]);
    expect(byField.managedBy?.values).toEqual(["intune", "ad", "satellite", "arc"]);
    expect(byField.hostname).not.toHaveProperty("values");
    expect(byField.boundUser).not.toHaveProperty("values");
  });

  it("tags and OS platforms come from /scope-options", () => {
    expect(byField.tag).toMatchObject({ label: "ZTNA tag", optionsFrom: "tags" });
    expect(byField.os).toMatchObject({ optionsFrom: "osPlatforms" });
    expect(byField.subnet).toMatchObject({ label: "Subnet / IP", optionsFrom: null });
  });

  it("a field with no catalog entry is dropped rather than published unlabelled", () => {
    const meta = scopeConditionMeta({ hostname: ["equals"], madeUp: ["equals"] });
    expect(meta.fields).toEqual([{ field: "hostname", label: "Hostname", ops: ["equals"], optionsFrom: null }]);
  });

  it("an empty vocabulary publishes no fields", () => {
    expect(scopeConditionMeta({}).fields).toEqual([]);
  });

  it("returns a fresh object each call (callers can't corrupt the next response)", () => {
    const a = scopeConditionMeta(SCOPE_FIELD_OPS);
    const b = scopeConditionMeta(SCOPE_FIELD_OPS);
    expect(a).not.toBe(b);
    expect(a.operatorLabels).not.toBe(b.operatorLabels);
    expect(a).toEqual(b);
  });
});
