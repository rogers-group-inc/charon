/**
 * tests/unit/deviceTagSources.test.ts — tags that come from what the ENDPOINT
 * is (tagService device_* sources) and the heartbeat that feeds them.
 *
 * Servers have no bound user, so these are what tell a web server from a
 * database server. The tests pin:
 *   - each source kind's match, including what must NOT match;
 *   - refs are validated when added (a pattern that matches every host is
 *     refused; a glob is never a regex);
 *   - a device source needs no bound user, and a user source still needs one;
 *   - the directory lookup runs only when a tag actually uses it;
 *   - the Azure Arc sources read the machine's mirrored Arc record: the value
 *     comes from Azure, the join is the reported hostname, and two Arc
 *     machines with one name match nothing;
 *   - a change to the hostname / OS / facts reconciles, and a rename after
 *     enrollment is audited (business rule 16).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const state = { endpoint: null as any, tags: [] as any[], devices: [] as any[], endpoints: new Set<string>(), sources: [] as any[] };
  return {
    state,
    events: vi.fn(async (_e: any) => {}),
    applyOsUsers: vi.fn(async () => false),
    prisma: {
      endpoint: {
        // A COPY, as a real query returns: the service compares "before" with
        // what the heartbeat reports after it has written the update.
        findUnique: vi.fn(async ({ where }: any) => (state.endpoint && (!where.id || where.id === state.endpoint.id) ? { ...state.endpoint } : state.endpoints.has(where.id) ? { id: where.id } : null)),
        update: vi.fn(async ({ data }: any) => { Object.assign(state.endpoint, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))); return state.endpoint; }),
      },
      tag: { findMany: vi.fn(async () => state.tags), findUnique: vi.fn(async ({ where }: any) => state.tags.find((t) => t.id === where.id) ?? null) },
      tagSource: {
        findFirst: vi.fn(async ({ where }: any) => state.sources.find((s) => s.tagId === where.tagId && s.kind === where.kind && s.ref === where.ref) ?? null),
        create: vi.fn(async ({ data }: any) => { const row = { id: `s${state.sources.length + 1}`, ...data }; state.sources.push(row); return row; }),
      },
      directoryObject: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async ({ where }: any) => state.devices.filter((d) => d.kind === where.kind && d.name.toLowerCase() === String(where.name.equals).toLowerCase())),
      },
    },
  };
});

vi.mock("../../src/db.js", () => ({ prisma: h.prisma }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: h.events }));
vi.mock("../../src/services/customGroupService.js", () => ({ resolveGroupMembers: vi.fn(async () => new Set<string>()) }));
vi.mock("../../src/services/osUserBindingService.js", () => ({ applyOsUsers: h.applyOsUsers }));

import {
  matchDeviceSource, normalizeSourceRef, parseDeviceFacts, shortHostname, computeEffectiveTags, addSource,
  isDeviceSourceKind, splitArcTagRef, TAG_SOURCE_KINDS, type DeviceContext,
} from "../../src/services/tagService.js";
import { recordHeartbeat } from "../../src/services/agentHeartbeatService.js";

const dev = (over: Partial<DeviceContext> = {}): DeviceContext => ({
  endpointId: "ep-1", hostname: "web01.corp.example.test", osPlatform: "linux", osVersion: "AlmaLinux 9.9",
  facts: { kind: "server", managedBy: ["satellite"] }, directory: null, arc: null, ...over,
});

/** A mirrored Azure Arc machine row, as directoryDiscovery → arcDeviceObject stores it. */
const arcRow = (name: string, resourceGroup: string, tags: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  kind: "device", name, identifier: `${name.toLowerCase()}.corp.example.test`, parentOu: null,
  attributes: { source: "azurearc", resourceGroup, tags, osType: "linux", ...extra },
});

const tag = (id: string, name: string, sources: Array<{ kind: string; ref: string; customGroupId?: string }>) =>
  ({ id, name, enabled: true, sources: sources.map((s, i) => ({ id: `${id}-s${i}`, tagId: id, customGroupId: null, ...s })) });

