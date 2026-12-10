/**
 * tests/integration/conflictService.test.ts — the Conflicts panel against a
 * real database: the duplicate-hostname GROUP BY (case-insensitive, revoked
 * endpoints excluded), "mine" through invitation codes / deployments /
 * policies, the badge count in the account's stored scope, and the routes
 * (GET /, /count, /scope, PUT /scope; an API bearer always counts all).
 */

import { it, expect, vi, beforeEach, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { dbDescribe, dbReachable } from "./_helpers.js";

vi.mock("../../src/jobs.js", () => ({ publish: vi.fn(async () => "job"), QUEUES: { enforcementSync: "charon.enforcement-sync" } }));
vi.mock("../../src/api/middleware/permissions.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

const { prisma } = await import("../../src/db.js");
const { listConflicts, countConflicts } = await import("../../src/services/conflictService.js");
const { default: conflictsRouter } = await import("../../src/api/routes/conflicts.js");
const { errorHandler } = await import("../../src/api/middleware/errorHandler.js");

const TAG = "conflict-svc-test";
const ALICE = `${TAG}-alice`;
const BOB = `${TAG}-bob`;

let caller: { session?: any; apiToken?: any } = {};
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { Object.assign(req, caller); next(); });
app.use("/api/v1/conflicts", conflictsRouter);
app.use(errorHandler);

async function wipe() {
  await prisma.enforcementState.deleteMany({ where: { objectName: { startsWith: `charon-${TAG}` } } });
  await prisma.integration.deleteMany({ where: { name: { startsWith: TAG } } });
  await prisma.endpoint.deleteMany({ where: { hostname: { contains: TAG, mode: "insensitive" } } });
  await prisma.invitationCode.deleteMany({ where: { createdBy: { in: [ALICE, BOB] } } });
  await prisma.policy.deleteMany({ where: { name: { startsWith: TAG } } });
  await prisma.user.deleteMany({ where: { username: { in: [ALICE, BOB] } } });
}

afterAll(async () => {
  if (dbReachable) await prisma.role.deleteMany({ where: { name: `${TAG}-role` } });
});

async function endpoint(hostname: string, owner: string | null, status: "online" | "revoked" = "online") {
  const code = owner
    ? await prisma.invitationCode.create({ data: { codeHash: `h-${Math.random()}`, codePrefix: "TEST", createdBy: owner } })
    : null;
  return prisma.endpoint.create({ data: { hostname, status, invitationCodeId: code?.id ?? null } });
}

dbDescribe("conflictService against the database", () => {
  let aliceId = "";

  beforeEach(async () => {
    await wipe();
    // A throwaway role: the test DB need not be seeded.
    const role = await prisma.role.upsert({ where: { name: `${TAG}-role` }, update: {}, create: { name: `${TAG}-role` } });
    aliceId = (await prisma.user.create({ data: { username: ALICE, roleId: role.id } })).id;
    await prisma.user.create({ data: { username: BOB, roleId: role.id } });

    // Duplicates: a case-insensitive pair owned by alice, a pair owned by bob,
    // and a pair where one is revoked (not a conflict).
    await endpoint(`${TAG}-a.example.com`, ALICE);
    await endpoint(`${TAG.toUpperCase()}-A.EXAMPLE.COM`, null);
    await endpoint(`${TAG}-b.example.com`, BOB);
    await endpoint(`${TAG}-b.example.com`, null);
    await endpoint(`${TAG}-c.example.com`, ALICE);
    await endpoint(`${TAG}-c.example.com`, null, "revoked");

    // Enforcement: alice's endpoint errored; bob's policy drifted; an in-sync row.
    const intg = await prisma.integration.create({ data: { type: "fortigate", name: `${TAG} fgt` } });
    const aliceEp = await prisma.endpoint.findFirstOrThrow({ where: { hostname: `${TAG}-a.example.com` } });
    await prisma.policy.create({ data: { name: `${TAG}-web`, createdBy: BOB } });
    await prisma.enforcementState.createMany({ data: [
      { integrationId: intg.id, objectType: "addrgrp", objectName: `charon-${TAG}-staff`, endpointId: aliceEp.id, status: "error", lastError: "timeout", desired: { op: "add-member" } },
      { integrationId: intg.id, objectType: "policy", objectName: `charon-${TAG}-web`, status: "drift" },
      { integrationId: intg.id, objectType: "address", objectName: `charon-${TAG}-ok`, endpointId: aliceEp.id, status: "in_sync" },
    ] });
  });

  afterAll(wipe);

  const mineOf = (cs: { id: string; objectName: string | null }[]) => cs.filter((c) => c.id.includes(TAG) || (c.objectName ?? "").includes(TAG));

  it("finds case-insensitive duplicate hostnames among non-revoked endpoints", async () => {
    const { conflicts } = await listConflicts({ kind: "duplicate_endpoint" });
    const ours = mineOf(conflicts).map((c) => c.id).sort();
    expect(ours).toEqual([`dup:${TAG}-a.example.com`, `dup:${TAG}-b.example.com`]);
    const a = conflicts.find((c) => c.id === `dup:${TAG}-a.example.com`)!;
    expect(a.endpoints).toHaveLength(2);
    expect(a.summary).toContain("2 endpoints report the hostname");
  });

  it("lists drift / error enforcement rows, not in-sync ones", async () => {
    const { conflicts } = await listConflicts();
    const kinds = mineOf(conflicts).filter((c) => c.kind !== "duplicate_endpoint").map((c) => [c.objectName, c.kind, c.retryable]);
    expect(kinds).toEqual(expect.arrayContaining([
      [`charon-${TAG}-staff`, "enforcement_error", true],
      [`charon-${TAG}-web`, "enforcement_drift", false],
    ]));
    expect(kinds).toHaveLength(2);
  });

  it("mine: alice owns her endpoint's error and her duplicate; bob owns his policy and his duplicate", async () => {
    const alice = (await listConflicts({ mine: ALICE })).conflicts.map((c) => c.id.startsWith("dup:") ? c.id : c.objectName).sort();
    expect(alice).toEqual([`charon-${TAG}-staff`, `dup:${TAG}-a.example.com`]);
    const bob = (await listConflicts({ mine: BOB })).conflicts.map((c) => c.id.startsWith("dup:") ? c.id : c.objectName).sort();
    expect(bob).toEqual([`charon-${TAG}-web`, `dup:${TAG}-b.example.com`]);
    expect(await countConflicts(ALICE)).toBe(2);
    expect(await countConflicts(BOB)).toBe(2);
    expect(await countConflicts(null)).toBeGreaterThanOrEqual(4);
  });

  it("routes: count follows the stored scope; a bearer always counts all; PUT stores the choice", async () => {
    caller = { session: { userId: aliceId, username: ALICE } };
    expect((await request(app).get("/api/v1/conflicts/scope")).body).toEqual({ scope: "all" });
    const put = await request(app).put("/api/v1/conflicts/scope").send({ scope: "mine" });
    expect(put.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: aliceId } })).conflictScope).toBe("mine");
    expect((await request(app).get("/api/v1/conflicts/count")).body).toEqual({ count: 2, scope: "mine" });
    expect((await request(app).put("/api/v1/conflicts/scope").send({ scope: "everything" })).status).toBe(400);

    const all = await countConflicts(null);
    caller = { apiToken: { id: "t", name: "ci", roleId: "r", scopes: [] } };
    expect((await request(app).get("/api/v1/conflicts/count")).body).toEqual({ count: all, scope: "all" });
    // A bearer has no account to keep a choice on, and owns nothing.
    expect((await request(app).put("/api/v1/conflicts/scope").send({ scope: "mine" })).status).toBe(400);
    expect((await request(app).get("/api/v1/conflicts?mine=1")).body).toEqual({ conflicts: [], total: 0, mine: true });
  });

  it("routes: POST /:id/retry queues a retryable row and refuses a policy row", async () => {
    caller = { session: { userId: aliceId, username: ALICE } };
    const rows = await prisma.enforcementState.findMany({ where: { objectName: { in: [`charon-${TAG}-staff`, `charon-${TAG}-web`] } } });
    const staff = rows.find((r) => r.objectType === "addrgrp")!;
    const web = rows.find((r) => r.objectType === "policy")!;
    expect((await request(app).post(`/api/v1/conflicts/${staff.id}/retry`)).body).toEqual({ queued: true });
    expect((await request(app).post(`/api/v1/conflicts/${web.id}/retry`)).status).toBe(409);
    expect((await request(app).post("/api/v1/conflicts/not-a-uuid/retry")).status).toBe(400);
  });
});
