/**
 * tests/unit/specificity.test.ts — automation precedence
 * (src/services/notificationTypes/specificity.ts), ported from Polaris: the
 * specificity ladder over Charon's endpoint scope fields, scope membership, the
 * carve-out signature + shadow index, and the device-identifier matchers.
 * Polaris's down-detection predicates have no Charon counterpart and are not
 * carried. Pure module — no database, no network.
 */

import { describe, it, expect } from "vitest";
import {
  SCOPE_RANK,
  SCOPE_RANK_LADDER,
  scopeRankLabel,
  scopeRank,
  scopeIsUnconstrained,
  scopeMatchesAsset,
  triggerSignature,
  buildShadowIndex,
  isAssetShadowed,
  dimensionSubstringMatch,
  ipDimensionMatch,
  macDimensionMatch,
  deviceFilterMatch,
  type ScopeAsset,
  type ShadowRule,
} from "../../src/services/notificationTypes/specificity.js";
import type { Trigger, RuleScope } from "../../src/services/notificationTypes/triggers.js";

const asset = (over: Partial<ScopeAsset> = {}): ScopeAsset => ({
  id: "a1",
  assetType: "server",
  tags: [],
  ...over,
});

const offlineTrigger = (over: Record<string, unknown> = {}): Trigger =>
  ({ type: "asset_state", field: "status", operator: "==", value: "offline", forDurationSec: 0, ...over }) as Trigger;

const seen = (dimensionFilter?: Record<string, unknown>): Trigger =>
  ({ type: "asset_metric", metric: "minutesSinceSeen", aggregation: "latest", windowSec: 0, operator: ">", threshold: 90, forDurationSec: 0, dimensionFilter }) as Trigger;