beforeEach(() => {
  vi.clearAllMocks();
  h.applyOsUsers.mockResolvedValue(false);
  h.state.endpoint = { id: "ep-1", hostname: "web01", osPlatform: "linux", osVersion: "AlmaLinux 9.9", deviceFacts: { kind: "server", managedBy: ["satellite"] }, boundUserKey: null, postureState: "unknown" };
  h.state.tags = [];
  h.state.devices = [];
  h.state.endpoints = new Set();
  h.state.sources = [];
});

describe("matchDeviceSource", () => {
  it("hostname: a case-insensitive glob on the name as reported or its first label", () => {
    expect(matchDeviceSource("device_hostname", "web*", dev())).toBe("hostname web*");
    expect(matchDeviceSource("device_hostname", "WEB??", dev())).toBe("hostname WEB??");
    expect(matchDeviceSource("device_hostname", "web01.corp.*", dev())).not.toBeNull();
    expect(matchDeviceSource("device_hostname", "web", dev())).toBeNull(); // anchored — not a substring match
    expect(matchDeviceSource("device_hostname", "db*", dev())).toBeNull();
    expect(matchDeviceSource("device_hostname", "web*", dev({ hostname: null }))).toBeNull();
    // A glob is never a regex: these are literal characters.
    expect(matchDeviceSource("device_hostname", "web.1", dev({ hostname: "web01" }))).toBeNull();
    expect(matchDeviceSource("device_hostname", "(web|db)01", dev({ hostname: "web01" }))).toBeNull();
  });

  it("os: a platform name matches the platform; anything else is a glob on the OS name", () => {
    expect(matchDeviceSource("device_os", "linux", dev())).toBe("os linux");
    expect(matchDeviceSource("device_os", "windows", dev())).toBeNull();
    expect(matchDeviceSource("device_os", "AlmaLinux 9*", dev())).not.toBeNull();
    expect(matchDeviceSource("device_os", "almalinux*", dev())).not.toBeNull();
    expect(matchDeviceSource("device_os", "Windows Server*", dev())).toBeNull();
    expect(matchDeviceSource("device_os", "Debian*", dev({ osVersion: null }))).toBeNull();
  });

  it("kind and managed-by read the reported facts; an unreported fact matches nothing", () => {
    expect(matchDeviceSource("device_kind", "server", dev())).toBe("kind=server");
    expect(matchDeviceSource("device_kind", "workstation", dev())).toBeNull();
    expect(matchDeviceSource("device_kind", "server", dev({ facts: {} }))).toBeNull();
    expect(matchDeviceSource("device_managed_by", "satellite", dev())).toBe("managed by satellite");
    expect(matchDeviceSource("device_managed_by", "intune", dev())).toBeNull();
    expect(matchDeviceSource("device_managed_by", "none", dev())).toBeNull();
    expect(matchDeviceSource("device_managed_by", "none", dev({ facts: { kind: "server" } }))).toBe("managed by nothing");
  });

  it("directory group / OU read the device's computer object, never the user's", () => {
    const d = dev({ directory: { dn: "CN=WEB01,OU=Web,OU=Servers,DC=corp,DC=example,DC=test", memberOf: ["CN=Web Servers,OU=Groups,DC=corp,DC=example,DC=test"] } });
    expect(matchDeviceSource("device_directory_group", "cn=web servers,ou=groups,dc=corp,dc=example,dc=test", d)).not.toBeNull();
    expect(matchDeviceSource("device_directory_group", "CN=DB Servers,OU=Groups,DC=corp,DC=example,DC=test", d)).toBeNull();
    expect(matchDeviceSource("device_directory_ou", "OU=Servers,DC=corp,DC=example,DC=test", d)).not.toBeNull();
    expect(matchDeviceSource("device_directory_ou", "OU=Workstations,DC=corp,DC=example,DC=test", d)).toBeNull();
    expect(matchDeviceSource("device_directory_group", "anything", dev())).toBeNull(); // no computer object
  });

  it("manual assignment matches exactly one endpoint", () => {
    expect(matchDeviceSource("device_manual", "ep-1", dev())).toBe("assigned manually");
    expect(matchDeviceSource("device_manual", "ep-2", dev())).toBeNull();
  });

  it("Arc tag: key case-insensitive, value exact; a key alone means 'has the tag'", () => {
    const d = dev({ arc: { resourceGroup: "rg-Prod", tags: { Environment: "Production", owner: "" } } });
    expect(matchDeviceSource("device_arc_tag", "Environment=Production", d)).toBe("Arc tag Environment=Production");
    expect(matchDeviceSource("device_arc_tag", "environment=Production", d)).not.toBeNull(); // Azure tag NAMES are case-insensitive
    expect(matchDeviceSource("device_arc_tag", "Environment=production", d)).toBeNull();     // ...tag VALUES are not
    expect(matchDeviceSource("device_arc_tag", "Environment=Prod", d)).toBeNull();           // exact, never a prefix
    expect(matchDeviceSource("device_arc_tag", "Environment=Prod*", d)).toBeNull();          // and never a glob
    expect(matchDeviceSource("device_arc_tag", "ENVIRONMENT", d)).toBe("Arc tag ENVIRONMENT");
    expect(matchDeviceSource("device_arc_tag", "owner", d)).not.toBeNull();                  // present with an empty value
    expect(matchDeviceSource("device_arc_tag", "owner=", d)).not.toBeNull();                 // "owner=" is "owner is empty"
    expect(matchDeviceSource("device_arc_tag", "Environment=", d)).toBeNull();
    expect(matchDeviceSource("device_arc_tag", "CostCenter", d)).toBeNull();
  });

  it("Arc resource group: a case-insensitive exact name", () => {
    const d = dev({ arc: { resourceGroup: "rg-Prod", tags: {} } });
    expect(matchDeviceSource("device_arc_resource_group", "RG-PROD", d)).toBe("Arc resource group RG-PROD");
    expect(matchDeviceSource("device_arc_resource_group", "rg-pro", d)).toBeNull();
    expect(matchDeviceSource("device_arc_resource_group", "rg-*", d)).toBeNull();
  });

  it("the Arc sources match nothing for a device with no Arc record", () => {
    // Agent-asserted "managed by arc" is NOT an Arc record: only the mirror is.
    const d = dev({ facts: { kind: "server", managedBy: ["arc"] } });
    expect(matchDeviceSource("device_arc_tag", "Environment", d)).toBeNull();
    expect(matchDeviceSource("device_arc_resource_group", "rg-prod", d)).toBeNull();
  });
});

