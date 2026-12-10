/**
 * tests/integration/alertAckRoute.test.ts
 *
 * `GET /api/v1/alerts/:id` — the read behind `/alert-ack.html`, the page an
 * emailed or pushed Acknowledge button opens — and the acknowledge write it
 * drives. Ported from polaris; the router runs against the real test DB.
 *
 *   - it is gated (a caller without alerts:read gets nothing) and does not
 *     capture the sibling POST paths /acknowledge and /clear
 *   - it 404s an unknown id
 *   - `requireAckNote` rides the payload flat, so the page knows how to ask
 *   - acknowledging records the caller, the note and the `source` provenance
 *     (on the row's acknowledgedVia and in the audit Event), and `source` is a
 *     CLOSED set
 *   - the note policy is refused by the WRITE, not by any form
 *
 * Not ported: polaris's region cases (404-not-403 outside the caller's
 * region, the admin-equivalent exemption) — Charon has no regions, so an
 * alerts:read caller reads every alert.
 *
 * Mounting: the notifications router on a bare express app with the
 * permission middleware replaced by a per-test grant table and a stub session
 * (the full app's login/CSRF path is covered by its own suites).
 */

import { it, expect, vi, beforeEach, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { dbDescribe } from "./_helpers.js";

const h = vi.hoisted(() => ({ grants: {} as Record<string, string> }));
const ORDER = ["none", "read", "write", "fullwrite"];
vi.mock("../../src/api/middleware/permissions.js", () => ({
  requirePermission: (key: string, level: string) => (_req: any, res: any, next: any) => {
    if (ORDER.indexOf(h.grants[key] ?? "none") < ORDER.indexOf(level)) return res.status(403).json({ error: "forbidden" });
    next();
  },
  hasPermission: (_req: any, key: string, level: string) => ORDER.indexOf(h.grants[key] ?? "none") >= ORDER.indexOf(level),
}));

const { prisma } = await import("../../src/db.js");
const { default: notificationsRouter } = await import("../../src/api/routes/notifications.js");
const { errorHandler } = await import("../../src/api/middleware/errorHandler.js");

const RULE_NAME = "charon-ack-test-rule";
const HOST = "ack-test-endpoint.example.com";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.session = { userId: "u-ack", username: "ack-operator" }; next(); });
app.use("/api/v1/alerts", notificationsRouter);
app.use(errorHandler);

async function makeAlert(over?: { requireAckNote?: boolean }) {
  const rule = await prisma.notificationRule.create({
    data: {
      name: `${RULE_NAME}-${Math.random().toString(36).slice(2, 8)}`,
      enabled: false, // never let the engine act on a fixture
      severity: "critical",
      requireAckNote: over?.requireAckNote === true,
      trigger: { type: "endpoint_state", field: "postureState", operator: "==", value: "noncompliant" } as never,
      scope: {} as never,
      actions: [] as never,
    },
  });
  return prisma.notification.create({
    data: { ruleId: rule.id, assetHostname: HOST, severity: "critical", message: `${HOST} is non-compliant` },
  });
}

async function wipe() {
  await prisma.notification.deleteMany({ where: { assetHostname: HOST } });
  await prisma.notificationRule.deleteMany({ where: { name: { startsWith: RULE_NAME } } });
  await prisma.event.deleteMany({ where: { action: "notification.acknowledged", actor: "ack-operator" } });
}

dbDescribe("GET /api/v1/alerts/:id + POST /acknowledge (the acknowledge page)", () => {
  beforeEach(async () => {
    h.grants = { alerts: "write" };
    await wipe();
  });
  afterAll(wipe);

  it("returns the alert with the flat ack-note policy and the rule name", async () => {
    const n = await makeAlert({ requireAckNote: true });
    const res = await request(app).get(`/api/v1/alerts/${n.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: n.id, assetHostname: HOST, requireAckNote: true, ownerKind: "rule" });
    expect(res.body.ruleName).toMatch(new RegExp(`^${RULE_NAME}`));
    expect(res.body).not.toHaveProperty("rule");
  });

  it("is gated — a caller without alerts:read gets nothing", async () => {
    const n = await makeAlert();
    h.grants = {};
    const res = await request(app).get(`/api/v1/alerts/${n.id}`);
    expect(res.status).toBe(403);
    expect(res.body).not.toHaveProperty("message");
  });

  it("404s an unknown id", async () => {
    const res = await request(app).get("/api/v1/alerts/00000000-0000-4000-8000-000000000000");
    expect(res.status).toBe(404);
  });

  it("does not capture the sibling POST routes", async () => {
    const n = await makeAlert();
    const ack = await request(app).post("/api/v1/alerts/acknowledge").send({ ids: [n.id] });
    expect(ack.status).toBe(200);
    expect(ack.body).toEqual({ acknowledged: 1 });
    // /clear is its own key: alerts:write alone does not clear.
    const clear = await request(app).post("/api/v1/alerts/clear").send({ ids: [n.id] });
    expect(clear.status).toBe(403);
  });

  it("records the caller, the note and the page's provenance", async () => {
    const n = await makeAlert();
    const res = await request(app)
      .post("/api/v1/alerts/acknowledge")
      .send({ ids: [n.id], note: "  on it  ", source: "ack_page" });
    expect(res.status).toBe(200);
    const row = await prisma.notification.findUniqueOrThrow({ where: { id: n.id } });
    expect(row).toMatchObject({ acknowledged: true, acknowledgedBy: "ack-operator", acknowledgeNote: "on it" });
    expect(row.acknowledgedVia).toEqual({ source: "ack_page" });
    const ev = await prisma.event.findFirst({ where: { action: "notification.acknowledged", actor: "ack-operator" }, orderBy: { timestamp: "desc" } });
    expect(ev?.details).toMatchObject({ ids: [n.id], source: "ack_page", hasNote: true });
  });

  it("refuses a source outside the closed set", async () => {
    const n = await makeAlert();
    const res = await request(app).post("/api/v1/alerts/acknowledge").send({ ids: [n.id], source: "email<script>" });
    expect(res.status).toBe(400);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: n.id } })).acknowledged).toBe(false);
  });

  it("refuses an empty note when the automation demands one", async () => {
    const n = await makeAlert({ requireAckNote: true });
    const res = await request(app).post("/api/v1/alerts/acknowledge").send({ ids: [n.id], note: "   " });
    expect(res.status).toBe(400);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: n.id } })).acknowledged).toBe(false);
  });

  it("an alertClear:write caller clears it", async () => {
    const n = await makeAlert();
    h.grants = { alerts: "read", alertClear: "write" };
    const res = await request(app).post("/api/v1/alerts/clear").send({ ids: [n.id] });
    expect(res.status).toBe(200);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: n.id } })).cleared).toBe(true);
  });
});
