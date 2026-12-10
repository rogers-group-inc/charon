/**
 * Guard: a function key added after the first release must reach the built-in
 * roles of an install that already exists.
 *
 * The seed (src/cli/seed.ts) writes the built-in roles' matrices, but the
 * in-app updater runs migrations, never the seed, and a missing key reads as
 * `none`. So every key outside the original catalogue must be named in some
 * migration under prisma/migrations (a backfill like
 * 20261210000500_builtin_role_key_backfill). Adding a key without one fails here.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FUNCTION_KEYS } from "../../src/api/middleware/permissions.js";

/** The keys every install's seed already wrote before any backfill existed. */
const ORIGINAL_KEYS = new Set([
  "apiTokens", "authentication", "credentials", "directory", "endpoints", "enforcement",
  "events", "groups", "integrations", "invitationCodes", "policies", "roles",
  "serverSettingsData", "serverSettingsSystem", "tags", "users",
]);

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../prisma/migrations");

function allMigrationSql(): string {
  let sql = "";
  for (const dir of readdirSync(migrationsDir)) {
    const file = join(migrationsDir, dir, "migration.sql");
    if (existsSync(file)) sql += readFileSync(file, "utf8") + "\n";
  }
  return sql;
}

describe("function keys added after the first release", () => {
  const sql = allMigrationSql();
  const added = FUNCTION_KEYS.map((d) => d.key).filter((k) => !ORIGINAL_KEYS.has(k));

  it("finds the keys the notification port added", () => {
    expect(added).toEqual(expect.arrayContaining(["automationManagement", "alerts", "alertClear", "maintenanceManagement", "contacts"]));
  });

  it.each(added)("%s is backfilled onto the built-in roles by a migration", (key) => {
    expect(sql).toContain(`'${key}'`);
  });
});
