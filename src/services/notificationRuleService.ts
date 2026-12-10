/**
 * src/services/notificationRuleService.ts
 *
 * Notification RULE business logic (ported from Polaris): scope matching
 * (which endpoints a rule applies to), the "rules matching this endpoint"
 * lookup, the option lists the automation builder's pickers read, rule CRUD
 * and the change-type subscription cache. Scope matching is shared by the
 * endpoint lookup and the builder's preview so they can't drift.
 *
 * Charon divergence: api_call header values are sealed here with crypto.ts
 * envelopes before every write (rule 3, utils/actionHeaderMask) — Polaris
 * sealed them in a Prisma extension.
 */

import { restoreMaskedActionHeaders, sealActionHeaders } from "../utils/actionHeaderMask.js";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";
import { createTtlCache } from "../utils/ttlCache.js";
import { parseDeviceFacts, MANAGED_BY_VALUES } from "./tagService.js";
import type { RuleScope, Trigger, RuleInput, Severity, CompositeLeaf, TriggerConditionGroup, ScopeAsset, DeviceFilterAsset } from "./notificationTypes.js";
import {
  isAssetScopedTrigger,
  isTriggerLeaf,
  resolveTierLadder,
  severityRank,
  deviceFilterMatch,
  CHANGE_TYPE_ACTIONS,
  legacyMirrorOfV2,
  normalizeRuleToV2,
  allRuleActionRefs,
  refreshMatchedResetSnapshots,
  type RuleActionRef,
  type RuleActionCarrier,
  notifyChannelIds,
  buildShadowIndex,
  isAssetShadowed,
  triggerSignature,
  scopeRank,
  scopeMatchesAsset,
  scopeForTrigger,
} from "./notificationTypes.js";
import { isBlockedOutboundHost } from "../utils/netGuard.js";
import { bumpQuietTimeCache } from "./quietTimeHoldService.js";

/**
 * Scope membership (ScopeAsset + scopeMatchesAsset) lives in notificationTypes
 * beside the condition evaluator it delegates to. Re-exported here because the
 * engine, the routes and the tests import it from this path.
 */
export { scopeMatchesAsset, type ScopeAsset } from "./notificationTypes.js";

// ─── Endpoint → scope view ──────────────────────────────────────────────────

/**
 * The Endpoint columns a scope / device-filter test reads. One select so every
 * caller that builds a ScopeAsset reads the same fields (a second copy is how
 * the builder's preview and the matching lookup come to disagree).
 */
export const ENDPOINT_SCOPE_SELECT = {
  id: true,
  hostname: true,
  osPlatform: true,
  osVersion: true,
  agentVersion: true,
  status: true,
  currentIp: true,
  currentMac: true,
  boundUserKey: true,
  boundUserName: true,
  deviceFacts: true,
  postureState: true,
  tags: { select: { tag: { select: { name: true } } } },
} satisfies Prisma.EndpointSelect;

export type EndpointScopeRow = Prisma.EndpointGetPayload<{ select: typeof ENDPOINT_SCOPE_SELECT }>;

/**
 * An Endpoint row as the scope evaluator and the device-identifier filters see
 * it: `assetType` is the agent-reported kind, `os` the platform, `ipAddress` the
 * current IP, `tags` the ZTNA tag names it holds, `boundUser` the bound user's
 * display name (falling back to the directory key). Pure.
 */
export function endpointScopeAsset(row: EndpointScopeRow): ScopeAsset & DeviceFilterAsset {
  const facts = parseDeviceFacts(row.deviceFacts);
  return {
    id: row.id,
    assetType: facts.kind ?? null,
    hostname: row.hostname,
    os: row.osPlatform,
    osVersion: row.osVersion,
    tags: row.tags.map((t) => t.tag.name),
    ipAddress: row.currentIp,
    macAddress: row.currentMac,
    status: row.status,
    boundUser: row.boundUserName ?? row.boundUserKey,
    managedBy: facts.managedBy ?? [],
    domain: facts.domain ?? null,
    agentVersion: row.agentVersion,
    postureState: row.postureState,
  };
}

