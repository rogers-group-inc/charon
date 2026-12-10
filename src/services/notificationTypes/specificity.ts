/**
 * src/services/notificationTypes/specificity.ts — automation precedence (ported from
 * Polaris): the specificity ranking over Charon's endpoint scope fields, the trigger
 * signature (the carve-out "same trigger" key), the carve-out shared by the engine and
 * the endpoint Alerts tab, and the device-identifier dimension matchers.
 */

import { ipInCidr } from "../../utils/cidr.js";
import { type ScopeConditionRule, type ScopeConditionGroup, type ScopeConditionAsset, evaluateScopeCondition, scopeCidrOf } from "./scopeConditions.js";
import { type Trigger, type RuleScope } from "./triggers.js";

// ─── Specificity ranking (automation precedence / carve-out) ────────────────
// A more-specific automation carves the assets it covers out of a less-specific
// one that watches the SAME trigger (triggerSignature). Specificity = the
// most-specific scope dimension an automation positively constrains, on this
// ladder (least → most). Lifecycle status + asset id are deliberately absent —
// status is a state qualifier, not an identity dimension, and asset id is no
// longer offered in the builder.
export const SCOPE_RANK = {
  allAssets: 0,
  // Device kind (server / workstation) — the agent-reported `deviceFacts.kind`.
  assetType: 1,
  os: 2,
  // The device manager (Intune, …) that reports the endpoint.
  managedBy: 3,
  domain: 4,
  // A ZTNA tag the endpoint carries.
  tag: 5,
  subnet: 6,
  // The user bound to the endpoint — narrower than a subnet, wider than one host
  // (a user may be bound on several devices).
  boundUser: 7,
  hostname: 8,
} as const;

/** Ladder for the wizard's "Specificity: …" indicator (least → most). */
export const SCOPE_RANK_LADDER: { key: keyof typeof SCOPE_RANK; label: string }[] = [
  { key: "allAssets", label: "All endpoints" },
  { key: "assetType", label: "Device kind" },
  { key: "os", label: "Operating system" },
  { key: "managedBy", label: "Device manager" },
  { key: "domain", label: "Domain" },
  { key: "tag", label: "Tag" },
  { key: "subnet", label: "Subnet" },
  { key: "boundUser", label: "Bound user" },
  { key: "hostname", label: "Hostname" },
];

/** Human label for a numeric specificity rank (the ladder rung at or below it). */
export function scopeRankLabel(rank: number): string {
  let label = SCOPE_RANK_LADDER[0].label;
  for (const rung of SCOPE_RANK_LADDER) {
    if (SCOPE_RANK[rung.key] <= rank) label = rung.label;
  }
  return label;
}

// Condition-rule operators that POSITIVELY narrow to specific assets. Negative
// operators (notEquals/notHas/…) and none/notAll groups broaden rather than
// target, so they never raise specificity.
const POSITIVE_SCOPE_OPS = new Set(["equals", "contains", "startsWith", "endsWith", "has", "inCidr", "inRange"]);

function conditionRuleRank(rule: ScopeConditionRule): number {
  if (!POSITIVE_SCOPE_OPS.has(rule.operator)) return 0;
  switch (rule.field) {
    case "assetType": return SCOPE_RANK.assetType;
    case "os": return SCOPE_RANK.os;
    case "managedBy": return SCOPE_RANK.managedBy;
    case "domain": return SCOPE_RANK.domain;
    case "tag": return SCOPE_RANK.tag;
    case "subnet": return SCOPE_RANK.subnet;
    case "boundUser": return SCOPE_RANK.boundUser;
    case "hostname": return SCOPE_RANK.hostname;
    // status / postureState / osVersion / agentVersion / assetId — not on the
    // ladder: they qualify an endpoint's state, they don't say WHICH endpoints
    // an automation is about.
    default: return 0;
  }
}

function conditionTreeRank(group: ScopeConditionGroup): number {
  // Only AND/OR subtrees positively target; none/notAll invert to "must NOT".
  if (group.op !== "and" && group.op !== "or") return 0;
  let rank = 0;
  for (const child of group.children) {
    rank = Math.max(
      rank,
      "op" in child ? conditionTreeRank(child as ScopeConditionGroup) : conditionRuleRank(child as ScopeConditionRule),
    );
  }
  return rank;
}

/**
 * Specificity rank of a scope = the most-specific dimension it positively
 * constrains, across BOTH the flat dimensions and the condition tree. 0 =
 * all-assets / unconstrained.
 */
