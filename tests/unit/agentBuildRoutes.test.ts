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
  keystoreOk: false,
  installKeystore: vi.fn(async (_buf: Buffer, _pw: string) => ({
    path: "/opt/charon/data/signing/codesign.pfx", verified: true, warning: undefined as string | undefined,
    info: { subject: "CN=Example Publisher", issuer: "CN=Example Issuing CA", validUntilRaw: "Fri Aug 26 00:00:00 UTC 2028", fingerprintSha256: "11:22", hasPrivateKey: true, aliases: ["codesign"] },
  })),
  removeKeystore: vi.fn(async () => ({ removed: true })),
  certInfo: vi.fn(async () => ({ subject: "CN=Example Publisher", hasPrivateKey: true, aliases: ["codesign"] })),
  summary: vi.fn(async () => ({ currentVersion: "0.2.0", byStatus: { active: 2 }, outdated: 1, totalActive: 2, upgrading: 0, upgradeFailed: 0, outOfDate: 1, byVersion: { "0.2.0": 1, "0.1.9": 1 } })),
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
  getSigningConfigRaw: vi.fn(async () => ({ enabled: false, keystorePath: "/opt/charon/data/signing/codesign.pfx", keystorePassword: "stored-keystore-secret", alias: "", tsaUrl: "http://tsa.example.test" })),
  signingAvailability: vi.fn(async () => ({ enabled: false, configured: false, javaOk: true, jarPath: "/opt/charon/tools/jsign.jar", keystoreOk: h.keystoreOk, ok: false })),
  getSigningAlert: vi.fn(async () => ({ failure: null })),
  updateSigningConfig: h.updateSigning,
  testSigningSetup: vi.fn(async () => ({ ok: false, message: "incomplete" })),
  keystoreCertInfo: h.certInfo,
  installKeystore: h.installKeystore,
  removeManagedKeystore: h.removeKeystore,
  MANAGED_KEYSTORE_PATH: "/opt/charon/data/signing/codesign.pfx",
}));
vi.mock("../../src/services/agentDeployService.js", () => ({
  AGENT_AUTO_UPGRADE_SETTING_KEY: "agent.autoUpgradeOnNewBuild",
  AGENT_SERVER_URL_SETTING_KEY: "agent.serverUrlOverride",
  installedSummary: h.summary,
  listDeployments: vi.fn(async () => [{ id: "d1", host: "192.0.2.10", status: "active" }]),
  inferAgentServerUrl: vi.fn(async () => "https://override.example.test"),
  deriveAgentServerUrl: vi.fn(async () => "https://charon.example.test"),
}));
vi.mock("../../src/services/agentDistService.js", () => ({ getManifest: () => ({ version: "0.2.0", files: [] }) }));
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
  h.keystoreOk = false;
  h.installKeystore.mockClear(); h.removeKeystore.mockClear(); h.certInfo.mockClear();
});

