/**
 * tests/unit/rulesMatchingAssetCarveOut.test.ts — `findRulesMatchingAsset`, the
 * "automations that can trigger for this endpoint" list, applies the engine's
 * specificity carve-out. A general automation that a more-specific
 * same-signature peer has taken the endpoint from never evaluates for it, so
 * listing it beside the peer claimed two automations could fire where only one
 * can. Ported from Polaris (its Path Monitor scope cases are gone with path
 * checks). Prisma is mocked — the filter is under test.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const findMany = vi.fn();
const findUnique = vi.fn();

vi.mock("../../src/db.js", () => ({
  prisma: {
    endpoint: { findUnique: (...a: unknown[]) => findUnique(...a) },
    notificationRule: { findMany: (...a: unknown[]) => findMany(...a) },
  },
}));

const { findRulesMatchingAsset } = await import("../../src/services/notificationRuleService.js");

// Endpoint rows in the ENDPOINT_SCOPE_SELECT shape.
const SERVER = {
  id: "a1", hostname: "srv-01", osPlatform: "windows", osVersion: "2022", agentVersion: "1.0.0", status: "online",
  currentIp: "10.0.0.5", currentMac: null, boundUserKey: null, boundUserName: null,
  deviceFacts: { kind: "server" }, postureState: "compliant", tags: [],
};
const WORKSTATION = { ...SERVER, id: "a2", hostname: "ws-1", deviceFacts: { kind: "workstation" } };

const cpu = (aggregation: string) => ({ type: "asset_metric", metric: "enforcementDriftCount", operator: ">", threshold: 5, aggregation, windowSec: 900, forDurationSec: 0 });
const down = { type: "asset_state", field: "status", operator: "==", value: "offline", forDurationSec: 0 };
const servers = { condition: { op: "and", children: [{ field: "assetType", operator: "equals", value: "server" }] } };

function rule(id: string, trigger: unknown, scope: unknown) {
  return { id, name: id, enabled: true, severity: "warning", trigger, scope, severityBands: null, actions: [], reset: { mode: "auto" }, escalation: null, bandNotify: null, clearBehavior: "auto", targets: [] };
}

beforeEach(() => {
  findUnique.mockReset();
  findMany.mockReset();
});

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

describe("findRulesMatchingAsset — specificity carve-out", () => {
  it("drops the all-endpoints automation a server-scoped peer on the same metric supersedes", async () => {
    findUnique.mockResolvedValue(SERVER);
    findMany.mockResolvedValue([rule("general", cpu("avg"), { allAssets: true }), rule("server", cpu("latest"), servers)]);
    expect(ids(await findRulesMatchingAsset("a1", { carveOut: true }))).toEqual(["server"]);
  });

  it("keeps the general automation on an endpoint the specific one does not cover", async () => {
    findUnique.mockResolvedValue(WORKSTATION);
    findMany.mockResolvedValue([rule("general", cpu("avg"), { allAssets: true }), rule("server", cpu("latest"), servers)]);
    expect(ids(await findRulesMatchingAsset("a2", { carveOut: true }))).toEqual(["general"]);
  });

  it("keeps both when they watch different signatures", async () => {
    findUnique.mockResolvedValue(SERVER);
    findMany.mockResolvedValue([rule("down", down, { allAssets: true }), rule("server", cpu("latest"), servers)]);
    expect(ids(await findRulesMatchingAsset("a1", { carveOut: true }))).toEqual(["down", "server"]);
  });

  it("keeps both on a same-rank tie (both fire)", async () => {
    findUnique.mockResolvedValue(SERVER);
    findMany.mockResolvedValue([rule("a", cpu("avg"), { allAssets: true }), rule("b", cpu("latest"), { allAssets: true })]);
    expect(ids(await findRulesMatchingAsset("a1", { carveOut: true }))).toEqual(["a", "b"]);
  });

  it("supersedes a state automation the same way (Endpoint offline → Server offline)", async () => {
    findUnique.mockResolvedValue(SERVER);
    findMany.mockResolvedValue([rule("endpoint-offline", down, { allAssets: true }), rule("server-offline", down, servers)]);
    expect(ids(await findRulesMatchingAsset("a1", { carveOut: true }))).toEqual(["server-offline"]);
  });

  it("returns superseded rules too without the option (getMetricSeverityTiers wants them)", async () => {
    findUnique.mockResolvedValue(SERVER);
    findMany.mockResolvedValue([rule("general", cpu("avg"), { allAssets: true }), rule("server", cpu("latest"), servers)]);
    expect(ids(await findRulesMatchingAsset("a1"))).toEqual(["general", "server"]);
  });
});
