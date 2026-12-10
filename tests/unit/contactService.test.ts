/**
 * tests/unit/contactService.test.ts — the address book (rule 22(l)), ported
 * from polaris and adapted to Charon (contacts own ENDPOINTS, no directory
 * sync, no legacy flat criteria, no adopt).
 *
 *   - normalizeContactEmail  — the write-side normalization the unique index
 *                              depends on (lower-case) plus its rejections.
 *   - searchAddressBook      — the union of Charon users and contacts, the
 *                              dedupe precedence (user beats contact on the
 *                              same address), multi-word and prefix-first
 *                              ranking, push counts.
 *   - resolveContactsForAsset — the FIRE-TIME path: unions pins with condition
 *                              matches, never double-counts, and never scans
 *                              the fleet — it loads exactly the one triggering
 *                              endpoint, and only when some contact carries a
 *                              condition.
 *   - normalizeContactCondition, writes, previewContactAssets, listContacts,
 *     deleteContact / updateContact guards, searchEndpointsForPin.
 *
 * prisma is stubbed — this is the pure/behavioral half, not persistence.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
vi.mock("../../src/services/eventService.js", (orig) =>
  import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";
import { bumpRecipientIndex } from "../../src/services/notificationRecipientService.js";

import {
  bumpContactCache,
  conditionMeansAllDevices,
  CONTACT_PAGE_MAX,
  createContact,
  deleteContact,
  updateContact,
  listContacts,
  normalizeContactCondition,
  normalizeContactEmail,
  previewContactAssets,
  resolveContactsForAsset,
  resolveContactEmailsForAsset,
  searchAddressBook,
  searchEndpointsForPin,
} from "../../src/services/contactService.js";

/** A condition tree in the stored (`assetCondition`) shape. */
const COND = (field: string, operator: string, value: string) => ({
  op: "and",
  children: [{ field, operator, value }],
});

const contactRow = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  email: "noc@example.test",
  name: "NOC",
  description: null,
  origin: "manual",
  kind: "person",
  jobTitle: null,
  department: null,
  phone: null,
  assetCondition: null,
  assetIds: [],
  createdBy: "operator1",
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

const endpointRow = (over: Record<string, unknown> = {}) => ({
  id: "e1",
  hostname: "ws-001",
  osPlatform: "windows",
  osVersion: "11",
  agentVersion: "1.0.0",
  status: "online",
  currentIp: "10.0.0.5",
  currentMac: null,
  boundUserKey: null,
  boundUserName: null,
  deviceFacts: null,
  postureState: "compliant",
  tags: [],
  ...over,
});

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  bumpContactCache();
  bumpRecipientIndex();
  stubbed(prisma.user.findMany).mockResolvedValue([]);
  stubbed(prisma.pushSubscription.groupBy).mockResolvedValue([]);
  stubbed(prisma.contact.findMany).mockResolvedValue([]);
});

describe("normalizeContactEmail", () => {
  it("trims and lower-cases so the unique index is case-insensitive", () => {
    expect(normalizeContactEmail("  NOC@Example.TEST ")).toBe("noc@example.test");
  });

  it("rejects blanks and malformed addresses", () => {
    expect(() => normalizeContactEmail("")).toThrow(/required/i);
    expect(() => normalizeContactEmail("   ")).toThrow(/required/i);
    expect(() => normalizeContactEmail("not-an-address")).toThrow(/not a valid email/i);
    expect(() => normalizeContactEmail("a@b")).toThrow(/not a valid email/i);
    expect(() => normalizeContactEmail("two words@example.test")).toThrow(/not a valid email/i);
  });

  it("rejects an over-long address before it reaches the column", () => {
    expect(() => normalizeContactEmail("a".repeat(315) + "@example.test")).toThrow(/too long/i);
  });
});

