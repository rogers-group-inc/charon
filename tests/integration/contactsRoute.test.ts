/**
 * tests/integration/contactsRoute.test.ts — the address book (rule 22(l))
 * against the real test DB: the contacts router, contactService and the
 * migration's `contacts` table together.
 *
 *   - create stamps createdBy with the actor and refuses a duplicate address
 *     (the unique index on the lower-cased email)
 *   - the ownership gate: write edits only your own rows, fullwrite anyone's
 *     (polaris rule 43(c))
 *   - search unions Charon users and contacts
 *   - preview and the fire-time resolver read real Endpoint rows, and the
 *     resolver never needs more than the one endpoint
 *   - the endpoint pin search needs endpoints:read as well
 *
 * Mounting: the contacts router on a bare express app with the permission
 * middleware replaced by a per-test grant table and a stub session.
 */

import { it, expect, vi, beforeEach, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { dbDescribe } from "./_helpers.js";

const h = vi.hoisted(() => ({ grants: {} as Record<string, string>, username: "contact-op-a" }));
const ORDER = ["none", "read", "write", "fullwrite"];
vi.mock("../../src/api/middleware/permissions.js", () => ({
  requirePermission: (key: string, level: string) => (_req: any, res: any, next: any) => {
    if (ORDER.indexOf(h.grants[key] ?? "none") < ORDER.indexOf(level)) return res.status(403).json({ error: "forbidden" });
    next();
  },
  hasPermission: (_req: any, key: string, level: string) => ORDER.indexOf(h.grants[key] ?? "none") >= ORDER.indexOf(level),
}));

const { prisma } = await import("../../src/db.js");
const { default: contactsRouter } = await import("../../src/api/routes/contacts.js");
const { errorHandler } = await import("../../src/api/middleware/errorHandler.js");
const { resolveContactEmailsForAsset, bumpContactCache } = await import("../../src/services/contactService.js");

const DOMAIN = "@contacts-it.example.test";
const HOST_PREFIX = "contacts-it-";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.session = { userId: "u-" + h.username, username: h.username }; next(); });
app.use("/api/v1/contacts", contactsRouter);
app.use(errorHandler);

async function wipe() {
  await prisma.contact.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  await prisma.endpoint.deleteMany({ where: { hostname: { startsWith: HOST_PREFIX } } });
  await prisma.event.deleteMany({ where: { resourceType: "contact", resourceName: { endsWith: DOMAIN } } });
  bumpContactCache();
}