describe("splitArcTagRef", () => {
  it("splits on the FIRST '=' only, trimming the key and keeping the value verbatim", () => {
    expect(splitArcTagRef("env=prod")).toEqual({ key: "env", value: "prod" });
    expect(splitArcTagRef(" env ")).toEqual({ key: "env", value: null });
    expect(splitArcTagRef("expr=a=b")).toEqual({ key: "expr", value: "a=b" });
    expect(splitArcTagRef("env= prod ")).toEqual({ key: "env", value: " prod " });
    expect(splitArcTagRef("env=")).toEqual({ key: "env", value: "" });
  });
});

describe("normalizeSourceRef", () => {
  it("accepts and canonicalizes good refs", () => {
    expect(normalizeSourceRef("device_hostname", " WEB* ")).toBe("web*");
    expect(normalizeSourceRef("device_os", "Linux")).toBe("linux");
    expect(normalizeSourceRef("device_os", "Windows Server*")).toBe("Windows Server*");
    expect(normalizeSourceRef("device_kind", "server")).toBe("server");
    expect(normalizeSourceRef("device_managed_by", "none")).toBe("none");
    expect(normalizeSourceRef("posture", "compliant")).toBe("compliant");
    // Arc: the key is trimmed and keeps its case (it is compared without it);
    // the value is kept as typed; a resource group keeps its spelling.
    expect(normalizeSourceRef("device_arc_tag", " Environment =Production")).toBe("Environment=Production");
    expect(normalizeSourceRef("device_arc_tag", "Environment")).toBe("Environment");
    expect(normalizeSourceRef("device_arc_tag", "Cost Center=42")).toBe("Cost Center=42");
    expect(normalizeSourceRef("device_arc_resource_group", " rg-Prod_(east).1 ")).toBe("rg-Prod_(east).1");
  });

  it.each([
    ["device_hostname", ""], ["device_hostname", "*"], ["device_hostname", "**"], ["device_hostname", "?.*"],
    ["device_hostname", "web 01"], ["device_hostname", "web;rm"], ["device_hostname", "(web|db)"], ["device_hostname", "a".repeat(254)],
    ["device_kind", "laptop"], ["device_managed_by", "puppet"], ["posture", "great"], ["device_os", "x".repeat(129)], ["device_os", "a\nb"],
    ["device_arc_tag", ""], ["device_arc_tag", "=prod"], ["device_arc_tag", "a/b=1"], ["device_arc_tag", "a<b"], ["device_arc_tag", "a?=1"],
    ["device_arc_tag", "k".repeat(513)], ["device_arc_tag", "k=" + "v".repeat(257)], ["device_arc_tag", "k=a\nb"],
    ["device_arc_resource_group", ""], ["device_arc_resource_group", "rg prod"], ["device_arc_resource_group", "rg-prod."],
    ["device_arc_resource_group", "rg/prod"], ["device_arc_resource_group", "rg-*"], ["device_arc_resource_group", "r".repeat(91)],
  ])("refuses %s %j", (kind, ref) => {
    expect(() => normalizeSourceRef(kind, ref)).toThrow();
  });

  it("the route's kind list and the device-kind test agree", () => {
    expect(TAG_SOURCE_KINDS).toHaveLength(13);
    expect(isDeviceSourceKind("device_hostname")).toBe(true);
    expect(isDeviceSourceKind("device_arc_tag")).toBe(true);
    expect(isDeviceSourceKind("device_arc_resource_group")).toBe(true);
    expect(isDeviceSourceKind("posture")).toBe(false);
    expect(isDeviceSourceKind("directory_group")).toBe(false);
  });
});

