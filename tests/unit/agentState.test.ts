/**
 * tests/unit/agentState.test.ts — what an endpoint is told about itself
 * (agentStateService) and how the change reaches it (refresh-state).
 *
 *   - the revision is a pure function of the content: identical state →
 *     identical revision in every process, any visible change → a new one;
 *   - a tag disabled since the last reconcile is neither shown nor allowed to
 *     pull its policies in;
 *   - the payload carries names only — no ids, no other endpoint's data;
 *   - refresh-state reaches only attached agents and is a nudge with no body.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const h = vi.hoisted(() => ({
  resolve: vi.fn(async (_ids: string[]) => [] as any[]),
  peers: vi.fn(async (names: readonly string[]) => Object.fromEntries(names.map((n) => [n, ["10.0.0.5"]])) as Record<string, string[]>),
  alwaysAllow: vi.fn(async () => [] as string[]),
  prisma: {
    endpoint: { findUnique: vi.fn() },
    endpointTag: { findMany: vi.fn() },
    $executeRaw: vi.fn(async () => 0),
  },
}));

vi.mock("../../src/db.js", () => ({ prisma: h.prisma }));
vi.mock("../../src/services/policyService.js", () => ({ resolvePoliciesForTags: h.resolve }));
vi.mock("../../src/services/hostEnforcementService.js", async (orig) => ({
  // peerTagsOf is pure — keep the real one; the two lookups are stubbed.
  peerTagsOf: (await orig<any>()).peerTagsOf,
  resolvePeerAddresses: h.peers,
  getAlwaysAllow: h.alwaysAllow,
}));

import { computeRevision, getEndpointState, revisionMatches } from "../../src/services/agentStateService.js";
import { attach, detach, refreshState, publishStateRefresh, publishStateRefreshForTags } from "../../src/services/agentChannelService.js";

const POLICY = { name: "web-to-db", action: "allow" as const, srcTag: "web", dstTag: "db", services: [{ name: "pg", protocol: "tcp", ports: "5432" }], targets: "both" as const, priority: 100, role: "source" as const };
const BASE = {
  tags: [{ name: "web", reasons: ["group cn=web"] }], policies: [POLICY], hostEnforcementMode: "monitor" as const, boundUser: "alice",
  peers: { admins: ["10.0.0.9"] } as Record<string, string[]>, alwaysAllow: ["10.20.0.0/24"],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.resolve.mockResolvedValue([]);
});

describe("computeRevision", () => {
  it("is stable for identical content and short enough for a header", () => {
    const a = computeRevision(BASE);
    expect(a).toBe(computeRevision(JSON.parse(JSON.stringify(BASE))));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });

  it.each([
    ["a tag reason", { ...BASE, tags: [{ name: "web", reasons: ["posture=compliant"] }] }],
    ["a tag added", { ...BASE, tags: [...BASE.tags, { name: "db", reasons: [] }] }],
    ["the enforcement mode", { ...BASE, hostEnforcementMode: "enforce" as const }],
    ["the bound user", { ...BASE, boundUser: "bob" }],
    ["nobody bound", { ...BASE, boundUser: undefined }],
    ["a policy's action", { ...BASE, policies: [{ ...POLICY, action: "deny" as const }] }],
    ["a policy's ports", { ...BASE, policies: [{ ...POLICY, services: [{ name: "pg", protocol: "tcp", ports: "5433" }] }] }],
    ["a policy's priority", { ...BASE, policies: [{ ...POLICY, priority: 10 }] }],
    ["this endpoint's role", { ...BASE, policies: [{ ...POLICY, role: "both" as const }] }],
    // A peer joining or leaving a tag must reach the enforcing host.
    ["a peer address", { ...BASE, peers: { admins: ["10.0.0.9", "10.0.0.10"] } }],
    ["a peer set emptied", { ...BASE, peers: { admins: [] } }],
    ["a peer tag added", { ...BASE, peers: { admins: ["10.0.0.9"], web: [] } }],
    ["the always-allow networks", { ...BASE, alwaysAllow: [] }],
  ])("changes when %s changes", (_what, next) => {
    expect(computeRevision(next)).not.toBe(computeRevision(BASE));
  });
});

describe("computeRevision and peer key order", () => {
  it("does not depend on the order the peer tags were built in", () => {
    const a = computeRevision({ ...BASE, peers: { admins: ["10.0.0.9"], web: ["10.0.0.5"] } });
    const b = computeRevision({ ...BASE, peers: { web: ["10.0.0.5"], admins: ["10.0.0.9"] } });
    expect(a).toBe(b);
  });
});

describe("revisionMatches", () => {
  it("accepts the forms a client may send and nothing else", () => {
    expect(revisionMatches('"abc"', "abc")).toBe(true);
    expect(revisionMatches("abc", "abc")).toBe(true);
    expect(revisionMatches('W/"abc"', "abc")).toBe(true);
    expect(revisionMatches('"old", "abc"', "abc")).toBe(true);
    expect(revisionMatches("*", "abc")).toBe(true);
    expect(revisionMatches('"abcd"', "abc")).toBe(false);
    expect(revisionMatches("", "abc")).toBe(false);
    expect(revisionMatches(undefined, "abc")).toBe(false);
  });
});

describe("getEndpointState", () => {
  const endpoint = (over: Record<string, unknown> = {}) => ({
    hostEnforcementMode: "monitor",
    boundUserKey: "alice@corp.example.test",
    boundUserName: "Alice A",
    tags: [
      { tagId: "t-web", reasons: ["group cn=web", 7, null], tag: { name: "web", enabled: true } },
      { tagId: "t-old", reasons: ["OU ou=old"], tag: { name: "old", enabled: false } },
      { tagId: "t-app", reasons: "not-an-array", tag: { name: "app", enabled: true } },
    ],
    ...over,
  });

  it("returns names, reasons, mode and the bound user's display name", async () => {
    h.prisma.endpoint.findUnique.mockResolvedValue(endpoint());
    h.resolve.mockResolvedValue([POLICY]);
    const state = await getEndpointState("ep-1");
    expect(state.tags).toEqual([{ name: "app", reasons: [] }, { name: "web", reasons: ["group cn=web"] }]);
    expect(state.policies).toEqual([POLICY]);
    expect(state.hostEnforcementMode).toBe("monitor");
    expect(state.boundUser).toBe("Alice A");
    expect(state.revision).toBe(computeRevision(state));
    expect(JSON.stringify(state)).not.toMatch(/t-web|t-app|tagId/);
  });

  it("a disabled tag is not shown and does not pull its policies in", async () => {
    h.prisma.endpoint.findUnique.mockResolvedValue(endpoint());
    await getEndpointState("ep-1");
    expect(h.resolve).toHaveBeenCalledWith(["t-web", "t-app"]);
  });

  it("a host that enforces nothing learns no other endpoint's address", async () => {
    h.prisma.endpoint.findUnique.mockResolvedValue(endpoint());
    // It is only the SOURCE of this policy, and that one is Fortinet-only.
    h.resolve.mockResolvedValue([POLICY, { ...POLICY, name: "fw-only", srcTag: "admins", targets: "fortinet", role: "destination" }]);
    const state = await getEndpointState("ep-1");
    expect(state.peers).toEqual({});
    expect(h.peers).not.toHaveBeenCalled();
  });

  it("a destination host gets the peer set of each source tag it enforces against, and the always-allow list", async () => {
    h.prisma.endpoint.findUnique.mockResolvedValue(endpoint());
    h.resolve.mockResolvedValue([{ ...POLICY, srcTag: "admins", dstTag: "web", role: "destination", targets: "host" }]);
    h.alwaysAllow.mockResolvedValueOnce(["10.20.0.0/24"]);
    const state = await getEndpointState("ep-1");
    expect(h.peers).toHaveBeenCalledWith(["admins"]);
    expect(state.peers).toEqual({ admins: ["10.0.0.5"] });
    expect(state.alwaysAllow).toEqual(["10.20.0.0/24"]);
    expect(state.revision).toBe(computeRevision(state));
  });

  it("omits boundUser when nobody is bound and 404s an unknown endpoint", async () => {
    h.prisma.endpoint.findUnique.mockResolvedValue(endpoint({ boundUserKey: null, boundUserName: null, tags: [] }));
    const state = await getEndpointState("ep-1");
    expect("boundUser" in state).toBe(false);
    expect(state.tags).toEqual([]);

    h.prisma.endpoint.findUnique.mockResolvedValue(null);
    await expect(getEndpointState("nope")).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("asks only for the endpoint the caller names, with a tight select", async () => {
    h.prisma.endpoint.findUnique.mockResolvedValue(endpoint());
    await getEndpointState("ep-9");
    const arg = h.prisma.endpoint.findUnique.mock.calls[0][0];
    expect(arg.where).toEqual({ id: "ep-9" });
    expect(Object.keys(arg.select).sort()).toEqual(["boundUserKey", "boundUserName", "hostEnforcementMode", "tags"]);
  });
});

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() {}
  terminate() {}
  ping() {}
}

describe("refresh-state", () => {
  it("is a body-less nudge that reaches only attached agents", () => {
    const ws = new FakeWs();
    attach("ep-s1", ws as any, () => {});
    expect(refreshState("ep-s1")).toBe(true);
    expect(ws.sent.at(-1)).toEqual({ type: "refresh-state", id: "", payload: {} });
    expect(refreshState("not-attached")).toBe(false);
    detach("ep-s1", "test");
  });

  it("publishStateRefresh pushes locally and NOTIFYs the other processes once per distinct id", async () => {
    const ws = new FakeWs();
    attach("ep-s2", ws as any, () => {});
    await publishStateRefresh(["ep-s2", "ep-s2", "", "ep-elsewhere"]);
    expect(ws.sent.filter((f) => f.type === "refresh-state")).toHaveLength(1);
    expect(h.prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const payload = h.prisma.$executeRaw.mock.calls[0].at(-1);
    expect(payload).toBe("state:ep-s2,ep-elsewhere");
    detach("ep-s2", "test");
  });

  it("publishes nothing for an empty list, and a NOTIFY failure never throws", async () => {
    await publishStateRefresh([]);
    expect(h.prisma.$executeRaw).not.toHaveBeenCalled();
    h.prisma.$executeRaw.mockRejectedValueOnce(new Error("db down"));
    await expect(publishStateRefresh(["ep-x"])).resolves.toBeUndefined();
  });

  it("fans a tag change out in ONE query with a tight select, ignoring 'any' sides", async () => {
    h.prisma.endpointTag.findMany.mockResolvedValue(Array.from({ length: 2000 }, (_, i) => ({ endpointId: `ep-${i}` })));
    await publishStateRefreshForTags(["t-web", null, undefined, "t-web", "t-db"]);
    expect(h.prisma.endpointTag.findMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.endpointTag.findMany.mock.calls[0][0]).toEqual({ where: { tagId: { in: ["t-web", "t-db"] } }, select: { endpointId: true }, distinct: ["endpointId"] });
    // 2000 ids do not fit one NOTIFY (8000-byte cap) — they are chunked, and
    // every id lands in exactly one chunk.
    const payloads = h.prisma.$executeRaw.mock.calls.map((c) => String(c.at(-1)));
    expect(payloads.length).toBeGreaterThan(1);
    for (const p of payloads) expect(p.length).toBeLessThan(8000);
    const ids = payloads.flatMap((p) => p.replace(/^state:/, "").split(","));
    expect(new Set(ids).size).toBe(2000);
    expect(ids).toHaveLength(2000);

    h.prisma.endpointTag.findMany.mockClear();
    await publishStateRefreshForTags([null, undefined]);
    expect(h.prisma.endpointTag.findMany).not.toHaveBeenCalled();
  });
});
