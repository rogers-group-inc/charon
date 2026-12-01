/**
 * tests/unit/segmentationPolicy.test.ts — the policy shape shared by the host
 * firewall (agent) and Fortinet: serviceObjectService + policyService.
 *
 *   - a port list is canonical and nothing but digits, commas and hyphens
 *     survives (it is rendered into firewall rules on two platforms);
 *   - a policy must name a tag on at least one side — never "any → any";
 *   - an endpoint is involved in a policy only through a NAMED tag;
 *   - deleting a service that policies use is refused (it would silently
 *     widen them to "any service");
 *   - every write tells the affected endpoints, including the tags a policy
 *     LEFT on update.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  notify: vi.fn(async () => {}),
  prisma: {
    tag: { findMany: vi.fn() },
    serviceObject: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    policy: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    endpointTag: { findMany: vi.fn() },
  },
}));

vi.mock("../../src/db.js", () => ({ prisma: h.prisma }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async () => {}) }));
vi.mock("../../src/services/agentChannelService.js", () => ({ publishStateRefreshForTags: h.notify }));

import { normalizePorts, resolvePorts, createServiceObject, updateServiceObject, deleteServiceObject } from "../../src/services/serviceObjectService.js";
import { policyRole, createPolicy, updatePolicy, deletePolicy, resolvePoliciesForTags, resolveEndpointPolicies } from "../../src/services/policyService.js";

beforeEach(() => {
  vi.resetAllMocks();
  h.notify.mockResolvedValue(undefined);
});

describe("service object ports", () => {
  it("canonicalizes a port list", () => {
    expect(normalizePorts("443")).toBe("443");
    expect(normalizePorts(" 80 , 443 ")).toBe("80,443");
    expect(normalizePorts("8000-8100,443,443")).toBe("8000-8100,443");
    expect(normalizePorts("0443")).toBe("443");
    expect(normalizePorts("22-22")).toBe("22");
  });

  it.each(["", " , ", "0", "65536", "80-79", "http", "80;443", "80 443", "1-2-3", "-80", "80-", "443/tcp", "$(reboot)", "80,443\n"])(
    "refuses %j",
    (bad) => {
      // "80,443\n" is fine once trimmed — everything else must throw.
      if (bad === "80,443\n") return expect(normalizePorts(bad)).toBe("80,443");
      expect(() => normalizePorts(bad)).toThrow();
    },
  );

  it("refuses more entries than a rule should carry", () => {
    expect(() => normalizePorts(Array.from({ length: 33 }, (_, i) => String(i + 1)).join(","))).toThrow(/at most 32/);
  });

  it("ties ports to the protocol", () => {
    expect(resolvePorts("tcp", "443")).toBe("443");
    expect(() => resolvePorts("udp", "")).toThrow(/needs at least one port/);
    expect(() => resolvePorts("tcp", null)).toThrow();
    expect(resolvePorts("icmp", null)).toBeNull();
    expect(resolvePorts("any", "  ")).toBeNull();
    expect(() => resolvePorts("icmp", "8")).toThrow(/has no ports/);
  });
});

describe("serviceObjectService", () => {
  it("creates with a canonical port list and refuses a duplicate or unsafe name", async () => {
    h.prisma.serviceObject.findUnique.mockResolvedValue(null);
    h.prisma.serviceObject.create.mockImplementation(async ({ data }: any) => ({ id: "s1", ...data }));
    await createServiceObject({ name: " web ", protocol: "tcp", ports: "443, 80" }, "admin");
    expect(h.prisma.serviceObject.create.mock.calls[0][0].data).toMatchObject({ name: "web", protocol: "tcp", ports: "443,80" });

    await expect(createServiceObject({ name: "bad name", protocol: "tcp", ports: "1" })).rejects.toThrow(/may contain only/);
    await expect(createServiceObject({ name: "-lead", protocol: "tcp", ports: "1" })).rejects.toThrow();
    h.prisma.serviceObject.findUnique.mockResolvedValue({ id: "x" });
    await expect(createServiceObject({ name: "web", protocol: "tcp", ports: "443" })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("drops stale ports when the protocol changes to one without ports", async () => {
    h.prisma.serviceObject.findUnique.mockResolvedValue({ id: "s1", name: "x", protocol: "tcp", ports: "443", description: null });
    h.prisma.serviceObject.update.mockImplementation(async ({ data }: any) => ({ id: "s1", name: "x", ...data }));
    h.prisma.policy.findMany.mockResolvedValue([{ srcTagId: "t1", dstTagId: null }]);
    await updateServiceObject("s1", { protocol: "icmp" });
    expect(h.prisma.serviceObject.update.mock.calls[0][0].data).toMatchObject({ protocol: "icmp", ports: null });
    // The rule body changed, so the endpoints of the policies using it are told.
    expect(h.notify).toHaveBeenCalledWith(["t1", null]);
  });

  it("does not notify anyone for a description-only edit", async () => {
    h.prisma.serviceObject.findUnique.mockResolvedValue({ id: "s1", name: "x", protocol: "tcp", ports: "443", description: null });
    h.prisma.serviceObject.update.mockImplementation(async ({ data }: any) => ({ id: "s1", name: "x", ...data }));
    await updateServiceObject("s1", { description: "web" });
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("refuses to delete a service a policy still uses", async () => {
    h.prisma.serviceObject.findUnique.mockResolvedValue({ id: "s1", name: "https", policies: [{ name: "web-to-db" }] });
    await expect(deleteServiceObject("s1")).rejects.toMatchObject({ httpStatus: 409 });
    expect(h.prisma.serviceObject.delete).not.toHaveBeenCalled();

    h.prisma.serviceObject.findUnique.mockResolvedValue({ id: "s1", name: "https", policies: [] });
    await deleteServiceObject("s1");
    expect(h.prisma.serviceObject.delete).toHaveBeenCalledWith({ where: { id: "s1" } });
  });
});

describe("policyRole", () => {
  const held = new Set(["web"]);
  it("involves an endpoint only through a named tag", () => {
    expect(policyRole({ srcTagId: "web", dstTagId: "db" }, held)).toBe("source");
    expect(policyRole({ srcTagId: "app", dstTagId: "web" }, held)).toBe("destination");
    expect(policyRole({ srcTagId: "web", dstTagId: "web" }, held)).toBe("both");
    expect(policyRole({ srcTagId: "app", dstTagId: "db" }, held)).toBeNull();
  });
  it("an 'any' side never pulls an endpoint in", () => {
    // any → db concerns the db hosts; it must not fan out to every endpoint.
    expect(policyRole({ srcTagId: null, dstTagId: "db" }, held)).toBeNull();
    expect(policyRole({ srcTagId: null, dstTagId: "web" }, held)).toBe("destination");
    expect(policyRole({ srcTagId: "web", dstTagId: null }, held)).toBe("source");
    expect(policyRole({ srcTagId: null, dstTagId: null }, held)).toBeNull();
  });
});

describe("policyService", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: "p1", name: "web-to-db", srcTagId: "t-web", dstTagId: "t-db", action: "allow", targets: "both", priority: 100, enabled: true,
    description: null, srcTag: { id: "t-web", name: "web" }, dstTag: { id: "t-db", name: "db" },
    services: [{ id: "s1", name: "postgresql", protocol: "tcp", ports: "5432" }], ...over,
  });

  it("refuses a policy with no tag on either side", async () => {
    await expect(createPolicy({ name: "open" })).rejects.toThrow(/source tag, a destination tag, or both/);
    await expect(createPolicy({ name: "open", srcTagId: null, dstTagId: "" })).rejects.toThrow();
    expect(h.prisma.policy.create).not.toHaveBeenCalled();
  });

  it("refuses unknown tags, unknown services, a bad name and a bad priority", async () => {
    h.prisma.tag.findMany.mockResolvedValue([]);
    await expect(createPolicy({ name: "p", srcTagId: "missing" })).rejects.toThrow(/tag not found/);
    h.prisma.tag.findMany.mockResolvedValue([{ id: "t-web" }]);
    h.prisma.serviceObject.findMany.mockResolvedValue([]);
    await expect(createPolicy({ name: "p", srcTagId: "t-web", serviceIds: ["nope"] })).rejects.toThrow(/service not found/);
    await expect(createPolicy({ name: "has space", srcTagId: "t-web" })).rejects.toThrow(/may contain only/);
    h.prisma.policy.findUnique.mockResolvedValue(null);
    await expect(createPolicy({ name: "p", srcTagId: "t-web", priority: 0 })).rejects.toThrow(/Priority/);
    expect(h.prisma.policy.create).not.toHaveBeenCalled();
  });

  it("creates with safe defaults and tells the endpoints of both tags", async () => {
    h.prisma.tag.findMany.mockResolvedValue([{ id: "t-web" }, { id: "t-db" }]);
    h.prisma.serviceObject.findMany.mockResolvedValue([{ id: "s1" }]);
    h.prisma.policy.findUnique.mockResolvedValue(null);
    h.prisma.policy.create.mockResolvedValue(row());
    await createPolicy({ name: "web-to-db", srcTagId: "t-web", dstTagId: "t-db", serviceIds: ["s1", "s1"] }, "admin");
    const data = h.prisma.policy.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ action: "allow", targets: "both", priority: 100, enabled: true, createdBy: "admin" });
    expect(data.services.connect).toEqual([{ id: "s1" }]); // duplicates collapsed
    expect(h.notify).toHaveBeenCalledWith(["t-web", "t-db"]);
  });

  it("an update cannot clear both tags, and notifies the tags it left as well as the ones it joined", async () => {
    h.prisma.policy.findUnique.mockResolvedValue(row());
    await expect(updatePolicy("p1", { srcTagId: null, dstTagId: null })).rejects.toThrow(/source tag, a destination tag, or both/);
    expect(h.prisma.policy.update).not.toHaveBeenCalled();

    h.prisma.tag.findMany.mockResolvedValue([{ id: "t-app" }, { id: "t-db" }]);
    h.prisma.policy.update.mockResolvedValue(row({ srcTagId: "t-app", srcTag: { id: "t-app", name: "app" } }));
    await updatePolicy("p1", { srcTagId: "t-app" });
    // t-web's endpoints just LOST this policy — they must hear about it too.
    expect(h.notify).toHaveBeenCalledWith(["t-web", "t-db", "t-app", "t-db"]);
    // Fields not sent are left alone; the service set is untouched.
    expect(h.prisma.policy.update.mock.calls[0][0].data.services).toBeUndefined();
  });

  it("a delete tells the endpoints that held it", async () => {
    h.prisma.policy.findUnique.mockResolvedValue(row());
    await deletePolicy("p1");
    expect(h.notify).toHaveBeenCalledWith(["t-web", "t-db"]);
  });

  it("resolves the policies for a tag set with names, roles and no ids", async () => {
    h.prisma.policy.findMany.mockResolvedValue([
      row(),
      row({ id: "p2", name: "any-to-web", srcTagId: null, srcTag: null, dstTagId: "t-web", dstTag: { id: "t-web", name: "web" }, services: [], action: "deny", targets: "host", priority: 50 }),
    ]);
    const out = await resolvePoliciesForTags(["t-web"]);
    expect(out).toEqual([
      { name: "web-to-db", action: "allow", srcTag: "web", dstTag: "db", services: [{ name: "postgresql", protocol: "tcp", ports: "5432" }], targets: "both", priority: 100, role: "source" },
      { name: "any-to-web", action: "deny", dstTag: "web", services: [], targets: "host", priority: 50, role: "destination" },
    ]);
    // Only enabled policies, only ones naming a held tag.
    const where = h.prisma.policy.findMany.mock.calls[0][0].where;
    expect(where.enabled).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/t-web|t-db|"id"/);
  });

  it("an endpoint with no tags resolves to no policies without a policy query", async () => {
    h.prisma.endpointTag.findMany.mockResolvedValue([]);
    expect(await resolveEndpointPolicies("ep-1")).toEqual([]);
    expect(h.prisma.policy.findMany).not.toHaveBeenCalled();
  });
});