describe("parseDeviceFacts / shortHostname", () => {
  it("keeps only what it recognises, in a stable form", () => {
    expect(parseDeviceFacts({ kind: "server", domain: " Corp.Example.Test ", managedBy: ["satellite", "arc", "arc", "puppet"] }))
      .toEqual({ kind: "server", domain: "corp.example.test", managedBy: ["arc", "satellite"] });
    expect(parseDeviceFacts({ kind: "mainframe", managedBy: "intune" })).toEqual({});
    expect(parseDeviceFacts(null)).toEqual({});
    expect(parseDeviceFacts(["server"])).toEqual({});
    expect(parseDeviceFacts({ managedBy: [] })).toEqual({});
  });
  it("reduces a hostname to its first label", () => {
    expect(shortHostname("WEB01.corp.example.test")).toBe("web01");
    expect(shortHostname(" web01 ")).toBe("web01");
    expect(shortHostname(null)).toBe("");
  });
});

describe("computeEffectiveTags with device sources", () => {
  it("tags a server with no bound user, and tells two servers apart", async () => {
    h.state.tags = [
      tag("t-web", "web-servers", [{ kind: "device_hostname", ref: "web*" }]),
      tag("t-db", "db-servers", [{ kind: "device_hostname", ref: "db*" }]),
      tag("t-srv", "servers", [{ kind: "device_kind", ref: "server" }, { kind: "device_os", ref: "linux" }]),
      tag("t-sat", "satellite-managed", [{ kind: "device_managed_by", ref: "satellite" }]),
      tag("t-user", "finance", [{ kind: "directory_group", ref: "CN=Finance,DC=corp,DC=example,DC=test" }]),
    ];
    const web = await computeEffectiveTags("ep-1");
    expect(web.map((t) => t.tagName).sort()).toEqual(["satellite-managed", "servers", "web-servers"]);
    expect(web.find((t) => t.tagName === "servers")!.reasons).toEqual(["kind=server", "os linux"]);

    h.state.endpoint = { ...h.state.endpoint, hostname: "db01" };
    const db = await computeEffectiveTags("ep-1");
    expect(db.map((t) => t.tagName).sort()).toEqual(["db-servers", "satellite-managed", "servers"]);
  });

  it("looks the computer object up only when a tag uses it, by short hostname", async () => {
    h.state.tags = [tag("t-web", "web-servers", [{ kind: "device_hostname", ref: "web*" }])];
    await computeEffectiveTags("ep-1");
    expect(h.prisma.directoryObject.findMany).not.toHaveBeenCalled();

    h.state.endpoint = { ...h.state.endpoint, hostname: "WEB01.corp.example.test" };
    h.state.devices = [{ kind: "device", name: "web01", identifier: "CN=WEB01,OU=Servers,DC=corp,DC=example,DC=test", parentOu: null, attributes: { memberOf: ["CN=Web Servers,DC=corp,DC=example,DC=test"] } }];
    h.state.tags = [
      tag("t-grp", "web-group", [{ kind: "device_directory_group", ref: "CN=Web Servers,DC=corp,DC=example,DC=test" }]),
      tag("t-ou", "server-ou", [{ kind: "device_directory_ou", ref: "OU=Servers,DC=corp,DC=example,DC=test" }]),
    ];
    const out = await computeEffectiveTags("ep-1");
    expect(out.map((t) => t.tagName).sort()).toEqual(["server-ou", "web-group"]);
    expect(h.prisma.directoryObject.findMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.directoryObject.findMany.mock.calls[0][0].where).toMatchObject({ kind: "device", name: { equals: "web01", mode: "insensitive" } });
  });

  it("a USER's group does not tag the device through a device source, and vice versa", async () => {
    // The device's computer object is in no group; a user-group source must
    // not match just because the ref happens to be the same string.
    h.state.tags = [
      tag("t-u", "user-group", [{ kind: "directory_group", ref: "CN=Web Servers,DC=corp,DC=example,DC=test" }]),
      tag("t-d", "device-group", [{ kind: "device_directory_group", ref: "CN=Finance,DC=corp,DC=example,DC=test" }]),
    ];
    h.state.devices = [{ kind: "device", name: "web01", identifier: null, parentOu: null, attributes: { memberOf: ["CN=Web Servers,DC=corp,DC=example,DC=test"] } }];
    expect(await computeEffectiveTags("ep-1")).toEqual([]);
  });
});

