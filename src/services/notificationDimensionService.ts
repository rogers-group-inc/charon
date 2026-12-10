/**
 * src/services/notificationDimensionService.ts
 *
 * "What do THESE endpoints actually report?" for the automation builder's
 * dimensionFilter inputs (ported from Polaris, reduced to Charon's dimensions).
 *
 * Charon's only trigger dimensions are the device identifiers — hostname, IP
 * and MAC (DEVICE_FILTER_DIMENSIONS) — so the picker reads back the values the
 * DRAFT'S OWN endpoint scope currently holds: the offered options are always
 * both spelled right and present on the selected endpoints, and an empty result
 * is itself the answer ("these endpoints report no MAC address"). Polaris's
 * component dimensions (sensors, interfaces, mounts, SD-WAN, tunnels, probes,
 * widgets, path checks) and their catalogs have no Charon counterpart.
 *
 * Scope resolution is in memory over the non-revoked fleet with the same
 * scopeMatchesAsset the rule service uses, so the picker can't offer a value
 * from an endpoint the automation wouldn't evaluate (a revoked endpoint never
 * triggers). These are current-state columns, so there is no lookback window
 * and no sample cap: one narrow findMany (2000 rows at the top end), aggregate
 * output capped at MAX_VALUES.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { triggerDimensionApplicable, scopeIsUnconstrained, scopeMatchesAsset, type RuleScope } from "./notificationTypes.js";
import { ENDPOINT_SCOPE_SELECT, endpointScopeAsset } from "./notificationRuleService.js";

/** Cap on distinct values returned — the control is a picker, not an inventory. */
const MAX_VALUES = 300;

/** One reported value + how many of the scoped endpoints report it. */
export interface DimensionValueOption {
  value: string;
  assetCount: number;
  /** Operator-facing name when the stored value isn't one. Absent on every
   *  device-identifier dimension, where the value IS the name. */
  label?: string;
}

export interface DimensionValuesResult {
  metric: string;
  dimension: string;
  /** True when the server validates this dimension as a closed enum, so the UI
   *  must offer a select rather than a free-text box with suggestions. */
  strict: boolean;
  /** What this dimension names, for the empty-state sentence. */
  noun: string;
  /** Tail describing sibling narrowing — always "" (no Charon dimension narrows
   *  another); kept so the response shape matches the builder's reader. */
  narrowLabel: string;
  values: DimensionValueOption[];
  /** Endpoints the draft's scope resolves to. */
  scopedAssets: number;
  /** Endpoints the values were read from — every scoped one (no sample cap). */
  sampledAssets: number;
  /** Of those, how many hold ANY value for this dimension. */
  assetsWithData: number;
  /** Lookback the values came from — 0: they are current-state columns. */
  windowHours: number;
}

type ValuePair = { value: string | null; assetId: string };

/** The device-identifier dimensions, each a column of the Endpoint row. Every
 *  one is a pattern field (substring / CIDR-or-prefix / separator-insensitive),
 *  so the picker only suggests — `strict` is false throughout. */
const DIMENSION_SOURCES: Record<string, { noun: string; strict: boolean; read: (a: ReturnType<typeof endpointScopeAsset>) => string | null | undefined }> = {
  hostnamePattern: { noun: "endpoint hostnames", strict: false, read: (a) => a.hostname },
  ipPattern: { noun: "endpoint IP addresses", strict: false, read: (a) => a.ipAddress },
  macPattern: { noun: "endpoint MAC addresses", strict: false, read: (a) => a.macAddress },
};

export function dimensionPickerMeta(): Record<string, { strict: boolean; noun: string }> {
  const out: Record<string, { strict: boolean; noun: string }> = {};
  for (const [dim, src] of Object.entries(DIMENSION_SOURCES)) {
    out[dim] = { strict: src.strict, noun: src.noun };
  }
  return out;
}

/** Fold (value, assetId) pairs into per-value endpoint counts, most-reported
 *  first then alphabetical. `labelOf` names values that aren't
 *  self-describing; sorting still keys on the stored value so the order is
 *  stable whether or not labels resolve. Pure — unit-tested. */
export function foldValuePairs(
  pairs: ValuePair[],
  labelOf?: (value: string) => string | undefined,
): { values: DimensionValueOption[]; assetsWithData: number } {
  const byValue = new Map<string, Set<string>>();
  const assets = new Set<string>();
  for (const p of pairs) {
    if (p.value == null || p.value === "") continue;
    assets.add(p.assetId);
    let set = byValue.get(p.value);
    if (!set) { set = new Set(); byValue.set(p.value, set); }
    set.add(p.assetId);
  }
  const values = Array.from(byValue, ([value, set]) => {
    const label = labelOf?.(value);
    return label ? { value, assetCount: set.size, label } : { value, assetCount: set.size };
  })
    .sort((a, b) => b.assetCount - a.assetCount || a.value.localeCompare(b.value))
    .slice(0, MAX_VALUES);
  return { values, assetsWithData: assets.size };
}

/**
 * Values the draft's scoped endpoints hold for one dimension. Throws 400 when
 * the dimension isn't one this metric / state field takes (so a stale client
 * can't quietly get an empty list that reads as "none reported").
 */
export async function listDimensionValues(
  metric: string,
  dimension: string,
  scope: RuleScope,
): Promise<DimensionValuesResult> {
  // `metric` may also name an asset_state FIELD — the two namespaces are
  // disjoint by construction. triggerDimensionApplicable owns the rule.
  if (!triggerDimensionApplicable(metric, dimension)) {
    throw new AppError(400, `"${dimension}" is not a dimension of metric "${metric}"`);
  }
  const source = DIMENSION_SOURCES[dimension];
  if (!source) throw new AppError(400, `No value source for dimension "${dimension}"`);

  const rows = await prisma.endpoint.findMany({
    where: { status: { not: "revoked" } },
    select: ENDPOINT_SCOPE_SELECT,
  });
  // A bare `{}` scope means "any endpoint" here (what the wizard sends before a
  // filter is picked) — but scopeMatchesAsset reads it as "nothing", so it is
  // asked first. `allAssets` + a condition tree still goes through the tree.
  const everyEndpoint = scopeIsUnconstrained(scope) && !(scope.condition?.children?.length);
  const scoped = rows.map(endpointScopeAsset).filter((a) => everyEndpoint || scopeMatchesAsset(scope, a));
  const folded = foldValuePairs(scoped.map((a) => ({ value: source.read(a) ?? null, assetId: a.id })));
  return {
    metric,
    dimension,
    strict: source.strict,
    noun: source.noun,
    narrowLabel: "",
    scopedAssets: scoped.length,
    sampledAssets: scoped.length,
    ...folded,
    windowHours: 0,
  };
}