export function scopeRank(scope: RuleScope): number {
  let rank = 0;
  if (scope.assetTypes?.length) rank = Math.max(rank, SCOPE_RANK.assetType);
  if (scope.tags?.length) rank = Math.max(rank, SCOPE_RANK.tag);
  if (scope.subnetCidrs?.length) rank = Math.max(rank, SCOPE_RANK.subnet);
  if (scope.condition) rank = Math.max(rank, conditionTreeRank(scope.condition));
  return rank;
}

/**
 * Minimal asset shape needed to evaluate scope membership. Extends the
 * condition-evaluator's field vocabulary (notificationTypes.ScopeConditionAsset)
 * so the flat-scope matcher and the condition tree can never drift apart —
 * this layer just requires the dimensions the flat matcher always reads.
 */
export interface ScopeAsset extends ScopeConditionAsset {
  assetType: string | null;
  tags: string[];
}

/**
 * Does this scope narrow anything at all? `{allAssets:true}` says so outright;
 * a bare `{}` is the same answer arrived at differently — it is what the wizard
 * WROTE for every event automation before device filters reached that trigger
 * type (Polaris business rule 46), and what an API caller who omits `scope` gets. Both
 * mean "any device", so a caller that filters on scope must ask this FIRST:
 * `scopeMatchesAsset({}, …)` is false (it matches nothing), which is the right
 * answer for a builder-authored scope and exactly the wrong one for those rows.
 */
export function scopeIsUnconstrained(scope: RuleScope | null | undefined): boolean {
  if (!scope) return true;
  if (scope.allAssets) return true;
  const lists = [scope.assetTypes, scope.tags, scope.assetIds, scope.subnetCidrs];
  if (lists.some((l) => l && l.length > 0)) return false;
  // An empty tree ANDs to true for every asset, so it selects nothing either.
  return !(scope.condition && scope.condition.children.length > 0);
}

/**
 * Does `scope` select `asset`? AND across the provided dimensions, OR within
 * each list. `allAssets` skips the lists; a condition tree still applies. A scope with no dimensions and
 * allAssets unset matches NOTHING (the builder requires an explicit selection).
 * KEEP IN LOCKSTEP with the engine's scope loader — this is the in-memory twin.
 */
export function scopeMatchesAsset(scope: RuleScope, asset: ScopeAsset): boolean {
  // allAssets skips the flat lists but NOT a condition tree: the engine's scope
  // loader filters an allAssets scope by its condition too.
  if (scope.allAssets) return !scope.condition || evaluateScopeCondition(scope.condition, asset);
  let anyDimension = false;

  if (scope.assetTypes && scope.assetTypes.length > 0) {
    anyDimension = true;
    if (!scope.assetTypes.includes(asset.assetType ?? "")) return false;
  }
  if (scope.tags && scope.tags.length > 0) {
    anyDimension = true;
    const set = new Set(asset.tags.map((t) => t.toLowerCase()));
    if (!scope.tags.some((t) => set.has(t.toLowerCase()))) return false;
  }
  if (scope.assetIds && scope.assetIds.length > 0) {
    anyDimension = true;
    if (!scope.assetIds.includes(asset.id)) return false;
  }
  if (scope.subnetCidrs && scope.subnetCidrs.length > 0) {
    anyDimension = true;
    const ip = asset.ipAddress ?? "";
    if (!ip) return false;
    const inAny = scope.subnetCidrs.some((c) => {
      try { return ipInCidr(ip, scopeCidrOf(c)); } catch { return false; }
    });
    if (!inAny) return false;
  }
  // Nested condition tree (the wizard's builder). ANDs with any flat
  // dimensions above when both are present.
  if (scope.condition) {
    anyDimension = true;
    if (!evaluateScopeCondition(scope.condition, asset)) return false;
  }
  return anyDimension;
}

// ─── Trigger signature (carve-out "same trigger" key) ───────────────────────
// Two automations carve-out only when they watch the SAME thing. The signature
// is the metric/field + its dimension filter (strict: a sensor-class filter and
// no filter are different things and never shadow each other — erring toward an
// extra alert over a wrongly-silenced one). Returns null for triggers that
// don't participate in carve-out (host has no asset scope; composite watches
// many things; event/change are per-event, not per-asset thresholds).
function stableDimFilter(df: Record<string, unknown> | undefined | null): string {
  if (!df) return "";
  const keys = Object.keys(df).filter((k) => df[k] !== undefined && df[k] !== null && df[k] !== "").sort();
  return keys.map((k) => `${k}=${String(df[k])}`).join(",");
}

