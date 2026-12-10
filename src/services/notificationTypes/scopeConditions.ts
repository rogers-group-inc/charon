/**
 * src/services/notificationTypes/scopeConditions.ts — the core rule vocabulary and the scope condition tree (ported from
 * polaris, business rule 22): severities, event levels, comparators and aggregations, and the
 * nested AND / OR endpoint filter — its fields, operators, schema and limits. The scope keys
 * keep polaris's names (`allAssets`, `assetTypes`, `assetIds` …) and select ENDPOINTS.
 */

import { z } from "zod";
import { isValidCidr, isValidIpAddress, ipInCidr, parseIpv4Range, ipInIpv4Range } from "../../utils/cidr.js";

// Notification severity (rule.severity → notification.severity). Ordered
// least → most severe. NOTE: distinct from EVENT_LEVELS below — that's the
// audit-Event level vocabulary the `event` trigger's minLevel filters against.
export const SEVERITIES = ["notice", "informational", "warning", "serious", "critical"] as const;

// Audit-Event levels (logEvent), used only by the event-trigger minLevel filter.
export const EVENT_LEVELS = ["info", "warning", "error"] as const;

/**
 * The asset Event the delivery drain writes for every alert email it sends
 * (notificationDeliveryService.emailSentEventsFor). Rule 22(d) (polaris 106): the
 * event tail never lets it fire or reset an automation — an event automation
 * matching `*` or `notification.*` with an email action would otherwise raise
 * itself once per email it sent, forever.
 */
export const ALERT_EMAIL_SENT_ACTION = "notification.email_sent";

/** Pure — rule 22(d) (polaris 106)'s guard, shared by the event tail and its test. */
export function eventFeedsAutomations(action: string): boolean {
  return action !== ALERT_EMAIL_SENT_ACTION;
}

export const CLEAR_BEHAVIORS = ["manual", "auto", "timed"] as const;

export const COMPARATORS = [">", ">=", "<", "<=", "==", "!="] as const;

export const AGGREGATIONS = ["latest", "avg", "median", "min", "max"] as const;

export type Severity = (typeof SEVERITIES)[number];

export type Comparator = (typeof COMPARATORS)[number];

/** Rank of a severity (higher = more severe); -1 for an unknown string. */
export function severityRank(s: string): number {
  return (SEVERITIES as readonly string[]).indexOf(s);
}

// ─── Scope condition tree (nested AND/OR endpoint filtering) ────────────────
// `scope.condition` is a nested group of per-field rules — the wizard's
// SolarWinds-style builder. Group combinators:
//   and    = all children must be satisfied
//   or     = at least one child must be satisfied
//   none   = all children must NOT be satisfied      (¬or)
//   notAll = at least one child must NOT be satisfied (¬and)
// Rules are (field, operator, value) over ENDPOINT identity columns; evaluation
// is the pure `evaluateScopeCondition` below — used by the in-memory matcher
// AND the engine's post-SQL filter, so the semantics can't drift.
//
// Charon divergence (business rule 22): polaris's tree runs over its asset
// inventory (manufacturer / model / interfaces / SSIDs / IPAM subnet names /
// the Polaris Agent). Charon's runs over the Endpoint row: the agent-reported
// kind ("server" | "workstation" — kept under polaris's `assetType` key so
// stored trees and the shared builder read the same shape), hostname, OS,
// ZTNA tags, current IP, enrollment status, the bound user, the management
// systems that own the device, its directory domain, agent version and
// posture. Every field is a column (or the endpoint's tag set, loaded with the
// row), so there are no relation-backed leaves to prefetch.

export const SCOPE_GROUP_OPS = ["and", "or", "none", "notAll"] as const;

type ScopeGroupOp = (typeof SCOPE_GROUP_OPS)[number];

const STRING_OPS = ["equals", "notEquals", "contains", "notContains", "startsWith", "endsWith"] as const;

/**
 * The two ways a `subnet` ("Subnet / IP") rule can name addresses, each with
 * its negation:
 *   - CIDR  (`inCidr`)  — "10.20.0.0/16", or a bare IP read as a /32;
 *   - Range (`inRange`) — "10.20.0.10-10.20.0.50" (or "10.20.0.10-50"),
 *                         inclusive, IPv4.
 * Both are pure over the endpoint's current IP. (Polaris's third form, a
 * registry subnet NAME, needs an IPAM registry Charon does not have.)
 */
const SUBNET_RANGE_OPS = ["inRange", "notInRange"] as const;

const SUBNET_OPS = ["inCidr", "notInCidr", ...SUBNET_RANGE_OPS] as const;

