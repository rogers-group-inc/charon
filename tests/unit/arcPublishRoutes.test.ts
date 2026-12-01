/**
 * tests/unit/arcPublishRoutes.test.ts — the Azure Arc script-publish routes on
 * the Server Settings agents router: each one's permission gate and the input
 * it accepts.
 *
 * The dispatch EXECUTES a script as root / SYSTEM on real machines, so its
 * gate is the load-bearing assertion: serverSettingsSystem:write AND
 * integrations:fullwrite, with neither alone enough. The machine list and the
 * result read run nothing and sit at serverSettingsSystem:read.
 *
 * requirePermission is replaced by a recorder that enforces a per-test grant
 * table (the agentBuildRoutes.test.ts idiom).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  grants: {} as Record<string, string>,
  arcTargets: vi.fn(async () => [{ integrationId: "i", integrationName: "Corp Arc", enabled: true }]),
  intuneTargets: vi.fn(async () => [{ integrationId: "e", integrationName: "Corp Entra", enabled: false }]),
  listMachines: vi.fn(async (_id: string) => [{ armId: "/subscriptions/s/x", name: "m1", agent: null }]),
  run: vi.fn(async (_id: string, armIds: string[], _actor: string) => ({ dispatched: armIds.length, skipped: 0, failed: 0, results: [] })),
  result: vi.fn(async (_id: string, _armId: string) => ({ provisioningState: "Succeeded", exitCode: 0, stdout: "ok", stderr: null })),
}));

const ORDER = ["none", "read", "write", "fullwrite"];
vi.mock("../../src/api/middleware/permissions.js", () => ({
  requirePermission: (key: string, level: string) => (_req: any, res: any, next: any) => {
    const have = h.grants[key] ?? "none";
    if (ORDER.indexOf(have) < ORDER.indexOf(level)) return res.status(403).json({ error: `needs ${key}:${level}` });
    next();
  },
}));
vi.mock("../../src/api/middleware/rateLimits.js", () => ({ adminActionLimiter: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../src/services/arcPublishService.js", () => ({
  listPublishTargets: h.arcTargets, listMachines: h.listMachines, runOnboardingOnMachines: h.run, getMachineResult: h.result,
}));
vi.mock("../../src/services/intunePublishService.js", () => ({ listPublishTargets: h.intuneTargets }));
vi.mock("../../src/services/agentBuildService.js", () => ({}));
vi.mock("../../src/services/agentSigningService.js", () => ({}));
vi.mock("../../src/services/windowsSshOnboardingService.js", () => ({}));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async () => {}) }));
vi.mock("../../src/jobs/autoBuildAgents.js", () => ({ AUTO_BUILD_SETTING_KEY: "agent.autoBuildOnVersionMismatch" }));
vi.mock("../../src/db.js", () => ({ prisma: {} }));

import agentsRouter from "../../src/api/routes/settings/agents.js";
import { errorHandler } from "../../src/api/middleware/errorHandler.js";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.session = { username: "alice" }; next(); });
app.use("/server-settings", agentsRouter);
app.use(errorHandler);

const INT = "11111111-1111-4111-8111-111111111111";
const ARM = "/subscriptions/s/resourcegroups/rg/providers/microsoft.hybridcompute/machines/m1";
const BASE = "/server-settings/agents/script-publish";

beforeEach(() => {
  h.grants = {};
  vi.clearAllMocks();
});

describe("GET script-publish/targets", () => {
  it("returns both vehicles' targets at serverSettingsSystem:read", async () => {
    expect((await request(app).get(`${BASE}/targets`)).status).toBe(403);
    h.grants = { serverSettingsSystem: "read" };
    const res = await request(app).get(`${BASE}/targets`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      intune: [{ integrationId: "e", integrationName: "Corp Entra", enabled: false }],
      arc: [{ integrationId: "i", integrationName: "Corp Arc", enabled: true }],
    });
  });
});

describe("GET script-publish/arc/machines", () => {
  it("is a read: serverSettingsSystem:read, and it needs a well-formed integration id", async () => {
    expect((await request(app).get(`${BASE}/arc/machines?integrationId=${INT}`)).status).toBe(403);
    h.grants = { serverSettingsSystem: "read" };
    const res = await request(app).get(`${BASE}/arc/machines?integrationId=${INT}`);
    expect(res.status).toBe(200);
    expect(res.body.machines).toHaveLength(1);
    expect(h.listMachines).toHaveBeenCalledWith(INT);

    expect((await request(app).get(`${BASE}/arc/machines?integrationId=nope`)).status).toBe(400);
    expect((await request(app).get(`${BASE}/arc/machines`)).status).toBe(400);
    expect(h.listMachines).toHaveBeenCalledTimes(1);
  });
});

describe("POST script-publish/arc — runs a script as root / SYSTEM", () => {
  const body = { integrationId: INT, armIds: [ARM] };

  it.each([
    ["nothing", {}],
    ["serverSettingsSystem:write alone", { serverSettingsSystem: "write" }],
    ["integrations:fullwrite alone", { integrations: "fullwrite" }],
    ["serverSettingsSystem:read + integrations:fullwrite", { serverSettingsSystem: "read", integrations: "fullwrite" }],
    ["serverSettingsSystem:fullwrite + integrations:write", { serverSettingsSystem: "fullwrite", integrations: "write" }],
  ])("refuses %s", async (_label, grants) => {
    h.grants = grants as Record<string, string>;
    expect((await request(app).post(`${BASE}/arc`).send(body)).status).toBe(403);
    expect(h.run).not.toHaveBeenCalled();
  });

  it("dispatches with both gates, as the session's user, on exactly the ids posted", async () => {
    h.grants = { serverSettingsSystem: "write", integrations: "fullwrite" };
    const res = await request(app).post(`${BASE}/arc`).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ dispatched: 1, skipped: 0, failed: 0 });
    expect(h.run).toHaveBeenCalledWith(INT, [ARM], "alice");
  });

  it("takes an explicit id list only — no empty list, no 'all', no filter", async () => {
    h.grants = { serverSettingsSystem: "write", integrations: "fullwrite" };
    for (const bad of [{ integrationId: INT }, { integrationId: INT, armIds: [] }, { integrationId: INT, armIds: "all" }, { integrationId: INT, armIds: [""] }, { integrationId: "nope", armIds: [ARM] }, { integrationId: INT, all: true }]) {
      expect((await request(app).post(`${BASE}/arc`).send(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(h.run).not.toHaveBeenCalled();
  });
});

describe("GET script-publish/arc/result", () => {
  it("is a read that needs both the integration and the machine", async () => {
    const url = `${BASE}/arc/result?integrationId=${INT}&armId=${encodeURIComponent(ARM)}`;
    expect((await request(app).get(url)).status).toBe(403);
    h.grants = { serverSettingsSystem: "read" };
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ result: { provisioningState: "Succeeded", exitCode: 0, stdout: "ok", stderr: null } });
    expect(h.result).toHaveBeenCalledWith(INT, ARM);
    expect((await request(app).get(`${BASE}/arc/result?integrationId=${INT}`)).status).toBe(400);
  });
});