describe("gates", () => {
  const reads = ["/agents/build/inventory", "/agents/build/current", `/agents/build/${BUILD}`, "/agents/auto-build", "/agents/signing", "/agents/auto-upgrade-setting", "/agents/server-url"];
  const writes: Array<[string, string, object?]> = [
    ["post", "/agents/build"], ["delete", `/agents/build/${BUILD}`], ["post", "/agents/prune"],
    ["put", "/agents/auto-build", { enabled: false }], ["put", "/agents/signing", { enabled: false }], ["post", "/agents/signing/test"],
    ["delete", "/agents/signing/keystore"],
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

describe("auto-upgrade setting", () => {
  it("defaults off — only a stored true enables it", async () => {
    h.grants = { serverSettingsSystem: "read" };
    expect((await request(app).get("/server-settings/agents/auto-upgrade-setting")).body).toEqual({ enabled: false });
    h.settings.set("agent.autoUpgradeOnNewBuild", { enabled: "yes" });
    expect((await request(app).get("/server-settings/agents/auto-upgrade-setting")).body).toEqual({ enabled: false });
    h.settings.set("agent.autoUpgradeOnNewBuild", { enabled: true });
    expect((await request(app).get("/server-settings/agents/auto-upgrade-setting")).body).toEqual({ enabled: true });
  });

  it("turning it on is a standing upgrade-all: it needs BOTH keys, like the button", async () => {
    const put = () => request(app).put("/server-settings/agents/auto-upgrade-setting").send({ enabled: true });
    h.grants = { serverSettingsSystem: "write" };
    expect((await put()).status).toBe(403);
    h.grants = { serverSettingsSystem: "write", endpoints: "write" };
    expect((await put()).status).toBe(403);
    h.grants = { serverSettingsSystem: "read", endpoints: "fullwrite" };
    expect((await put()).status).toBe(403);
    expect(h.settings.has("agent.autoUpgradeOnNewBuild")).toBe(false);
    h.grants = { serverSettingsSystem: "write", endpoints: "fullwrite" };
    expect((await put()).body).toEqual({ enabled: true });
    expect(h.settings.get("agent.autoUpgradeOnNewBuild")).toEqual({ enabled: true });
    expect(h.events[0]).toMatchObject({ action: "agent.auto_upgrade_setting.changed", actor: "alice", level: "warning", details: { enabled: true } });
  });

  it("rejects anything but a boolean, and unknown fields", async () => {
    h.grants = { serverSettingsSystem: "write", endpoints: "fullwrite" };
    expect((await request(app).put("/server-settings/agents/auto-upgrade-setting").send({ enabled: "yes" })).status).toBe(400);
    expect((await request(app).put("/server-settings/agents/auto-upgrade-setting").send({ enabled: true, force: true })).status).toBe(400);
  });
});

describe("the card's fleet and URL payloads", () => {
  it("installed-summary is endpoints:read and carries the fleet-line counts", async () => {
    h.grants = { serverSettingsSystem: "fullwrite" };
    expect((await request(app).get("/server-settings/agents/installed-summary")).status).toBe(403);
    h.grants = { endpoints: "read" };
    const res = await request(app).get("/server-settings/agents/installed-summary");
    expect(res.body).toMatchObject({ currentVersion: "0.2.0", totalActive: 2, upgrading: 0, upgradeFailed: 0, outOfDate: 1, byVersion: { "0.2.0": 1 }, byStatus: { active: 2 }, outdated: 1 });
  });

  it("the installed list names the current build so the panel can mark a host out-of-date", async () => {
    h.grants = { endpoints: "read" };
    expect((await request(app).get("/server-settings/agents/installed")).body).toEqual({ agents: [{ id: "d1", host: "192.0.2.10", status: "active" }], currentVersion: "0.2.0" });
  });

  it("server-url returns the override, the effective URL, and what it would be without the override", async () => {
    h.grants = { serverSettingsSystem: "read" };
    h.settings.set("agent.serverUrlOverride", { url: "https://override.example.test" });
    expect((await request(app).get("/server-settings/agents/server-url")).body).toEqual({
      override: "https://override.example.test", effective: "https://override.example.test", derived: "https://charon.example.test",
    });
  });
});

describe("signing routes", () => {
  beforeEach(() => { h.grants = { serverSettingsSystem: "write" }; });

  it("shows which jar signs, but offers no way to choose it", async () => {
    const res = await request(app).get("/server-settings/agents/signing");
    expect(res.body.availability).toMatchObject({ jarFound: true, jarPath: "/opt/charon/tools/jsign.jar" });
    expect(res.body.managedKeystorePath).toBe("/opt/charon/data/signing/codesign.pfx");
    expect(res.body.keystoreManaged).toBe(false);
  });

  it("reads certificate details only when a keystore is present, and never returns a password", async () => {
    let res = await request(app).get("/server-settings/agents/signing");
    expect(res.body.certInfo).toBeNull();
    expect(h.certInfo).not.toHaveBeenCalled();
    h.keystoreOk = true;
    res = await request(app).get("/server-settings/agents/signing");
    expect(res.body.certInfo).toMatchObject({ subject: "CN=Example Publisher", hasPrivateKey: true });
    expect(JSON.stringify(res.body)).not.toContain("stored-keystore-secret");
  });

  it("uploads a keystore with its password in the multipart body, and audits the certificate — never the password", async () => {
    const pfx = Buffer.concat([Buffer.from([0x30, 0x82, 0x0a, 0x00]), Buffer.alloc(200, 1)]);
    const res = await request(app).post("/server-settings/agents/signing/keystore")
      .field("password", "upload-secret-pw").attach("file", pfx, "codesign.pfx");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ verified: true, path: "/opt/charon/data/signing/codesign.pfx" });
    expect(res.body.config.keystorePassword).not.toBe("upload-secret-pw");
    const [buf, pw] = h.installKeystore.mock.calls[0];
    expect(Buffer.isBuffer(buf) && buf.equals(pfx)).toBe(true);
    expect(pw).toBe("upload-secret-pw");
    expect(h.events[0]).toMatchObject({ action: "agent.signing.keystore_uploaded", actor: "alice", level: "warning" });
    expect(h.events[0].details).toMatchObject({ verified: true, bytes: pfx.length, subject: "CN=Example Publisher", fingerprintSha256: "11:22", aliases: ["codesign"] });
    expect(JSON.stringify(h.events)).not.toContain("upload-secret-pw");
    expect(JSON.stringify(res.body)).not.toContain("upload-secret-pw");
  });

  it("refuses an upload with no file, an oversized file, or without the write grant", async () => {
    expect((await request(app).post("/server-settings/agents/signing/keystore").field("password", "x")).status).toBe(400);
    const big = await request(app).post("/server-settings/agents/signing/keystore")
      .field("password", "x").attach("file", Buffer.alloc(256 * 1024 + 1, 0x30), "big.pfx");
    expect(big.status).toBe(413);
    h.grants = { serverSettingsSystem: "read" };
    const denied = await request(app).post("/server-settings/agents/signing/keystore")
      .field("password", "x").attach("file", Buffer.alloc(100, 0x30), "a.pfx");
    expect(denied.status).toBe(403);
    expect(h.installKeystore).not.toHaveBeenCalled();
  });

  it("a keystore the service rejects replaces nothing and writes no upload event", async () => {
    const { AppError } = await import("../../src/utils/errors.js");
    h.installKeystore.mockRejectedValueOnce(new AppError(400, "Keystore could not be opened: keystore password was incorrect"));
    const res = await request(app).post("/server-settings/agents/signing/keystore")
      .field("password", "wrong").attach("file", Buffer.alloc(100, 0x30), "a.pfx");
    expect(res.status).toBe(400);
    expect(h.events).toHaveLength(0);
  });

  it("deleting the uploaded keystore is audited", async () => {
    const res = await request(app).delete("/server-settings/agents/signing/keystore");
    expect(res.body.removed).toBe(true);
    expect(h.events[0]).toMatchObject({ action: "agent.signing.keystore_removed", actor: "alice", level: "warning" });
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
