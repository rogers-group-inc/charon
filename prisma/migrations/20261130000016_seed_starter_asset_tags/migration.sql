-- Server Settings → Identification → Tags: a starter tag set for an
-- endpoint / ZTNA install, so the registry is not empty on first open.
-- All are ordinary manual tags (no auto-assign filter); operators may rename,
-- recolor or delete any of them. ON CONFLICT keeps an operator's own tag of
-- the same name untouched. These are asset tags (asset_tags), NOT the ZTNA
-- tags pushed to Fortinet (tags).
-- gen_random_uuid() is core in PostgreSQL 13+.

INSERT INTO "asset_tags" ("id", "name", "category", "color", "updated_at") VALUES
  -- Ownership: who the device belongs to.
  (gen_random_uuid()::text, 'Corporate',      'Ownership',   '#4fc3f7', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'BYOD',           'Ownership',   '#f59e0b', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Contractor',     'Ownership',   '#a78bfa', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Guest',          'Ownership',   '#f472b6', CURRENT_TIMESTAMP),
  -- Device Role: what the device is used for.
  (gen_random_uuid()::text, 'Workstation',    'Device Role', '#38bdf8', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Laptop',         'Device Role', '#34d399', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Server',         'Device Role', '#818cf8', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Kiosk',          'Device Role', '#fb923c', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Shared Device',  'Device Role', '#2dd4bf', CURRENT_TIMESTAMP),
  -- Platform: the operating system family the agent runs on.
  (gen_random_uuid()::text, 'Windows',        'Platform',    '#4fc3f7', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'macOS',          'Platform',    '#c084fc', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Linux',          'Platform',    '#facc15', CURRENT_TIMESTAMP),
  -- Location: where the device normally connects from.
  (gen_random_uuid()::text, 'Office',         'Location',    '#4ade80', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Remote',         'Location',    '#e879f9', CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Field Site',     'Location',    '#fb923c', CURRENT_TIMESTAMP),
  -- Access Level: how sensitive the device's access is (severity colors).
  (gen_random_uuid()::text, 'Privileged',     'Access Level', 'severity:serious',       CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Restricted',     'Access Level', 'severity:warning',       CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'Standard',       'Access Level', 'severity:informational', CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;
