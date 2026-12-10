/**
 * tests/unit/notificationScopeCache.test.ts
 *
 * Ported from Polaris (Charon business rule 22). The engine resolves each
 * distinct rule scope ONCE per tick instead of once per rule, and the
 * enforcement-sync aggregate behind enforcementDriftCount / enforcementErrorCount /
 * enforcementSyncStatus once per tick instead of once per rule — at 2000
 * endpoints and ~30 rules that is the difference between one fleet read and
 * thirty.
 *
 * The half that actually needs pinning is the SCOPING: the memos belong to one
 * pass. previewRule and the dimension-value picker call the same loaders, and
 * if a cache stayed armed between ticks an operator's preview would answer from
 * a stale snapshot. So: dedupe within a tick, distinct scopes still read
 * separately, nothing is reused across a tick boundary or by a preview.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));

import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { clearScopeAssetCache, loadScopeAssets } from "../../src/services/notifications/scope.js";
import { clearTickSampleCache, resolveAssetMetricReadings, resolveAssetStateReadings } from "../../src/services/notifications/readings.js";
import type { ScopeAssetRow } from "../../src/services/notifications/ruleModel.js";

function endpointRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id, hostname: `ws-${id}`, osPlatform: "linux", osVersion: null, agentVersion: null, status: "online",
    currentIp: "192.0.2.1", currentMac: null, boundUserKey: null, boundUserName: null,
    deviceFacts: { kind: "workstation" }, postureState: "compliant", tags: [],
    lastSeenAt: null, postureAt: null, hostEnforcementMode: "monitor", hostEnforcementReport: {},
    ...over,
  };
}

const ALL = { allAssets: true };
const TAGGED = { tags: ["staff"] };

beforeEach(() => {
  resetDbStub();
  clearScopeAssetCache(false);
  clearTickSampleCache(false);
  stubbed(prisma.endpoint.findMany).mockResolvedValue([endpointRow("1"), endpointRow("2", { tags: [{ tag: { name: "staff" } }] })]);
});

describe("per-tick scope memo", () => {
  it("dedupes identical scopes within an armed pass, keeps distinct scopes apart", async () => {
    clearScopeAssetCache(true);
    const a = await loadScopeAssets(ALL, { monitoredOnly: true });
    const b = await loadScopeAssets(ALL, { monitoredOnly: true });
    expect(b).toBe(a);
    expect(prisma.endpoint.findMany).toHaveBeenCalledTimes(1);
    await loadScopeAssets(TAGGED, { monitoredOnly: true });
    // The unfiltered (preview) form is a different question, read separately.
    await loadScopeAssets(ALL);
    expect(prisma.endpoint.findMany).toHaveBeenCalledTimes(3);
  });

  it("reads live when the pass is not armed (previews, the picker)", async () => {
    await loadScopeAssets(ALL, { monitoredOnly: true });
    await loadScopeAssets(ALL, { monitoredOnly: true });
    expect(prisma.endpoint.findMany).toHaveBeenCalledTimes(2);
  });

  it("forgets everything at the tick boundary", async () => {
    clearScopeAssetCache(true);
    await loadScopeAssets(ALL, { monitoredOnly: true });
    clearScopeAssetCache(false);
    clearScopeAssetCache(true);
    await loadScopeAssets(ALL, { monitoredOnly: true });
    expect(prisma.endpoint.findMany).toHaveBeenCalledTimes(2);
  });

  it("evaluation drops revoked endpoints in SQL; the tag list narrows in SQL and memory agree", async () => {
    await loadScopeAssets(ALL, { monitoredOnly: true });
    const where = stubbed(prisma.endpoint.findMany).mock.calls[0]![0].where;
    expect(where).toEqual({ AND: [{ status: { not: "revoked" } }] });
    const rows = await loadScopeAssets(TAGGED, { monitoredOnly: true });
    // The stub returns both rows; the in-memory authority keeps only the tagged one.
    expect(rows.map((r) => r.id)).toEqual(["2"]);
  });

  it("a scope that names nothing loads nothing", async () => {
    expect(await loadScopeAssets({}, { monitoredOnly: true })).toEqual([]);
    expect(prisma.endpoint.findMany).not.toHaveBeenCalled();
  });
});

describe("per-tick enforcement-sync aggregate", () => {
  const assets = [
    { id: "1", hostname: "ws-1", tags: [], assetType: null, status: "online", ipAddress: null },
    { id: "2", hostname: "ws-2", tags: [], assetType: null, status: "online", ipAddress: null },
  ] as unknown as ScopeAssetRow[];
  const drift = { type: "asset_metric", metric: "enforcementDriftCount", aggregation: "latest", windowSec: 0, operator: ">", threshold: 0, forDurationSec: 0 } as never;
  const errors = { type: "asset_metric", metric: "enforcementErrorCount", aggregation: "latest", windowSec: 0, operator: ">", threshold: 0, forDurationSec: 0 } as never;
  const worst = { type: "asset_state", field: "enforcementSyncStatus", operator: "==", value: "error", forDurationSec: 0 } as never;

  beforeEach(() => {
    stubbed(prisma.enforcementState.groupBy).mockResolvedValue([
      { endpointId: "1", status: "drift", _count: { _all: 2 } },
      { endpointId: "1", status: "in_sync", _count: { _all: 5 } },
      { endpointId: "2", status: "error", _count: { _all: 1 } },
    ]);
  });

  it("answers every enforcement reading from one groupBy per armed pass", async () => {
    clearTickSampleCache(true);
    const d = await resolveAssetMetricReadings(drift, assets);
    const e = await resolveAssetMetricReadings(errors, assets);
    const w = await resolveAssetStateReadings(worst, assets);
    expect(prisma.enforcementState.groupBy).toHaveBeenCalledTimes(1);
    expect(d.map((r) => [r.assetId, r.value])).toEqual([["1", 2], ["2", 0]]);
    expect(e.map((r) => [r.assetId, r.value])).toEqual([["1", 0], ["2", 1]]);
    expect(w.map((r) => [r.assetId, r.value])).toEqual([["1", "drift"], ["2", "error"]]);
  });

  it("reads live, narrowed to the asked endpoints, outside a pass", async () => {
    await resolveAssetMetricReadings(drift, assets);
    await resolveAssetMetricReadings(drift, assets);
    expect(prisma.enforcementState.groupBy).toHaveBeenCalledTimes(2);
    expect(stubbed(prisma.enforcementState.groupBy).mock.calls[0]![0].where).toEqual({ endpointId: { in: ["1", "2"] } });
  });

  it("stamps every reading with the resolve time — one tick is one observation", async () => {
    const before = Date.now();
    const [r] = await resolveAssetMetricReadings(drift, assets);
    expect(r!.readingAt!.getTime()).toBeGreaterThanOrEqual(before);
  });
});
