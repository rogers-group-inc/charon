/**
 * tests/integration/arcTagSources.test.ts — the Azure Arc tag sources end to
 * end against a real database (a *_test one; skips otherwise — see _helpers.ts).
 *
 * Pins what the unit suites cannot: the migration really added
 * `device_arc_tag` / `device_arc_resource_group` to the TagSourceKind enum, an
 * Arc machine persists through the mirror as a `device` row with the
 * attributes the lookup reads, and computeEffectiveTags joins an endpoint to
 * it by short hostname — refusing when two Arc machines share the name.
 */

import { it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../../src/db.js";
import { arcDeviceObject, persistObjects } from "../../src/services/discovery/directoryDiscovery.js";
import { normalizeArcMachine } from "../../src/services/azureArcService.js";
import { addSource, computeEffectiveTags } from "../../src/services/tagService.js";
import { dbDescribe, dbReachable } from "./_helpers.js";

const SUB = "11111111-1111-1111-1111-111111111111";
const SUB2 = "22222222-2222-2222-2222-222222222222";
const HOST = "arc-it-web01";
const TAGS = ["arc-it-prod", "arc-it-rg", "arc-it-owned"];

let integrationId = "";
let endpointId = "";

function machine(sub: string, rg: string, tags: Record<string, string>) {
  return arcDeviceObject(normalizeArcMachine({
    id: `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.HybridCompute/machines/${HOST.toUpperCase()}`,
    name: HOST.toUpperCase(), location: "eastus", tags,
    properties: { osType: "Linux", status: "Connected", dnsFqdn: `${HOST}.corp.example.test` },
  })!);
}

async function cleanup() {
  await prisma.tag.deleteMany({ where: { name: { in: TAGS } } });
  await prisma.endpoint.deleteMany({ where: { hostname: `${HOST}.corp.example.test` } });
  await prisma.integration.deleteMany({ where: { name: "arc-it-integration" } });
}

beforeAll(async () => {
  if (!dbReachable) return;
  await cleanup();
  integrationId = (await prisma.integration.create({ data: { type: "azurearc", name: "arc-it-integration", config: {} } })).id;
  endpointId = (await prisma.endpoint.create({ data: { hostname: `${HOST}.corp.example.test`, status: "online", osPlatform: "linux" } })).id;
  const [prod, rg, owned] = await Promise.all(TAGS.map((name) => prisma.tag.create({ data: { name } })));
  // Through the service, so the refs are validated and the enum values hit Postgres.
  await addSource(prod.id, { kind: "device_arc_tag", ref: "environment=Production" }, "test");
  await addSource(rg.id, { kind: "device_arc_resource_group", ref: "RG-WEB" }, "test");
  await addSource(owned.id, { kind: "device_arc_tag", ref: "Owner" }, "test");
});

afterAll(async () => {
  if (!dbReachable) return;
  await cleanup();
});

const mine = async () => (await computeEffectiveTags(endpointId)).map((t) => t.tagName).filter((n) => TAGS.includes(n)).sort();

dbDescribe("Azure Arc tag sources", () => {
  it("stores both kinds in the TagSourceKind enum", async () => {
    const kinds = (await prisma.tagSource.findMany({ where: { tag: { name: { in: TAGS } } }, select: { kind: true } })).map((s) => s.kind).sort();
    expect(kinds).toEqual(["device_arc_resource_group", "device_arc_tag", "device_arc_tag"]);
  });

  it("tags nothing until the machine is mirrored, then tags from Azure's values", async () => {
    expect(await mine()).toEqual([]);

    const counts = await persistObjects(integrationId, [machine(SUB, "rg-web", { Environment: "Production", owner: "infra" })]);
    expect(counts.device).toBe(1);
    const row = await prisma.directoryObject.findFirst({ where: { integrationId, kind: "device" } });
    expect(row!.name).toBe(HOST.toUpperCase());
    expect(row!.attributes).toMatchObject({ source: "azurearc", resourceGroup: "rg-web", tags: { Environment: "Production", owner: "infra" } });

    expect(await mine()).toEqual(["arc-it-owned", "arc-it-prod", "arc-it-rg"]);
  });

  it("follows a changed Azure tag on the next read", async () => {
    await persistObjects(integrationId, [machine(SUB, "rg-web", { Environment: "Staging", owner: "infra" })]);
    expect(await mine()).toEqual(["arc-it-owned", "arc-it-rg"]);
  });

  it("matches nothing once a second Arc machine carries the same name", async () => {
    await persistObjects(integrationId, [
      machine(SUB, "rg-web", { Environment: "Production", owner: "infra" }),
      machine(SUB2, "rg-lab", { Environment: "Production" }),
    ]);
    expect(await prisma.directoryObject.count({ where: { integrationId, kind: "device" } })).toBe(2);
    expect(await mine()).toEqual([]);
  });
});