describe("searchAddressBook", () => {
  it("returns users and contacts together", async () => {
    stubbed(prisma.user.findMany).mockResolvedValue([
      { id: "u1", username: "jdoe", displayName: "Jane Doe", email: "jane@example.test" },
    ]);
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow()]);

    const out = await searchAddressBook("");
    expect(out.map((e) => e.email).sort()).toEqual(["jane@example.test", "noc@example.test"]);
    expect(out.find((e) => e.email === "jane@example.test")!.source).toBe("user");
    expect(out.find((e) => e.email === "noc@example.test")!.source).toBe("contact");
  });

  it("skips user accounts with no email — they cannot be an email recipient", async () => {
    stubbed(prisma.user.findMany).mockResolvedValue([
      { id: "u1", username: "svc", displayName: null, email: null },
    ]);
    expect(await searchAddressBook("")).toEqual([]);
  });

  it("dedupes on the address with the USER winning over the contact", async () => {
    stubbed(prisma.user.findMany).mockResolvedValue([
      { id: "u1", username: "jdoe", displayName: "Jane Doe", email: "jane@example.test" },
    ]);
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ id: "c9", email: "jane@example.test", name: "Jane (personal)" }),
    ]);
    const out = await searchAddressBook("");
    expect(out).toHaveLength(1);
    expect(out[0].source).toBe("user");
  });

  it("matches first, then dedupes: an account is found by the contact's name for its address", async () => {
    stubbed(prisma.user.findMany).mockResolvedValue([
      { id: "u1", username: "jsmith", displayName: null, email: "jsmith@example.test" },
    ]);
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ id: "c9", email: "JSmith@example.test", name: "John Smith" }),
    ]);
    const out = await searchAddressBook("John Smith");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: "user", id: "u1", name: "John Smith" });
  });

  it("matches every word in any order", async () => {
    stubbed(prisma.user.findMany).mockResolvedValue([
      { id: "u1", username: "u1", displayName: "Smith, John", email: "u1@example.test" },
      { id: "u2", username: "u2", displayName: null, email: "john.smith@example.test" },
      { id: "u3", username: "u3", displayName: "Jane Smith", email: "u3@example.test" },
    ]);
    const out = await searchAddressBook("john smith");
    expect(out.map((e) => e.id).sort()).toEqual(["u1", "u2"]);
  });

  it("asks the database for every word of a multi-word query, and only manual rows", async () => {
    await searchAddressBook("John Smith");
    const where = stubbed(prisma.contact.findMany).mock.calls[0][0].where;
    expect(where.AND).toHaveLength(2);
    expect(JSON.stringify(where.AND[0])).toContain('"contains":"john"');
    expect(JSON.stringify(where.AND[1])).toContain('"contains":"smith"');
    expect(where.origin).toBe("manual");
  });

  it("ranks prefix matches above interior ones", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ id: "c1", email: "jane.donovan@example.test", name: "Jane" }),
      contactRow({ id: "c2", email: "noc@example.test", name: "NOC" }),
    ]);
    const out = await searchAddressBook("no");
    expect(out.map((e) => e.email)).toEqual(["noc@example.test", "jane.donovan@example.test"]);
  });

  it("flags rows the caller owns so the picker can offer Edit", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ id: "c1", email: "a@example.test", createdBy: "operator1" }),
      contactRow({ id: "c2", email: "b@example.test", createdBy: "operator2" }),
    ]);
    const out = await searchAddressBook("", { callerUsername: "operator1" });
    expect(out.find((e) => e.id === "c1")!.owned).toBe(true);
    expect(out.find((e) => e.id === "c2")!.owned).toBe(false);
  });

  it("caps the result set", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue(
      Array.from({ length: 30 }, (_, i) => contactRow({ id: `c${i}`, email: `c${i}@example.test` })),
    );
    expect(await searchAddressBook("", { limit: 10 })).toHaveLength(10);
  });

  it("carries each account's enrolled push-device count, and only for accounts", async () => {
    stubbed(prisma.user.findMany).mockResolvedValue([
      { id: "u1", username: "jdoe", displayName: "Jane", email: "jane@example.test" },
    ]);
    stubbed(prisma.pushSubscription.groupBy).mockResolvedValue([{ userId: "u1", _count: { _all: 2 } }]);
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow()]);
    const out = await searchAddressBook("");
    expect(out.find((e) => e.source === "user")!.pushDevices).toBe(2);
    expect(out.find((e) => e.source === "contact")!.pushDevices).toBeUndefined();
  });
});

