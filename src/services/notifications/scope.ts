/**
 * src/services/notifications/scope.ts — scope → endpoints (ported from Polaris's
 * notifications/scope.ts, business rule 22): loading the endpoints a rule covers and the
 * trigger gate. Charon's "asset" is an Endpoint; Polaris's maintenance / dependency
 * suppression, probe-answering handoffs and per-component pin tests have no Charon
 * counterpart and are not ported.
 */

import { prisma } from "../../db.js";
import { Prisma } from "../../generated/prisma/client.js";
import { type RuleScope, scopeMatchesAsset } from "../notificationTypes.js";
import { ENDPOINT_SCOPE_SELECT, endpointScopeAsset } from "../notificationRuleService.js";
import { type ScopeAssetRow } from "./ruleModel.js";

// ─── Scope → endpoints ──────────────────────────────────────────────────────

/** The scope row: what endpointScopeAsset needs (the scope + device-filter
 *  fields) plus the inputs of the current-state readings (readings.ts). */
const SCOPE_SELECT = {
  ...ENDPOINT_SCOPE_SELECT,
  lastSeenAt: true,
  postureAt: true,
  hostEnforcementMode: true,
  hostEnforcementReport: true,
} satisfies Prisma.EndpointSelect;

type ScopeSelectRow = Prisma.EndpointGetPayload<{ select: typeof SCOPE_SELECT }>;

/** hostEnforcementReport.status, or null before the agent's first report. */
function reportStatus(report: unknown): string | null {
  if (!report || typeof report !== "object" || Array.isArray(report)) return null;
  const s = (report as Record<string, unknown>).status;
  return typeof s === "string" && s ? s : null;
}

/** A scope row as the engine reads it. Pure. */
export function scopeRowFromEndpoint(row: ScopeSelectRow): ScopeAssetRow {
  return {
    ...endpointScopeAsset(row),
    hostname: row.hostname,
    status: String(row.status),
    ipAddress: row.currentIp,
    macAddress: row.currentMac,
    osVersion: row.osVersion,
    postureState: String(row.postureState),
    boundUserKey: row.boundUserKey,
    lastSeenAt: row.lastSeenAt,
    postureAt: row.postureAt,
    hostEnforcementMode: String(row.hostEnforcementMode),
    hostEnforcementStatus: reportStatus(row.hostEnforcementReport),
  };
}

/**
 * The gate a device must pass before ANY automation may raise an alert about
 * it — the threshold path filters on it in loadScopeAssets, the event/change
 * tail on the endpoint its Event names. In Charon the one gate is revocation:
 * a revoked endpoint's bearer is dead and nothing it reports is evidence of
 * anything (business rule 22). Polaris's monitored / maintenance /
 * dependency gates have no Charon counterpart.
 */
export function assetCanTrigger(a: { status: string }): boolean {
  return !isSuppressedForNotifications(a);
}

/** The SQL half of a scope: the columns Prisma can narrow on (ids, ZTNA tag
 *  names). Kind / subnet / condition are tested in memory by
 *  scopeMatchesAsset — the authority, so the two halves cannot disagree.
 *  Null = the scope matches nothing. `monitoredOnly` drops revoked endpoints. */
function scopeWhere(scope: RuleScope, monitoredOnly: boolean): Prisma.EndpointWhereInput | null {
  const and: Prisma.EndpointWhereInput[] = [];
  if (monitoredOnly) and.push({ status: { not: "revoked" } });
  if (scope.allAssets) return { AND: and };
  let anyDimension = false;
  if (scope.assetIds?.length) { anyDimension = true; and.push({ id: { in: scope.assetIds } }); }
  if (scope.tags?.length) {
    anyDimension = true;
    and.push({ tags: { some: { tag: { name: { in: scope.tags, mode: "insensitive" } } } } });
  }
  if (scope.assetTypes?.length || scope.subnetCidrs?.length || scope.condition) anyDimension = true;
  if (!anyDimension) return null;
  return { AND: and };
}

/**
 * Per-TICK memo of resolved scopes, keyed on the scope itself + the gate.
 * Cleared at the top of every engine pass alongside the asset-detail cache —
 * and ONLY populated while a pass owns it, so the operator-triggered preview
 * paths that also call loadScopeAssets keep reading live. At 2000 endpoints a
 * tick of ~30 allAssets rules is one fleet read, not thirty.
 */
const _scopeAssetCache = new Map<string, ScopeAssetRow[]>();

let _scopeCacheActive = false;

export function clearScopeAssetCache(active: boolean): void {
  _scopeAssetCache.clear();
  _scopeCacheActive = active;
}

/**
 * `monitoredOnly` is what every EVALUATION path passes (revoked endpoints
 * never trigger); the raw form serves the device-list preview and the
 * dimension-value picker.
 */
export async function loadScopeAssets(scope: RuleScope, opts?: { monitoredOnly?: boolean }): Promise<ScopeAssetRow[]> {
  const monitoredOnly = opts?.monitoredOnly === true;
  const cacheKey = _scopeCacheActive ? JSON.stringify([scope ?? {}, monitoredOnly]) : null;
  if (cacheKey !== null) {
    const hit = _scopeAssetCache.get(cacheKey);
    if (hit) return hit;
  }
  const where = scopeWhere(scope ?? {}, monitoredOnly);
  if (!where) return [];
  const raw = await prisma.endpoint.findMany({ where, select: SCOPE_SELECT, orderBy: { id: "asc" } });
  const rows = raw.map(scopeRowFromEndpoint).filter((a) => scopeMatchesAsset(scope ?? {}, a));
  if (cacheKey !== null) _scopeAssetCache.set(cacheKey, rows);
  return rows;
}

/** The endpoint ids a rule scope resolves to (the dimension-value picker,
 *  mass operations). Shares loadScopeAssets so it cannot disagree with the
 *  engine. */
export async function loadScopeAssetIds(scope: RuleScope, opts?: { monitoredOnly?: boolean }): Promise<string[]> {
  return (await loadScopeAssets(scope, opts)).map((a) => a.id);
}

/** Polaris routes alerts by region tags; Charon has no regions, so a scope
 *  carries none. Kept so the all-quiet summary and recipient routing port
 *  verbatim. */
export async function loadScopeRegionSnapshots(_scope: RuleScope): Promise<string[][]> {
  return [];
}

/**
 * Endpoints that must not trigger notifications: revoked ones (business rule
 * 22). Their live alerts are retired by clearSuppressedAlerts
 * (notificationService), which runs ahead of every engine tick.
 */
export function isSuppressedForNotifications(a: { status: string }): boolean {
  return String(a.status) === "revoked";
}

/** The region snapshot fire() writes to Notification.regionTags. Charon has
 *  no region tags, so it is always empty (the column is kept for shape parity). */
export function regionSnapshot(_tags: string[]): string[] {
  return [];
}