export const SCOPE_FIELD_OPS: Record<string, readonly string[]> = {
  // The endpoint's kind as its agent reports it (deviceFacts.kind).
  assetType: ["equals", "notEquals"],
  hostname: STRING_OPS,
  // osPlatform: "windows" | "macos" | "linux".
  os: STRING_OPS,
  osVersion: STRING_OPS,
  // One ZTNA tag the endpoint currently holds (EndpointTag).
  tag: ["has", "notHas"],
  // The endpoint's current IP (Endpoint.currentIp).
  subnet: SUBNET_OPS,
  // EndpointStatus: pending | enrolled | online | offline | revoked.
  status: ["equals", "notEquals"],
  assetId: ["equals", "notEquals"],
  // The bound user — the directory key (UPN / sub) or display name.
  boundUser: STRING_OPS,
  // A management system that owns the device (deviceFacts.managedBy[]):
  // intune | ad | satellite | arc. Multi-valued like `tag`.
  managedBy: ["has", "notHas"],
  // The directory domain the device is joined to (deviceFacts.domain).
  domain: STRING_OPS,
  agentVersion: STRING_OPS,
  // PostureState: unknown | compliant | noncompliant.
  postureState: ["equals", "notEquals"],
};

/**
 * Fields whose VALUE is a CIDR (or a bare IP, read as a host route) rather than
 * a string to compare.
 */
const CIDR_VALUED_FIELDS = new Set(["subnet"]);

export interface ScopeConditionRule {
  field: string;
  operator: string;
  value: string;
}

export interface ScopeConditionGroup {
  op: ScopeGroupOp;
  children: (ScopeConditionGroup | ScopeConditionRule)[];
}

/**
 * Build a condition-tree schema over one field vocabulary.
 */
function makeScopeConditionSchema(
  fieldOps: Record<string, readonly string[]>,
): z.ZodType<ScopeConditionGroup> {
  const ruleSchema = z
    .object({
      field: z.enum(Object.keys(fieldOps) as [string, ...string[]]),
      operator: z.string().min(1).max(30),
      value: z.string().min(1).max(200),
    })
    .strict()
    .superRefine((r, ctx) => {
      const ops = fieldOps[r.field] ?? [];
      if (!ops.includes(r.operator)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `operator "${r.operator}" is not valid for field "${r.field}"` });
      }
      if ((SUBNET_RANGE_OPS as readonly string[]).includes(r.operator)) {
        if (!parseIpv4Range(r.value)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `"${r.value}" must be an IPv4 range, first to last (e.g. 10.20.0.10-10.20.0.50)` });
        }
      } else if (CIDR_VALUED_FIELDS.has(r.field) && !isValidCidr(r.value) && !isValidIpAddress(r.value)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `"${r.value}" must be a CIDR (e.g. 10.20.0.0/16) or an IP address` });
      }
    });

  const groupSchema: z.ZodType<ScopeConditionGroup> = z.lazy(() =>
    z
      .object({
        op: z.enum(SCOPE_GROUP_OPS),
        children: z.array(z.union([ruleSchema, groupSchema])).max(50),
      })
      .strict(),
  ) as z.ZodType<ScopeConditionGroup>;
  return groupSchema;
}

/** Automations `scope.condition`. */
export const scopeConditionSchema: z.ZodType<ScopeConditionGroup> = makeScopeConditionSchema(SCOPE_FIELD_OPS);

/**
 * Depth + rule caps for a condition tree. Exported because the published
 * builder catalog states them and the schema enforces them — two copies of the
 * number is how the builder comes to allow a nesting the server refuses.
 */
export const SCOPE_CONDITION_MAX_DEPTH = 5;

export const SCOPE_CONDITION_MAX_RULES = 100;

/** Depth/size guard for a condition tree (defense against pathological input). */
export function scopeConditionStats(cond: ScopeConditionGroup): { depth: number; rules: number } {
  let rules = 0;
  const depthOf = (g: ScopeConditionGroup): number =>
    1 + Math.max(0, ...g.children.map((c) => {
      if ("op" in c) return depthOf(c as ScopeConditionGroup);
      rules++;
      return 0;
    }));
  const depth = depthOf(cond);
  return { depth, rules };
}

/** Every field a tree actually references. */
export function conditionFields(cond: ScopeConditionGroup): Set<string> {
  const out = new Set<string>();
  const walk = (g: ScopeConditionGroup): void => {
    for (const c of g.children) {
      if ("op" in c) walk(c as ScopeConditionGroup);
      else out.add((c as ScopeConditionRule).field);
    }
  };
  walk(cond);
  return out;
}

/**
 * The endpoint fields the condition evaluator reads (matcher + engine select).
 * Mirrors polaris's ScopeConditionAsset over the Endpoint row: `assetType` is
 * the agent-reported kind, `os` the platform, `ipAddress` the current IP.
 */
export interface ScopeConditionAsset {
  id: string;
  assetType?: string | null;
  hostname?: string | null;
  os?: string | null;
  osVersion?: string | null;
  tags?: string[];
  ipAddress?: string | null;
  status?: string | null;
  boundUser?: string | null;
  managedBy?: string[];
  domain?: string | null;
  agentVersion?: string | null;
  postureState?: string | null;
}

/** The endpoint value a string-op rule compares against, lower-cased. */
function scopeStringField(field: string, asset: ScopeConditionAsset): string {
  const raw =
    field === "hostname" ? asset.hostname
      : field === "os" ? asset.os
        : field === "osVersion" ? asset.osVersion
          : field === "boundUser" ? asset.boundUser
            : field === "domain" ? asset.domain
              : field === "agentVersion" ? asset.agentVersion
                : null;
  return (raw ?? "").toLowerCase();
}

