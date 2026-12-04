/**
 * tests/unit/azureArcRequests.test.ts
 *
 * Charon-side addition (not in polaris): the Azure Arc service's network
 * behaviour against a MOCKED fetch. azureArcService.test.ts (copied from
 * polaris) covers the pure helpers and arcRunCommand.test.ts the dispatch;
 * this file pins what the read path, the connection test, the query console
 * and the result read actually send — URLs, api-versions, bodies — so a
 * change to one is deliberate.
 *
 * NOTHING HERE REACHES AZURE. These are the shapes the code sends, not
 * evidence that Azure accepts them.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/utils/sleep.js", () => ({ sleep: vi.fn(async () => {}) }));

import {
  arcSweepBlockedReason, buildArcMachinesQuery, discoverMachines, dispatchRunCommand, listRunCommandTargets,
  proxyQuery, readRunCommandResult, testConnection,
} from "../../src/services/azureArcService.js";
import { arcDeviceObject, arcMirrorSweepBlockedReason, ARC_DEVICE_SOURCE, DISCOVERABLE_TYPES } from "../../src/services/discovery/directoryDiscovery.js";
import { sleep } from "../../src/utils/sleep.js";

// Placeholder GUIDs and *.example.test names only — never a real tenant.
const SUB = "11111111-1111-1111-1111-111111111111";
const SUB2 = "22222222-2222-2222-2222-222222222222";
const ARM_ID = `/subscriptions/${SUB}/resourceGroups/rg-prod/providers/Microsoft.HybridCompute/machines/WEB01`;
const PROPS = {
  status: "Connected", agentVersion: "1.45.02993", displayName: "WEB01",
  dnsFqdn: "web01.corp.example.test", osType: "Linux", osName: "linux", osSku: "AlmaLinux 9.4", osVersion: "5.14.0",
};
const RP_ROW = { id: ARM_ID, name: "WEB01", type: "Microsoft.HybridCompute/machines", location: "eastus", tags: { Environment: "Production" }, properties: PROPS };
const ARG_ROW = { ...RP_ROW, id: ARM_ID.toLowerCase(), type: "microsoft.hybridcompute/machines", subscriptionId: SUB, resourceGroup: "rg-prod" };

function res(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    json: async () => body,
  };
}
const TOKEN_OK = res(200, { access_token: "tok-1", expires_in: 3600 });
/** Compares the parsed HOST — a substring test would also match a URL that merely mentions it. */
function isTokenUrl(u: unknown): boolean {
  try { return new URL(String(u)).host === "login.microsoftonline.com"; } catch { return false; }
}

type Route = (url: URL, init: any) => ReturnType<typeof res> | undefined;
let fetchMock: ReturnType<typeof vi.fn>;
let cfgSeq = 0;
let CONFIG: any;

function route(arm: Route) {
  fetchMock.mockImplementation(async (url: string, init: any) => {
    if (isTokenUrl(url)) return TOKEN_OK;
    return arm(new URL(String(url)), init) ?? res(404, { error: { message: "unrouted" } });
  });
}
function armCalls() {
  return fetchMock.mock.calls.filter(([u]) => !isTokenUrl(u)).map(([url, init]) => ({ url: String(url), init }));
}
const SUBS_PAGE = res(200, { value: [{ subscriptionId: SUB, displayName: "Prod" }, { subscriptionId: SUB2, displayName: "Lab" }] });
const isArg = (u: URL) => u.pathname === "/providers/Microsoft.ResourceGraph/resources";
const rpList = (u: URL) => u.pathname.match(/^\/subscriptions\/([^/]+)\/providers\/Microsoft\.HybridCompute\/machines$/)?.[1];

