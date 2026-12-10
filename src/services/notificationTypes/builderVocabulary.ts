/**
 * src/services/notificationTypes/builderVocabulary.ts — the condition-tree builder vocabulary
 * published to the UI (ported from Polaris): SCOPE_FIELD_META and scopeConditionMeta — the
 * endpoint fields, labels and operators the device-filter builder offers.
 */

import { SCOPE_GROUP_OPS, SCOPE_FIELD_OPS, SCOPE_CONDITION_MAX_DEPTH, SCOPE_CONDITION_MAX_RULES } from "./scopeConditions.js";
import { SCOPE_RANK_LADDER } from "./specificity.js";

// ─── Condition-tree builder vocabulary (published to the UI) ────────────────

/**
 * Per-field presentation: the label the builder shows and which option list
 * feeds its value suggestions ("assetTypes" | "tags" | "osPlatforms" |
 * "managedBy" from /scope-options; null = free text). `values` is a closed
 * list the builder offers as-is.
 */
const SCOPE_FIELD_META: Record<string, { label: string; optionsFrom: string | null; values?: string[] }> = {
  assetType: { label: "Device kind", optionsFrom: "assetTypes", values: ["server", "workstation"] },
  hostname: { label: "Hostname", optionsFrom: null },
  os: { label: "Operating system", optionsFrom: "osPlatforms" },
  osVersion: { label: "OS version", optionsFrom: null },
  tag: { label: "ZTNA tag", optionsFrom: "tags" },
  subnet: { label: "Subnet / IP", optionsFrom: null },
  status: { label: "Endpoint status", optionsFrom: null, values: ["pending", "enrolled", "online", "offline", "revoked"] },
  boundUser: { label: "Bound user", optionsFrom: null },
  managedBy: { label: "Managed by", optionsFrom: "managedBy", values: ["intune", "ad", "satellite", "arc"] },
  domain: { label: "Domain", optionsFrom: null },
  agentVersion: { label: "Agent version", optionsFrom: null },
  postureState: { label: "Posture", optionsFrom: null, values: ["unknown", "compliant", "noncompliant"] },
  // NOTE: `assetId` remains a valid field for saved rules (SCOPE_FIELD_OPS +
  // the evaluator still handle it) but is deliberately absent here, so it is
  // not offered as a new builder choice — a raw id targets one endpoint with no
  // precedence meaning; use hostname instead.
};

/**
 * The builder catalog for one field vocabulary. `specificity` is meaningful only
 * for automations (it drives the carve-out ladder), so it rides the caller's
 * choice of field set rather than being unconditional.
 */
export function scopeConditionMeta(fieldOps: Record<string, readonly string[]>) {
  return {
    groupOps: SCOPE_GROUP_OPS,
    groupOpLabels: {
      and: "All child conditions must be satisfied (AND)",
      or: "At least one child condition must be satisfied (OR)",
      none: "All child conditions must NOT be satisfied",
      notAll: "At least one child condition must NOT be satisfied",
    },
    operatorLabels: {
      equals: "is equal to",
      notEquals: "is not equal to",
      contains: "contains",
      notContains: "does not contain",
      startsWith: "starts with",
      endsWith: "ends with",
      has: "is applied",
      notHas: "is not applied",
      // Named by HOW the addresses are given, since `subnet` offers two ways
      // (CIDR / Range) and the dropdown is where the choice is made.
      inCidr: "is within CIDR",
      notInCidr: "is not within CIDR",
      inRange: "is within range",
      notInRange: "is not within range",
    },
    // What the value box holds for an operator whose value is not the field's
    // usual kind. The builder reads it for the placeholder, the suggestion
    // list (none for a range) and its own pre-save check; an operator absent
    // here takes the field's defaults.
    operatorValueKinds: {
      inCidr: "cidr",
      notInCidr: "cidr",
      inRange: "ipRange",
      notInRange: "ipRange",
    },
    fields: Object.keys(fieldOps)
      .filter((field) => SCOPE_FIELD_META[field])
      .map((field) => ({
        field,
        label: SCOPE_FIELD_META[field]!.label,
        ops: fieldOps[field],
        optionsFrom: SCOPE_FIELD_META[field]!.optionsFrom,
        ...(SCOPE_FIELD_META[field]!.values ? { values: SCOPE_FIELD_META[field]!.values } : {}),
      })),
    maxDepth: SCOPE_CONDITION_MAX_DEPTH,
    maxRules: SCOPE_CONDITION_MAX_RULES,
    // Precedence ladder (least → most specific). Drives the wizard's
    // "Specificity" indicator; the carve-out engine ranks scopes by it. Only
    // automations have a precedence model, so it's omitted elsewhere.
    ...(fieldOps === SCOPE_FIELD_OPS ? { specificity: SCOPE_RANK_LADDER } : {}),
  };
}
