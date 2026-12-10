/**
 * tests/unit/hostEnforcement.test.ts — the server side of host firewall
 * enforcement (hostEnforcementService, the state's peer sets, the routes).
 *
 * Business rule 17, as far as the server holds it:
 *   - monitor is the default and only an explicit, fullwrite-gated switch
 *     turns enforce on — a policy edit, a tag change or a report never does;
 *   - a host learns peer ADDRESSES only for the source tags of policies it
 *     enforces as the destination;
 *   - only literal addresses ever leave for an agent's firewall;
 *   - an always-allow of everything is refused;
 *   - bursts of membership changes fan out once;
 *   - an agent's report is stored and audited on a status change, and never
 *     changes the mode.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => {
  const state = { endpoint: null as any, setting: undefined as any, peerRows: [] as any[], policies: [] as any[], holders: [] as any[], enforcing: [] as any[] };
  return {
    state,
    events: vi.fn(async (_e: any) => {}),
    refresh: vi.fn(async (_ids: readonly string[]) => {}),
    prisma: {
      endpoint: {
        findUnique: vi.fn(async () => (state.endpoint ? { ...state.endpoint } : null)),
        update: vi.fn(async ({ data }: any) => { Object.assign(state.endpoint, data); return state.endpoint; }),
        findMany: vi.fn(async () => state.enforcing),
      },
      setting: {
        findUnique: vi.fn(async () => (state.setting === undefined ? null : { value: state.setting })),
        upsert: vi.fn(async ({ create }: any) => { state.setting = create.value; return { value: create.value }; }),
      },
      endpointTag: {
        findMany: vi.fn(async ({ where }: any) => {
          if (where.tag) return state.peerRows.filter((r) => where.tag.name.in.includes(r.tag.name));
          if (where.endpointId) return state.holders.filter((x) => x.endpointId === where.endpointId);
          return state.holders.filter((x) => where.tagId.in.includes(x.tagId));
        }),
      },
      policy: { findMany: vi.fn(async ({ where }: any) => state.policies.filter((p) => where.srcTagId.in.includes(p.srcTagId))) },
    },
  };
});

vi.mock("../../src/db.js", () => ({ prisma: h.prisma }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: h.events }));
vi.mock("../../src/services/agentChannelService.js", () => ({ publishStateRefresh: h.refresh }));

import {
  normalizeCidr, parseAlwaysAllow, getAlwaysAllow, setAlwaysAllow, invalidateAlwaysAllow, setHostEnforcementMode,
  resolvePeerAddresses, peerTagsOf, endpointsDependingOnTags, schedulePeerRefresh, flushPeerRefresh,
  schedulePeerRefreshForEndpoint, recordEnforcementReport, MAX_ALWAYS_ALLOW,
} from "../../src/services/hostEnforcementService.js";

const row = (tag: string, ip: string | null) => ({ tag: { name: tag }, endpoint: { currentIp: ip } });

beforeEach(async () => {
  vi.clearAllMocks();
  invalidateAlwaysAllow();
  await flushPeerRefresh();
  h.refresh.mockClear();
  h.state.endpoint = { id: "ep-1", hostname: "db01", status: "online", hostEnforcementMode: "monitor", hostEnforcementReport: {} };
  h.state.setting = undefined;
  h.state.peerRows = [];
  h.state.policies = [];
  h.state.holders = [];
  h.state.enforcing = [];
});

describe("always-allow networks", () => {
  it("canonicalizes addresses and CIDRs", () => {
    expect(normalizeCidr(" 10.20.0.0/24 ")).toBe("10.20.0.0/24");
    expect(normalizeCidr("10.20.0.5")).toBe("10.20.0.5/32");
    expect(normalizeCidr("FD00:20::/64")).toBe("fd00:20::/64");
    expect(normalizeCidr("fd00::1")).toBe("fd00::1/128");
  });

  it.each(["", "10.0.0.0/33", "fd00::/129", "10.0.0/24", "web01", "10.0.0.0/24/8", "10.0.0.0/x", "10.0.0.0/-1", "1.2.3.4; reboot", "0.0.0.0/0", "::/0"])(
    "refuses %j",
    (bad) => { expect(() => normalizeCidr(bad)).toThrow(); },
  );

  it("an allow-everything network is refused with the reason — it would switch enforcement off", () => {
    expect(() => normalizeCidr("0.0.0.0/0")).toThrow(/turns enforcement off/);
  });

  it("drops bad stored entries instead of sending them to an agent", () => {
    expect(parseAlwaysAllow({ cidrs: ["10.0.0.0/24", "nonsense", 5, "0.0.0.0/0", "10.0.0.0/24"] })).toEqual(["10.0.0.0/24"]);
    expect(parseAlwaysAllow(null)).toEqual([]);
    expect(parseAlwaysAllow({ cidrs: "10.0.0.0/8" })).toEqual([]);
  });

  it("a save is audited as a warning and nudges only the ENFORCING agents", async () => {
    h.state.enforcing = [{ id: "ep-9" }];
    expect(await setAlwaysAllow(["10.20.0.0/24", "10.20.0.0/24", "fd00::/64"], "admin")).toEqual(["10.20.0.0/24", "fd00::/64"]);
    expect(h.events.mock.calls[0][0]).toMatchObject({ action: "host_enforcement.always_allow.changed", level: "warning", actor: "admin" });
    expect(h.prisma.endpoint.findMany.mock.calls[0][0].where).toMatchObject({ hostEnforcementMode: "enforce" });
    expect(h.refresh).toHaveBeenCalledWith(["ep-9"]);
    expect(await getAlwaysAllow()).toEqual(["10.20.0.0/24", "fd00::/64"]);
  });

  it("refuses a bad entry without saving anything, and caps the list", async () => {
    await expect(setAlwaysAllow(["10.0.0.0/24", "0.0.0.0/0"])).rejects.toMatchObject({ httpStatus: 400 });
    await expect(setAlwaysAllow(Array.from({ length: MAX_ALWAYS_ALLOW + 1 }, (_, i) => `10.0.${i}.0/24`))).rejects.toMatchObject({ httpStatus: 400 });
    expect(h.prisma.setting.upsert).not.toHaveBeenCalled();
  });

  it("an outage reading the setting answers none — never an invented exemption", async () => {
    h.prisma.setting.findUnique.mockRejectedValueOnce(new Error("db down"));
    expect(await getAlwaysAllow()).toEqual([]);
  });
});

describe("the per-endpoint switch", () => {
  it("turning enforce on is a warning Event and nudges that agent", async () => {
    expect(await setHostEnforcementMode("ep-1", "enforce", "admin")).toMatchObject({ hostEnforcementMode: "enforce", changed: true });
    expect(h.state.endpoint.hostEnforcementMode).toBe("enforce");
    expect(h.events.mock.calls[0][0]).toMatchObject({ action: "host_enforcement.mode.changed", level: "warning", actor: "admin" });
    expect(h.refresh).toHaveBeenCalledWith(["ep-1"]);
  });

  it("setting the mode it already has changes nothing and audits nothing", async () => {
    expect((await setHostEnforcementMode("ep-1", "monitor")).changed).toBe(false);
    expect(h.prisma.endpoint.update).not.toHaveBeenCalled();
    expect(h.events).not.toHaveBeenCalled();
  });

  it("refuses a revoked or unknown endpoint", async () => {
    h.state.endpoint.status = "revoked";
    await expect(setHostEnforcementMode("ep-1", "enforce")).rejects.toMatchObject({ httpStatus: 409 });
    h.state.endpoint = null;
    await expect(setHostEnforcementMode("nope", "enforce")).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe("peer sets", () => {
  it("a host needs peers only for policies it enforces as the destination", () => {
    expect(peerTagsOf([
      { srcTag: "web", targets: "host", role: "destination" },
      { srcTag: "admins", targets: "both", role: "both" },
      { srcTag: "ignored-fortinet", targets: "fortinet", role: "destination" },
      { srcTag: "ignored-source", targets: "host", role: "source" },
      { targets: "host", role: "destination" }, // any source: no set
      { srcTag: "web", targets: "both", role: "destination" },
    ])).toEqual(["admins", "web"]);
    expect(peerTagsOf([])).toEqual([]);
  });

  it("returns sorted, de-duplicated literal addresses, and every requested tag", async () => {
    h.state.peerRows = [row("web", "10.0.0.6"), row("web", "10.0.0.5"), row("web", "10.0.0.6"), row("web", "FD00::6"), row("web", "web01.corp.example.test"), row("web", "10.0.0.5/24"), row("web", null)];
    expect(await resolvePeerAddresses(["web", "admins", "web"])).toEqual({ admins: [], web: ["10.0.0.5", "10.0.0.6", "fd00::6"] });
    // One query, scoped to live endpoints with an address and enabled tags.
    expect(h.prisma.endpointTag.findMany).toHaveBeenCalledTimes(1);
    const where = h.prisma.endpointTag.findMany.mock.calls[0][0].where;
    expect(where.tag).toMatchObject({ enabled: true });
    expect(where.endpoint).toMatchObject({ status: { not: "revoked" } });
  });

  it("asks nothing for no tags", async () => {
    expect(await resolvePeerAddresses([])).toEqual({});
    expect(h.prisma.endpointTag.findMany).not.toHaveBeenCalled();
  });

  it("finds the destination hosts that depend on a source tag's membership", async () => {
    h.state.policies = [{ srcTagId: "t-web", dstTagId: "t-db" }, { srcTagId: "t-web", dstTagId: "t-cache" }, { srcTagId: "t-other", dstTagId: "t-x" }];
    h.state.holders = [{ endpointId: "ep-db1", tagId: "t-db" }, { endpointId: "ep-db2", tagId: "t-db" }, { endpointId: "ep-c1", tagId: "t-cache" }, { endpointId: "ep-x", tagId: "t-x" }];
    expect((await endpointsDependingOnTags(["t-web", "t-web"])).sort()).toEqual(["ep-c1", "ep-db1", "ep-db2"]);
    const where = h.prisma.policy.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ enabled: true, targets: { in: ["host", "both"] } });
    expect(await endpointsDependingOnTags([])).toEqual([]);
  });

  it("a burst of membership changes fans out ONCE", async () => {
    h.state.policies = [{ srcTagId: "t-web", dstTagId: "t-db" }];
    h.state.holders = [{ endpointId: "ep-db1", tagId: "t-db" }];
    for (let i = 0; i < 2000; i++) schedulePeerRefresh(["t-web", null, undefined]);
    expect(h.refresh).not.toHaveBeenCalled(); // debounced
    expect(await flushPeerRefresh()).toBe(1);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.refresh).toHaveBeenCalledWith(["ep-db1"]);
    expect(await flushPeerRefresh()).toBe(0); // nothing left
  });

  it("an address change marks every tag the endpoint holds", async () => {
    h.state.policies = [{ srcTagId: "t-web", dstTagId: "t-db" }];
    h.state.holders = [{ endpointId: "ep-web1", tagId: "t-web" }, { endpointId: "ep-db1", tagId: "t-db" }];
    await schedulePeerRefreshForEndpoint("ep-web1");
    await flushPeerRefresh();
    expect(h.refresh).toHaveBeenCalledWith(["ep-db1"]);
  });

  it("a failing lookup never throws out of the debounce", async () => {
    h.prisma.policy.findMany.mockRejectedValueOnce(new Error("db down"));
    schedulePeerRefresh(["t-web"]);
    await expect(flushPeerRefresh()).resolves.toBe(0);
  });
});

describe("agent reports", () => {
  const applied = { revision: "r1", mode: "enforce" as const, status: "applied" as const, backend: "nftables", rules: 7, sets: 2, elements: 40, detail: "7 rules, 2 sets" };

  it("stores the report and audits an apply once per revision", async () => {
    await recordEnforcementReport("ep-1", applied);
    expect(h.state.endpoint.hostEnforcementReport).toMatchObject({ status: "applied", rules: 7 });
    expect(h.events).toHaveBeenCalledTimes(1);
    expect(h.events.mock.calls[0][0]).toMatchObject({ action: "host_enforcement.applied", level: "info" });
    await recordEnforcementReport("ep-1", applied); // the same thing again
    expect(h.events).toHaveBeenCalledTimes(1);
    await recordEnforcementReport("ep-1", { ...applied, revision: "r2" });
    expect(h.events).toHaveBeenCalledTimes(2);
  });

  it.each([["rolled_back", "error"], ["error", "error"], ["held", "warning"]] as const)("audits %s at level %s", async (status, level) => {
    await recordEnforcementReport("ep-1", { revision: "r1", mode: "enforce", status, detail: "no heartbeat within 30s" });
    expect(h.events.mock.calls[0][0]).toMatchObject({ action: `host_enforcement.${status}`, level });
    expect(h.events.mock.calls[0][0].message).toContain("no heartbeat within 30s");
  });

  it("a monitoring fleet writes no Events", async () => {
    for (let i = 0; i < 5; i++) await recordEnforcementReport("ep-1", { revision: `r${i}`, mode: "monitor", status: "monitoring" });
    await recordEnforcementReport("ep-1", { revision: "r9", mode: "monitor", status: "unsupported" });
    expect(h.events).not.toHaveBeenCalled();
  });

  it("a report never changes the mode, and its text is capped", async () => {
    await recordEnforcementReport("ep-1", { ...applied, detail: "x".repeat(900), backend: "b".repeat(90), revision: "r".repeat(200) });
    const data = h.prisma.endpoint.update.mock.calls[0][0].data;
    expect("hostEnforcementMode" in data).toBe(false);
    expect(h.state.endpoint.hostEnforcementMode).toBe("monitor");
    expect(data.hostEnforcementReport.detail).toHaveLength(500);
    expect(data.hostEnforcementReport.backend).toHaveLength(32);
    expect(data.hostEnforcementReport.revision).toHaveLength(64);
  });

  it("404s an unknown endpoint", async () => {
    h.state.endpoint = null;
    await expect(recordEnforcementReport("nope", applied)).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe("routes", () => {
  it("the switch and the always-allow list need enforcement FULLWRITE; reading needs enforcement read", async () => {
    vi.resetModules();
    const seen: string[] = [];
    vi.doMock("../../src/api/middleware/permissions.js", () => ({
      requirePermission: (key: string, level: string) => (_q: any, _s: any, n: any) => { seen.push(`${key}:${level}`); n(); },
    }));
    vi.doMock("../../src/services/agentTokenService.js", () => ({ revokeBearer: vi.fn() }));
    vi.doMock("../../src/services/invitationCodeService.js", () => ({ issueCode: vi.fn(), listCodes: vi.fn(), revokeCode: vi.fn() }));
    // Rule 23's notification path, kept light: the policy is off, nobody is emailed.
    vi.doMock("../../src/services/operationNotifyService.js", async () => {
      const { z } = await import("zod");
      return {
        notifySpecSchema: z.object({ to: z.object({}).passthrough() }).passthrough(),
        prepareModeChangeNotify: vi.fn(async () => ({ notifyEmails: [], notifyRecipients: null, notifyChannelIds: [] })),
        targetFor: vi.fn(), deliverOperationEmail: vi.fn(),
      };
    });
    vi.doMock("../../src/services/fortinetEnforcementService.js", () => ({ setEnforcementMode: vi.fn() }));
    const { default: router } = await import("../../src/api/routes/endpoints.js");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => { req.session = { username: "admin" }; next(); });
    app.use("/endpoints", router);
    app.use((err: any, _q: any, res: any, _n: any) => res.status(err.httpStatus ?? (err.issues ? 400 : 500)).json({ error: err.message }));

    expect((await request(app).patch("/endpoints/ep-1/host-enforcement").send({ mode: "enforce" })).status).toBe(200);
    expect(seen).toContain("enforcement:fullwrite");
    expect((await request(app).patch("/endpoints/ep-1/host-enforcement").send({ mode: "sometimes" })).status).toBe(400);

    seen.length = 0;
    // "host-enforcement" must not be swallowed by /:id.
    const get = await request(app).get("/endpoints/host-enforcement/always-allow");
    expect(get.status).toBe(200);
    expect(get.body).toMatchObject({ cidrs: [], max: MAX_ALWAYS_ALLOW });
    expect(seen).toEqual(["enforcement:read"]);

    seen.length = 0;
    const put = await request(app).put("/endpoints/host-enforcement/always-allow").send({ cidrs: ["10.20.0.0/24"] });
    expect(put.body.cidrs).toEqual(["10.20.0.0/24"]);
    expect(seen).toEqual(["enforcement:fullwrite"]);
    expect((await request(app).put("/endpoints/host-enforcement/always-allow").send({ cidrs: ["0.0.0.0/0"] })).status).toBe(400);
  });
});