beforeEach(() => {
  // A fresh tenant per test: the service caches tokens per tenant:client:scope.
  CONFIG = { tenantId: `tenant-${++cfgSeq}`, clientId: "client-a", clientSecret: "s3cret" };
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(sleep).mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("token + transport", () => {
  it("requests a client-credentials token for the ARM scope and sends it as a bearer", async () => {
    route((u) => (u.pathname === "/subscriptions" ? res(200, { value: [] }) : undefined));
    await discoverMachines(CONFIG);

    const [tokenUrl, tokenInit] = fetchMock.mock.calls.find(([u]) => isTokenUrl(u))!;
    expect(String(tokenUrl)).toBe(`https://login.microsoftonline.com/${CONFIG.tenantId}/oauth2/v2.0/token`);
    expect(tokenInit.method).toBe("POST");
    const form = new URLSearchParams(tokenInit.body);
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("scope")).toBe("https://management.azure.com/.default");
    expect(form.get("client_id")).toBe("client-a");

    const first = armCalls()[0];
    expect(first.url).toBe("https://management.azure.com/subscriptions?api-version=2022-12-01");
    expect(first.init.headers.Authorization).toBe("Bearer tok-1");
  });

  it("re-acquires the token once on a 401, then gives up", async () => {
    let n = 0;
    route((u) => (u.pathname === "/subscriptions" ? (n++ === 0 ? res(401) : res(200, { value: [] })) : undefined));
    await discoverMachines(CONFIG);
    expect(fetchMock.mock.calls.filter(([u]) => isTokenUrl(u))).toHaveLength(2);

    route(() => res(401, { error: { message: "still no" } }));
    await expect(discoverMachines({ ...CONFIG, tenantId: "always-401" })).rejects.toThrow(/401/);
  });

  it("waits out a 429 by the server's Retry-After and stops after three retries", async () => {
    let n = 0;
    route((u) => (u.pathname === "/subscriptions" ? (n++ < 2 ? res(429, {}, { "retry-after": "7" }) : res(200, { value: [] })) : undefined));
    await discoverMachines(CONFIG);
    expect(vi.mocked(sleep).mock.calls.map((c) => c[0])).toEqual([7000, 7000]);

    vi.mocked(sleep).mockClear();
    route(() => res(429, {}, { "retry-after": "1" }));
    await expect(discoverMachines({ ...CONFIG, tenantId: "always-429" })).rejects.toThrow(/throttl/i);
    expect(vi.mocked(sleep)).toHaveBeenCalledTimes(3);
  });

  it("surfaces a bad secret as the operator-readable AAD message", async () => {
    fetchMock.mockImplementation(async () => res(401, { error_description: "AADSTS7000215: Invalid client secret provided." }));
    await expect(discoverMachines(CONFIG)).rejects.toThrow(/Client secret is invalid or expired/);
  });
});

describe("discoverMachines", () => {
  it("reads the roster with ONE Resource Graph query, paged by $skipToken in the body", async () => {
    let page = 0;
    route((u) => {
      if (u.pathname === "/subscriptions") return SUBS_PAGE;
      if (isArg(u)) return page++ === 0 ? res(200, { data: [ARG_ROW], $skipToken: "next-1" }) : res(200, { data: [{ ...ARG_ROW, id: ARM_ID.toLowerCase() + "2", name: "WEB02" }] });
      return undefined;
    });

    const out = await discoverMachines(CONFIG);

    const arg = armCalls().filter((c) => isArg(new URL(c.url)));
    expect(arg).toHaveLength(2);
    expect(arg[0].url).toBe("https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01");
    expect(arg[0].init.method).toBe("POST");
    expect(JSON.parse(arg[0].init.body)).toEqual({
      query: buildArcMachinesQuery({ subscriptionIds: [SUB, SUB2] }),
      options: { resultFormat: "objectArray", $top: 1000 },
      subscriptions: [SUB, SUB2],
    });
    expect(JSON.parse(arg[1].init.body).options.$skipToken).toBe("next-1");

    expect(out.machines.map((m) => m.name)).toEqual(["WEB01", "WEB02"]);
    expect(out.machines[0].subscriptionName).toBe("Prod");
    expect(out).toMatchObject({ subscriptionsQueried: 2, usedFallback: false, clusters: [] });
    expect(out.absence).toMatchObject({ subscriptionsRead: [SUB, SUB2], complete: true, scoped: false, clusterIds: null });
    expect(out.absence!.machineIds).toHaveLength(2);
    expect(arcMirrorSweepBlockedReason(out)).toBeNull();
    // Charon never sets the polaris enrichment toggles, so the roster is the ONLY Resource Graph query.
    expect(arg.every((c) => JSON.parse(c.init.body).query.includes("microsoft.hybridcompute/machines"))).toBe(true);
  });

  it("falls back to the per-subscription list when Resource Graph is refused", async () => {
    route((u) => {
      if (u.pathname === "/subscriptions") return SUBS_PAGE;
      if (isArg(u)) return res(403, { error: { code: "AuthorizationFailed", message: "no ARG" } });
      const sub = rpList(u);
      if (sub === SUB) return res(200, { value: [RP_ROW] });
      if (sub === SUB2) return res(200, { value: [] });
      return undefined;
    });

    const out = await discoverMachines(CONFIG);

    expect(out.usedFallback).toBe(true);
    expect(out.machines).toHaveLength(1);
    expect(armCalls().map((c) => c.url)).toContain(
      `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.HybridCompute/machines?api-version=2024-07-10`,
    );
    expect(arcMirrorSweepBlockedReason(out)).toBeNull();
  });

  it("keeps going past one unreadable subscription — and Charon then keeps every mirrored machine", async () => {
    const progress: string[] = [];
    route((u) => {
      if (u.pathname === "/subscriptions") return SUBS_PAGE;
      const sub = rpList(u);
      if (sub === SUB) return res(200, { value: [RP_ROW] });
      if (sub === SUB2) return res(403, { error: { message: "no Reader" } });
      return undefined;
    });

    const out = await discoverMachines({ ...CONFIG, useResourceGraph: false }, undefined, (_s, _l, m) => progress.push(m));

    expect(armCalls().some((c) => isArg(new URL(c.url)))).toBe(false); // ARG switched off
    expect(out.machines).toHaveLength(1);
    expect(out.absence!.subscriptionsRead).toEqual([SUB]);
    expect(progress.join("\n")).toMatch(/subscription Lab could not be read/);
    // polaris's own check passes this run (it then decides per machine); the
    // mirror's per-kind sweep cannot, so Charon blocks it outright.
    expect(arcSweepBlockedReason(out)).toBeNull();
    expect(arcMirrorSweepBlockedReason(out)).toBe("1 subscription(s) in scope could not be read");
  });

  it("reads only the configured subscriptions, even when they cannot be enumerated", async () => {
    route((u) => {
      if (u.pathname === "/subscriptions") return res(403, { error: { message: "no list" } });
      if (isArg(u)) return res(200, { data: [ARG_ROW] });
      return undefined;
    });
    const out = await discoverMachines({ ...CONFIG, subscriptionInclude: [`/subscriptions/${SUB.toUpperCase()}`, "' | project 1 | where '"] });
    expect(out.subscriptionsQueried).toBe(1);
    const body = JSON.parse(armCalls().find((c) => isArg(new URL(c.url)))!.init.body);
    expect(body.subscriptions).toEqual([SUB]);
    // The only operator text that reaches the query language is a validated GUID.
    expect(body.query).not.toContain("project 1");
  });

  it("applies the filters client-side; a filtered-out machine still counts as present in Azure", async () => {
    const lab = { ...ARG_ROW, id: ARM_ID.toLowerCase().replace("web01", "lab01"), name: "LAB01", resourceGroup: "rg-lab", properties: { ...PROPS, displayName: "LAB01", status: "Disconnected" } };
    route((u) => (u.pathname === "/subscriptions" ? SUBS_PAGE : isArg(u) ? res(200, { data: [ARG_ROW, lab, { name: "no-id" }] }) : undefined));

    const byRg = await discoverMachines({ ...CONFIG, resourceGroupExclude: ["rg-lab"] });
    expect(byRg.machines.map((m) => m.name)).toEqual(["WEB01"]);
    expect(byRg.absence!.machineIds).toHaveLength(2);

    const connectedOnly = await discoverMachines({ ...CONFIG, includeDisconnected: false });
    expect(connectedOnly.machines.map((m) => m.name)).toEqual(["WEB01"]);
    expect((await discoverMachines(CONFIG)).machines.map((m) => m.name)).toEqual(["WEB01", "LAB01"]);
  });

  it("no visible subscription, and an emptied roster, both block the removal sweep", async () => {
    route((u) => (u.pathname === "/subscriptions" ? res(200, { value: [] }) : undefined));
    const none = await discoverMachines(CONFIG);
    expect(none.machines).toEqual([]);
    expect(arcMirrorSweepBlockedReason(none)).not.toBeNull();

    route((u) => (u.pathname === "/subscriptions" ? SUBS_PAGE : isArg(u) ? res(200, { data: [] }) : undefined));
    expect(arcMirrorSweepBlockedReason(await discoverMachines({ ...CONFIG, tenantId: "emptied" }))).toMatch(/empty/);
  });

  it("fetches the network profile per machine only when asked", async () => {
    route((u) => {
      if (u.pathname === "/subscriptions") return SUBS_PAGE;
      if (isArg(u)) return res(200, { data: [ARG_ROW] });
      if (u.pathname === ARM_ID.toLowerCase()) return res(200, { properties: { networkProfile: { networkInterfaces: [{ ipAddresses: [{ address: "192.0.2.10" }] }] } } });
      return undefined;
    });
    expect((await discoverMachines(CONFIG)).machines[0].ipAddresses).toEqual([]);
    expect(armCalls().some((c) => new URL(c.url).pathname === ARM_ID.toLowerCase())).toBe(false);

    const out = await discoverMachines({ ...CONFIG, fetchNetworkProfile: true });
    expect(out.machines[0].ipAddresses).toEqual(["192.0.2.10"]);
    expect(armCalls().map((c) => c.url)).toContain(`https://management.azure.com${ARM_ID.toLowerCase()}?api-version=2024-07-10`);
  });
});

describe("the mirror row (directoryDiscovery → arcDeviceObject)", () => {
  it("is a discoverable type whose machines become `device` rows carrying the facts the tag sources match on", async () => {
    expect(DISCOVERABLE_TYPES.has("azurearc")).toBe(true);
    route((u) => (u.pathname === "/subscriptions" ? SUBS_PAGE : isArg(u) ? res(200, { data: [ARG_ROW] }) : undefined));
    const [m] = (await discoverMachines(CONFIG)).machines;
    expect(arcDeviceObject(m)).toEqual({
      kind: "device",
      externalId: ARM_ID.toLowerCase(),
      name: "WEB01",
      identifier: "web01.corp.example.test",
      attributes: {
        source: ARC_DEVICE_SOURCE,
        osType: "linux",
        osName: "linux",
        osVersion: "5.14.0",
        status: "Connected",
        location: "eastus",
        resourceGroup: "rg-prod",
        subscriptionId: SUB,
        tags: { Environment: "Production" },
        ipAddresses: [],
        agentVersion: "1.45.02993",
      },
    });
    expect(ARC_DEVICE_SOURCE).toBe("azurearc");
  });

  it("falls back to the short name when Arc reports no FQDN, and never stores the app secret or a blob", () => {
    const row = arcDeviceObject({
      armId: ARM_ID.toLowerCase(), name: "WEB01", subscriptionId: SUB, resourceGroup: "rg-prod", azureRegion: "",
      displayName: "WEB01", dnsFqdn: null, adFqdn: "WEB01", osType: null, osName: null, osSku: null, osVersion: null,
      status: null, agentVersion: null, tags: {}, ipAddresses: ["192.0.2.10"],
    } as any);
    expect(row.identifier).toBe("WEB01");
    expect(Object.keys(row.attributes!).sort()).toEqual(
      ["agentVersion", "ipAddresses", "location", "osName", "osType", "osVersion", "resourceGroup", "source", "status", "subscriptionId", "tags"],
    );
  });
});

describe("testConnection", () => {
  it("names the missing field without calling out", async () => {
    expect(await testConnection({ ...CONFIG, tenantId: "" })).toEqual({ ok: false, message: "Tenant ID is required" });
    expect(await testConnection({ ...CONFIG, clientId: "" })).toEqual({ ok: false, message: "Client ID is required" });
    expect(await testConnection({ ...CONFIG, clientSecret: "" })).toEqual({ ok: false, message: "Client secret is required" });
    expect((await testConnection({ ...CONFIG, subscriptionInclude: ["nope"] })).message).toMatch(/Not a valid subscription ID/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails a valid app registration that has no role assignment (a token alone is not success)", async () => {
    route((u) => (u.pathname === "/subscriptions" ? res(200, { value: [] }) : undefined));
    const out = await testConnection(CONFIG);
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/Reader role/);
  });

  it("reads each subscription, then probes for machines in the first — and writes nothing", async () => {
    route((u) => {
      if (u.pathname === "/subscriptions") return SUBS_PAGE;
      if (u.pathname === `/subscriptions/${SUB}` || u.pathname === `/subscriptions/${SUB2}`) return res(200, { subscriptionId: "x" });
      if (rpList(u) === SUB) return res(200, { value: [RP_ROW] });
      return undefined;
    });
    const out = await testConnection(CONFIG);
    expect(out.ok).toBe(true);
    expect(out.message).toMatch(/2 subscriptions/);
    const urls = armCalls().map((c) => c.url);
    expect(urls).toContain(`https://management.azure.com/subscriptions/${SUB}?api-version=2022-12-01`);
    expect(urls.some((u) => u.startsWith(`https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.HybridCompute/machines?api-version=2024-07-10`))).toBe(true);
    expect(armCalls().every((c) => (c.init.method ?? "GET") === "GET")).toBe(true);
  });

  it("reports an unreadable subscription and an unregistered resource provider distinctly", async () => {
    route((u) => (u.pathname === "/subscriptions" ? SUBS_PAGE : res(403, { error: { message: "denied" } })));
    expect((await testConnection(CONFIG)).message).toMatch(/subscription Prod could not be read/);

    route((u) => {
      if (u.pathname === "/subscriptions") return SUBS_PAGE;
      if (rpList(u)) return res(404, { error: { message: "not registered" } });
      return res(200, {});
    });
    const out = await testConnection({ ...CONFIG, tenantId: "rp-missing" });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/Microsoft\.HybridCompute resource provider may not be registered/);
  });
});