describe("computeEffectiveTags with Azure Arc sources", () => {
  const arcTags = () => [
    tag("t-prod", "arc-prod", [{ kind: "device_arc_tag", ref: "Environment=Production" }]),
    tag("t-rg", "arc-rg-web", [{ kind: "device_arc_resource_group", ref: "rg-web" }]),
    tag("t-any", "arc-owned", [{ kind: "device_arc_tag", ref: "owner" }]),
  ];

  it("tags an endpoint from its Arc record's Azure tags and resource group, in one lookup", async () => {
    h.state.endpoint = { ...h.state.endpoint, hostname: "WEB01.corp.example.test" };
    h.state.devices = [arcRow("web01", "RG-Web", { environment: "Production", Owner: "infra" })];
    h.state.tags = arcTags();
    const out = await computeEffectiveTags("ep-1");
    expect(out.map((t) => t.tagName).sort()).toEqual(["arc-owned", "arc-prod", "arc-rg-web"]);
    expect(out.find((t) => t.tagName === "arc-prod")!.reasons).toEqual(["Arc tag Environment=Production"]);
    // ONE query serves the directory view and the Arc view.
    expect(h.prisma.directoryObject.findMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.directoryObject.findMany.mock.calls[0][0].where).toMatchObject({ kind: "device", name: { equals: "web01", mode: "insensitive" } });
  });

  it("does not look anything up while no tag has a directory or Arc source", async () => {
    h.state.devices = [arcRow("web01", "rg-web", { owner: "infra" })];
    h.state.tags = [tag("t-web", "web-servers", [{ kind: "device_hostname", ref: "web*" }])];
    await computeEffectiveTags("ep-1");
    expect(h.prisma.directoryObject.findMany).not.toHaveBeenCalled();
  });

  it("two Arc machines sharing the name match NOTHING — tags are never merged across machines", async () => {
    // e.g. the same short name in two subscriptions. Merging would hand this
    // host the Azure tags of a different machine.
    h.state.devices = [
      arcRow("web01", "rg-web", { Environment: "Production" }),
      arcRow("WEB01", "rg-lab", { owner: "lab" }),
    ];
    h.state.tags = arcTags();
    expect(await computeEffectiveTags("ep-1")).toEqual([]);
  });

  it("an AD / Entra computer object is not an Arc record, and an Arc record is not a computer object", async () => {
    h.state.devices = [
      // A directory row that happens to carry Arc-looking attributes but no source marker.
      { kind: "device", name: "web01", identifier: "CN=WEB01,OU=Servers,DC=corp,DC=example,DC=test", parentOu: null, attributes: { memberOf: ["CN=Web Servers,DC=corp,DC=example,DC=test"], resourceGroup: "rg-web", tags: { owner: "x" } } },
    ];
    h.state.tags = [...arcTags(), tag("t-grp", "web-group", [{ kind: "device_directory_group", ref: "CN=Web Servers,DC=corp,DC=example,DC=test" }])];
    expect((await computeEffectiveTags("ep-1")).map((t) => t.tagName)).toEqual(["web-group"]);

    // The reverse: an Arc row alone grants no directory group / OU.
    h.state.devices = [arcRow("web01", "rg-web", { owner: "infra" }, { memberOf: ["CN=Web Servers,DC=corp,DC=example,DC=test"] })];
    h.state.tags = [
      tag("t-grp", "web-group", [{ kind: "device_directory_group", ref: "CN=Web Servers,DC=corp,DC=example,DC=test" }]),
      tag("t-ou", "server-ou", [{ kind: "device_directory_ou", ref: "DC=corp,DC=example,DC=test" }]),
      tag("t-any", "arc-owned", [{ kind: "device_arc_tag", ref: "owner" }]),
    ];
    expect((await computeEffectiveTags("ep-1")).map((t) => t.tagName)).toEqual(["arc-owned"]);
  });

  it("one Arc record beside one computer object: each feeds its own sources", async () => {
    h.state.devices = [
      { kind: "device", name: "web01", identifier: "CN=WEB01,OU=Servers,DC=corp,DC=example,DC=test", parentOu: null, attributes: { memberOf: [] } },
      arcRow("web01", "rg-web", { Environment: "Production" }),
    ];
    h.state.tags = [
      tag("t-ou", "server-ou", [{ kind: "device_directory_ou", ref: "OU=Servers,DC=corp,DC=example,DC=test" }]),
      tag("t-prod", "arc-prod", [{ kind: "device_arc_tag", ref: "Environment=Production" }]),
    ];
    expect((await computeEffectiveTags("ep-1")).map((t) => t.tagName).sort()).toEqual(["arc-prod", "server-ou"]);
  });

  it("the join is the hostname the agent REPORTS (business rule 16): a renamed host takes the other machine's Arc tags", async () => {
    // Pinned so the limit of this source is explicit, not accidental.
    h.state.devices = [arcRow("db01", "rg-db", { Environment: "Production" })];
    h.state.tags = arcTags();
    expect(await computeEffectiveTags("ep-1")).toEqual([]);
    h.state.endpoint = { ...h.state.endpoint, hostname: "db01" };
    expect((await computeEffectiveTags("ep-1")).map((t) => t.tagName)).toEqual(["arc-prod"]);
  });

  it("tolerates a malformed mirrored row", async () => {
    h.state.devices = [{ kind: "device", name: "web01", identifier: null, parentOu: null, attributes: { source: "azurearc", tags: ["not", "a", "map"], resourceGroup: 7 } }];
    h.state.tags = arcTags();
    expect(await computeEffectiveTags("ep-1")).toEqual([]);
  });
});

