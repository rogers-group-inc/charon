/**
 * tests/unit/agentsRoutes.test.ts — the bearer-guarded agent routes that the
 * Go agent's transport mirrors (agent/internal/transport/client.go).
 *
 *   - every route acts on the bearer's endpoint, never an id from the request;
 *   - GET /state answers 304 for the cached revision and is never cacheable
 *     by anything in between;
 *   - local login binds only once EVERY factor has passed — a password alone
 *     never binds an account that has TOTP;
 *   - login is refused in SSO modes (the browser flow is the way in), in every
 *     mode the schema models;
 *   - a binding change reconciles the tags and nudges the agent.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  mode: "local" as string,
  state: { revision: "rev1", tags: [{ name: "web", reasons: [] }], policies: [], hostEnforcementMode: "monitor" },
  getState: vi.fn(),
  heartbeat: vi.fn(),
  localLogin: vi.fn(),
  totpStep: vi.fn(),
  bind: vi.fn(async () => {}),
  clear: vi.fn(async () => true),
  startLogin: vi.fn(),
  pollLogin: vi.fn(),
  reconcile: vi.fn(async () => {}),
  refresh: vi.fn(async () => {}),
}));

vi.mock("../../src/api/middleware/auth.js", () => ({
  requireAgentBearer: (req: any, _res: any, next: any) => {
    if (req.headers.authorization !== "Bearer good") return next(Object.assign(new Error("Unauthorized"), { httpStatus: 401 }));
    req.agent = { endpointId: "ep-bearer" };
    next();
  },
}));
vi.mock("../../src/api/middleware/rateLimits.js", () => ({ agentLoginLimiter: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../src/services/agentEnrollmentService.js", () => ({ enroll: vi.fn() }));
vi.mock("../../src/services/postureService.js", () => ({ ingestPosture: vi.fn(async () => ({ state: "compliant", changed: false })) }));
vi.mock("../../src/services/certPinService.js", () => ({ getAgentCertPins: vi.fn(async () => ["aa"]), recordDeliveredPins: vi.fn(async () => {}) }));
vi.mock("../../src/services/authService.js", () => ({ getActiveAuthMode: vi.fn(async () => h.mode), localLogin: h.localLogin, totpLoginStep: h.totpStep }));
vi.mock("../../src/services/verificationService.js", () => ({ bindVerification: h.bind, clearBinding: h.clear }));
vi.mock("../../src/services/agentHeartbeatService.js", () => ({ recordHeartbeat: h.heartbeat }));
vi.mock("../../src/services/agentStateService.js", async (orig) => ({ ...(await orig<any>()), getEndpointState: h.getState }));
vi.mock("../../src/services/agentLoginService.js", () => ({ startLogin: h.startLogin, pollLogin: h.pollLogin }));
vi.mock("../../src/services/agentChannelService.js", () => ({ publishStateRefresh: h.refresh }));
vi.mock("../../src/services/osUserBindingService.js", () => ({ MAX_OS_USERS: 32 }));
vi.mock("../../src/jobs/tagReconcileJob.js", () => ({ enqueueReconcile: h.reconcile }));
vi.mock("../../src/jobs/endpointSilenceJob.js", () => ({ AGENT_HEARTBEAT_INTERVAL_SEC: 60 }));
vi.mock("../../src/db.js", () => ({ prisma: {} }));

import { agentsRouter } from "../../src/api/routes/agents.js";
import { AppError } from "../../src/utils/errors.js";

const app = express();
app.set("trust proxy", true);
app.use(express.json());
app.use("/agents", agentsRouter);
app.use((err: any, _req: any, res: any, _next: any) => {
  if (err?.issues) return res.status(400).json({ error: "validation" });
  res.status(err.httpStatus ?? 500).json({ error: err.message });
});

const auth = { Authorization: "Bearer good" };
const USER = { id: "u1", username: "alice", displayName: "Alice A" };

beforeEach(() => {
  vi.clearAllMocks();
  h.mode = "local";
  h.getState.mockResolvedValue(h.state);
  h.heartbeat.mockResolvedValue({ ok: true, bindingChanged: false });
  h.localLogin.mockResolvedValue({ status: "ok", user: USER });
  h.totpStep.mockResolvedValue({ user: USER });
});

describe("agent routes", () => {
  it("every route demands the bearer", async () => {
    for (const [method, path] of [["get", "/agents/state"], ["get", "/agents/config"], ["post", "/agents/heartbeat"], ["post", "/agents/login"], ["post", "/agents/login/start"], ["post", "/agents/login/poll"], ["post", "/agents/logout"]] as const) {
      const res = await (request(app) as any)[method](path).send({});
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    expect(h.getState).not.toHaveBeenCalled();
  });

  it("GET /state returns the bearer's own state with an ETag and no-store", async () => {
    const res = await request(app).get("/agents/state?endpointId=someone-else").set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(h.state);
    expect(res.headers.etag).toBe('"rev1"');
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(h.getState).toHaveBeenCalledWith("ep-bearer");
  });

  it("GET /state answers 304 with no body for the cached revision, 200 for a stale one", async () => {
    const same = await request(app).get("/agents/state").set(auth).set("If-None-Match", '"rev1"');
    expect(same.status).toBe(304);
    expect(same.text).toBe("");
    const stale = await request(app).get("/agents/state").set(auth).set("If-None-Match", '"rev0"');
    expect(stale.status).toBe(200);
  });

  it("heartbeat passes the report and the source address to the service, and reconciles only on a binding change", async () => {
    await request(app).post("/agents/heartbeat").set(auth).set("X-Forwarded-For", "198.51.100.7")
      .send({ hostname: "web01", agentVersion: "0.2.0", osUsers: [{ name: "alice", domain: "CORP" }], endpointId: "someone-else" });
    expect(h.heartbeat).toHaveBeenCalledWith("ep-bearer", { hostname: "web01", agentVersion: "0.2.0", osUsers: [{ name: "alice", domain: "CORP" }] }, "198.51.100.7");
    expect(h.reconcile).not.toHaveBeenCalled();

    h.heartbeat.mockResolvedValue({ ok: true, bindingChanged: true });
    await request(app).post("/agents/heartbeat").set(auth).send({ osUsers: [] });
    expect(h.reconcile).toHaveBeenCalledWith("ep-bearer");
    expect(h.refresh).toHaveBeenCalledWith(["ep-bearer"]);
  });

  it("heartbeat refuses an oversized or malformed OS-session report", async () => {
    const tooMany = Array.from({ length: 33 }, (_, i) => ({ name: `u${i}` }));
    expect((await request(app).post("/agents/heartbeat").set(auth).send({ osUsers: tooMany })).status).toBe(400);
    expect((await request(app).post("/agents/heartbeat").set(auth).send({ osUsers: [{ name: "" }] })).status).toBe(400);
    expect((await request(app).post("/agents/heartbeat").set(auth).send({ osUsers: "alice" })).status).toBe(400);
    expect(h.heartbeat).not.toHaveBeenCalled();
  });

  it("local login without TOTP binds, reconciles and nudges the agent", async () => {
    const res = await request(app).post("/agents/login").set(auth).send({ username: "alice", password: "pw" });
    expect(res.body).toEqual({ ok: true, user: "alice" });
    expect(h.bind).toHaveBeenCalledWith("ep-bearer", expect.objectContaining({ userKey: "alice", userName: "Alice A", mode: "local" }));
    expect(h.reconcile).toHaveBeenCalledWith("ep-bearer");
    expect(h.refresh).toHaveBeenCalledWith(["ep-bearer"]);
  });

  it("a password alone never binds an account that has TOTP", async () => {
    h.localLogin.mockResolvedValue({ status: "mfa_required", user: USER });
    const res = await request(app).post("/agents/login").set(auth).send({ username: "alice", password: "pw" });
    expect(res.body).toEqual({ mfaRequired: true });
    expect(h.bind).not.toHaveBeenCalled();
    expect(h.totpStep).not.toHaveBeenCalled();
  });

  it("the second call verifies the code before binding; a wrong code binds nothing", async () => {
    h.localLogin.mockResolvedValue({ status: "mfa_required", user: USER });
    h.totpStep.mockRejectedValueOnce(new AppError(401, "Invalid verification code"));
    const bad = await request(app).post("/agents/login").set(auth).send({ username: "alice", password: "pw", totp: "000000" });
    expect(bad.status).toBe(401);
    expect(h.bind).not.toHaveBeenCalled();

    const good = await request(app).post("/agents/login").set(auth).send({ username: "alice", password: "pw", totp: " 123456 " });
    expect(good.body).toEqual({ ok: true, user: "alice" });
    // The password step ran again on the second call — the code is never accepted on its own.
    expect(h.localLogin).toHaveBeenCalledTimes(2);
    expect(h.totpStep).toHaveBeenLastCalledWith({ userId: "u1", username: "alice" }, "123456", false, expect.any(Object));
    expect(h.bind).toHaveBeenCalledTimes(1);
  });

  it("a failed password never reaches the binding", async () => {
    h.localLogin.mockRejectedValue(new AppError(401, "Invalid credentials"));
    const res = await request(app).post("/agents/login").set(auth).send({ username: "alice", password: "nope", totp: "123456" });
    expect(res.status).toBe(401);
    expect(h.totpStep).not.toHaveBeenCalled();
    expect(h.bind).not.toHaveBeenCalled();
  });

  it.each(["saml", "oidc"])("refuses password login when the mode is %s — the browser flow is the way in", async (mode) => {
    h.mode = mode;
    const res = await request(app).post("/agents/login").set(auth).send({ username: "alice", password: "pw" });
    expect(res.status).toBe(400);
    expect(h.localLogin).not.toHaveBeenCalled();
    expect(h.bind).not.toHaveBeenCalled();
  });

  it.each(["local", "saml", "oidc"])("starts a browser sign-in in mode %s, pointing at the confirmation page", async (mode) => {
    h.mode = mode;
    h.startLogin.mockResolvedValue({ code: "secret", userCode: "ABCD-EFGH", expiresInSec: 600, pollIntervalSec: 3 });
    const res = await request(app).post("/agents/login/start").set(auth).set("Host", "charon.example.test").send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ url: "http://charon.example.test/agent-login.html", code: "secret", userCode: "ABCD-EFGH" });
    // The link carries NO code: a link alone must not complete a sign-in.
    expect(res.body.url).not.toMatch(/ABCD|secret|\?/);
    expect(h.startLogin).toHaveBeenCalledWith("ep-bearer", expect.anything());
  });

  it("prefers CHARON_PUBLIC_URL for the link when the operator set one, and works without it", async () => {
    h.startLogin.mockResolvedValue({ code: "c", userCode: "ABCD-EFGH", expiresInSec: 600, pollIntervalSec: 3 });
    process.env.CHARON_PUBLIC_URL = "https://ztna.example.test/";
    try {
      const res = await request(app).post("/agents/login/start").set(auth).send({});
      expect(res.body.url).toBe("https://ztna.example.test/agent-login.html");
    } finally {
      delete process.env.CHARON_PUBLIC_URL;
    }
  });

  it("poll is scoped to the bearer's endpoint", async () => {
    h.pollLogin.mockResolvedValue({ status: "pending" });
    const res = await request(app).post("/agents/login/poll").set(auth).send({ code: "secret", endpointId: "someone-else" });
    expect(res.body).toEqual({ status: "pending" });
    expect(h.pollLogin).toHaveBeenCalledWith("ep-bearer", "secret");
    expect((await request(app).post("/agents/login/poll").set(auth).send({})).status).toBe(400);
  });

  it("logout clears the binding, reconciles and nudges the agent", async () => {
    await request(app).post("/agents/logout").set(auth).send({});
    expect(h.clear).toHaveBeenCalledWith("ep-bearer");
    expect(h.reconcile).toHaveBeenCalledWith("ep-bearer");
    expect(h.refresh).toHaveBeenCalledWith(["ep-bearer"]);
  });
});
