/**
 * src/services/notificationTypes/metricMeta.ts — per-metric metadata (ported from Polaris):
 * METRIC_META / FIELD_META / CHANGE_TYPE_META the builder reads, and the dimension
 * applicability check the dimension-values endpoint validates through.
 *
 * Polaris's forecast levels, probe-loss windows, saturation ceilings and its interface /
 * sensor / path-check / interface-tag / member-IP matchers have no Charon counterpart (no
 * such metrics or component dimensions) and are not carried.
 */

import { ASSET_METRICS, ASSET_STATE_FIELDS } from "./triggers.js";
import { DEVICE_FILTER_DIMENSIONS } from "./specificity.js";
import { METRIC_DIMENSIONS, FIELD_DIMENSIONS } from "./dimensions.js";

// ─── Display metadata (builder UI only; engine validates via the Zod schemas) ──
// Human label + unit per asset_metric metric.
export const METRIC_META: Record<string, { label: string; unit: string }> = {
  minutesSinceSeen: { label: "Minutes since last seen", unit: "min" },
  enforcementDriftCount: { label: "Fortinet objects in drift", unit: "" },
  enforcementErrorCount: { label: "Fortinet objects in error", unit: "" },
  tagCount: { label: "ZTNA tags held", unit: "" },
  postureAgeMinutes: { label: "Minutes since posture evaluated", unit: "min" },
};

// Human label + value vocabulary per asset_state field. `kind` drives the
// builder's value control: enum → a select over `values`; bool → yes/no;
// dynamic → a select filled from live data (the tag names); text → free input.
export const FIELD_META: Record<string, { label: string; kind: "enum" | "bool" | "number" | "text" | "dynamic"; values?: string[]; placeholder?: string; equalityOnly?: boolean; integralDimension?: string; holdCounted?: boolean; subject?: string }> = {
  // EndpointStatus. "offline" is the endpoint-silence job's verdict.
  status: { label: "Endpoint status", kind: "enum", values: ["pending", "enrolled", "online", "offline", "revoked"] },
  postureState: { label: "Posture", kind: "enum", values: ["unknown", "compliant", "noncompliant"] },
  // Rule 17: monitor by default; enforce needs `enforcement` fullwrite.
  hostEnforcementMode: { label: "Host enforcement mode", kind: "enum", values: ["monitor", "enforce"] },
  hostEnforcementStatus: { label: "Host enforcement status", kind: "enum", values: ["monitoring", "applied", "rolled_back", "error", "unsupported", "held"] },
  enforcementSyncStatus: { label: "Fortinet sync status", kind: "enum", values: ["in_sync", "dry_run", "pending", "drift", "error"] },
  userBound: { label: "User bound", kind: "bool", values: ["yes", "no"], equalityOnly: true },
  // The compared value IS the tag name; the builder offers the tag list.
  tag: { label: "Holds ZTNA tag", kind: "dynamic", placeholder: "tag name", equalityOnly: true },
};

export const CHANGE_TYPE_META: Record<string, string> = {
  endpoint_enrolled: "Endpoint enrolled",
  endpoint_revoked: "Endpoint revoked",
  endpoint_hostname_changed: "Endpoint hostname changed",
  endpoint_posture_changed: "Endpoint posture changed",
  host_enforcement_mode_changed: "Host enforcement mode changed",
  host_enforcement_rolled_back: "Host enforcement rolled back",
  enforcement_error: "Fortinet enforcement error",
  enforcement_mode_changed: "Integration enforcement mode changed (dry-run ⇄ enforce)",
  integration_test_failed: "Integration connection test failed",
  integration_test_recovered: "Integration connection test recovered",
  discovery_failed: "Directory discovery failed",
};

/**
 * Is `dimension` a valid dimensionFilter input for `metricOrField` (an
 * ASSET_METRICS name, an ASSET_STATE_FIELDS name — the two share no name)?
 * The dimension-values endpoint validates through this so a stale client gets
 * a 400 rather than an empty list that reads as "these endpoints report none".
 */
export function triggerDimensionApplicable(metricOrField: string, dimension: string): boolean {
  if (METRIC_DIMENSIONS[metricOrField]?.includes(dimension)) return true;
  if (FIELD_DIMENSIONS[metricOrField]?.includes(dimension)) return true;
  return (
    (DEVICE_FILTER_DIMENSIONS as readonly string[]).includes(dimension) &&
    ((ASSET_METRICS as readonly string[]).includes(metricOrField) ||
      (ASSET_STATE_FIELDS as readonly string[]).includes(metricOrField))
  );
}
