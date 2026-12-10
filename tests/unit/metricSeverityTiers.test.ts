/**
 * tests/unit/metricSeverityTiers.test.ts — the tier ladder a chart shades with
 * (`getMetricSeverityTiers` in notificationRuleService). Ported from Polaris
 * and adapted: Charon's only dimension filters are the endpoint identifiers
 * (hostname / IP / MAC), so the sensor / SD-WAN / port-tag cases are gone.
 *
 * This is the seam where a CHART claims to show what an automation would do, so
 * the risks are all about lying: shading with an automation whose device
 * filter leaves this endpoint out, missing the severity bands (so a critical
 * tier never appears), or picking the less sensitive of two automations at the
 * same severity. Prisma is mocked — the rule→tier derivation is under test.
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

const { getMetricSeverityTiers, getMetricSeverityTierResolver } = await import("../../src/services/notificationRuleService.js");

/** An endpoint row in the ENDPOINT_SCOPE_SELECT shape. */
const ENDPOINT = {
  id: "a1", hostname: "srv-db-01", osPlatform: "linux", osVersion: "9", agentVersion: "1.0.0", status: "online",
  currentIp: "10.0.0.1", currentMac: "aa:bb:cc:dd:ee:01", boundUserKey: null, boundUserName: null,
  deviceFacts: { kind: "server" }, postureState: "compliant", tags: [],
};

const METRIC = "enforcementDriftCount";

/** A stored rule row as Prisma returns it (legacy mirror columns included). */
function rule(over: Record<string, unknown> = {}) {
  return {
    id: "r1",
    name: "Enforcement drift",
    severity: "serious",
    enabled: true,
    scope: { allAssets: true },
    trigger: { type: "asset_metric", metric: METRIC, operator: ">=", threshold: 5, forDurationSec: 600, aggregation: "latest", windowSec: 0 },
    severityBands: null,
    actions: [],
    reset: { mode: "auto" },
    escalation: null,
    bandNotify: null,
    clearBehavior: "auto",
    targets: [],
    ...over,
  };
}

beforeEach(() => {
  findUnique.mockReset();
  findMany.mockReset();
  findUnique.mockResolvedValue(ENDPOINT);
});

describe("getMetricSeverityTiers", () => {
  it("returns the base tier at the rule's own severity + threshold", async () => {
    findMany.mockResolvedValue([rule()]);
    expect(await getMetricSeverityTiers("a1", METRIC)).toEqual([
      { severity: "serious", operator: ">=", threshold: 5, ruleId: "r1", ruleName: "Enforcement drift" },
    ]);
  });

  it("includes severity bands, ordered least → most severe", async () => {
    findMany.mockResolvedValue([rule({ severityBands: [{ severity: "critical", threshold: 20 }] })]);
    const tiers = await getMetricSeverityTiers("a1", METRIC);
    expect(tiers.map((t) => [t.severity, t.threshold])).toEqual([["serious", 5], ["critical", 20]]);
  });

  it("carries a band's own operator override", async () => {
    findMany.mockResolvedValue([rule({ severityBands: [{ severity: "critical", threshold: 0, operator: "<=" }] })]);
    const tiers = await getMetricSeverityTiers("a1", METRIC);
    expect(tiers.find((t) => t.severity === "critical")).toMatchObject({ operator: "<=", threshold: 0 });
  });

  it("skips rules whose hostname / IP filter leaves this endpoint out", async () => {
    const filtered = (id: string, dimensionFilter: Record<string, string>) =>
      rule({ id, name: id, trigger: { type: "asset_metric", metric: METRIC, operator: ">=", threshold: 5, dimensionFilter } });
    findMany.mockResolvedValue([
      filtered("db-hosts", { hostnamePattern: "srv-db" }),
      filtered("web-hosts", { hostnamePattern: "srv-web" }),
      filtered("other-subnet", { ipPattern: "10.9.0.0/16" }),
    ]);
    expect((await getMetricSeverityTiers("a1", METRIC)).map((t) => t.ruleId)).toEqual(["db-hosts"]);
  });

  it("answers any number of metrics from one rule read", async () => {
    findMany.mockResolvedValue([
      rule(),
      rule({ id: "r2", name: "Tags", trigger: { type: "asset_metric", metric: "tagCount", operator: "<", threshold: 1 } }),
    ]);
    const tierFor = await getMetricSeverityTierResolver("a1");
    expect(tierFor(METRIC).map((t) => t.ruleId)).toEqual(["r1"]);
    expect(tierFor("tagCount").map((t) => t.ruleId)).toEqual(["r2"]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("ignores rules on other metrics and non-numeric comparators", async () => {
    findMany.mockResolvedValue([
      rule({ id: "r2", trigger: { type: "asset_metric", metric: "tagCount", operator: ">=", threshold: 90 } }),
      rule({ id: "r3", trigger: { type: "asset_metric", metric: METRIC, operator: "==", threshold: 40 } }),
    ]);
    expect(await getMetricSeverityTiers("a1", METRIC)).toEqual([]);
  });

  it("keeps the MORE SENSITIVE threshold when two automations share a severity", async () => {
    findMany.mockResolvedValue([
      rule({ id: "r1", name: "loose", trigger: { type: "asset_metric", metric: METRIC, operator: ">=", threshold: 45 } }),
      rule({ id: "r2", name: "tight", trigger: { type: "asset_metric", metric: METRIC, operator: ">=", threshold: 35 } }),
    ]);
    const tiers = await getMetricSeverityTiers("a1", METRIC);
    expect(tiers).toHaveLength(1);
    expect(tiers[0]).toMatchObject({ threshold: 35, ruleName: "tight" });
  });

  it("keeps upward and downward tiers of the same severity as separate bands", async () => {
    findMany.mockResolvedValue([
      rule({ id: "r1", trigger: { type: "asset_metric", metric: METRIC, operator: ">=", threshold: 35 } }),
      rule({ id: "r2", trigger: { type: "asset_metric", metric: METRIC, operator: "<=", threshold: 5 } }),
    ]);
    const tiers = await getMetricSeverityTiers("a1", METRIC);
    expect(tiers.map((t) => [t.operator, t.threshold]).sort()).toEqual([["<=", 5], [">=", 35]]);
  });

  it("reads thresholds out of a COMPOSITE trigger's leaves at the rule's severity", async () => {
    findMany.mockResolvedValue([
      rule({
        severity: "warning",
        trigger: {
          type: "composite", kind: "asset", op: "or", forDurationSec: 0,
          children: [
            { type: "asset_metric", metric: METRIC, operator: ">=", threshold: 35, dimensionFilter: { hostnamePattern: "srv-" } },
            { type: "asset_metric", metric: METRIC, operator: "<=", threshold: 5 },
            { type: "asset_metric", metric: "tagCount", operator: ">=", threshold: 90 },
          ],
        },
      }),
    ]);
    const tiers = await getMetricSeverityTiers("a1", METRIC);
    expect(tiers.map((t) => [t.severity, t.operator, t.threshold]).sort()).toEqual([
      ["warning", "<=", 5],
      ["warning", ">=", 35],
    ]);
  });

  it("returns nothing when the scope doesn't match the endpoint", async () => {
    findMany.mockResolvedValue([rule({ scope: { assetTypes: ["workstation"] } })]);
    expect(await getMetricSeverityTiers("a1", METRIC)).toEqual([]);
  });

  it("returns nothing for an endpoint that no longer exists", async () => {
    findUnique.mockResolvedValue(null);
    findMany.mockResolvedValue([rule()]);
    expect(await getMetricSeverityTiers("gone", METRIC)).toEqual([]);
  });
});
