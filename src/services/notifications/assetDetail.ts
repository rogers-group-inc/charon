/**
 * src/services/notifications/assetDetail.ts — the per-tick asset-detail cache (ported from
 * Polaris, business rule 22): the endpoint row an alert names, loaded once per tick.
 * clearAssetDetailCache renews it. Polaris's dependency-blame cache is not ported —
 * Charon has no dependency tree.
 */

import { prisma } from "../../db.js";
import { type AssetTemplateDetail } from "../../utils/notificationTemplate.js";
import { ENDPOINT_SCOPE_SELECT, endpointScopeAsset, type EndpointScopeRow, type ScopeAsset } from "../notificationRuleService.js";
import { type DeviceFilterAsset } from "../notificationTypes.js";

// Per-tick asset-detail cache: fed by the per-fire lookups (composition /
// escalation / {asset.*} tokens) and the event-tail's reads, so a batch
// touching the same endpoint fetches once. Cleared each evaluate tick.
// The scope select already carries every template field ({asset.ip},
// {asset.os}, {asset.user}, {asset.managedBy}, …) and every column
// scopeMatchesAsset reads, so one select serves both.
export const ASSET_DETAIL_SELECT = ENDPOINT_SCOPE_SELECT;

/** Also a `ScopeAsset` + `DeviceFilterAsset`: the event tail evaluates device
 *  filters against it. */
export type AssetDetailRow = AssetTemplateDetail & ScopeAsset & DeviceFilterAsset & {
  id: string; hostname: string | null; status: string; tags: string[]; assetType: string | null;
};

/** An endpoint row (ASSET_DETAIL_SELECT) as the alert detail. Pure. */
export function assetDetailFromRow(row: EndpointScopeRow): AssetDetailRow {
  const a = endpointScopeAsset(row);
  return { ...a, id: row.id, hostname: row.hostname, status: String(row.status), tags: a.tags, assetType: a.assetType };
}

export const _assetDetailCache = new Map<string, AssetDetailRow | null>();

export function clearAssetDetailCache(): void {
  _assetDetailCache.clear();
}

export async function assetDetail(assetId: string): Promise<AssetDetailRow | null> {
  if (_assetDetailCache.has(assetId)) return _assetDetailCache.get(assetId)!;
  const a = await prisma.endpoint.findUnique({ where: { id: assetId }, select: ASSET_DETAIL_SELECT });
  const row = a ? assetDetailFromRow(a) : null;
  _assetDetailCache.set(assetId, row);
  return row;
}