/**
 * Enabled, endpoint-scoped rules whose scope matches the given endpoint — the
 * "automations that can trigger for this endpoint" list. One findMany +
 * in-memory filter (rule counts are small).
 *
 * `carveOut` applies the engine's specificity precedence: a rule a
 * more-specific same-signature peer has taken this endpoint from never
 * evaluates for it, so it cannot trigger here. Off by default because
 * `getMetricSeverityTiers` deliberately wants the superseded rules too.
 *
 * Rows go out through `withV2` like every other read path, so a pre-v2 row is
 * never handed to the edit wizard with its actions missing.
 */
export async function findRulesMatchingAsset(assetId: string, opts: { carveOut?: boolean } = {}) {
  const row = await prisma.endpoint.findUnique({ where: { id: assetId }, select: ENDPOINT_SCOPE_SELECT });
  if (!row) return [];
  const asset = endpointScopeAsset(row);

  const rules = await prisma.notificationRule.findMany({
    where: { enabled: true },
    orderBy: { name: "asc" },
  });

  const views = rules.map((r) => ({ id: r.id, trigger: r.trigger as unknown as Trigger, scope: (r.scope ?? {}) as RuleScope }));
  // Indexed over the whole enabled set, as the engine does — a peer need not
  // be listed to supersede.
  const shadowIndex = opts.carveOut ? buildShadowIndex(views) : null;
  return rules
    .filter((_r, i) => {
      const v = views[i]!;
      if (!isAssetScopedTrigger(v.trigger)) return false;
      if (!scopeMatchesAsset(scopeForTrigger(v.scope, v.trigger), asset)) return false;
      if (!shadowIndex) return true;
      const sig = triggerSignature(v.trigger);
      return !(sig && isAssetShadowed(shadowIndex, v, sig, scopeRank(v.scope), asset));
    })
    .map(withV2);
}

/** One severity threshold that applies to a metric on one endpoint. */
export interface MetricSeverityTier {
  severity: Severity;
  /** Ordered comparator — ">"/">=" color ABOVE the threshold, "<"/"<=" BELOW. */
  operator: ">" | ">=" | "<" | "<=";
  threshold: number;
  ruleId: string;
  ruleName: string;
}

/** Ordered comparators only: an `==`/`!=` trigger has no "worse in this
 *  direction" reading, so there is nothing to shade. */
function orderedOperator(op: string): MetricSeverityTier["operator"] | null {
  return op === ">" || op === ">=" || op === "<" || op === "<=" ? op : null;
}

/**
 * The severity thresholds that would fire on ONE endpoint's metric, so a
 * surface can shade a reading with the same numbers the engine evaluates
 * instead of a second copy of them.
 *
 * Sources, per enabled scope-matching automation (`findRulesMatchingAsset`):
 *  - a numeric single trigger on `metric` → its `resolveTierLadder` (tier 0 =
 *    the rule's own severity/threshold, plus every severity band on top);
 *  - a COMPOSITE trigger → each leaf on `metric` at the rule's severity (bands
 *    aren't valid on composites, so there's no ladder to resolve).
 *
 * A rule whose device filter (hostname / IP / MAC) leaves this endpoint out is
 * skipped. When two automations set the same severity at different thresholds
 * the MORE SENSITIVE one wins (lowest for `>=`, highest for `<=`).
 *
 * Deliberately does NOT apply the carve-out: precedence decides which
 * automation NOTIFIES, and a carved-out endpoint still crosses the same value.
 */
export async function getMetricSeverityTiers(assetId: string, metric: string): Promise<MetricSeverityTier[]> {
  return (await getMetricSeverityTierResolver(assetId))(metric);
}

/**
 * getMetricSeverityTiers with the rule + endpoint reads hoisted: load once,
 * then ask for any number of metrics.
 */