describe("specificity ladder", () => {
  it("the ladder lists every rank exactly once, in increasing order", () => {
    const ranks = SCOPE_RANK_LADDER.map((r) => SCOPE_RANK[r.key]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(new Set(ranks).size).toBe(Object.keys(SCOPE_RANK).length);
  });

  it("a tag ranks below a subnet, a bound user between a subnet and a hostname", () => {
    expect(SCOPE_RANK.tag).toBeLessThan(SCOPE_RANK.subnet);
    expect(SCOPE_RANK.boundUser).toBeGreaterThan(SCOPE_RANK.subnet);
    expect(SCOPE_RANK.boundUser).toBeLessThan(SCOPE_RANK.hostname);
  });

  it("scopeRankLabel names the rung at or below the rank", () => {
    expect(scopeRankLabel(0)).toBe("All endpoints");
    expect(scopeRankLabel(SCOPE_RANK.hostname)).toBe("Hostname");
    expect(scopeRankLabel(99)).toBe("Hostname");
    expect(scopeRankLabel(-1)).toBe("All endpoints");
  });

  it("scopeRank takes the most specific of flat and tree dimensions", () => {
    expect(scopeRank({})).toBe(0);
    expect(scopeRank({ allAssets: true })).toBe(0);
    expect(scopeRank({ assetTypes: ["server"], tags: ["prod"] })).toBe(SCOPE_RANK.tag);
    expect(scopeRank({ assetTypes: ["server"] })).toBe(SCOPE_RANK.assetType);
    expect(scopeRank({ subnetCidrs: ["10.0.0.0/8"], condition: { op: "and", children: [{ field: "hostname", operator: "equals", value: "x" }] } })).toBe(SCOPE_RANK.hostname);
  });

  it("negative operators and none / notAll subtrees never raise specificity", () => {
    expect(scopeRank({ condition: { op: "and", children: [{ field: "hostname", operator: "notEquals", value: "x" }] } })).toBe(0);
    expect(scopeRank({ condition: { op: "none", children: [{ field: "hostname", operator: "equals", value: "x" }] } })).toBe(0);
    expect(scopeRank({ condition: { op: "or", children: [{ op: "notAll", children: [{ field: "subnet", operator: "inCidr", value: "10.0.0.0/8" }] }, { field: "os", operator: "contains", value: "win" }] } })).toBe(SCOPE_RANK.os);
  });

  it("Charon tree fields rank as documented; state qualifiers stay off the ladder", () => {
    const rankOf = (field: string, operator: string, value: string) =>
      scopeRank({ condition: { op: "and", children: [{ field, operator, value }] } });
    expect(rankOf("managedBy", "has", "intune")).toBe(SCOPE_RANK.managedBy);
    expect(rankOf("domain", "endsWith", "example.test")).toBe(SCOPE_RANK.domain);
    expect(rankOf("tag", "has", "contractors")).toBe(SCOPE_RANK.tag);
    expect(rankOf("boundUser", "equals", "alice")).toBe(SCOPE_RANK.boundUser);
    expect(rankOf("status", "equals", "online")).toBe(0);
    expect(rankOf("postureState", "equals", "compliant")).toBe(0);
    expect(rankOf("agentVersion", "startsWith", "1.")).toBe(0);
  });
});

describe("scopeIsUnconstrained vs scopeMatchesAsset", () => {
  it("polaris rule 46: a bare {} / null / allAssets is unconstrained", () => {
    expect(scopeIsUnconstrained(null)).toBe(true);
    expect(scopeIsUnconstrained(undefined)).toBe(true);
    expect(scopeIsUnconstrained({})).toBe(true);
    expect(scopeIsUnconstrained({ allAssets: true, tags: ["x"] })).toBe(true);
    expect(scopeIsUnconstrained({ tags: [] })).toBe(true);
    expect(scopeIsUnconstrained({ condition: { op: "and", children: [] } })).toBe(true);
  });

  it("any non-empty list or tree constrains", () => {
    for (const s of [{ assetTypes: ["x"] }, { tags: ["x"] }, { assetIds: ["x"] }, { subnetCidrs: ["10.0.0.0/8"] }] as RuleScope[]) {
      expect(scopeIsUnconstrained(s)).toBe(false);
    }
    expect(scopeIsUnconstrained({ condition: { op: "and", children: [{ field: "hostname", operator: "equals", value: "x" }] } })).toBe(false);
  });

  it("scopeMatchesAsset: {} matches NOTHING, allAssets matches everything", () => {
    expect(scopeMatchesAsset({}, asset())).toBe(false);
    expect(scopeMatchesAsset({ allAssets: true }, asset())).toBe(true);
  });

  it("ORs within a list and ANDs across lists", () => {
    const a = asset({ assetType: "server", tags: ["Prod"] });
    expect(scopeMatchesAsset({ assetTypes: ["workstation", "server"] }, a)).toBe(true);
    expect(scopeMatchesAsset({ assetTypes: ["server"], tags: ["dev"] }, a)).toBe(false);
    expect(scopeMatchesAsset({ assetTypes: ["server"], tags: ["PROD", "dev"] }, a)).toBe(true);
  });

  it("a kindless endpoint never matches a device-kind list", () => {
    expect(scopeMatchesAsset({ assetTypes: ["server"] }, asset({ assetType: null }))).toBe(false);
  });

  it("assetIds match exactly", () => {
    expect(scopeMatchesAsset({ assetIds: ["a1"] }, asset())).toBe(true);
    expect(scopeMatchesAsset({ assetIds: ["A1"] }, asset())).toBe(false);
  });

  it("subnetCidrs: containment, bare IP = host route, no IP = no match, garbage never throws", () => {
    expect(scopeMatchesAsset({ subnetCidrs: ["10.0.0.0/8"] }, asset({ ipAddress: "10.4.4.4" }))).toBe(true);
    expect(scopeMatchesAsset({ subnetCidrs: ["10.4.4.4"] }, asset({ ipAddress: "10.4.4.4" }))).toBe(true);
    expect(scopeMatchesAsset({ subnetCidrs: ["10.4.4.5"] }, asset({ ipAddress: "10.4.4.4" }))).toBe(false);
    expect(scopeMatchesAsset({ subnetCidrs: ["10.0.0.0/8"] }, asset({ ipAddress: null }))).toBe(false);
    expect(scopeMatchesAsset({ subnetCidrs: ["junk", "10.0.0.0/8"] }, asset({ ipAddress: "10.1.1.1" }))).toBe(true);
  });

  it("the condition tree ANDs with flat dimensions", () => {
    const scope: RuleScope = { assetTypes: ["server"], condition: { op: "and", children: [{ field: "hostname", operator: "startsWith", value: "web" }] } };
    expect(scopeMatchesAsset(scope, asset({ hostname: "web-1" }))).toBe(true);
    expect(scopeMatchesAsset(scope, asset({ hostname: "db-1" }))).toBe(false);
    expect(scopeMatchesAsset(scope, asset({ hostname: "web-1", assetType: "workstation" }))).toBe(false);
  });
});

describe("triggerSignature", () => {
  it("asset_metric keys on metric + a stable, empty-pruned dimension filter", () => {
    const a = triggerSignature(seen({ hostnamePattern: "web", ipPattern: undefined, macPattern: "" }));
    const b = triggerSignature(seen({ hostnamePattern: "web" }));
    expect(a).toBe(b);
    expect(triggerSignature(seen())).toBe("am:minutesSinceSeen:");
    expect(triggerSignature(seen({ hostnamePattern: "web" }))).not.toBe(triggerSignature(seen()));
  });

  it("key order of the dimension filter does not matter", () => {
    expect(triggerSignature(seen({ hostnamePattern: "w", ipPattern: "10." })))
      .toBe(triggerSignature(seen({ ipPattern: "10.", hostnamePattern: "w" })));
  });

  it("a state field drops the device filter and keys on operator + lower-cased value", () => {
    expect(triggerSignature(offlineTrigger({ dimensionFilter: { hostnamePattern: "web" } }))).toBe(triggerSignature(offlineTrigger({ value: "OFFLINE" })));
    expect(triggerSignature(offlineTrigger())).not.toBe(triggerSignature(offlineTrigger({ value: "revoked" })));
    expect(triggerSignature(offlineTrigger())).not.toBe(triggerSignature(offlineTrigger({ operator: "!=" })));
  });

  it("a tag condition keys on its value", () => {
    const tag = (value: string) => ({ type: "asset_state", field: "tag", operator: "==", value, forDurationSec: 0 }) as Trigger;
    expect(triggerSignature(tag("prod"))).not.toBe(triggerSignature(tag("dev")));
    expect(triggerSignature(tag("Prod"))).toBe(triggerSignature(tag("prod")));
  });

  it("two fields never share a signature", () => {
    const st = (field: string) => ({ type: "asset_state", field, operator: "==", value: "error", forDurationSec: 0 }) as Trigger;
    expect(triggerSignature(st("hostEnforcementStatus"))).not.toBe(triggerSignature(st("enforcementSyncStatus")));
  });

  it("event / change / composite triggers do not participate", () => {
    expect(triggerSignature({ type: "event", actionPattern: "*" } as Trigger)).toBeNull();
    expect(triggerSignature({ type: "change", changeType: "endpoint_enrolled" } as Trigger)).toBeNull();
    expect(triggerSignature({ type: "composite", kind: "asset", op: "and", children: [], forDurationSec: 0 } as unknown as Trigger)).toBeNull();
  });
});

describe("shadow index + isAssetShadowed", () => {
  const broad: ShadowRule = { id: "broad", trigger: offlineTrigger(), scope: { allAssets: true } };
  const narrow: ShadowRule = { id: "narrow", trigger: offlineTrigger({ dimensionFilter: { hostnamePattern: "core-" } }), scope: { assetTypes: ["server"] } };
  const event: ShadowRule = { id: "ev", trigger: { type: "event", actionPattern: "*" } as Trigger, scope: {} };

  it("groups by signature, records max rank, skips non-participating triggers", () => {
    const idx = buildShadowIndex([broad, narrow, event]);
    const sig = triggerSignature(broad.trigger)!;
    expect(idx.bySig.get(sig)?.map((m) => m.rule.id)).toEqual(["broad", "narrow"]);
    expect(idx.maxRankBySig.get(sig)).toBe(SCOPE_RANK.assetType);
    expect(idx.bySig.size).toBe(1);
  });

  it("a device-filtered peer shadows only the devices its filter covers", () => {
    const idx = buildShadowIndex([broad, narrow]);
    const sig = triggerSignature(broad.trigger)!;
    expect(isAssetShadowed(idx, broad, sig, 0, asset({ hostname: "core-sw1" }))).toBe(true);
    expect(isAssetShadowed(idx, broad, sig, 0, asset({ hostname: "edge-sw1" }))).toBe(false);
    // Out of the peer's scope entirely.
    expect(isAssetShadowed(idx, broad, sig, 0, asset({ hostname: "core-ws", assetType: "workstation" }))).toBe(false);
  });

  it("never shadows itself, nor by an equal or lower rank, nor an unknown signature", () => {
    const idx = buildShadowIndex([broad, narrow]);
    const sig = triggerSignature(broad.trigger)!;
    expect(isAssetShadowed(idx, narrow, sig, SCOPE_RANK.assetType, asset({ hostname: "core-1" }))).toBe(false);
    const twin: ShadowRule = { id: "twin", trigger: offlineTrigger(), scope: { assetTypes: ["server"] } };
    const idx2 = buildShadowIndex([twin, { ...twin, id: "twin2" }]);
    expect(isAssetShadowed(idx2, twin, sig, SCOPE_RANK.assetType, asset())).toBe(false);
    expect(isAssetShadowed(idx, broad, "am:nope:", 0, asset())).toBe(false);
  });

  it("a peer with no device filter covers its whole scope", () => {
    const a: ShadowRule = { id: "a", trigger: seen(), scope: { allAssets: true } };
    const b: ShadowRule = { id: "b", trigger: seen(), scope: { tags: ["prod"] } };
    const idx = buildShadowIndex([a, b]);
    expect(isAssetShadowed(idx, a, triggerSignature(a.trigger)!, 0, asset({ tags: ["prod"] }))).toBe(true);
  });
});

describe("device-filter matchers", () => {
  it("dimensionSubstringMatch: unset needle matches, case-insensitive substring otherwise", () => {
    expect(dimensionSubstringMatch(null, undefined)).toBe(true);
    expect(dimensionSubstringMatch(null, "")).toBe(true);
    expect(dimensionSubstringMatch("Port10", "rt1")).toBe(true);
    expect(dimensionSubstringMatch(null, "x")).toBe(false);
  });

  it("ipDimensionMatch: octet-boundary prefixes never cross an octet", () => {
    expect(ipDimensionMatch("10.4.1.5", "10.4")).toBe(true);
    expect(ipDimensionMatch("10.40.1.5", "10.4")).toBe(false);
    expect(ipDimensionMatch("110.1.1.55", "10.1.1.5")).toBe(false);
    expect(ipDimensionMatch("10.1.1.55", "10.1.1.5")).toBe(false);
    expect(ipDimensionMatch("10.1.1.5", "10.1.1.5")).toBe(true);
    expect(ipDimensionMatch("10.4.1.9", "10.4.1.")).toBe(true);
  });

  it("ipDimensionMatch: CIDR containment, blank pattern, missing IP, bad CIDR", () => {
    expect(ipDimensionMatch("10.4.1.9", "10.4.0.0/16")).toBe(true);
    expect(ipDimensionMatch("10.5.1.9", "10.4.0.0/16")).toBe(false);
    expect(ipDimensionMatch("10.5.1.9", "10.4.0.0/99")).toBe(false);
    expect(ipDimensionMatch("10.5.1.9", "   ")).toBe(true);
    expect(ipDimensionMatch(null, "10.4")).toBe(false);
    expect(ipDimensionMatch("", undefined)).toBe(true);
  });

  it("macDimensionMatch is separator- and case-insensitive", () => {
    expect(macDimensionMatch("AA:BB:CC:DD:EE:FF", "aa-bb-cc")).toBe(true);
    expect(macDimensionMatch("aabb.ccdd.eeff", "BB:CC:DD")).toBe(true);
    expect(macDimensionMatch("aa:bb:cc:dd:ee:ff", "11:22")).toBe(false);
    expect(macDimensionMatch(null, "aa")).toBe(false);
    expect(macDimensionMatch(null, "::--")).toBe(true);
  });

  it("deviceFilterMatch ANDs every set pattern", () => {
    const a = { hostname: "CORE-1", ipAddress: "10.4.1.1", macAddress: "aa:bb:cc:00:11:22" };
    expect(deviceFilterMatch(null, a)).toBe(true);
    expect(deviceFilterMatch({ hostnamePattern: "core", ipPattern: "10.4", macPattern: "AABBCC" }, a)).toBe(true);
    expect(deviceFilterMatch({ hostnamePattern: "core", ipPattern: "10.40" }, a)).toBe(false);
    expect(deviceFilterMatch({ ipPattern: "10.40" }, a)).toBe(false);
    expect(deviceFilterMatch({ macPattern: "ff:ff" }, a)).toBe(false);
  });
});
