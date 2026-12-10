/**
 * tests/integration/restrictedRole.test.ts — business rule 19 against a real
 * database (a *_test one; skips otherwise — see _helpers.ts).
 *
 * Pins what the unit suites cannot: migration 20261210141200_restricted_role
 * really left a protected built-in `Restricted` row with an empty matrix, and
 * provisionExternalUser lands a first-time user of EVERY login path (SAML,
 * OIDC, LDAP, Entra App Proxy) with no group mapping on it — while a mapped
 * group still wins and an existing user's role is never demoted to it.
 */

import { it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../../src/db.js";
import { provisionExternalUser, DEFAULT_SSO_ROLE_NAME, type ExternalProvider } from "../../src/services/ssoProvisioning.js";
import { invalidateGroupMappingCache } from "../../src/services/groupMappingService.js";
import { normalizePermissions } from "../../src/api/middleware/permissions.js";
import { dbDescribe, dbReachable } from "./_helpers.js";

const PFX = "it-restricted";
const MAPPED_ROLE = `${PFX}-mapped`;

async function cleanup() {
  await prisma.user.deleteMany({ where: { username: { startsWith: PFX } } });
  await prisma.groupMapping.deleteMany({ where: { groupKey: { startsWith: PFX } } });
  await prisma.role.deleteMany({ where: { name: MAPPED_ROLE } });
  invalidateGroupMappingCache();
}

dbDescribe("Restricted role (rule 19)", () => {
  beforeAll(async () => { if (dbReachable) await cleanup(); });
  afterAll(async () => { if (dbReachable) await cleanup(); });

  it("the migration left a protected built-in Restricted role reading none everywhere", async () => {
    expect(DEFAULT_SSO_ROLE_NAME).toBe("Restricted");
    const role = await prisma.role.findUnique({ where: { name: "Restricted" } });
    expect(role).not.toBeNull();
    expect(role!.isBuiltIn).toBe(true);
    expect(role!.isProtected).toBe(true);
    expect(role!.permissions).toEqual({});
    expect(Object.values(normalizePermissions(role!.permissions)).every((l) => l === "none")).toBe(true);
  });

  const paths: Array<[ExternalProvider, "azureOid" | "oidcSubject" | "ldapUid"]> = [
    ["saml", "azureOid"],
    ["oidc", "oidcSubject"],
    ["ldap", "ldapUid"],
    ["entra-proxy", "azureOid"],
  ];
  for (const [provider, field] of paths) {
    it(`a first-time ${provider} user with no group mapping lands on Restricted + needsRoleReview`, async () => {
      const u = await provisionExternalUser({
        provider, externalIdField: field, externalId: `${PFX}-${provider}-id`,
        usernameHint: `${PFX}.${provider}@example.test`, groups: [`${PFX}-unmapped`],
      });
      expect(u.role.name).toBe("Restricted");
      expect(u.needsRoleReview).toBe(true);
      expect(u.authProvider).toBe(provider);
    });
  }

  it("a mapped group still wins, and a later unmapped login never demotes that user to Restricted", async () => {
    const role = await prisma.role.create({ data: { name: MAPPED_ROLE, permissions: { events: "read" } } });
    await prisma.groupMapping.create({ data: { provider: "oidc", groupKey: `${PFX}-ops`, roleId: role.id } });
    invalidateGroupMappingCache();
    const profile = { provider: "oidc" as const, externalIdField: "oidcSubject" as const, externalId: `${PFX}-mapped-id`, usernameHint: `${PFX}.mapped` };

    const first = await provisionExternalUser({ ...profile, groups: [`${PFX}-ops`] });
    expect(first.role.name).toBe(MAPPED_ROLE);
    expect(first.needsRoleReview).toBe(false);

    const again = await provisionExternalUser({ ...profile, groups: [] });
    expect(again.role.name).toBe(MAPPED_ROLE);
  });
});
