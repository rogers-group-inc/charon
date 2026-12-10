/**
 * tests/unit/notificationDimensionService.test.ts — the builder's
 * dimension-value picker (src/services/notificationDimensionService.ts).
 *
 * Ported from Polaris and rewritten for Charon, whose only trigger dimensions
 * are the endpoint identifiers (hostname / IP / MAC): no sample windows, no
 * sample cap, no sibling narrowing, no component catalogs. What is pinned:
 *   - the refusal of a dimension the metric does not take, before any read;
 *   - the scope resolves over the NON-REVOKED fleet, in memory;
 *   - an unconstrained scope is every endpoint, a condition tree is honoured;
 *   - values fold to per-value endpoint counts, most-reported first;
 *   - dimensionPickerMeta / foldValuePairs on their own.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

import { listDimensionValues, dimensionPickerMeta, foldValuePairs } from "../../src/services/notificationDimensionService.js";

function endpoint(id: string, over: Record<string, unknown> = {}) {
  return {
    id, hostname: `ws-${id}`, osPlatform: "windows", osVersion: "11", agentVersion: "1.0.0", status: "online",
    currentIp: `10.0.0.${id.length}`, currentMac: null, boundUserKey: null, boundUserName: null,
    deviceFacts: { kind: "workstation" }, postureState: "compliant", tags: [] as { tag: { name: string } }[],
    ...over,
  };
}

beforeEach(() => {
  resetDbStub();
});

describe("listDimensionValues — refusals", () => {
  it("refuses a dimension the metric does not take, before reading anything", async () => {
    await expect(listDimensionValues("tagCount", "ifNamePattern", { allAssets: true })).rejects.toMatchObject({ httpStatus: 400 });
    expect(prisma.endpoint.findMany).not.toHaveBeenCalled();
  });
});

describe("listDimensionValues — scope and folding", () => {
  it("reads the non-revoked fleet and returns every endpoint's hostname for an unconstrained scope", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([endpoint("a"), endpoint("b")]);
    const out = await listDimensionValues("enforcementDriftCount", "hostnamePattern", { allAssets: true });
    expect(stubbed(prisma.endpoint.findMany).mock.calls[0][0].where).toEqual({ status: { not: "revoked" } });
    expect(out).toMatchObject({
      metric: "enforcementDriftCount", dimension: "hostnamePattern", strict: false, narrowLabel: "",
      scopedAssets: 2, sampledAssets: 2, assetsWithData: 2, windowHours: 0,
    });
    expect(out.values.map((v) => v.value)).toEqual(["ws-a", "ws-b"]);
  });

  it("honours the scope's filters, so only the selected endpoints' values are offered", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([
      endpoint("a"),
      endpoint("srv", { hostname: "srv-01", deviceFacts: { kind: "server" } }),
    ]);
    const out = await listDimensionValues("enforcementDriftCount", "hostnamePattern", { assetTypes: ["server"] });
    expect(out.scopedAssets).toBe(1);
    expect(out.values).toEqual([{ value: "srv-01", assetCount: 1 }]);
  });

  it("an allAssets scope with a condition tree goes through the tree", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([endpoint("a"), endpoint("b", { hostname: "lab-01" })]);
    const scope = { allAssets: true, condition: { op: "and" as const, children: [{ field: "hostname", operator: "startsWith", value: "lab-" }] } };
    const out = await listDimensionValues("enforcementDriftCount", "hostnamePattern", scope as never);
    expect(out.values.map((v) => v.value)).toEqual(["lab-01"]);
  });

  it("counts endpoints per value and reports how many hold none", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([
      endpoint("a", { currentMac: "aa:bb:cc:00:00:01" }),
      endpoint("b", { currentMac: null }),
      endpoint("c", { currentMac: "aa:bb:cc:00:00:01" }),
    ]);
    const out = await listDimensionValues("enforcementDriftCount", "macPattern", { allAssets: true });
    expect(out.scopedAssets).toBe(3);
    expect(out.assetsWithData).toBe(2);
    expect(out.values).toEqual([{ value: "aa:bb:cc:00:00:01", assetCount: 2 }]);
  });

  it("an empty fleet is an empty answer, not an error", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([]);
    const out = await listDimensionValues("enforcementDriftCount", "ipPattern", { allAssets: true });
    expect(out).toMatchObject({ scopedAssets: 0, assetsWithData: 0, values: [], noun: "endpoint IP addresses" });
  });
});

describe("foldValuePairs", () => {
  it("drops blanks, orders by count then value, and caps at 300", () => {
    const pairs = [
      { value: "b", assetId: "1" }, { value: "a", assetId: "2" }, { value: "b", assetId: "3" },
      { value: "", assetId: "4" }, { value: null, assetId: "5" },
    ];
    expect(foldValuePairs(pairs)).toEqual({ values: [{ value: "b", assetCount: 2 }, { value: "a", assetCount: 1 }], assetsWithData: 3 });
    const many = Array.from({ length: 400 }, (_, i) => ({ value: `v${String(i).padStart(3, "0")}`, assetId: String(i) }));
    expect(foldValuePairs(many).values).toHaveLength(300);
  });

  it("labels values a labeller names, and counts an endpoint once per value", () => {
    const out = foldValuePairs([{ value: "x", assetId: "1" }, { value: "x", assetId: "1" }], (v) => (v === "x" ? "Ex" : undefined));
    expect(out.values).toEqual([{ value: "x", assetCount: 1, label: "Ex" }]);
  });
});

describe("dimensionPickerMeta", () => {
  it("lists the three endpoint-identifier dimensions, none strict", () => {
    const meta = dimensionPickerMeta();
    expect(Object.keys(meta).sort()).toEqual(["hostnamePattern", "ipPattern", "macPattern"]);
    for (const m of Object.values(meta)) expect(m.strict).toBe(false);
  });
});