export async function getMetricSeverityTierResolver(
  assetId: string,
): Promise<(metric: string) => MetricSeverityTier[]> {
  const rules = await findRulesMatchingAsset(assetId);
  // Fetched once, only when some rule matched (an indexed single row).
  const endpoint = rules.length
    ? await prisma.endpoint.findUnique({
        where: { id: assetId },
        select: { hostname: true, currentIp: true, currentMac: true },
      })
    : null;
  const device: DeviceFilterAsset = { hostname: endpoint?.hostname, ipAddress: endpoint?.currentIp, macAddress: endpoint?.currentMac };
  const deviceFilterSelects = (df: Parameters<typeof deviceFilterMatch>[0]): boolean => deviceFilterMatch(df, device);

  return (metric) => {
    const collected: MetricSeverityTier[] = [];
    for (const row of rules) {
      const v2 = normalizeRuleToV2(row as Parameters<typeof normalizeRuleToV2>[0]);
      const trigger = row.trigger as unknown as Trigger;
      const ruleSeverity = String(row.severity) as Severity;
      const push = (op: string, threshold: unknown, severity: Severity) => {
        const operator = orderedOperator(op);
        if (!operator || typeof threshold !== "number" || !Number.isFinite(threshold)) return;
        collected.push({ severity, operator, threshold, ruleId: row.id, ruleName: row.name });
      };

      if (trigger.type === "asset_metric" && trigger.metric === metric) {
        if (!deviceFilterSelects(trigger.dimensionFilter)) continue;
        for (const tier of resolveTierLadder(trigger.operator, trigger.threshold, ruleSeverity, trigger.forDurationSec ?? 0, v2.severityBands)) {
          push(tier.operator, tier.threshold, tier.severity as Severity);
        }
        continue;
      }

      if (trigger.type === "composite") {
        for (const leaf of collectCompositeMetricLeaves(trigger)) {
          if (leaf.type !== "asset_metric" || leaf.metric !== metric) continue;
          if (!deviceFilterSelects(leaf.dimensionFilter)) continue;
          push(leaf.operator, leaf.threshold, ruleSeverity);
        }
      }
    }

    // One tier per severity: keep the most sensitive threshold in its direction.
    const bySeverity = new Map<string, MetricSeverityTier>();
    for (const t of collected) {
      const key = `${t.severity}|${t.operator === ">" || t.operator === ">=" ? "up" : "down"}`;
      const prev = bySeverity.get(key);
      if (!prev) { bySeverity.set(key, t); continue; }
      const moreSensitive = key.endsWith("up") ? t.threshold < prev.threshold : t.threshold > prev.threshold;
      if (moreSensitive) bySeverity.set(key, t);
    }
    return Array.from(bySeverity.values()).sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  };
}

/** Flatten a composite trigger's tree to its leaves (groups nest ≤3 deep).
 *  Starts from `children`, NOT the trigger itself: `isTriggerLeaf` is a
 *  `"type" in node` test and the composite root carries `type: "composite"`, so
 *  walking from the root would classify the whole tree as one leaf. */
function collectCompositeMetricLeaves(trigger: Extract<Trigger, { type: "composite" }>): CompositeLeaf[] {
  const out: CompositeLeaf[] = [];
  const walk = (node: TriggerConditionGroup | CompositeLeaf): void => {
    if (isTriggerLeaf(node)) { out.push(node); return; }
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of trigger.children ?? []) walk(child);
  return out;
}