describe("resolveContactsForAsset", () => {
  it("returns nothing when no contact owns anything, without touching the endpoint table", async () => {
    expect(await resolveContactsForAsset("e1")).toEqual([]);
    expect(prisma.endpoint.findUnique).not.toHaveBeenCalled();
  });

  it("loads only contacts that could own an endpoint", async () => {
    await resolveContactsForAsset("e1");
    const where = stubbed(prisma.contact.findMany).mock.calls[0][0].where;
    expect(where.OR).toHaveLength(2);
    expect(where.OR[1]).toEqual({ assetIds: { isEmpty: false } });
  });

  it("matches an explicit pin WITHOUT loading the endpoint at all", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow({ assetIds: ["e1"] })]);
    const out = await resolveContactsForAsset("e1");
    expect(out.map((c) => c.id)).toEqual(["c1"]);
    expect(prisma.endpoint.findUnique).not.toHaveBeenCalled();
  });

  it("does not match a contact pinned to a different endpoint", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow({ assetIds: ["e2"] })]);
    expect(await resolveContactsForAsset("e1")).toEqual([]);
  });

  it("matches on a condition, loading exactly the one triggering endpoint", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ id: "c1", assetCondition: COND("hostname", "startsWith", "ws-") }),
      contactRow({ id: "c2", email: "b@example.test", assetCondition: COND("hostname", "startsWith", "srv-") }),
    ]);
    stubbed(prisma.endpoint.findUnique).mockResolvedValue(endpointRow());
    const out = await resolveContactsForAsset("e1");
    expect(out.map((c) => c.id)).toEqual(["c1"]);
    expect(prisma.endpoint.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.endpoint.findMany).not.toHaveBeenCalled();
    expect(stubbed(prisma.endpoint.findUnique).mock.calls[0][0].where).toEqual({ id: "e1" });
  });

  it("unions pins with condition matches and never lists a contact twice", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ id: "c1", assetIds: ["e1"], assetCondition: COND("hostname", "startsWith", "ws-") }),
      contactRow({ id: "c2", email: "b@example.test", assetCondition: COND("os", "equals", "windows") }),
    ]);
    stubbed(prisma.endpoint.findUnique).mockResolvedValue(endpointRow());
    const out = await resolveContactsForAsset("e1");
    expect(out.map((c) => c.id).sort()).toEqual(["c1", "c2"]);
  });

  it("still honours pins when the endpoint row has been deleted", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ id: "c1", assetIds: ["e1"] }),
      contactRow({ id: "c2", email: "b@example.test", assetCondition: COND("os", "equals", "windows") }),
    ]);
    stubbed(prisma.endpoint.findUnique).mockResolvedValue(null);
    expect((await resolveContactsForAsset("e1")).map((c) => c.id)).toEqual(["c1"]);
  });

  it("treats the all-devices marker as owning every endpoint", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow({ assetCondition: { op: "and", children: [] } })]);
    stubbed(prisma.endpoint.findUnique).mockResolvedValue(endpointRow());
    expect((await resolveContactsForAsset("e1")).map((c) => c.id)).toEqual(["c1"]);
  });

  it("matches a ZTNA tag condition against the endpoint's tags", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow({ assetCondition: COND("tag", "has", "finance") })]);
    stubbed(prisma.endpoint.findUnique).mockResolvedValue(endpointRow({ tags: [{ tag: { name: "finance" } }] }));
    expect((await resolveContactsForAsset("e1")).map((c) => c.id)).toEqual(["c1"]);
  });

  it("ignores a stored condition that no longer validates instead of throwing", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([
      contactRow({ assetCondition: COND("nonexistentField", "equals", "x"), assetIds: [] }),
    ]);
    stubbed(prisma.endpoint.findUnique).mockResolvedValue(endpointRow());
    await expect(resolveContactsForAsset("e1")).resolves.toEqual([]);
  });

  it("resolveContactEmailsForAsset returns just the addresses", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow({ assetIds: ["e1"] })]);
    expect(await resolveContactEmailsForAsset("e1")).toEqual(["noc@example.test"]);
  });
});

