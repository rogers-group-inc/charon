/**
 * tests/unit/conflictService.test.ts — src/services/conflictService.ts.
 *
 * Charon's counterpart of polaris's conflictResolutionService suite. The
 * scope cases (normalizeConflictScope, get/setConflictScope) are polaris's
 * polaris rule 141(g) cases re-based (Charon rule 22(h)); the rest is Charon's own: ownership ("mine" =
 * the caller's invitation codes / deployments / policies), the badge count and
 * the enforcement retry. The DB-backed duplicate-hostname GROUP BY is covered
 * against a real database in tests/integration/conflictService.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

vi.mock("../../src/services/eventService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";

const h = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock("../../src/jobs.js", () => ({
  publish: h.publish,
  QUEUES: { enforcementSync: "charon.enforcement-sync" },
}));

import {
  normalizeConflictScope,
  getConflictScope,
  setConflictScope,
  ownedEndpointWhere,
  duplicateGroupIsMine,
  isRetryable,
  listConflicts,
  countConflicts,
  retryEnforcementConflict,
} from "../../src/services/conflictService.js";

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  h.publish.mockReset();
  h.publish.mockResolvedValue("job-1");
  stubbed(prisma.policy.findMany).mockResolvedValue([]);
  stubbed(prisma.enforcementState.findMany).mockResolvedValue([]);
  stubbed(prisma.enforcementState.count).mockResolvedValue(0);
  stubbed(prisma.$queryRaw).mockResolvedValue([]);
  stubbed(prisma.endpoint.findMany).mockResolvedValue([]);
});

describe("normalizeConflictScope", () => {
  it("only an exact 'mine' is mine; anything else is all (the safe side)", () => {
    expect(normalizeConflictScope("mine")).toBe("mine");
    for (const v of ["all", "MINE", "", null, undefined, 1, {}]) expect(normalizeConflictScope(v)).toBe("all");
  });
});

describe("get/setConflictScope", () => {
  it("reads the stored choice, and an unknown user reads all", async () => {
    stubbed(prisma.user.findUnique).mockResolvedValueOnce({ conflictScope: "mine" }).mockResolvedValueOnce(null);
    expect(await getConflictScope("u1")).toBe("mine");
    expect(await getConflictScope("nope")).toBe("all");
  });

  it("stores the normalised choice and writes no Event (a view preference)", async () => {
    stubbed(prisma.user.update).mockResolvedValueOnce({ conflictScope: "mine" });
    expect(await setConflictScope("u1", "mine")).toBe("mine");
    expect(vi.mocked(prisma.user.update).mock.calls[0][0]).toMatchObject({ where: { id: "u1" }, data: { conflictScope: "mine" } });
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });
});

describe("ownership", () => {
  it("an endpoint is mine through its invitation code or its deployment", () => {
    expect(ownedEndpointWhere("alice")).toEqual({
      OR: [
        { invitationCode: { is: { createdBy: "alice" } } },
        { deployment: { is: { createdBy: "alice" } } },
      ],
    });
  });

  it("a duplicate group is mine when ANY member is", () => {
    const m = (code: string | null, dep: string | null) => ({
      invitationCode: code ? { createdBy: code } : null,
      deployment: dep ? { createdBy: dep } : null,
    });
    expect(duplicateGroupIsMine([m("bob", null), m(null, "alice")], "alice")).toBe(true);
    expect(duplicateGroupIsMine([m("bob", null), m(null, null)], "alice")).toBe(false);
  });

  it("'mine' filters enforcement rows in the DB: owned endpoint OR a policy object the caller created", async () => {
    stubbed(prisma.policy.findMany).mockResolvedValue([{ name: "web-allow" }]);
    await countConflicts("alice");
    expect(vi.mocked(prisma.policy.findMany).mock.calls[0][0]).toMatchObject({ where: { createdBy: "alice" } });
    const where = stubbed(prisma.enforcementState.count).mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ["drift", "error"] });
    expect(where.OR).toEqual([
      { endpoint: { is: ownedEndpointWhere("alice") } },
      { objectType: "policy", objectName: { in: ["charon-web-allow"] } },
    ]);
  });

  it("a caller with no policies gets no policy arm (an empty `in` would match nothing anyway)", async () => {
    await countConflicts("alice");
    expect(stubbed(prisma.enforcementState.count).mock.calls[0][0].where.OR).toHaveLength(1);
  });
});

describe("countConflicts", () => {
  it("all = drift/error rows + duplicated hostname keys, without reading duplicate members", async () => {
    stubbed(prisma.enforcementState.count).mockResolvedValue(3);
    stubbed(prisma.$queryRaw).mockResolvedValue([{ key: "laptop-1.example.com" }, { key: "laptop-2.example.com" }]);
    expect(await countConflicts(null)).toBe(5);
    expect(prisma.endpoint.findMany).not.toHaveBeenCalled();
    expect(stubbed(prisma.enforcementState.count).mock.calls[0][0].where).toEqual({ status: { in: ["drift", "error"] } });
  });

  it("mine counts only the duplicate groups with an owned member", async () => {
    stubbed(prisma.$queryRaw).mockResolvedValue([{ key: "a.example.com" }, { key: "b.example.com" }]);
    const ep = (id: string, hostname: string, owner: string | null) => ({
      id, hostname, status: "online", lastSeenAt: null, createdAt: new Date(), updatedAt: new Date(),
      invitationCode: owner ? { createdBy: owner } : null, deployment: null,
    });
    stubbed(prisma.endpoint.findMany).mockResolvedValue([
      ep("1", "A.example.com", "alice"), ep("2", "a.example.com", null),
      ep("3", "b.example.com", "bob"), ep("4", "B.EXAMPLE.COM", null),
    ]);
    expect(await countConflicts("alice")).toBe(1);
  });
});

describe("listConflicts", () => {
  it("maps drift / error rows to cards and marks only endpoint deltas retryable", async () => {
    const at = new Date("2026-12-01T10:00:00Z");
    stubbed(prisma.enforcementState.findMany).mockResolvedValue([
      { id: "s1", integrationId: "i1", objectType: "addrgrp", objectName: "charon-staff", endpointId: "e1", status: "error", lastError: "timeout", updatedAt: at,
        integration: { name: "FGT lab" }, endpoint: { id: "e1", hostname: "laptop-1.example.com", status: "online", lastSeenAt: null, createdAt: at } },
      { id: "s2", integrationId: "i1", objectType: "policy", objectName: "charon-web-allow", endpointId: null, status: "drift", lastError: null, updatedAt: at,
        integration: { name: "FGT lab" }, endpoint: null },
    ]);
    const { conflicts, total } = await listConflicts();
    expect(total).toBe(2);
    expect(conflicts[0]).toMatchObject({ id: "s1", kind: "enforcement_error", summary: "charon-staff failed to apply on FGT lab", retryable: true, lastError: "timeout" });
    expect(conflicts[0].endpoints).toEqual([{ id: "e1", hostname: "laptop-1.example.com", status: "online", lastSeenAt: null, createdAt: at.toISOString() }]);
    expect(conflicts[1]).toMatchObject({ id: "s2", kind: "enforcement_drift", retryable: false, endpoints: [] });
    // Bounded.
    expect(typeof stubbed(prisma.enforcementState.findMany).mock.calls[0][0].take).toBe("number");
  });

  it("kind=duplicate_endpoint reads no enforcement rows", async () => {
    await listConflicts({ kind: "duplicate_endpoint" });
    expect(prisma.enforcementState.findMany).not.toHaveBeenCalled();
  });

  it("isRetryable needs an endpoint and an address / addrgrp object", () => {
    expect(isRetryable({ endpointId: "e", objectType: "address" })).toBe(true);
    expect(isRetryable({ endpointId: "e", objectType: "addrgrp" })).toBe(true);
    expect(isRetryable({ endpointId: null, objectType: "addrgrp" })).toBe(false);
    expect(isRetryable({ endpointId: "e", objectType: "policy" })).toBe(false);
  });
});

describe("retryEnforcementConflict", () => {
  const row = (o: Record<string, unknown> = {}) => ({
    id: "s1", integrationId: "i1", objectType: "addrgrp", objectName: "charon-staff", endpointId: "e1", status: "error",
    desired: { objectType: "addrgrp", objectName: "charon-staff", op: "add-member", detail: {} }, ...o,
  });

  it("re-queues the endpoint delta (an add for add-member) and audits it", async () => {
    stubbed(prisma.enforcementState.findUnique).mockResolvedValue(row());
    expect(await retryEnforcementConflict("s1", "alice")).toEqual({ queued: true });
    expect(h.publish).toHaveBeenCalledWith("charon.enforcement-sync", { endpointId: "e1", added: ["staff"], removed: [] });
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ action: "conflict.retry", resourceType: "enforcement_state", resourceId: "s1", actor: "alice" });
  });

  it("a remove-member row replays as a removal; an address row as an empty delta", async () => {
    stubbed(prisma.enforcementState.findUnique)
      .mockResolvedValueOnce(row({ desired: { op: "remove-member" } }))
      .mockResolvedValueOnce(row({ objectType: "address", objectName: "charon-ep-123", desired: { op: "ensure" } }));
    await retryEnforcementConflict("s1", "alice");
    await retryEnforcementConflict("s1", "alice");
    expect(h.publish.mock.calls[0][1]).toEqual({ endpointId: "e1", added: [], removed: ["staff"] });
    expect(h.publish.mock.calls[1][1]).toEqual({ endpointId: "e1", added: [], removed: [] });
  });

  it("404s a missing or already-resolved row, 409s a policy row, 503s with no queue", async () => {
    stubbed(prisma.enforcementState.findUnique).mockResolvedValueOnce(null);
    await expect(retryEnforcementConflict("x", "a")).rejects.toMatchObject({ httpStatus: 404 });
    stubbed(prisma.enforcementState.findUnique).mockResolvedValueOnce(row({ status: "in_sync" }));
    await expect(retryEnforcementConflict("x", "a")).rejects.toMatchObject({ httpStatus: 404 });
    stubbed(prisma.enforcementState.findUnique).mockResolvedValueOnce(row({ objectType: "policy", endpointId: null }));
    await expect(retryEnforcementConflict("x", "a")).rejects.toMatchObject({ httpStatus: 409 });
    stubbed(prisma.enforcementState.findUnique).mockResolvedValueOnce(row());
    h.publish.mockResolvedValueOnce(null);
    await expect(retryEnforcementConflict("x", "a")).rejects.toMatchObject({ httpStatus: 503 });
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });
});