/** Sorted, de-duplicated, blank-free. */
function distinctSorted(values: Iterable<string | null | undefined>): string[] {
  const set = new Set<string>();
  for (const v of values) {
    const t = (v ?? "").trim();
    if (t) set.add(t);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * Option lists for the wizard's endpoint-filtering pickers: the device kinds,
 * OS platforms, device managers and directory domains the enrolled fleet
 * reports, and the ZTNA tag names. Revoked endpoints are left out — a value
 * only a revoked endpoint reports is a choice that can never produce an alert.
 *
 * One narrow findMany over the fleet (two short columns, 2000 rows at the top
 * end) folded in memory: the kind / domain / managers live inside the
 * `deviceFacts` JSON, which a distinct query cannot reach.
 */
export async function listScopeOptions(): Promise<{
  assetTypes: string[];
  osPlatforms: string[];
  managedBy: string[];
  domains: string[];
  tags: string[];
  roles: { id: string; name: string }[];
}> {
  const [endpoints, tags, recipientCatalog] = await Promise.all([
    prisma.endpoint.findMany({
      where: { status: { not: "revoked" } },
      select: { osPlatform: true, deviceFacts: true },
    }),
    prisma.tag.findMany({ select: { name: true }, orderBy: { name: "asc" } }),
    listRecipientCatalog(),
  ]);
  const facts = endpoints.map((e) => parseDeviceFacts(e.deviceFacts));
  return {
    // The two kinds the agent reports are always offered, so a filter can be
    // built before the first endpoint of a kind enrolls.
    assetTypes: distinctSorted(["server", "workstation", ...facts.map((f) => f.kind)]),
    osPlatforms: distinctSorted(endpoints.map((e) => e.osPlatform)),
    managedBy: distinctSorted([...MANAGED_BY_VALUES, ...facts.flatMap((f) => f.managedBy ?? [])]),
    domains: distinctSorted(facts.map((f) => f.domain)),
    tags: distinctSorted(tags.map((t) => t.name)),
    ...recipientCatalog,
  };
}

/**
 * What a recipient picker needs to name non-address recipients: the roles (by
 * id). Rides the automation payloads because GET /roles is gated `roles:read`,
 * which an automation editor may not hold. Ids, not names: a rename must never
 * silently reroute an automation.
 */
export async function listRecipientCatalog(): Promise<{ roles: { id: string; name: string }[] }> {
  const roles = await prisma.role
    .findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } })
    .catch(() => [] as { id: string; name: string }[]);
  return { roles };
}

// ─── Change-type subscription cache ─────────────────────────────────────────
// Change-Event emitters can ask whether any enabled `change` rule subscribes to
// a change action before doing extra work. Refreshed lazily (TTL) and on every
// rule write via bumpChangeSubscriptions().

const SUBSCRIPTION_TTL_MS = 60_000;
const _subscriptionCache = createTtlCache<Set<string>>({ ttlMs: SUBSCRIPTION_TTL_MS, maxEntries: 1 });

function bumpChangeSubscriptions(): void {
  _subscriptionCache.invalidate();
}

function getSubscribedChangeActions(): Promise<Set<string>> {
  return _subscriptionCache.getOrCompute("", async () => {
    const rules = await prisma.notificationRule.findMany({
      where: { enabled: true },
      select: { trigger: true },
    });
    const actions = new Set<string>();
    for (const r of rules) {
      const t = r.trigger as unknown as Trigger;
      if (t.type === "change") {
        const action = CHANGE_TYPE_ACTIONS[t.changeType];
        if (action) actions.add(action);
      }
    }
    return actions;
  });
}

/** Is any enabled change-rule subscribed to this change action? */
export async function isChangeActionSubscribed(action: string): Promise<boolean> {
  const actions = await getSubscribedChangeActions();
  return actions.has(action);
}

// ─── Rule CRUD ──────────────────────────────────────────────────────────────

/**
 * Polaris business rule 145's shape checks. The linking fields mean something
 * only on a reset action — a trigger action that "matches" another would be a
 * loop, and an escalation tier has nothing to reset — and a link must name ONE
 * trigger Notify, so two firing Notify actions may not share an id.
 */
export function assertResetLinks(all: RuleActionRef[]): void {
  const firingIds = new Set<string>();
  for (const { action, label, where } of all) {
    if (action.type !== "notify") continue;
    if (where !== "reset" && (action.matchActionId || action.customized !== undefined || action.resetEscalation)) {
      throw new AppError(400, `${label}: only a reset action can match a trigger action or reset an escalation`);
    }
    if (where === "fire" && action.id) {
      if (firingIds.has(action.id)) throw new AppError(400, `${label}: two notify actions share the id "${action.id}"`);
      firingIds.add(action.id);
    }
    if (where === "reset" && action.resetEscalation && !action.matchActionId) {
      throw new AppError(400, `${label}: an escalation reset needs the trigger action it answers for`);
    }
  }
}

/** Keep each matched reset row's stored copy equal to its trigger action
 *  (Polaris business rule 145) — mutates `input.resetActions`. */
export function applyResetSnapshots(input: RuleActionCarrier): void {
  // Both lists must be in hand: an update that omits `actions` (an alert
  // group's partial PUT) would otherwise read every link as dangling.
  if (!Array.isArray(input.resetActions) || !Array.isArray(input.actions)) return;
  input.resetActions = refreshMatchedResetSnapshots(input).resetActions;
}

