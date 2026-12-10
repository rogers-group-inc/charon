/**
 * src/cli/seed.ts → seedDatabase(): the built-in roles. Business rule 19: the
 * Restricted role is seeded protected with an EMPTY matrix, so every function
 * key — including one added after this seed ran — reads `none`.
 */
import { describe, it, expect, vi } from "vitest";
import { seedDatabase } from "../../src/cli/seed.ts";

async function seededRoles() {
  const upsert = vi.fn(async () => ({}));
  const prisma = { role: { upsert }, user: {} } as never;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await seedDatabase(prisma);
  log.mockRestore();
  return upsert.mock.calls.map((c) => (c as unknown as [{ where: { name: string }; create: Record<string, unknown>; update: Record<string, unknown> }])[0]);
}

describe("seedDatabase — built-in roles", () => {
  it("seeds Administrator, Operator, Read-Only and Restricted, all built-in", async () => {
    const calls = await seededRoles();
    expect(calls.map((c) => c.where.name)).toEqual(["Administrator", "Operator", "Read-Only", "Restricted"]);
    for (const c of calls) expect(c.create.isBuiltIn).toBe(true);
  });

  it("seeds Restricted protected with an empty matrix, on create and on re-seed (rule 19)", async () => {
    const r = (await seededRoles()).find((c) => c.where.name === "Restricted")!;
    for (const data of [r.create, r.update]) {
      expect(data.isProtected).toBe(true);
      expect(data.permissions).toEqual({});
    }
  });
});