describe("normalizeContactCondition", () => {
  it("accepts the automations endpoint vocabulary", () => {
    expect(normalizeContactCondition(COND("os", "equals", "linux"))).toEqual(COND("os", "equals", "linux"));
  });

  it("reads an empty tree as no filter, never as every endpoint", () => {
    expect(normalizeContactCondition({ op: "and", children: [] })).toBeNull();
    expect(normalizeContactCondition(null)).toBeNull();
  });

  it("rejects a malformed tree with a 400", () => {
    expect(() => normalizeContactCondition({ op: "xor", children: [] })).toThrow(/invalid/i);
    expect(() => normalizeContactCondition(COND("hostname", "inCidr", "x"))).toThrow();
  });

  it("refuses a tree nested past the cap", () => {
    let tree: Record<string, unknown> = { field: "hostname", operator: "equals", value: "x" };
    for (let i = 0; i < 10; i++) tree = { op: "and", children: [tree] };
    expect(() => normalizeContactCondition(tree)).toThrow();
  });

  it("conditionMeansAllDevices recognises only the empty AND marker", () => {
    expect(conditionMeansAllDevices({ op: "and", children: [] } as never)).toBe(true);
    expect(conditionMeansAllDevices(COND("os", "equals", "linux") as never)).toBe(false);
    expect(conditionMeansAllDevices(null)).toBe(false);
  });
});

describe("writes", () => {
  beforeEach(() => {
    stubbed(prisma.contact.findUnique).mockResolvedValue(null);
    stubbed(prisma.contact.create).mockImplementation(async ({ data }: any) => contactRow({ ...data, id: "new" }));
  });

  it("stores a posted condition, the pins and the creating actor", async () => {
    const c = await createContact(
      { email: "Owner@Example.TEST", name: "Owner", assetCondition: COND("os", "equals", "linux"), assetIds: ["e1", "e1"] },
      "operator1",
    );
    const data = stubbed(prisma.contact.create).mock.calls[0][0].data;
    expect(data.email).toBe("owner@example.test");
    expect(data.assetCondition).toEqual(COND("os", "equals", "linux"));
    expect(data.assetIds).toEqual(["e1"]);
    expect(data.createdBy).toBe("operator1");
    expect(c.assetConditionEffective).toEqual(COND("os", "equals", "linux"));
  });

  it("only produces the all-devices marker from the explicit flag", async () => {
    await createContact({ email: "a@example.test", assetCondition: { op: "and", children: [] } }, "operator1");
    expect(stubbed(prisma.contact.create).mock.calls[0][0].data.assetCondition).not.toEqual({ op: "and", children: [] });
    await createContact({ email: "b@example.test", assetAllDevices: true }, "operator1");
    expect(stubbed(prisma.contact.create).mock.calls[1][0].data.assetCondition).toEqual({ op: "and", children: [] });
  });

  it("refuses a duplicate address with a 409", async () => {
    stubbed(prisma.contact.findUnique).mockResolvedValue({ id: "c1", name: "NOC", origin: "manual" });
    await expect(createContact({ email: "noc@example.test" }, "operator1")).rejects.toMatchObject({ httpStatus: 409 });
    expect(prisma.contact.create).not.toHaveBeenCalled();
  });

  it("logs a contact.created Event with no details payload", async () => {
    await createContact({ email: "a@example.test" }, "operator1");
    const ev = eventLog.logEvent.mock.calls[0][0];
    expect(ev).toMatchObject({ action: "contact.created", resourceType: "contact", actor: "operator1" });
    expect((ev as Record<string, unknown>).details).toBeUndefined();
  });

  it("updateContact refuses a synced row", async () => {
    stubbed(prisma.contact.findUnique).mockImplementation(async (args: any) =>
      args.select?.origin ? { origin: "entra" } : null);
    await expect(updateContact("c1", { email: "a@example.test" }, "operator1")).rejects.toMatchObject({ httpStatus: 409 });
    expect(prisma.contact.update).not.toHaveBeenCalled();
  });
});

