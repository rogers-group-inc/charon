/**
 * tests/integration/alertRenameFollow.test.ts
 *
 * Polaris business rule 134, carried by Charon rule 22: an open alert follows
 * its endpoint's rename. Polaris hooked every Asset write through a src/db.ts
 * extension; Charon has one rename path — the agent heartbeat reporting a new
 * hostname — so the follow is called from that emit site (recordHeartbeat,
 * beside its endpoint.hostname_changed Event). Cleared alerts keep the
 * fire-time name, and so does an alert whose subject is not the endpoint.
 */

import { afterAll, beforeEach, expect, it } from "vitest";
import { prisma } from "../../src/db.js";
import { dbDescribe } from "./_helpers.js";
import { followAssetRename } from "../../src/services/alertRenameService.js";
import { recordHeartbeat } from "../../src/services/agentHeartbeatService.js";

const HOST = "rename-follow-test";
const OLD = `${HOST}-old.example.com`;
const NEW = `${HOST}-new.example.com`;

async function wipe(): Promise<void> {
  const eps = await prisma.endpoint.findMany({ where: { hostname: { startsWith: HOST } }, select: { id: true } });
  if (eps.length) {
    const ids = eps.map((e) => e.id);
    await prisma.notification.deleteMany({ where: { assetId: { in: ids } } });
    await prisma.event.deleteMany({ where: { resourceId: { in: ids } } });
    await prisma.endpoint.deleteMany({ where: { id: { in: ids } } });
  }
}

async function alert(endpointId: string, data: Record<string, unknown> = {}): Promise<string> {
  const n = await prisma.notification.create({
    data: {
      assetId: endpointId, assetHostname: OLD, severity: "critical", message: `${OLD} is non-compliant`,
      templateCtx: { asset: OLD, message: `${OLD} is non-compliant` }, ...data,
    } as never,
  });
  return n.id;
}

dbDescribe("open alerts follow an endpoint rename (polaris rule 134)", () => {
  let endpointId = "";

  beforeEach(async () => {
    await wipe();
    const e = await prisma.endpoint.create({ data: { hostname: OLD, status: "online" } });
    endpointId = e.id;
  });

  afterAll(wipe);

  it("a heartbeat reporting a new hostname renames the endpoint's open alert", async () => {
    const open = await alert(endpointId);
    await recordHeartbeat(endpointId, { hostname: NEW }, "192.0.2.10");
    const n = await prisma.notification.findUniqueOrThrow({ where: { id: open } });
    expect(n.assetHostname).toBe(NEW);
    expect(n.message).toBe(`${NEW} is non-compliant`);
    expect(n.templateCtx).toEqual({ asset: NEW, message: `${NEW} is non-compliant` });
    // The rename is audited by the heartbeat's own Event.
    const ev = await prisma.event.findFirst({ where: { action: "endpoint.hostname_changed", resourceId: endpointId } });
    expect(ev?.details).toMatchObject({ from: OLD, to: NEW });
  });

  it("leaves cleared alerts and alerts named for something else", async () => {
    const cleared = await alert(endpointId, { cleared: true, clearedAt: new Date() });
    const fold = await alert(endpointId, { assetHostname: "Laptops (3 endpoints)", message: `3 endpoints non-compliant — ${OLD}, a, b` });
    expect(await followAssetRename(endpointId, OLD, NEW)).toBe(0);
    const c = await prisma.notification.findUniqueOrThrow({ where: { id: cleared } });
    expect(c.assetHostname).toBe(OLD);
    expect(c.message).toBe(`${OLD} is non-compliant`);
    const f = await prisma.notification.findUniqueOrThrow({ where: { id: fold } });
    expect(f.assetHostname).toBe("Laptops (3 endpoints)");
    expect(f.message).toBe(`3 endpoints non-compliant — ${OLD}, a, b`);
  });

  it("a heartbeat that keeps the name touches nothing", async () => {
    const open = await alert(endpointId, { message: "custom text" });
    await recordHeartbeat(endpointId, { hostname: OLD }, "192.0.2.10");
    expect(await followAssetRename(endpointId, OLD, OLD)).toBe(0);
    const n = await prisma.notification.findUniqueOrThrow({ where: { id: open } });
    expect(n.assetHostname).toBe(OLD);
    expect(n.message).toBe("custom text");
  });
});