describe("proxyQuery — the API console", () => {
  it("GETs an ARM path with the stored credentials", async () => {
    route(() => res(200, { value: [] }));
    await proxyQuery(CONFIG, "GET", `/subscriptions/${SUB}/providers/Microsoft.HybridCompute/machines`, { "api-version": "2024-07-10", $top: "5" });
    const c = armCalls()[0];
    expect(c.init.method).toBe("GET");
    expect(c.init.body).toBeUndefined();
    expect(c.url).toBe(`https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.HybridCompute/machines?api-version=2024-07-10&%24top=5`);
  });

  it("allows POST to the Resource Graph query endpoint and NOWHERE else", async () => {
    route(() => res(200, { data: [] }));
    await proxyQuery(CONFIG, "POST", "/providers/Microsoft.ResourceGraph/resources", { "api-version": "2022-10-01" }, { query: "Resources | take 1" });
    expect(armCalls()[0].init.method).toBe("POST");
    expect(JSON.parse(armCalls()[0].init.body)).toEqual({ query: "Resources | take 1" });

    fetchMock.mockClear();
    // The write that matters most: a run command must not be creatable from the console.
    await expect(proxyQuery(CONFIG, "POST", `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.HybridCompute/machines/m/runCommands/x`, { "api-version": "2024-07-10" }, { properties: {} }))
      .rejects.toMatchObject({ httpStatus: 400 });
    await expect(proxyQuery(CONFIG, "POST", `/subscriptions/${SUB}`, { "api-version": "1" })).rejects.toThrow(/POST is only permitted/);
    expect(armCalls().every((c) => c.init.method !== "POST")).toBe(true);
  });

  it("refuses a path outside /subscriptions/ and /providers/, and a missing api-version", async () => {
    await expect(proxyQuery(CONFIG, "GET", "/tenants", { "api-version": "2022-12-01" })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(proxyQuery(CONFIG, "GET", "https://attacker.example.test/subscriptions/x", { "api-version": "1" })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(proxyQuery(CONFIG, "GET", `/subscriptions/${SUB}`)).rejects.toThrow(/api-version/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cannot be steered off management.azure.com by the path", async () => {
    route(() => res(200, {}));
    for (const path of ["/subscriptions/@attacker.example.test/x", "/subscriptions/../../attacker.example.test", "/providers/\\attacker.example.test"]) {
      await proxyQuery(CONFIG, "GET", path, { "api-version": "1" }).catch(() => {});
    }
    for (const c of armCalls()) expect(new URL(c.url).host).toBe("management.azure.com");
  });

  it("refuses dot segments that would leave the allowed roots once normalized", async () => {
    for (const path of [
      "/subscriptions/../tenants",
      "/subscriptions/%2e%2e/tenants",
      "/providers/./../tenants",
      "/subscriptions/x?api-version=1",
      "/subscriptions/x#frag",
    ]) {
      await expect(proxyQuery(CONFIG, "GET", path, { "api-version": "2022-12-01" })).rejects.toMatchObject({ httpStatus: 400 });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("run command — exact request shapes", () => {
  const target = (over: Record<string, unknown> = {}) => ({
    armId: ARM_ID.toLowerCase(), name: "srv1", subscriptionId: SUB, resourceGroup: "rg-9", azureRegion: "westeurope", osType: "linux", status: "Connected", ...over,
  });
  const RUN = { allowRunCommand: true };

  it("PUTs the script to the machine's runCommands resource", async () => {
    route(() => res(201, { id: "rc" }));
    await dispatchRunCommand({ ...CONFIG, ...RUN }, [target()], { windows: "WIN-BODY", linux: "LIN-BODY" }, { runCommandName: "charon-ssh-onboarding" });
    const c = armCalls()[0];
    expect(c.init.method).toBe("PUT");
    expect(c.url).toBe(
      `https://management.azure.com/subscriptions/${SUB}/resourceGroups/rg-9` +
      "/providers/Microsoft.HybridCompute/machines/srv1/runCommands/charon-ssh-onboarding?api-version=2024-07-10",
    );
    expect(JSON.parse(c.init.body)).toEqual({
      location: "westeurope",
      properties: { source: { script: "LIN-BODY" }, asyncExecution: true, timeoutInSeconds: 600 },
    });
  });

  it("percent-encodes every path segment it takes from a target", async () => {
    route(() => res(201, {}));
    await dispatchRunCommand({ ...CONFIG, ...RUN }, [target({ name: "a/b?x=1", resourceGroup: "rg #1" })], { windows: "W", linux: "L" }, { runCommandName: "charon-ssh-onboarding" });
    const u = new URL(armCalls()[0].url);
    expect(u.host).toBe("management.azure.com");
    expect(u.pathname).toContain("/resourceGroups/rg%20%231/");
    expect(u.pathname).toContain("/machines/a%2Fb%3Fx%3D1/runCommands/");
    expect([...u.searchParams.keys()]).toEqual(["api-version"]);
  });

  it("holds the write concurrency at 4 across a full 200-machine batch", async () => {
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (isTokenUrl(url)) return TOKEN_OK;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return res(201, {});
    });
    const out = await dispatchRunCommand({ ...CONFIG, ...RUN }, Array.from({ length: 200 }, (_, i) => target({ name: `m${i}` })), { windows: "W", linux: "L" }, { runCommandName: "charon-ssh-onboarding" });
    expect(out.filter((r) => r.dispatched)).toHaveLength(200);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("reads the outcome from the same resource with its instance view", async () => {
    route(() => res(200, { properties: { provisioningState: "Succeeded", instanceView: { exitCode: 0, output: "onboarded", error: "" } } }));
    const out = await readRunCommandResult(CONFIG, target(), "charon-ssh-onboarding");
    expect(out).toEqual({ provisioningState: "Succeeded", exitCode: 0, stdout: "onboarded", stderr: "" });
    const c = armCalls()[0];
    expect(c.init.method).toBe("GET");
    expect(c.url).toBe(
      `https://management.azure.com/subscriptions/${SUB}/resourceGroups/rg-9` +
      "/providers/Microsoft.HybridCompute/machines/srv1/runCommands/charon-ssh-onboarding?api-version=2024-07-10&$expand=instanceView",
    );
  });

  it("reads a still-running command as no exit code, a never-created one as null, and rethrows anything else", async () => {
    route(() => res(200, { properties: { provisioningState: "Running" } }));
    expect(await readRunCommandResult(CONFIG, target(), "charon-ssh-onboarding")).toEqual({ provisioningState: "Running", exitCode: null, stdout: null, stderr: null });
    route(() => res(404, { error: { message: "not found" } }));
    expect(await readRunCommandResult(CONFIG, target(), "charon-ssh-onboarding")).toBeNull();
    route(() => res(403, { error: { message: "denied" } }));
    await expect(readRunCommandResult(CONFIG, target(), "charon-ssh-onboarding")).rejects.toThrow(/403/);
  });

  it("the picker's roster honours the integration's filters and writes nothing", async () => {
    const lab = { ...ARG_ROW, id: ARM_ID.toLowerCase().replace("web01", "lab01"), name: "LAB01", resourceGroup: "rg-lab" };
    route((u) => (u.pathname === "/subscriptions" ? SUBS_PAGE : isArg(u) ? res(200, { data: [ARG_ROW, lab] }) : undefined));
    const roster = await listRunCommandTargets({ ...CONFIG, resourceGroupExclude: ["rg-lab"] });
    expect(roster.map((m) => m.name)).toEqual(["WEB01"]);
    expect(armCalls().some((c) => c.init?.method === "PUT")).toBe(false);
  });
});