describe("addSource validation", () => {
  beforeEach(() => { h.state.tags = [tag("t1", "web-servers", [])]; });

  it("stores the canonical ref and refuses a duplicate", async () => {
    await addSource("t1", { kind: "device_hostname", ref: " WEB* " }, "admin");
    expect(h.state.sources[0]).toMatchObject({ kind: "device_hostname", ref: "web*" });
    await expect(addSource("t1", { kind: "device_hostname", ref: "web*" })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("refuses an unknown kind, a bad ref and a manual assignment to a missing endpoint", async () => {
    await expect(addSource("t1", { kind: "device_serial", ref: "x" })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(addSource("t1", { kind: "device_hostname", ref: "*" })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(addSource("t1", { kind: "device_kind", ref: "" })).rejects.toMatchObject({ httpStatus: 400 });
    h.state.endpoint = null;
    await expect(addSource("t1", { kind: "device_manual", ref: "ep-missing" })).rejects.toMatchObject({ httpStatus: 400 });
    h.state.endpoints.add("ep-9");
    await addSource("t1", { kind: "device_manual", ref: "ep-9" });
    expect(h.state.sources.at(-1)).toMatchObject({ kind: "device_manual", ref: "ep-9" });
  });

  it("stores the Arc sources in canonical form and refuses a malformed one", async () => {
    await addSource("t1", { kind: "device_arc_tag", ref: " Environment =Production" }, "admin");
    expect(h.state.sources.at(-1)).toMatchObject({ kind: "device_arc_tag", ref: "Environment=Production" });
    await addSource("t1", { kind: "device_arc_resource_group", ref: " rg-web " }, "admin");
    expect(h.state.sources.at(-1)).toMatchObject({ kind: "device_arc_resource_group", ref: "rg-web" });
    await expect(addSource("t1", { kind: "device_arc_tag", ref: "=x" })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(addSource("t1", { kind: "device_arc_resource_group", ref: "rg web" })).rejects.toMatchObject({ httpStatus: 400 });
  });
});

describe("recordHeartbeat and device facts", () => {
  it("an unchanged report changes nothing and audits nothing", async () => {
    const res = await recordHeartbeat("ep-1", { hostname: "web01", osVersion: "AlmaLinux 9.9", facts: { kind: "server", managedBy: ["satellite"] } }, null);
    expect(res.factsChanged).toBe(false);
    expect(h.events).not.toHaveBeenCalled();
    expect("deviceFacts" in h.prisma.endpoint.update.mock.calls[0][0].data).toBe(false);
  });

  it("new facts are stored in canonical form and reported as a change", async () => {
    const res = await recordHeartbeat("ep-1", { facts: { kind: "server", domain: "CORP.example.test", managedBy: ["satellite", "arc"] } }, null);
    expect(res.factsChanged).toBe(true);
    expect(h.state.endpoint.deviceFacts).toEqual({ kind: "server", domain: "corp.example.test", managedBy: ["arc", "satellite"] });
  });

  it("an OS upgrade is a change", async () => {
    expect((await recordHeartbeat("ep-1", { osVersion: "AlmaLinux 9.10" }, null)).factsChanged).toBe(true);
  });

  it("a rename after enrollment reconciles AND is audited as a warning", async () => {
    const res = await recordHeartbeat("ep-1", { hostname: "db01" }, "198.51.100.7");
    expect(res.factsChanged).toBe(true);
    expect(h.events).toHaveBeenCalledTimes(1);
    expect(h.events.mock.calls[0][0]).toMatchObject({ action: "endpoint.hostname_changed", level: "warning", details: { from: "web01", to: "db01", ip: "198.51.100.7" } });
  });

  it("the first hostname an endpoint ever reports is a change but not a rename", async () => {
    h.state.endpoint.hostname = null;
    const res = await recordHeartbeat("ep-1", { hostname: "web01" }, null);
    expect(res.factsChanged).toBe(true);
    expect(h.events).not.toHaveBeenCalled();
  });

  it("an agent that sends no facts leaves the stored ones alone", async () => {
    const res = await recordHeartbeat("ep-1", {}, null);
    expect(res.factsChanged).toBe(false);
    expect(h.state.endpoint.deviceFacts).toEqual({ kind: "server", managedBy: ["satellite"] });
  });
});
