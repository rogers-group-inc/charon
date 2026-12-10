/**
 * tests/integration/enforcementNotifyPolicy.test.ts — business rule 23 against
 * the real test DB: the install's "require an email for every
 * enforcement-mode change" policy, through the integrations route (PATCH
 * /:id/enforcement) and the policy routes.
 *
 *   - the policy is read at enforcement:read and changed at fullwrite only;
 *     the picker catalogue goes only to an editor
 *   - with the policy on and naming nobody, a change sent with no recipients
 *     is refused 400 and the mode stays exactly as it was (nothing written,
 *     no `enforcement.mode.changed` Event)
 *   - with the policy naming someone, the same change goes through, takes the
 *     policy's To, and writes the mode exactly as without a policy
 *   - with no email channel the change still stands: the failed send is a
 *     warning Event, never a rollback
 *
 * Mounting: the routers on a bare express app with the permission middleware
 * replaced by a per-test grant table and a stub session.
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
const { default: integrationsRouter } = await import("../../src/api/routes/integrations.js");
const { default: enforcementNotifyRouter } = await import("../../src/api/routes/enforcementNotify.js");
const { errorHandler } = await import("../../src/api/middleware/errorHandler.js");
const { invalidateOperationNotifyPolicyCache, OPERATION_NOTIFY_POLICY_KEY } = await import("../../src/services/operationNotifyService.js");

const NAME = "charon-rule23-test-fw";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.session = { userId: "u-rule23", username: "rule23-operator" }; next(); });
app.use("/api/v1/integrations", integrationsRouter);
app.use("/api/v1/enforcement-notify", enforcementNotifyRouter);
app.use(errorHandler);

async function wipe() {
  await prisma.integration.deleteMany({ where: { name: NAME } });
  await prisma.setting.deleteMany({ where: { key: OPERATION_NOTIFY_POLICY_KEY } });
  await prisma.event.deleteMany({ where: { OR: [{ resourceName: NAME }, { resourceName: OPERATION_NOTIFY_POLICY_KEY }] } });
  invalidateOperationNotifyPolicyCache();
}

async function makeIntegration() {
  return prisma.integration.create({ data: { type: "fortigate", name: NAME, config: {} as never } });
}

/** The fire-and-forget email settles after the response; wait for its Event. */
async function eventually<T>(fn: () => Promise<T | null>, ms = 3000): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

dbDescribe("rule 23 — the enforcement-change notification policy", () => {
  beforeEach(async () => {
    h.grants = { integrations: "read", enforcement: "fullwrite" };
    await wipe();
  });
  afterAll(wipe);

  it("is read at enforcement:read, changed at fullwrite; the catalogue only to an editor", async () => {
    h.grants = { enforcement: "read" };
    const r = await request(app).get("/api/v1/enforcement-notify/policy");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ policy: { required: false, recipients: null }, canEdit: false });
    expect((await request(app).put("/api/v1/enforcement-notify/policy").send({ required: true })).status).toBe(403);
    expect((await request(app).get("/api/v1/enforcement-notify/defaults")).status).toBe(403);

    h.grants = { enforcement: "fullwrite" };
    const put = await request(app).put("/api/v1/enforcement-notify/policy").send({ required: true, recipients: { to: { addresses: ["Board@Example.com"] } } });
    expect(put.status).toBe(200);
    expect(put.body.policy).toEqual({ required: true, recipients: { to: { addresses: ["board@example.com"] }, cc: null, bcc: null } });
    const editor = await request(app).get("/api/v1/enforcement-notify/policy");
    expect(editor.body.canEdit).toBe(true);
    expect(Array.isArray(editor.body.users)).toBe(true);
    expect(await prisma.event.count({ where: { action: "setting.operation_notify_policy_updated" } })).toBe(1);
  });

  it("on and naming nobody: a change with no recipients is refused and nothing is written", async () => {
    const integ = await makeIntegration();
    await request(app).put("/api/v1/enforcement-notify/policy").send({ required: true, recipients: null }).expect(200);
    const r = await request(app).patch(`/api/v1/integrations/${integ.id}/enforcement`).send({ mode: "enforce" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/requires an email notification/);
    expect((await prisma.integration.findUnique({ where: { id: integ.id } }))!.enforcementMode).toBe("dry_run");
    expect(await prisma.event.count({ where: { action: "enforcement.mode.changed", resourceId: integ.id } })).toBe(0);
  });

  it("on with a list: the change goes through exactly as without a policy, to the policy's To; a failed send never rolls it back", async () => {
    const integ = await makeIntegration();
    await request(app).put("/api/v1/enforcement-notify/policy").send({ required: true, recipients: { to: { addresses: ["board@example.com"] } } }).expect(200);
    const r = await request(app).patch(`/api/v1/integrations/${integ.id}/enforcement`).send({ mode: "enforce" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, mode: "enforce", changed: true, notified: ["board@example.com"] });
    expect((await prisma.integration.findUnique({ where: { id: integ.id } }))!.enforcementMode).toBe("enforce");
    expect(await prisma.event.count({ where: { action: "enforcement.mode.changed", resourceId: integ.id } })).toBe(1);
    // charon_test has no email channel: the send fails AFTER the write, as a warning.
    if ((await prisma.notificationChannel.count({ where: { enabled: true, type: { in: ["smtp", "oauth_m365"] } } })) === 0) {
      const ev = await eventually(() => prisma.event.findFirst({ where: { action: "enforcement.mode.email_failed", resourceId: integ.id } }));
      expect(ev?.level).toBe("warning");
      expect((await prisma.integration.findUnique({ where: { id: integ.id } }))!.enforcementMode).toBe("enforce");
    }

    // Back to dry-run with recipients of its own; a no-op change writes nothing.
    await request(app).patch(`/api/v1/integrations/${integ.id}/enforcement`).send({ mode: "dry_run", notify: { to: { addresses: ["ops@example.com"] }, channelIds: [] } }).expect(200);
    const again = await request(app).patch(`/api/v1/integrations/${integ.id}/enforcement`).send({ mode: "dry_run" });
    expect(again.body).toMatchObject({ changed: false, notified: [] });
    expect(await prisma.event.count({ where: { action: "enforcement.mode.changed", resourceId: integ.id } })).toBe(2);
  });

  it("off: a change with no recipients goes as asked and emails nobody", async () => {
    const integ = await makeIntegration();
    const r = await request(app).patch(`/api/v1/integrations/${integ.id}/enforcement`).send({ mode: "enforce" });
    expect(r.body).toMatchObject({ changed: true, notified: [] });
    expect((await prisma.integration.findUnique({ where: { id: integ.id } }))!.enforcementMode).toBe("enforce");
  });
});
