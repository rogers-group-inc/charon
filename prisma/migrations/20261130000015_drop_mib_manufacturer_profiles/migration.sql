-- Server Settings → Credentials: drop polaris's MIB database and manufacturer
-- profiles (SNMP device polling). Charon is agent-based; nothing reads these
-- tables. manufacturer_aliases stays (device-icon resolution, Identification tab).
--
-- The credential store keeps only the agent-era types (winrm, ssh, restapi).
-- Rows of the retired types would be invisible to the tab yet still hold
-- sealed secrets, so they are removed rather than orphaned.

-- Children first (their FKs point at mib_files / manufacturer_profiles / credentials).
DROP TABLE IF EXISTS "manufacturer_custom_widgets";
DROP TABLE IF EXISTS "manufacturer_profile_metric_overrides";
DROP TABLE IF EXISTS "manufacturer_profile_metrics";
DROP TABLE IF EXISTS "manufacturer_profiles";
DROP TABLE IF EXISTS "mib_files";

DELETE FROM "credentials" WHERE "type" IN ('snmp', 'http');