export function triggerSignature(trigger: Trigger): string | null {
  if (trigger.type === "asset_metric") return `am:${trigger.metric}:${stableDimFilter(trigger.dimensionFilter)}`;
  if (trigger.type === "asset_state") {
    // Every Charon state field is a single per-endpoint value with no reading
    // dimensions of its own, so the only dimensionFilter a state trigger can
    // hold is a DEVICE filter — one that narrows the endpoint SET rather than
    // the reading (Polaris's monitorStatus case, which here is every field).
    // Two automations watching "status == offline" with different device
    // filters are still watching the same one thing, and must be able to carve
    // each other out; so the filter is dropped from the key and the compared
    // VALUE takes its place, because "== offline" and "== revoked" (or "tagged
    // prod" and "tagged dev") genuinely are different things to watch.
    //
    // The device filter does NOT stop mattering; it moves to where coverage is
    // actually tested (isAssetShadowed ANDs deviceFilterMatch into its scope
    // test), so a filtered peer only shadows the endpoints it can fire on.
    return `as:${trigger.field}:${trigger.operator}${String(trigger.value).toLowerCase()}`;
  }
  return null;
}

// ─── Specificity carve-out (shared by the engine and the asset Alerts tab) ──
// A more-specific automation carves the assets it covers out of a
// less-specific one watching the SAME triggerSignature. The engine builds the
// index once per tick; findRulesMatchingAsset builds it over the enabled rule
// set so the asset-details "automations that can trigger" list drops the ones
// the engine would never evaluate for that asset.

/** The rule fields the carve-out reads. */
export interface ShadowRule {
  id: string;
  trigger: Trigger;
  scope: RuleScope;
}

interface ShadowMember<R extends ShadowRule> {
  rule: R;
  rank: number;
}

export interface ShadowIndex<R extends ShadowRule = ShadowRule> {
  /** signature → participating rules (with precomputed scopeRank). */
  bySig: Map<string, ShadowMember<R>[]>;
  /** signature → highest rank present (skip the per-asset check for max-rank rules). */
  maxRankBySig: Map<string, number>;
}

export function buildShadowIndex<R extends ShadowRule>(rules: R[]): ShadowIndex<R> {
  const bySig = new Map<string, ShadowMember<R>[]>();
  const maxRankBySig = new Map<string, number>();
  for (const rule of rules) {
    const sig = triggerSignature(rule.trigger);
    if (!sig) continue;
    const rank = scopeRank(rule.scope);
    const arr = bySig.get(sig);
    if (arr) arr.push({ rule, rank });
    else bySig.set(sig, [{ rule, rank }]);
    maxRankBySig.set(sig, Math.max(maxRankBySig.get(sig) ?? 0, rank));
  }
  return { bySig, maxRankBySig };
}

/**
 * Does a peer rule genuinely COVER this asset — i.e. could it produce a reading
 * for it at all? Scope alone is not the whole answer: a trigger's device
 * filter (hostname / IP / MAC) narrows the endpoint set
 * just as scope does, so a peer scoped to all assets but filtered to
 * `hostname matches "core-"` covers only the core switches.
 *
 * This used to be scope-only, which was safe while `triggerSignature` pinned
 * the dimensionFilter — two differently-filtered rules were in different
 * signature groups and never compared. Now that state rules group by value
 * instead (so automations with different device filters CAN carve each other
 * out), the filter has to be tested here or a filtered peer would
 * shadow every asset in its scope, including ones it can never fire on.
 *
 * For asset_metric this is a no-op: peers in a signature group have identical
 * filters by construction, so the predicate short-circuits in applyDeviceFilters'
 * "no patterns set" check.
 */
function peerCoversAsset(peer: ShadowRule, asset: ScopeAsset): boolean {
  if (!scopeMatchesAsset(peer.scope, asset)) return false;
  const df = (peer.trigger as { dimensionFilter?: Parameters<typeof deviceFilterMatch>[0] }).dimensionFilter;
  if (!df) return true;
  const rec = df as Record<string, string | undefined>;
  if (!DEVICE_FILTER_DIMENSIONS.some((d) => rec[d])) return true;
  return deviceFilterMatch(df, asset);
}

/** Does a higher-rank same-signature rule also cover this asset? */
export function isAssetShadowed(index: ShadowIndex<ShadowRule>, rule: ShadowRule, sig: string, rank: number, asset: ScopeAsset): boolean {
  const group = index.bySig.get(sig);
  if (!group) return false;
  for (const other of group) {
    if (other.rule.id === rule.id) continue;
    if (other.rank > rank && peerCoversAsset(other.rule, asset)) return true;
  }
  return false;
}