/**
 * Validate every reference a v2 rule's actions carry — top-level actions,
 * escalation tiers, severity-band and reset actions alike:
 *   - notify.channelId must exist (any channel type), and channelId must lead
 *     channelIds;
 *   - api_call.url host must pass the outbound SSRF guard (a friendly 400 at
 *     save beats a silent fire-time failure);
 *   - the "all users" broadcast is Web-Push-only.
 * Exported for the alert-group writers: a group's actions run through the same
 * save-time checks.
 */
export async function assertActionRefs(input: RuleActionCarrier): Promise<void> {
  const all = allRuleActionRefs(input);
  assertResetLinks(all);

  const notifyRefs: { label: string; channelId: string }[] = [];
  // One entry per ACTION (not per channel) for the broadcast check.
  const notifyActions: { label: string; channelIds: string[]; broadcast: boolean }[] = [];
  for (const { action, label } of all) {
    if (action.type === "notify") {
      // channelId is the lossless single-channel mirror every pre-multi-channel
      // reader still uses, so the two views must agree. Refused rather than
      // repaired: picking one of the two answers is how an alert quietly goes
      // to the wrong destination.
      if (action.channelIds && action.channelIds[0] !== action.channelId) {
        throw new AppError(400, `${label}: channelId must be the first entry of channelIds`);
      }
      const chIds = notifyChannelIds(action);
      if (action.channelIds && new Set(action.channelIds).size !== action.channelIds.length) {
        throw new AppError(400, `${label}: the same delivery channel is listed twice`);
      }
      notifyActions.push({ label, channelIds: chIds, broadcast: !!action.recipientAllUsers });
      for (const channelId of chIds) notifyRefs.push({ label, channelId });
    } else if (action.type === "api_call") {
      let host: string;
      try {
        host = new URL(action.url).hostname;
      } catch {
        throw new AppError(400, `${label}: api_call URL is not a valid URL`);
      }
      if (isBlockedOutboundHost(host)) {
        throw new AppError(400, `${label}: api_call host "${host}" is blocked (loopback/link-local/metadata addresses are not allowed)`);
      }
    }
    // `event` references nothing — no channel or URL to validate.
  }

  const channelIds = Array.from(new Set(notifyRefs.map((r) => r.channelId)));
  if (channelIds.length === 0) return;
  const channels = await prisma.notificationChannel.findMany({
    where: { id: { in: channelIds } },
    select: { id: true, type: true },
  });
  const known = new Map(channels.map((c) => [c.id, c.type]));
  for (const ref of notifyRefs) {
    if (!known.has(ref.channelId)) {
      throw new AppError(400, `${ref.label}: references a delivery channel that no longer exists`);
    }
  }
  // Keep the stored shape renderable: the builder only offers the broadcast on
  // Web Push, so an action holding it with NO push channel at all would be a
  // state no UI can show or edit back out. A MIXED action (push + email) keeps
  // it — delivery applies it to the push half only.
  for (const ref of notifyActions) {
    if (ref.broadcast && !ref.channelIds.some((id) => known.get(id) === "web_push")) {
      throw new AppError(
        400,
        `${ref.label}: the "all users" broadcast is only available on a Web Push channel — pick recipients (people or roles) explicitly for email and chat channels`,
      );
    }
  }
}

/** Attach the v2 view to a stored row: rows written before the v2 cutover
 *  carry NULL reset/actions — fill them from the normalizer so API consumers
 *  always see the v2 shape. */
function withV2<T extends { reset: unknown; actions: unknown }>(row: T): T {
  if (row.reset && Array.isArray(row.actions)) return row;
  const v2 = normalizeRuleToV2(row as Parameters<typeof normalizeRuleToV2>[0]);
  return { ...row, reset: v2.reset, actions: v2.actions };
}

// The AlertGroup an automation delivers through. Joined on the read paths the
// builder uses, so the wizard's actions step can say "this is delivered by
// <group>" — editing recipients that no longer run, with no way to find that
// out, is the one failure mode the banner exists to prevent.
const ALERT_GROUP_INCLUDE = { alertGroup: { select: { id: true, name: true, enabled: true } } } as const;

