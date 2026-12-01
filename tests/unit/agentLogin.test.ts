/**
 * tests/unit/agentLogin.test.ts — the browser sign-in behind
 * `charon-agent login` (agentLoginService) and its two route surfaces.
 *
 * The properties that make a device flow safe enough to ship:
 *   - the agent's device code is stored only as a hash and is useless to any
 *     other endpoint;
 *   - a request is single-use and expires; "unknown", "expired" and "used"
 *     are indistinguishable to someone guessing codes;
 *   - only a signed-in SESSION can confirm (never an API token), and what is
 *     bound is the session's own identity — nothing from the request body;
 *   - a new request retires the endpoint's earlier one.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

type Row = {
  id: string; endpointId: string; deviceCodeHash: string; userCode: string; requestIp: string | null;
  expiresAt: Date; completedAt: Date | null; userKey: string | null;
};

const h = vi.hoisted(() => {
  const state = { rows: [] as any[], endpoints: new Map<string, any>(), seq: 0 };
  const live = (r: any, w: any) =>
    (w.id === undefined || r.id === w.id) &&
    (w.endpointId === undefined || r.endpointId === w.endpointId) &&
    (w.completedAt !== null || r.completedAt === null) &&
    (w.expiresAt?.gt === undefined || r.expiresAt > w.expiresAt.gt) &&
    (w.expiresAt?.lt === undefined || r.expiresAt < w.expiresAt.lt);
  return {
    state,
    bind: vi.fn(async () => {}),
    reconcile: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    events: vi.fn(async (_e: any) => {}),
    prisma: {
      agentLoginRequest: {
        deleteMany: vi.fn(async ({ where }: any) => {
          const before = state.rows.length;
          state.rows = state.rows.filter((r) => !where.OR.some((w: any) => live(r, w)));
          return { count: before - state.rows.length };
        }),
        create: vi.fn(async ({ data }: any) => {
          if (state.rows.some((r) => r.userCode === data.userCode || r.deviceCodeHash === data.deviceCodeHash)) {
            throw Object.assign(new Error("unique"), { code: "P2002" });
          }
          const row = { id: `r${++state.seq}`, completedAt: null, userKey: null, ...data };
          state.rows.push(row);
          return row;
        }),
        findUnique: vi.fn(async ({ where, include }: any) => {
          const row = state.rows.find((r) => (where.userCode ? r.userCode === where.userCode : r.deviceCodeHash === where.deviceCodeHash));
          if (!row) return null;
          return include ? { ...row, endpoint: state.endpoints.get(row.endpointId) } : row;
        }),
        updateMany: vi.fn(async ({ where, data }: any) => {
          const hits = state.rows.filter((r) => live(r, where));
          for (const r of hits) Object.assign(r, data);
          return { count: hits.length };
        }),
      },
    },
  };
});

vi.mock("../../src/db.js", () => ({ prisma: h.prisma }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: h.events }));
vi.mock("../../src/services/verificationService.js", () => ({ bindVerification: h.bind }));
vi.mock("../../src/jobs/tagReconcileJob.js", () => ({ enqueueReconcile: h.reconcile }));
vi.mock("../../src/services/agentChannelService.js", () => ({ publishStateRefresh: h.refresh }));

import {
  startLogin, describeLogin, confirmLogin, pollLogin, normalizeUserCode, formatUserCode, LOGIN_REQUEST_TTL_MS,
} from "../../src/services/agentLoginService.js";
import { sha384hex } from "../../src/utils/crypto.js";
import agentLoginRouter from "../../src/api/routes/agentLogin.js";
import { errorHandler } from "../../src/api/middleware/errorHandler.js";

const rows = () => h.state.rows as Row[];

beforeEach(() => {
  vi.clearAllMocks();
  h.state.rows = [];
  h.state.seq = 0;
  h.state.endpoints = new Map([
    ["ep-1", { id: "ep-1", hostname: "web01", osPlatform: "linux", status: "online" }],
    ["ep-2", { id: "ep-2", hostname: "db01", osPlatform: "windows", status: "online" }],
  ]);
});

describe("user codes", () => {
  it("normalizes what a person types and formats what a terminal shows", () => {
    expect(normalizeUserCode("abcd-efgh")).toBe("ABCDEFGH");
    expect(normalizeUserCode(" abcd efgh ")).toBe("ABCDEFGH");
    expect(formatUserCode("ABCDEFGH")).toBe("ABCD-EFGH");
  });
});

describe("agentLoginService", () => {
  it("start stores only a hash of the device code and returns a typeable user code", async () => {
    const start = await startLogin("ep-1", "10.0.0.5");
    expect(start.userCode).toMatch(/^[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/);
    expect(start.expiresInSec).toBe(LOGIN_REQUEST_TTL_MS / 1000);
    const row = rows()[0];
    expect(row.deviceCodeHash).toBe(sha384hex(start.code));
    expect(JSON.stringify(row)).not.toContain(start.code);
    expect(row.requestIp).toBe("10.0.0.5");
  });

  it("a second start retires the endpoint's first request, and leaves other endpoints' alone", async () => {
    const first = await startLogin("ep-1", null);
    const other = await startLogin("ep-2", null);
    const second = await startLogin("ep-1", null);
    expect(rows()).toHaveLength(2);
    expect(await pollLogin("ep-1", first.code)).toEqual({ status: "expired" });
    expect(await pollLogin("ep-1", second.code)).toEqual({ status: "pending" });
    expect(await pollLogin("ep-2", other.code)).toEqual({ status: "pending" });
  });

  it("describe shows which device asked, without changing anything", async () => {
    const start = await startLogin("ep-1", "10.0.0.5");
    const view = await describeLogin(start.userCode.toLowerCase());
    expect(view).toMatchObject({ hostname: "web01", osPlatform: "linux", requestIp: "10.0.0.5" });
    expect(rows()[0].completedAt).toBeNull();
    expect(h.bind).not.toHaveBeenCalled();
  });

  it("confirm binds the SESSION's user to the endpoint that asked, then poll reports it", async () => {
    const start = await startLogin("ep-1", "10.0.0.5");
    const res = await confirmLogin(start.userCode, { username: "alice", authProvider: "saml" }, "192.0.2.9");
    expect(res).toEqual({ endpointId: "ep-1", hostname: "web01" });
    // The device's address is the one its agent reported from, never the browser's.
    expect(h.bind).toHaveBeenCalledWith("ep-1", { userKey: "alice", userName: "alice", ip: "10.0.0.5", mode: "saml" });
    expect(await pollLogin("ep-1", start.code)).toEqual({ status: "bound", user: "alice" });
    // Both addresses are on record for a later investigation.
    expect(h.events.mock.calls.at(-1)![0].details).toMatchObject({ agentIp: "10.0.0.5", browserIp: "192.0.2.9", sameAddress: false });
  });

  it.each([["ldap", "local"], ["passkey", "local"], ["entra-proxy", "local"], [undefined, "local"], ["oidc", "oidc"]])(
    "records provider %s as mode %s",
    async (provider, mode) => {
      const start = await startLogin("ep-1", null);
      await confirmLogin(start.userCode, { username: "alice", authProvider: provider }, null);
      expect(h.bind.mock.calls[0][1]).toMatchObject({ mode });
    },
  );

  it("a request is single-use", async () => {
    const start = await startLogin("ep-1", null);
    await confirmLogin(start.userCode, { username: "alice" }, null);
    await expect(confirmLogin(start.userCode, { username: "mallory" }, null)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(describeLogin(start.userCode)).rejects.toMatchObject({ httpStatus: 404 });
    expect(h.bind).toHaveBeenCalledTimes(1);
    expect(await pollLogin("ep-1", start.code)).toEqual({ status: "bound", user: "alice" });
  });

  it("unknown, malformed, expired and revoked-endpoint codes all fail the same way", async () => {
    const start = await startLogin("ep-1", null);
    const messages = new Set<string>();
    const fail = async (code: string) => {
      const err: any = await confirmLogin(code, { username: "alice" }, null).catch((e) => e);
      expect(err.httpStatus).toBe(404);
      messages.add(err.message);
    };
    await fail("ZZZZ-ZZZZ");
    await fail("short");
    await fail("");
    rows()[0].expiresAt = new Date(Date.now() - 1000);
    await fail(start.userCode);
    rows()[0].expiresAt = new Date(Date.now() + 60_000);
    h.state.endpoints.get("ep-1").status = "revoked";
    await fail(start.userCode);
    expect(messages.size).toBe(1);
    expect(h.bind).not.toHaveBeenCalled();
    expect(await pollLogin("ep-1", start.code)).toEqual({ status: "pending" });
  });

  it("a device code is useless to any other endpoint", async () => {
    const start = await startLogin("ep-1", null);
    await confirmLogin(start.userCode, { username: "alice" }, null);
    expect(await pollLogin("ep-2", start.code)).toEqual({ status: "expired" });
    expect(await pollLogin("ep-1", "not-the-code")).toEqual({ status: "expired" });
    expect(await pollLogin("ep-1", "")).toEqual({ status: "expired" });
  });

  it("an unconfirmed request expires", async () => {
    const start = await startLogin("ep-1", null);
    rows()[0].expiresAt = new Date(Date.now() - 1);
    expect(await pollLogin("ep-1", start.code)).toEqual({ status: "expired" });
  });
});

describe("/agent-login routes", () => {
  function app(session: Record<string, unknown> | null, apiToken?: unknown) {
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => { req.session = session ?? {}; if (apiToken) req.apiToken = apiToken; next(); });
    a.use("/agent-login", agentLoginRouter);
    a.use(errorHandler);
    return a;
  }
  const alice = { userId: "u1", username: "alice", authProvider: "oidc" };

  it("refuses an unauthenticated caller and an API token — a token is not a person", async () => {
    const start = await startLogin("ep-1", null);
    expect((await request(app(null)).post("/agent-login/confirm").send({ code: start.userCode })).status).toBe(401);
    const viaToken = await request(app(null, { id: "t1", name: "ci", roleId: null, scopes: [] })).post("/agent-login/confirm").send({ code: start.userCode });
    expect(viaToken.status).toBe(401);
    expect((await request(app(null)).get(`/agent-login/request?code=${start.userCode}`)).status).toBe(401);
    expect(h.bind).not.toHaveBeenCalled();
  });

  it("looks a code up without binding, with a no-store answer", async () => {
    const start = await startLogin("ep-1", "10.0.0.5");
    const res = await request(app(alice)).get(`/agent-login/request?code=${start.userCode}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hostname: "web01", requestIp: "10.0.0.5" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(h.bind).not.toHaveBeenCalled();
  });

  it("confirm binds the session user — a username in the body is ignored — then reconciles and nudges the agent", async () => {
    const start = await startLogin("ep-1", null);
    const res = await request(app(alice)).post("/agent-login/confirm").send({ code: start.userCode, username: "root", user: "root" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, hostname: "web01", user: "alice" });
    expect(h.bind.mock.calls[0][1]).toMatchObject({ userKey: "alice", mode: "oidc" });
    expect(h.reconcile).toHaveBeenCalledWith("ep-1");
    expect(h.refresh).toHaveBeenCalledWith(["ep-1"]);
  });

  it("a bad code is a 404 and changes nothing", async () => {
    const res = await request(app(alice)).post("/agent-login/confirm").send({ code: "AAAA-AAAA" });
    expect(res.status).toBe(404);
    expect(h.reconcile).not.toHaveBeenCalled();
    expect((await request(app(alice)).post("/agent-login/confirm").send({})).status).toBe(400);
  });
});