dbDescribe("/api/v1/contacts against the database", () => {
  beforeEach(async () => {
    h.grants = { contacts: "write", endpoints: "read" };
    h.username = "contact-op-a";
    await wipe();
  });
  afterAll(wipe);

  it("creates a contact owned by the actor, lower-cased, and refuses a duplicate", async () => {
    const res = await request(app).post("/api/v1/contacts").send({ email: "NOC" + DOMAIN, name: "NOC" });
    expect(res.status).toBe(201);
    expect(res.body.contact).toMatchObject({ email: "noc" + DOMAIN, createdBy: "contact-op-a", origin: "manual" });
    const ev = await prisma.event.findFirst({ where: { action: "contact.created", resourceName: "noc" + DOMAIN } });
    expect(ev?.actor).toBe("contact-op-a");

    const dup = await request(app).post("/api/v1/contacts").send({ email: "noc" + DOMAIN });
    expect(dup.status).toBe(409);
  });

  it("lets write edit only the caller's own rows, and fullwrite anyone's", async () => {
    const mine = (await request(app).post("/api/v1/contacts").send({ email: "mine" + DOMAIN })).body.contact;
    h.username = "contact-op-b";
    const theirs = (await request(app).post("/api/v1/contacts").send({ email: "theirs" + DOMAIN })).body.contact;

    h.username = "contact-op-a";
    expect((await request(app).put(`/api/v1/contacts/${mine.id}`).send({ email: "mine" + DOMAIN, name: "Mine" })).status).toBe(200);
    expect((await request(app).put(`/api/v1/contacts/${theirs.id}`).send({ email: "theirs" + DOMAIN, name: "X" })).status).toBe(403);
    expect((await request(app).delete(`/api/v1/contacts/${theirs.id}`)).status).toBe(403);

    h.grants.contacts = "fullwrite";
    expect((await request(app).delete(`/api/v1/contacts/${theirs.id}`)).status).toBe(204);
    expect(await prisma.contact.findUnique({ where: { id: theirs.id } })).toBeNull();
  });

  it("refuses writes to a read-only caller", async () => {
    h.grants.contacts = "read";
    expect((await request(app).post("/api/v1/contacts").send({ email: "ro" + DOMAIN })).status).toBe(403);
    expect((await request(app).get("/api/v1/contacts")).status).toBe(200);
  });

  it("lists a page with its unpaged total and finds contacts through search", async () => {
    await request(app).post("/api/v1/contacts").send({ email: "night-shift" + DOMAIN, name: "Night Shift" });
    await request(app).post("/api/v1/contacts").send({ email: "day-shift" + DOMAIN, name: "Day Shift" });
    const list = await request(app).get("/api/v1/contacts").query({ q: "shift", limit: 1 });
    expect(list.status).toBe(200);
    expect(list.body.contacts).toHaveLength(1);
    expect(list.body.total).toBeGreaterThanOrEqual(2);
    expect(list.body.directorySources).toEqual([]);

    const search = await request(app).get("/api/v1/contacts/search").query({ q: "night shift" });
    expect(search.status).toBe(200);
    expect(search.body.entries.map((e: { email: string }) => e.email)).toContain("night-shift" + DOMAIN);
  });

  it("previews and resolves responsible contacts from real endpoint rows", async () => {
    const linux = await prisma.endpoint.create({ data: { hostname: HOST_PREFIX + "lnx", osPlatform: "linux", status: "online" } });
    const win = await prisma.endpoint.create({ data: { hostname: HOST_PREFIX + "win", osPlatform: "windows", status: "online" } });
    await prisma.endpoint.create({ data: { hostname: HOST_PREFIX + "old", osPlatform: "linux", status: "revoked" } });

    const cond = { op: "and", children: [{ field: "os", operator: "equals", value: "linux" }] };
    const preview = await request(app).post("/api/v1/contacts/preview").send({ assetCondition: cond });
    expect(preview.status).toBe(200);
    const ours = preview.body.sample.filter((s: { hostname: string }) => s.hostname.startsWith(HOST_PREFIX));
    expect(ours.map((s: { hostname: string }) => s.hostname)).toEqual([HOST_PREFIX + "lnx"]);
    expect(preview.body.unmonitoredCount).toBeGreaterThanOrEqual(1);

    await request(app).post("/api/v1/contacts").send({ email: "linux-team" + DOMAIN, assetCondition: cond });
    await request(app).post("/api/v1/contacts").send({ email: "pinned" + DOMAIN, assetIds: [win.id] });
    await request(app).post("/api/v1/contacts").send({ email: "address-only" + DOMAIN });
    bumpContactCache();

    const forLinux = (await resolveContactEmailsForAsset(linux.id)).filter((e) => e.endsWith(DOMAIN));
    expect(forLinux).toEqual(["linux-team" + DOMAIN]);
    const forWin = (await resolveContactEmailsForAsset(win.id)).filter((e) => e.endsWith(DOMAIN));
    expect(forWin).toEqual(["pinned" + DOMAIN]);
  });

  it("rejects a malformed device filter with a 400", async () => {
    const res = await request(app).post("/api/v1/contacts").send({
      email: "bad" + DOMAIN,
      assetCondition: { op: "and", children: [{ field: "os", operator: "inCidr", value: "x" }] },
    });
    expect(res.status).toBe(400);
  });

  it("needs endpoints:read as well to search endpoints for pinning", async () => {
    await prisma.endpoint.create({ data: { hostname: HOST_PREFIX + "pin-me", status: "online" } });
    const ok = await request(app).get("/api/v1/contacts/endpoint-search").query({ q: HOST_PREFIX + "pin" });
    expect(ok.status).toBe(200);
    expect(ok.body.endpoints.map((e: { hostname: string }) => e.hostname)).toEqual([HOST_PREFIX + "pin-me"]);
    h.grants.endpoints = "none";
    expect((await request(app).get("/api/v1/contacts/endpoint-search").query({ q: "pin" })).status).toBe(403);
  });
});