export async function listRules() {
  const rows = await prisma.notificationRule.findMany({ orderBy: { createdAt: "desc" }, include: ALERT_GROUP_INCLUDE });
  return rows.map(withV2);
}

export async function getRule(id: string) {
  const rule = await prisma.notificationRule.findUnique({ where: { id }, include: ALERT_GROUP_INCLUDE });
  if (!rule) throw new AppError(404, "Notification rule not found");
  return withV2(rule);
}

/** The action-carrying JSON columns of a rule input, with every api_call
 *  header sealed for storage (rule 3). Idempotent. */
function sealedActionColumns(input: RuleInput) {
  return sealActionHeaders({
    actions: input.actions,
    escalation: input.escalation,
    severityBands: input.severityBands,
    bandNotify: input.bandNotify,
    resetActions: input.resetActions,
  });
}

export async function createRule(input: RuleInput, actor?: string) {
  // A masked api_call header on a create has nothing to restore from.
  restoreMaskedActionHeaders(input, null);
  applyResetSnapshots(input as RuleActionCarrier);
  await assertActionRefs(input);
  const mirror = legacyMirrorOfV2(input.reset, input.actions);
  const sealed = sealedActionColumns(input);
  const rule = await prisma.notificationRule.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      enabled: input.enabled,
      severity: input.severity,
      trigger: input.trigger as any,
      scope: input.scope as any,
      reset: input.reset as any,
      actions: sealed.actions as any,
      // Lossless legacy mirror — derived, never authoritative (readers prefer v2).
      clearBehavior: mirror.clearBehavior,
      clearAfterSec: mirror.clearAfterSec,
      targets: mirror.targets as any,
      cooldownSec: input.cooldownSec ?? null,
      messageTemplate: input.messageTemplate ?? null,
      requireAckNote: input.requireAckNote === true,
      groupByAsset: input.groupByAsset === true,
      channels: input.channels,
      emailComposition: (input.emailComposition ?? undefined) as any,
      escalation: (sealed.escalation ?? undefined) as any,
      severityBands: (sealed.severityBands ?? undefined) as any,
      bandNotify: (sealed.bandNotify ?? undefined) as any,
      resetActions: (sealed.resetActions ?? undefined) as any,
      repeat: (input.repeat ?? undefined) as any,
      quietTime: (input.quietTime ?? undefined) as any,
      createdBy: actor ?? null,
    },
  });
  bumpChangeSubscriptions();
  bumpQuietTimeCache();
  await logEvent({
    action: "notification_rule.created",
    resourceType: "notification-rule",
    resourceId: rule.id,
    resourceName: rule.name,
    actor,
    message: `Automation "${rule.name}" created (${input.trigger.type})`,
    details: { triggerType: input.trigger.type, severity: input.severity },
  });
  return rule;
}

/** What makes two triggers "the same condition" for state-row continuity.
 *  A changed identity (type/kind/metric/field/changeType) means the stored
 *  NotificationRuleState rows describe a DIFFERENT condition — left in place
 *  they linger firing forever. Threshold/operator/tree edits keep the
 *  identity: the state keys stay meaningful and re-evaluate next tick. */
export function triggerIdentityOf(trigger: Trigger): string {
  switch (trigger.type) {
    case "asset_metric": return `${trigger.type}:${trigger.metric}`;
    case "asset_state": return `asset_state:${trigger.field}`;
    case "composite": return `composite:${trigger.kind}`;
    case "change": return `change:${trigger.changeType}`;
    default: return trigger.type;
  }
}