describe("previewContactAssets", () => {
  it("reads an address-only contact as covering nothing, with no fleet read", async () => {
    expect(await previewContactAssets({})).toEqual({ matchCount: 0, unmonitoredCount: 0, sample: [] });
    expect(prisma.endpoint.findMany).not.toHaveBeenCalled();
  });

  it("evaluates a condition over the fleet and counts revoked matches separately", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([
      endpointRow({ id: "e1", hostname: "ws-001" }),
      endpointRow({ id: "e2", hostname: "ws-002", status: "revoked" }),
      endpointRow({ id: "e3", hostname: "srv-001" }),
    ]);
    const r = await previewContactAssets({ assetCondition: COND("hostname", "startsWith", "ws-") });
    expect(r.matchCount).toBe(1);
    expect(r.unmonitoredCount).toBe(1);
    expect(r.sample.map((s) => s.id)).toEqual(["e1"]);
  });

  it("reads only the pinned rows when there is no condition", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([endpointRow({ id: "e7" })]);
    const r = await previewContactAssets({ assetIds: ["e7"] });
    expect(stubbed(prisma.endpoint.findMany).mock.calls[0][0].where).toEqual({ id: { in: ["e7"] } });
    expect(r.matchCount).toBe(1);
  });

  it("unions explicit pins with the condition matches", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([
      endpointRow({ id: "e1", hostname: "ws-001" }),
      endpointRow({ id: "e9", hostname: "srv-009" }),
    ]);
    const r = await previewContactAssets({ assetCondition: COND("hostname", "startsWith", "ws-"), assetIds: ["e9"] });
    expect(r.sample.map((s) => s.id).sort()).toEqual(["e1", "e9"]);
  });
});

describe("listContacts (paging + server-side search)", () => {
  it("returns a page plus the UNPAGED total", async () => {
    stubbed(prisma.contact.findMany).mockResolvedValue([contactRow()]);
    stubbed(prisma.contact.count).mockResolvedValue(73);
    const page = await listContacts({ limit: 1 });
    expect(page.contacts).toHaveLength(1);
    expect(page.total).toBe(73);
  });

  it("clamps the page size, so an uncapped caller cannot un-paginate the table", async () => {
    stubbed(prisma.contact.count).mockResolvedValue(0);
    await listContacts({ limit: 100000 });
    expect(stubbed(prisma.contact.findMany).mock.calls[0][0].take).toBe(CONTACT_PAGE_MAX);
  });

  it("pushes the search term into SQL and keeps synced rows hidden from an ungated caller", async () => {
    stubbed(prisma.contact.count).mockResolvedValue(0);
    await listContacts({ q: "noc" });
    const where = stubbed(prisma.contact.findMany).mock.calls[0][0].where;
    expect(JSON.stringify(where)).toContain('"contains":"noc"');
    expect(where.origin).toBe("manual");
  });
});

describe("deleteContact", () => {
  it("404s a missing row", async () => {
    stubbed(prisma.contact.findUnique).mockResolvedValue(null);
    await expect(deleteContact("nope", "operator1")).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("refuses a synced row", async () => {
    stubbed(prisma.contact.findUnique).mockResolvedValue(contactRow({ origin: "entra" }));
    await expect(deleteContact("c1", "operator1")).rejects.toMatchObject({ httpStatus: 409 });
    expect(prisma.contact.delete).not.toHaveBeenCalled();
  });

  it("deletes a manual row and logs it", async () => {
    stubbed(prisma.contact.findUnique).mockResolvedValue(contactRow());
    await deleteContact("c1", "operator1");
    expect(prisma.contact.delete).toHaveBeenCalledWith({ where: { id: "c1" } });
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ action: "contact.deleted" });
  });
});

describe("searchEndpointsForPin", () => {
  it("does not query for a term shorter than two characters", async () => {
    expect(await searchEndpointsForPin("w")).toEqual([]);
    expect(prisma.endpoint.findMany).not.toHaveBeenCalled();
  });

  it("is bounded, excludes revoked endpoints and maps the current IP", async () => {
    stubbed(prisma.endpoint.findMany).mockResolvedValue([{ id: "e1", hostname: "ws-001", currentIp: "10.0.0.5" }]);
    const out = await searchEndpointsForPin("ws", 1000);
    const args = stubbed(prisma.endpoint.findMany).mock.calls[0][0];
    expect(args.take).toBe(25);
    expect(args.where.status).toEqual({ not: "revoked" });
    expect(out).toEqual([{ id: "e1", hostname: "ws-001", ipAddress: "10.0.0.5" }]);
  });
});
