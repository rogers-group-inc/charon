BEGIN;

-- Backfill the function keys added by the notification port (rule 22) onto
-- the built-in roles of an install that already exists.
--
-- Why a migration: the built-in roles' matrices are written by the seed
-- (src/cli/seed.ts), but the in-app updater runs migrations, never the seed.
-- A missing key reads as `none` (normalizePermissions / requirePermission),
-- so without this an updated install's Administrator could not open
-- Automations, Alerts, Maintenance or the Address Book.
--
-- Levels are the seed's: Administrator fullwrite, Operator write, Read-Only
-- read. A key the role already carries is never overwritten (the existing
-- matrix is the right-hand side of ||), so an operator's edit to Operator or
-- Read-Only survives. The protected `Restricted` role (rule 19) is skipped by
-- name: its matrix stays empty on purpose. A fresh install has no roles yet
-- when this runs, updates nothing, and gets the full matrix from the seed.
--
-- Bumping updatedAt changes the role version, so live sessions re-snapshot.

WITH levels("name", "level") AS (
  VALUES ('Administrator', 'fullwrite'),
         ('Operator',      'write'),
         ('Read-Only',     'read')
), updated AS (
  UPDATE "roles" r
     SET "permissions" = jsonb_build_object(
                           'automationManagement',  l."level",
                           'alerts',                l."level",
                           'alertClear',            l."level",
                           'maintenanceManagement', l."level",
                           'contacts',              l."level"
                         ) || r."permissions"::jsonb,
         "updatedAt" = CURRENT_TIMESTAMP
    FROM levels l
   WHERE r."name" = l."name"
     AND r."is_built_in"
     AND NOT (r."permissions"::jsonb ?& ARRAY['automationManagement', 'alerts', 'alertClear', 'maintenanceManagement', 'contacts'])
  RETURNING r."id", r."name"
)
INSERT INTO "events" ("id", "timestamp", "level", "levelRank", "action", "resourceType", "resourceId", "resourceName", "actor", "message", "details")
SELECT gen_random_uuid()::text,
       CURRENT_TIMESTAMP,
       'info',
       0,
       'role.permissions.backfilled',
       'role',
       u."id",
       u."name",
       'system',
       'Built-in role "' || u."name" || '" gained the notification function keys it was missing',
       jsonb_build_object('keys', jsonb_build_array('automationManagement', 'alerts', 'alertClear', 'maintenanceManagement', 'contacts'))
  FROM updated u;

COMMIT;