/** Apply one string operator. */
function compareString(operator: string, haystack: string, needle: string): boolean {
  switch (operator) {
    case "equals": return haystack === needle;
    case "notEquals": return haystack !== needle;
    case "contains": return haystack.includes(needle);
    case "notContains": return !haystack.includes(needle);
    case "startsWith": return haystack.startsWith(needle);
    case "endsWith": return haystack.endsWith(needle);
    default: return false;
  }
}

function matchScopeRule(rule: ScopeConditionRule, asset: ScopeConditionAsset): boolean {
  const v = rule.value.toLowerCase();
  const str = (raw: string | null | undefined): string => (raw ?? "").toLowerCase();
  switch (rule.field) {
    case "assetType": {
      const eq = str(asset.assetType) === v;
      return rule.operator === "notEquals" ? !eq : eq;
    }
    case "status": {
      const eq = str(asset.status) === v;
      return rule.operator === "notEquals" ? !eq : eq;
    }
    case "postureState": {
      const eq = str(asset.postureState) === v;
      return rule.operator === "notEquals" ? !eq : eq;
    }
    case "assetId": {
      const eq = (asset.id ?? "") === rule.value;
      return rule.operator === "notEquals" ? !eq : eq;
    }
    case "tag": {
      const has = (asset.tags ?? []).some((t) => t.toLowerCase() === v);
      return rule.operator === "notHas" ? !has : has;
    }
    case "managedBy": {
      const has = (asset.managedBy ?? []).some((t) => t.toLowerCase() === v);
      return rule.operator === "notHas" ? !has : has;
    }
    case "subnet": {
      const ip = asset.ipAddress ?? "";
      if ((SUBNET_RANGE_OPS as readonly string[]).includes(rule.operator)) {
        const inside = !!ip && ipInIpv4Range(ip, rule.value);
        return rule.operator === "notInRange" ? !inside : inside;
      }
      let inside = false;
      if (ip) {
        try { inside = ipInCidr(ip, scopeCidrOf(rule.value)); } catch { inside = false; }
      }
      return rule.operator === "notInCidr" ? !inside : inside;
    }
    default: // hostname / os / osVersion / boundUser / domain / agentVersion — string ops
      return compareString(rule.operator, scopeStringField(rule.field, asset), v);
  }
}

/**
 * Evaluate a condition tree against an endpoint. Empty-group semantics follow
 * boolean identities (and([])=true, or([])=false, none=¬or, notAll=¬and) —
 * the wizard converts an empty ROOT group to allAssets, so stored trees
 * always carry at least one rule.
 */
export function evaluateScopeCondition(cond: ScopeConditionGroup, asset: ScopeConditionAsset): boolean {
  const results = cond.children.map((c) =>
    "op" in c ? evaluateScopeCondition(c as ScopeConditionGroup, asset) : matchScopeRule(c as ScopeConditionRule, asset),
  );
  switch (cond.op) {
    case "and": return results.every(Boolean);
    case "or": return results.some(Boolean);
    case "none": return !results.some(Boolean);
    case "notAll": return !results.every(Boolean);
    default: return false;
  }
}

export const scopeSchema = z
  .object({
    allAssets: z.boolean().optional(),
    assetTypes: z.array(z.string().max(100)).max(100).optional(),
    tags: z.array(z.string().max(100)).max(200).optional(),
    assetIds: z.array(z.string().max(100)).max(2000).optional(),
    // CIDRs (or bare IPs = /32, /128 for v6) the endpoint's current IP must fall
    // inside. Validated at save; matched in memory (ipInCidr) after the SQL pass.
    subnetCidrs: z
      .array(
        z.string().min(1).max(100).refine((c) => isValidCidr(c) || isValidIpAddress(c), {
          message: "must be a CIDR (e.g. 10.20.0.0/16) or an IP address",
        }),
      )
      .max(100)
      .optional(),
    // Nested AND/OR condition tree (the wizard's device-filter builder).
    // Authoritative when present; the flat dimensions above remain for
    // API-written and pre-builder rules (both AND together if combined).
    condition: scopeConditionSchema.optional().nullable(),
  })
  .strict()
  .superRefine((sc, ctx) => {
    if (sc.condition) {
      const { depth, rules } = scopeConditionStats(sc.condition);
      if (depth > SCOPE_CONDITION_MAX_DEPTH) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["condition"], message: `condition groups nest at most ${SCOPE_CONDITION_MAX_DEPTH} deep` });
      if (rules > SCOPE_CONDITION_MAX_RULES) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["condition"], message: `at most ${SCOPE_CONDITION_MAX_RULES} rules per condition tree` });
    }
  });

/** Bare IP → host CIDR so scope subnet entries accept either form. */
export function scopeCidrOf(entry: string): string {
  return isValidIpAddress(entry) ? entry + (entry.includes(":") ? "/128" : "/32") : entry;
}