export async function updateRule(id: string, input: RuleInput, actor?: string) {
  const existing = await getRule(id); // 404 if missing
  // The edit form echoes masked api_call headers; put the stored values back
  // (same url + header name only).
  restoreMaskedActionHeaders(input, existing);
  applyResetSnapshots(input as RuleActionCarrier);
  await assertActionRefs(input);
  const identityChanged =
    triggerIdentityOf(existing.trigger as unknown as Trigger) !== triggerIdentityOf(input.trigger);
  // Turning the per-endpoint fold on or off changes the SHAPE of this
  // automation's alerts, and a live alert cannot be reshaped in place — so it
  // is cleared like an identity change. Deliberately NOT part of
  // triggerIdentityOf: that string also feeds the carve-out shadow index.
  const regrouped = (existing.groupByAsset === true) !== (input.groupByAsset === true);
  const mirror = legacyMirrorOfV2(input.reset, input.actions);
  const sealed = sealedActionColumns(input);
  // Nullable-Json semantics: undefined (field absent) leaves the stored value
  // unchanged; explicit null clears it (Prisma.DbNull).
  const jsonOrClear = (v: unknown) => (v === undefined ? undefined : v === null ? Prisma.DbNull : (v as any));
  const disabling = existing.enabled && input.enabled === false;
  const rule = await prisma.$transaction(async (tx) => {
    const updated = await tx.notificationRule.update({
      where: { id },
      data: {
        name: input.name,
        description: input.description ?? null,
        enabled: input.enabled,
        severity: input.severity,
        trigger: input.trigger as any,
        scope: input.scope as any,
        reset: input.reset as any,
        actions: sealed.actions as any,
        clearBehavior: mirror.clearBehavior,
        clearAfterSec: mirror.clearAfterSec,
        targets: mirror.targets as any,
        cooldownSec: input.cooldownSec ?? null,
        messageTemplate: input.messageTemplate ?? null,
        requireAckNote: input.requireAckNote === true,
        groupByAsset: input.groupByAsset === true,
        channels: input.channels,
        emailComposition: jsonOrClear(input.emailComposition),
        escalation: jsonOrClear(sealed.escalation),
        severityBands: jsonOrClear(sealed.severityBands),
        bandNotify: jsonOrClear(sealed.bandNotify),
        resetActions: jsonOrClear(sealed.resetActions),
        repeat: jsonOrClear(input.repeat),
        quietTime: jsonOrClear(input.quietTime),
      },
    });
    // The trigger now describes a different condition — the old state rows
    // (and their active alerts) are about something that no longer exists.
    // DISABLING gets the same cleanup: the engine only evaluates enabled
    // rules, so a disabled rule's active alerts would otherwise sit uncleared
    // forever. Clearing by ruleId also catches stragglers.
    if (identityChanged || disabling || regrouped) {
      await tx.notification.updateMany({
        where: { ruleId: id, cleared: false },
        data: {
          cleared: true,
          clearedBy: identityChanged ? "system:rule-edited" : disabling ? "system:rule-disabled" : "system:rule-regrouped",
          clearedAt: new Date(),
        },
      });
      await tx.notificationRuleState.deleteMany({ where: { ruleId: id } });
    }
    return updated;
  });
  bumpChangeSubscriptions();
  bumpQuietTimeCache();
  await logEvent({
    action: "notification_rule.updated",
    resourceType: "notification-rule",
    resourceId: rule.id,
    resourceName: rule.name,
    actor,
    message: `Automation "${rule.name}" updated`,
    details: { triggerType: input.trigger.type, enabled: input.enabled, ...(identityChanged ? { triggerIdentityChanged: true } : {}) },
  });
  return rule;
}

export async function deleteRule(id: string, actor?: string) {
  const rule = await getRule(id);
  await prisma.$transaction([
    // Clear the rule's ACTIVE alerts first: the cascade drops the state rows,
    // so nothing could ever auto-clear them after the delete. Soft-clear keeps
    // them as history.
    prisma.notification.updateMany({
      where: { ruleId: id, cleared: false },
      data: { cleared: true, clearedBy: "system:rule-deleted", clearedAt: new Date() },
    }),
    // Cascade drops NotificationRuleState; existing notifications keep their
    // row with ruleId set to null (onDelete: SetNull) so history survives.
    prisma.notificationRule.delete({ where: { id } }),
  ]);
  bumpChangeSubscriptions();
  bumpQuietTimeCache();
  await logEvent({
    action: "notification_rule.deleted",
    resourceType: "notification-rule",
    resourceId: id,
    resourceName: rule.name,
    actor,
    message: `Automation "${rule.name}" deleted`,
  });
}
