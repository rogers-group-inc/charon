/**
 * tests/unit/agentBuildRoutes.test.ts — the agent build / signing / offboarding
 * routes on the Server Settings agents router: each one's permission gate, and
 * the shapes the UI depends on.
 *
 * requirePermission is replaced by a recorder that enforces a per-test grant
 * table, so a route that forgot its gate (or asked for the wrong key / level)
 * fails here.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  grants: {} as Record<string, string>,
  startBuild: vi.fn(async () => ({ buildId: "11111111-1111-4111-8111-111111111111", version: "0.2.0", queuePosition: 0 })),
  cancelBuild: vi.fn(async () => {}),
  prune: vi.fn(async () => ({ scanned: 2, protected: [], keepLastN: 3, removed: [{ version: "0.1.0", bytes: 5 }] })),
  updateSigning: vi.fn(async (b: any) => ({ enabled: !!b.enabled, keystorePath: b.keystorePath ?? "", keystorePassword: "••••••••", keystorePasswordSet: true, alias: "", tsaUrl: "http://tsa.example.test" })),
  getScript: vi.fn(async (platform: string, kind: string) => ({ platform, kind, filename: `x-${kind}`, script: "#" })),
  events: [] as any[],
  settings: new Map<string, any>(),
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
vi.mock("../../src/services/agentBuildService.js", () => ({
  getInventory: vi.fn(async () => ({ canBuild: true, goMinimum: "1.26", files: [] })),
  getCurrentBuildAndQueue: () => ({ current: null, queue: [] }),
  getBuild: (id: string) => (id === "11111111-1111-4111-8111-111111111111" ? { buildId: id, phase: "complete", steps: [] } : null),
  startBuild: h.startBuild,
  cancelBuild: h.cancelBuild,
  pruneOldAgentVersions: h.prune,
}));
vi.mock("../../src/services/agentSigningService.js", () => ({
  getSigningConfigMasked: vi.fn(async () => ({ enabled: false, keystorePath: "", keystorePassword: "", keystorePasswordSet: false, alias: "", tsaUrl: "http://tsa.example.test" })),
  signingAvailability: vi.fn(async () => ({ enabled: false, configured: false, javaOk: true, jarPath: "/opt/charon/tools/jsign.jar", keystoreOk: false, ok: false })),
  getSigningAlert: vi.fn(async () => ({ failure: null })),
  updateSigningConfig: h.updateSigning,
  testSigningSetup: vi.fn(async () => ({ ok: false, message: "incomplete" })),
}));
vi.mock("../../src/services/windowsSshOnboardingService.js", () => ({ getOnboardingScript: h.getScript }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async (e: any) => { h.events.push(e); }) }));
vi.mock("../../src/jobs/autoBuildAgents.js", () => ({ AUTO_BUILD_SETTING_KEY: "agent.autoBuildOnVersionMismatch" }));
vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: vi.fn(async ({ where }: any) => (h.settings.has(where.key) ? { value: h.settings.get(where.key) } : null)),
      upsert: vi.fn(async ({ where, create }: any) => { h.settings.set(where.key, create.value); }),
    },
  },
}));

import agentsRouter from "../../src/api/routes/settings/agents.js";
import { errorHandler } from "../../src/api/middleware/errorHandler.js";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.session = { username: "alice" }; next(); });
app.use("/server-settings", agentsRouter);
app.use(errorHandler);

const BUILD = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  h.grants = {};
  h.events.length = 0;
  h.settings.clear();
  h.startBuild.mockClear(); h.cancelBuild.mockClear(); h.prune.mockClear(); h.updateSigning.mockClear(); h.getScript.mockClear();
});

describe("gates", () => {
  const reads = ["/agents/build/inventory", "/agents/build/current", `/agents/build/${BUILD}`, "/agents/auto-build", "/agents/signing"];
  const writes: Array<[string, string, object?]> = [
    ["post", "/agents/build"], ["delete", `/agents/build/${BUILD}`], ["post", "/agents/prune"],
    ["put", "/agents/auto-build", { enabled: false }], ["put", "/agents/signing", { enabled: false }], ["post", "/agents/signing/test"],
  ];

  it("every read needs serverSettingsSystem:read", async () => {
    for (const p of reads) expect((await request(app).get("/server-settings" + p)).status, p).toBe(403);
    h.grants = { serverSettingsSystem: "read" };
    for (const p of reads) expect((await request(app).get("/server-settings" + p)).status, p).toBe(200);
  });

  it("every mutation needs serverSettingsSystem:write — read is not enough", async () => {
    h.grants = { serverSettingsSystem: "read", endpoints: "fullwrite", integrations: "fullwrite" };
    for (const [m, p, body] of writes) expect((await (request(app) as any)[m]("/server-settings" + p).send(body ?? {})).status, `${m} ${p}`).toBe(403);
    expect(h.startBuild).not.toHaveBeenCalled();
    expect(h.cancelBuild).not.toHaveBeenCalled();
    expect(h.prune).not.toHaveBeenCalled();
    expect(h.updateSigning).not.toHaveBeenCalled();
    h.grants = { serverSettingsSystem: "write" };
    for (const [m, p, body] of writes) expect((await (request(app) as any)[m]("/server-settings" + p).send(body ?? {})).status, `${m} ${p}`).toBeLessThan(300);
  });
});

describe("build routes", () => {
  beforeEach(() => { h.grants = { serverSettingsSystem: "write" }; });

  it("starts a build as the signed-in operator and answers 202", async () => {
    const res = await request(app).post("/server-settings/agents/build");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ buildId: BUILD, queuePosition: 0 });
    expect(h.startBuild).toHaveBeenCalledWith({ actor: "alice" });
  });

  it("the fixed paths are not swallowed by /:buildId, and a bad id is a 400", async () => {
    expect((await request(app).get("/server-settings/agents/build/inventory")).body.goMinimum).toBe("1.26");
    expect((await request(app).get("/server-settings/agents/build/current")).body).toEqual({ current: null, queue: [] });
    expect((await request(app).get("/server-settings/agents/build/not-a-uuid")).status).toBe(400);
    expect((await request(app).get("/server-settings/agents/build/22222222-2222-4222-8222-222222222222")).status).toBe(404);
  });

  it("a manual prune that removed something is audited", async () => {
    const res = await request(app).post("/server-settings/agents/prune");
    expect(res.body.removed).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ action: "agent.versions.pruned", actor: "alice" });
  });

  it("the auto-build switch defaults on, persists, and is audited", async () => {
    expect((await request(app).get("/server-settings/agents/auto-build")).body).toEqual({ enabled: true });
    expect((await request(app).put("/server-settings/agents/auto-build").send({ enabled: false })).body).toEqual({ enabled: false });
    expect(h.settings.get("agent.autoBuildOnVersionMismatch")).toEqual({ enabled: false });
    expect(h.events[0].action).toBe("agent.auto_build.changed");
    expect((await request(app).put("/server-settings/agents/auto-build").send({ enabled: "yes" })).status).toBe(400);
  });
});

describe("signing routes", () => {
  beforeEach(() => { h.grants = { serverSettingsSystem: "write" }; });

  it("never returns the jar's filesystem path, only whether one was found", async () => {
    const res = await request(app).get("/server-settings/agents/signing");
    expect(res.body.availability.jarFound).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("jsign.jar");
  });

  it("rejects unknown fields — there is no way to submit a jar path", async () => {
    expect((await request(app).put("/server-settings/agents/signing").send({ jsignJarPath: "/tmp/evil.jar" })).status).toBe(400);
    expect(h.updateSigning).not.toHaveBeenCalled();
  });

  it("audits a change without logging the password", async () => {
    const res = await request(app).put("/server-settings/agents/signing").send({ enabled: true, keystorePath: "/etc/charon/codesign.pfx", keystorePassword: "hunter2-secret" });
    expect(res.status).toBe(200);
    expect(res.body.config.keystorePassword).toBe("••••••••");
    expect(h.events[0]).toMatchObject({ action: "agent.signing.changed", actor: "alice", level: "warning" });
    expect(JSON.stringify(h.events)).not.toContain("hunter2-secret");
    expect(h.events[0].message).toContain("keystore password changed");
  });
});

describe("onboarding script kinds", () => {
  it("serves the offboarding script on the same read gate, and defaults unknown kinds to remediation", async () => {
    h.grants = { serverSettingsSystem: "read" };
    expect((await request(app).get("/server-settings/agents/windows-ssh/script?kind=offboarding&platform=linux")).body).toMatchObject({ kind: "offboarding", platform: "linux" });
    expect((await request(app).get("/server-settings/agents/windows-ssh/script?kind=detection")).body.kind).toBe("detection");
    expect((await request(app).get("/server-settings/agents/windows-ssh/script?kind=whatever")).body.kind).toBe("remediation");
    h.grants = {};
    expect((await request(app).get("/server-settings/agents/windows-ssh/script?kind=offboarding")).status).toBe(403);
  });
});