// Which dimensionFilter inputs are relevant per asset_metric metric, so the
// builder only shows the applicable ones.
/** Case-insensitive substring test used by every `*Pattern` dimension filter.
 *  An unset needle matches everything (the filter is optional). */
export function dimensionSubstringMatch(haystack: string | null | undefined, needle?: string | null): boolean {
  if (!needle) return true;
  return (haystack ?? "").toLowerCase().includes(needle.toLowerCase());
}

// ── Device-identifier dimensions ─────────────────────────────────────────────
// Applicable to EVERY asset_metric and asset_state trigger. They filter the
// ENDPOINT SET before any reading is taken (the engine's applyDeviceFilters);
// the wizard authors them as filter rows in the condition tree. See the
// dimensionFilterSchema note in triggers.ts.
export const DEVICE_FILTER_DIMENSIONS = [
  "hostnamePattern", "ipPattern", "macPattern",
] as const;

/**
 * IP dimension matcher. Substring over dotted quads lies ("10.1.1.5" is inside
 * "110.1.1.55"), so the pattern is: a CIDR ("/" present) → containment; a
 * trailing-dot prefix ("10.4.1.") → startsWith; otherwise exact address OR an
 * octet-boundary prefix ("10.4" matches 10.4.x.x, never 10.40.x.x). MIRRORED
 * client-side by the wizard's match cue — keep the two in lockstep.
 */
export function ipDimensionMatch(ip: string | null | undefined, pattern?: string | null): boolean {
  if (!pattern) return true;
  const value = (ip ?? "").trim();
  if (!value) return false;
  const p = pattern.trim();
  if (!p) return true;
  if (p.includes("/")) {
    try { return ipInCidr(value, p); } catch { return false; }
  }
  if (p.endsWith(".")) return value.startsWith(p);
  return value === p || value.startsWith(p + ".");
}

/**
 * MAC dimension matcher: separator-insensitive substring — "aa-bb-cc",
 * "aabb.cc" and "AA:BB:CC" all select the same devices, because operators
 * paste MACs in whatever shape their last tool printed. MIRRORED client-side
 * by the wizard's match cue — keep the two in lockstep.
 */
export function macDimensionMatch(mac: string | null | undefined, pattern?: string | null): boolean {
  if (!pattern) return true;
  const strip = (v: string) => v.toLowerCase().replace(/[^0-9a-f]/g, "");
  const needle = strip(pattern);
  if (!needle) return true;
  return strip(mac ?? "").includes(needle);
}

/** The asset fields the device-identifier dimensions read. */
export interface DeviceFilterAsset {
  hostname?: string | null;
  ipAddress?: string | null;
  macAddress?: string | null;
}

/**
 * Does a trigger's dimensionFilter select this DEVICE? One predicate shared by
 * the engine's asset-set narrowing (applyDeviceFilters) and the chart-shading
 * lookup (getMetricSeverityTiers) — a second copy is how a chart comes to
 * shade with thresholds that can't fire on that asset. No filter = everything.
 */
export function deviceFilterMatch(
  df: { hostnamePattern?: string; ipPattern?: string; macPattern?: string } | null | undefined,
  asset: DeviceFilterAsset,
): boolean {
  if (!df) return true;
  if (!dimensionSubstringMatch(asset.hostname, df.hostnamePattern)) return false;
  if (!ipDimensionMatch(asset.ipAddress, df.ipPattern)) return false;
  return macDimensionMatch(asset.macAddress, df.macPattern);
}

/**
 * Does this trigger ALERT ON THE ENDPOINT BEING DOWN? polaris's down-detection
 * test (`monitorStatus == down`), mapped to what Charon reads as "the agent is
 * gone": `status == offline` / `status != online`, or "not seen for N minutes"
 * (minutesSinceSeen above a threshold).
 *
 * The one reader is the maintenance sweep (rule 22(k), polaris rule 16(a)): a
 * window RETIRES a live down alert — being down is the planned part of the work
 * — and freezes every other alert. Pure.
 */
export function isDownDetectionTrigger(trigger: Trigger): boolean {
  if (trigger.type === "asset_state" && trigger.field === "status") {
    const v = String(trigger.value).toLowerCase();
    return (trigger.operator === "==" && v === "offline") || (trigger.operator === "!=" && v === "online");
  }
  if (trigger.type === "asset_metric" && trigger.metric === "minutesSinceSeen") {
    return trigger.operator === ">" || trigger.operator === ">=";
  }
  return false;
}
