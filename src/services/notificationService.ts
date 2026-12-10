/**
 * src/services/notificationService.ts
 *
 * Read + lifecycle for triggered notifications ("alerts" — the Events page
 * Alerts panel, the acknowledge page, an endpoint's alert bundle). Ported from
 * polaris (business rule 22): batch acknowledge/clear (no per-row awaits), the
 * acknowledge-note policy, reset actions on an operator clear, the test-alert
 * TTL and the badge counts. The engine writes notifications; this module is the
 * operator-facing read/lifecycle side.
 *
 * Charon divergences: no region scope (Charon has no regions — every viewer
 * with alerts:read sees every alert) and no write scope (alerts:write
 * acknowledges any alert); polaris's dependency-down acknowledgement cascade
 * (polaris rules 78a/78b) and maintenance holds have no Charon counterpart. The
 * suppression sweep becomes "retire alerts about endpoints that were revoked
 * or deleted" — the one way an endpoint stops being something an alert can be
 * about.
 */

import { prisma } from "../db.js";
// A value import (not `import type`): the suppression sweep resets the per-tier
// band runs, a Json column, and that needs Prisma.DbNull at runtime.
import { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { logEvent, logEventsBatch } from "./eventService.js";
import { findRulesMatchingAsset } from "./notificationRuleService.js";
import { effectiveAckNoteForSeverity, parseSeverityBands, alertOwnerOf, expandResetActions, parseEscalationFired, isDownDetectionTrigger, type Trigger } from "./notificationTypes.js";
import { higherAlertSeverity } from "../utils/alertSeverity.js";
import { recoveredConditionSuffix } from "../utils/triggerSummary.js";
import { ownedEndpointWhere } from "./conflictService.js";

interface ListFilters {
  severity?: string[];
  acknowledged?: boolean;
  assetId?: string;
  search?: string;
  includeCleared?: boolean;
  // triggeredAt window — the assistant's correlation lookups ("what else
  // fired around 02:00?"). Either bound may be omitted.
  triggeredFrom?: Date;
  triggeredTo?: Date;
}

export interface ListParams {
  filters?: ListFilters;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

const SORTABLE = new Set(["triggeredAt", "severity", "assetHostname", "acknowledged", "message"]);

/**
 * Include + flatten for the automation's acknowledge-note policy.
 *
 * Every list surface has to know whether acknowledging a row needs a note
 * BEFORE the operator clicks (the modal marks the field required, the phone
 * opens a note sheet instead of one-tapping), so it rides each row as a plain
 * boolean rather than making the client fetch the automation. Rule-less rows
 * — test alerts, and rows whose automation was deleted (ruleId is SetNull) —
 * read false: there is no policy left to enforce, and refusing to let anyone
 * close them out would be worse than a missing note.
 */
const ACK_POLICY_INCLUDE = {
  // severity + severityBands ride along because the policy is per SEVERITY: a
  // band may demand a note the base severity does not (effectiveFollowUp-
  // ForSeverity resolves which). Two small columns on a page of rows, and the
  // alternative — asking the client to fetch the automation and work it out —
  // would put the same resolution in four places (Alerts tab, phone, ack page,
  // push action) and let them disagree.
  rule: { select: { id: true, name: true, requireAckNote: true, severity: true, severityBands: true } },
  // An alert delivered through an AlertGroup takes its note policy from the
  // GROUP (rule 22(e) (polaris 75)) — the group owns delivery, and "does closing this
  // out need a note" is a delivery policy. `enabled` rides along because a
  // disabled group owns nothing: its members go back to delivering on their
  // own, and an alert that outlives the switch-off falls back to the rule
  // rather than silently losing the gate.
  alertGroup: { select: { id: true, name: true, enabled: true, requireAckNote: true } },
} as const;

type RulePolicyRow = { id?: string; name?: string; requireAckNote: boolean; severity: string; severityBands: unknown };
type GroupPolicyRow = { id: string; name: string; enabled: boolean; requireAckNote: boolean };
type RowWithRulePolicy = { severity: string; rule?: RulePolicyRow | null; alertGroup?: GroupPolicyRow | null };

/** The note policy in force for ONE alert, at the severity it is sitting at.
 *  Resolved from whoever OWNS the alert's delivery — its group, else its
 *  automation. Owner-less rows (test alerts, deleted automations) read false —
 *  see the ACK_POLICY_INCLUDE note. */
function ackNotePolicyOf(row: RowWithRulePolicy): boolean {
  const owner = alertOwnerOf({
    severity: row.severity,
    rule: row.rule ? { ...row.rule, severityBands: parseSeverityBands(row.rule.severityBands) } : null,
    alertGroup: row.alertGroup ?? null,
  });
  if (!owner) return false;
  return effectiveAckNoteForSeverity(owner, row.severity);
}

/** The owner's NAME, for the surfaces that say what raised this — the ack
 *  page's "Automation" row, the Active Alerts widget's title. A grouped alert
 *  is named by its group: that is the thing the operator configured and the
 *  thing one acknowledgement covers. */
function alertOwnerNameOf(row: RowWithRulePolicy): { name: string | null; kind: "rule" | "group" | null } {
  const owner = alertOwnerOf({ severity: row.severity, rule: row.rule ?? null, alertGroup: row.alertGroup ?? null });
  return owner ? { name: owner.name, kind: owner.kind } : { name: null, kind: null };
}

export function withAckPolicy<T extends RowWithRulePolicy>(row: T): Omit<T, "rule" | "alertGroup"> & { requireAckNote: boolean } {
  const requireAckNote = ackNotePolicyOf(row);
  const { rule, alertGroup, ...rest } = row;
  return { ...rest, requireAckNote };
}

/**
 * Does this batch need a note that wasn't supplied? Pure so the rule can be
 * tested without a database — the count comes from one indexed query.
 *
 * A batch is refused WHOLE rather than partially applied: the route takes one
 * shared note for every id, so "acknowledge the ones that don't need a note"
 * would silently leave the important half of a selection open while reporting
 * success.
 */
export function ackNoteProblem(needyCount: number, batchSize: number, note: string): string | null {
  if (note.trim().length > 0 || needyCount <= 0) return null;
  return needyCount === 1 && batchSize === 1
    ? "This alert's automation requires a note when acknowledging — say what the problem is and what the fix was."
    : `${needyCount} of these alerts come from automations that require a note when acknowledging.`;
}

export async function listNotifications(params: ListParams) {
  const { filters = {}, sortBy = "triggeredAt", sortDir = "desc" } = params;
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);

  const and: Prisma.NotificationWhereInput[] = [];
  if (!filters.includeCleared) and.push({ cleared: false });
  if (filters.severity && filters.severity.length > 0) and.push({ severity: { in: filters.severity } });
  if (typeof filters.acknowledged === "boolean") and.push({ acknowledged: filters.acknowledged });
  if (filters.assetId) and.push({ assetId: filters.assetId });
  if (filters.triggeredFrom || filters.triggeredTo) {
    and.push({
      triggeredAt: {
        ...(filters.triggeredFrom ? { gte: filters.triggeredFrom } : {}),
        ...(filters.triggeredTo ? { lte: filters.triggeredTo } : {}),
      },
    });
  }
  if (filters.search) {
    and.push({
      OR: [
        { message: { contains: filters.search, mode: "insensitive" } },
        { assetHostname: { contains: filters.search, mode: "insensitive" } },
      ],
    });
  }
  const where: Prisma.NotificationWhereInput = and.length > 0 ? { AND: and } : {};
  const orderField = SORTABLE.has(sortBy) ? sortBy : "triggeredAt";

  const [rows, total] = await Promise.all([
    prisma.notification.findMany({
      where,
      orderBy: { [orderField]: sortDir === "asc" ? "asc" : "desc" },
      take: limit,
      skip: offset,
      include: ACK_POLICY_INCLUDE,
    }),
    prisma.notification.count({ where }),
  ]);

  return { notifications: rows.map(withAckPolicy), total, limit, offset };
}

/**
 * One alert, for the acknowledge page (public/alert-ack.html). Returns null
 * rather than throwing when it misses, so the page can say "this alert isn't
 * here any more" instead of rendering an error. `rule.name` rides along because
 * the page shows what fired, and `requireAckNote` because it decides whether
 * the note field is optional (polaris business rule 25 keeps the ENFORCEMENT in
 * acknowledgeNotifications; this is only what the form asks for).
 */
export async function getNotificationForViewer(
  id: string,
): Promise<(Record<string, unknown> & { requireAckNote: boolean }) | null> {
  const row = await prisma.notification.findFirst({
    where: { id },
    select: {
      id: true,
      message: true,
      severity: true,
      assetId: true,
      assetHostname: true,
      dimension: true,
      metric: true,
      triggeredAt: true,
      testRun: true,
      acknowledged: true,
      acknowledgedBy: true,
      acknowledgedAt: true,
      acknowledgeNote: true,
      cleared: true,
      clearedAt: true,
      // Quiet time (rule 22(j), polaris 92): the page says when nobody has been
      // told yet, so an acknowledger is not surprised that no email arrived.
      quietHeldAt: true,
      quietSummarizedAt: true,
      // Polaris business rule 145: the page says when the alert has gone over the
      // reader's head, and how far.
      escalationTier: true,
      escalatedAt: true,
      // A rule-less alert (a test fire, or one whose automation was deleted —
      // ruleId is SetNull) has no note policy left to enforce.
      rule: { select: { id: true, name: true, requireAckNote: true, severity: true, severityBands: true } },
      // An alert delivered through an AlertGroup is NAMED by its group
      // (rule 22(e) (polaris 75)): that is the thing the operator configured, the
      // thing one acknowledgement covers, and the thing whose note policy is
      // being enforced on this page.
      alertGroup: { select: { id: true, name: true, enabled: true, requireAckNote: true } },
      // Which automations actually contributed — the page says "Switch health"
      // and then lists what raised it, so a reader is not left guessing which
      // check fired. Read off the alert's own snapshot; no extra query.
      members: true,
      dimensionCount: true,
    },
  });
  if (!row) return null;
  const { rule, alertGroup, ...rest } = row;
  const owner = alertOwnerNameOf(row);
  return {
    ...rest,
    // Unchanged for every ungrouped alert: the automation's name.
    ruleName: owner.name ?? rule?.name ?? null,
    ownerKind: owner.kind,
    groupName: alertGroup?.name ?? null,
    contributingRules: contributingRuleNames(row.members),
    requireAckNote: ackNotePolicyOf(row),
  };
}

/** The distinct automations that contributed to a grouped alert, in the order
 *  they first appear — read off the members snapshot, so no extra query and it
 *  still answers after the alert is cleared. */
function contributingRuleNames(members: unknown): string[] {
  if (!Array.isArray(members)) return [];
  const out: string[] = [];
  for (const m of members as { ruleName?: unknown }[]) {
    if (typeof m?.ruleName === "string" && m.ruleName && !out.includes(m.ruleName)) out.push(m.ruleName);
  }
  return out;
}

/**
 * Run each alert's automation reset actions before an OPERATOR clear.
 *
 * Lives here rather than in the engine because the engine owns the paths where
 * a condition recovered; this is the human one. Only alerts that are still
 * open and whose rule actually defines reset actions do any work, so the
 * common case is one extra indexed read.
 */
async function runResetActionsForCleared(ids: string[], actor: string): Promise<void> {
  const rows = await prisma.notification.findMany({
    // An alert delivered through an AlertGroup has its OWN reset actions
    // (rule 22(e) (polaris 75)) and may well carry no automation-level ones, so the
    // filter widens from "has a rule" to "has an owner".
    where: {
      id: { in: ids }, cleared: false, OR: [{ ruleId: { not: null } }, { alertGroupId: { not: null } }],
      // A grouped alert still holding its first send was never announced, so
      // clearing it by hand resolves nothing anyone heard of (rule 22(e) (polaris 75)).
      NOT: { firstSendDueAt: { not: null }, firstSentAt: null },
    },
    select: {
      id: true, message: true, severity: true, assetId: true, assetHostname: true, dimension: true, templateCtx: true,
      // Polaris business rule 145: matched reset rows resolve against the owner's
      // trigger actions, and an escalation reset reads the tiers that sent.
      escalationFired: true,
      rule: { select: { id: true, name: true, emailComposition: true, resetActions: true, severity: true, actions: true, severityBands: true, escalation: true } },
      alertGroup: { select: { id: true, name: true, enabled: true, emailComposition: true, resetActions: true, actions: true, escalation: true } },
    },
    take: 200,
  });
  // Resolve the OWNER per alert: the group when it has one, else the
  // automation. "Tell someone it ended" is a delivery policy, and delivery is
  // exactly what a group owns.
  const withActions = rows
    .map((r) => ({ row: r, owner: alertOwnerOf({ severity: r.severity, rule: r.rule, alertGroup: r.alertGroup }) }))
    .filter((e) => e.owner && Array.isArray(e.owner.resetActions) && e.owner.resetActions.length > 0);
  if (withActions.length === 0) return;

  // Imported lazily: notificationService is imported BY the recipient service
  // (stripRegionPrefix), so a top-level import here would close the cycle.
  const [{ executeActions }, { buildTemplateContext, setRecoverySentence }] = await Promise.all([
    import("./automationActionService.js"),
    import("../utils/notificationTemplate.js"),
  ]);

  for (const { row: n, owner } of withActions) {
    const o = owner!;
    // Name the alert the way its fire did, so the "Resolved" subject reads as
    // the same alert: the fire's own {asset} / {dimension} / {dimension.suffix}
    // / {rule} when it snapshotted them (a grouped alert always does — "RGILink
    // Auth · 3 devices — Path Monitor", not the lead host and the group's
    // name), else the row's host + component and the owner's name.
    const snap = clearedSubjectParts(n.templateCtx);
    const ctx = buildTemplateContext({
      asset: snap.asset ?? n.assetHostname ?? "",
      dimension: snap.dimension ?? n.dimension ?? "",
      ...(snap.dimensionSuffix !== undefined ? { dimensionSuffix: snap.dimensionSuffix } : {}),
      conditionSuffix: recoveredConditionSuffix(snap.conditionSuffix),
      severity: "resolved",
      time: new Date(),
      ruleName: snap.ruleName ?? o.name,
    });
    // Headline AND {message}: this context has no reading behind it, so without
    // the headline the email would state the severity and the hostname and
    // nothing about what happened.
    setRecoverySentence(ctx, `Resolved: ${ctx["rule"] || o.name} — ${ctx["asset"] || "alert"} cleared by ${actor}`);
    await executeActions(n.id, expandResetActions(o, parseEscalationFired(n.escalationFired)) as never, ctx, {
      assetId: n.assetId,
      // PROVENANCE stays the automation's — which automation raised this — even
      // when a group supplied the actions.
      ruleId: n.rule?.id,
      ruleName: o.name,
      ruleEmailComposition: (o.emailComposition ?? null) as never,
      actor,
    }).catch(() => { /* one bad alert must not stop the rest of the batch */ });
  }
}

/** The subject-naming tokens out of an alert's fire-time `templateCtx`
 *  snapshot — each one only when the snapshot holds it as a string. Pure. */
export function clearedSubjectParts(templateCtx: unknown): { asset?: string; dimension?: string; dimensionSuffix?: string; conditionSuffix?: string; ruleName?: string } {
  const snap = templateCtx && typeof templateCtx === "object" ? templateCtx as Record<string, unknown> : {};
  const pick = (k: string) => (typeof snap[k] === "string" ? snap[k] as string : undefined);
  const asset = pick("asset");
  const rule = pick("rule");
  return {
    ...(asset ? { asset } : {}),
    ...(rule ? { ruleName: rule } : {}),
    ...(pick("dimension") !== undefined ? { dimension: pick("dimension") } : {}),
    ...(pick("dimension.suffix") !== undefined ? { dimensionSuffix: pick("dimension.suffix") } : {}),
    ...(pick("condition.suffix") ? { conditionSuffix: pick("condition.suffix") } : {}),
  };
}

// ─── Acknowledge / clear scope (rule 22(m), polaris rule 141(e)) ─────────────

/**
 * Who is acknowledging or clearing. `fullwrite` = the caller holds `alerts`
 * fullwrite (judged on the `alerts` key for BOTH verbs, as in polaris: the
 * `alertClear` key has no fullwrite rung of its own). `username` is the
 * signed-in account; an API token owns nothing, so it is null there.
 */
export interface AlertWriteCaller {
  username: string | null;
  fullwrite: boolean;
}

export interface AlertScopeFlags {
  /** Full Read-Write: every alert, nothing was looked up. */
  all: boolean;
  /** Per alert id: is its endpoint (the lead, or any grouped member) the caller's? */
  inScope: Map<string, boolean>;
  /** Alerts naming no endpoint at all — Full Read-Write only. */
  noDevice: Set<string>;
}

/** The endpoint ids an alert names: its lead and every grouped member. */
function alertEndpointIds(row: { assetId: string | null; members: unknown }): string[] {
  const out: string[] = [];
  if (row.assetId) out.push(row.assetId);
  if (Array.isArray(row.members)) {
    for (const m of row.members as { assetId?: unknown }[]) {
      if (m && typeof m.assetId === "string" && m.assetId) out.push(m.assetId);
    }
  }
  return out;
}

/**
 * Rule 22(m) (polaris rule 141(e), owner half): which of `ids` the caller may
 * acknowledge or clear. Full Read-Write reaches every alert. Read-Write reaches
 * an alert whose endpoint — the lead, or any member of a grouped alert
 * (rule 22(e)) — the caller OWNS: brought in by their invitation code or push
 * deployment (conflictService.ownedEndpointWhere, the ownership "My conflicts"
 * already uses, rule 22(h)). Polaris widens the same scope by the caller's
 * tags; Charon accounts carry none, so only the owner half is carried. An
 * alert naming no endpoint (an event about an integration, a user) is Full
 * Read-Write only. Two reads however many ids: the alerts, then the owned
 * subset of their endpoints.
 */
export async function alertScopeFlags(caller: AlertWriteCaller, ids: string[]): Promise<AlertScopeFlags> {
  const inScope = new Map<string, boolean>();
  const noDevice = new Set<string>();
  if (caller.fullwrite) return { all: true, inScope, noDevice };
  if (ids.length === 0) return { all: false, inScope, noDevice };
  const rows = await prisma.notification.findMany({
    where: { id: { in: ids } },
    select: { id: true, assetId: true, members: true },
  });
  const allIds = Array.from(new Set(rows.flatMap(alertEndpointIds)));
  const owned = new Set<string>();
  if (caller.username && allIds.length) {
    const mine = await prisma.endpoint.findMany({
      where: { id: { in: allIds }, ...ownedEndpointWhere(caller.username) },
      select: { id: true },
    });
    for (const e of mine) owned.add(e.id);
  }
  for (const row of rows) {
    const endpointIds = alertEndpointIds(row);
    if (endpointIds.length === 0) noDevice.add(row.id);
    inScope.set(row.id, endpointIds.some((id) => owned.has(id)));
  }
  return { all: false, inScope, noDevice };
}

/**
 * 403 unless EVERY id is in the caller's scope — checked before any write, so
 * a selection with one out-of-scope alert changes nothing (polaris rule
 * 141(e)). An id that names no alert is left to the verb, which skips it.
 */
export async function assertAlertsInScope(caller: AlertWriteCaller, ids: string[], verb: "acknowledge" | "clear"): Promise<void> {
  const flags = await alertScopeFlags(caller, ids);
  if (flags.all) return;
  for (const id of ids) {
    if (flags.noDevice.has(id)) {
      throw new AppError(403, `Forbidden — to ${verb} an alert that names no endpoint needs Full Read-Write on alerts`);
    }
    if (flags.inScope.has(id) && !flags.inScope.get(id)) {
      throw new AppError(403, `Forbidden — at Read-Write you can only ${verb} alerts on endpoints you enrolled`);
    }
  }
}

/** How an acknowledgement reached us — audit detail only, never a gate. */
export type AckSource = "ui" | "ack_page" | "web_push_action";

/**
 * Acknowledge a batch of notifications, stamping a shared optional note.
 * Skips rows already acknowledged. One updateMany; one audit Event.
 *
 * `acknowledgedBy` stays the plain actor string the Alerts surfaces render;
 * provenance rides the Event's details instead, so an emailed one-click
 * acknowledgement is distinguishable in the audit log without changing what
 * every existing reader of the column sees.
 */
export async function acknowledgeNotifications(
  ids: string[],
  actor: string,
  note?: string,
  opts?: { source?: AckSource },
): Promise<number> {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AppError(400, "No notification ids provided");
  }
  const trimmed = (note ?? "").trim();
  // The note policy lives on the automation, so it has to be enforced HERE
  // rather than in the modal: this one function backs the Alerts tab, the
  // mobile list, the emailed one-click link and the web-push action button,
  // and three of those four can acknowledge without ever rendering a form.
  // One query, and only when no note was given. It FETCHES rather than counts
  // because the policy is per severity now (ackNotePolicyOf): "does this rule
  // demand a note" is a JSON question about the band the alert is sitting in,
  // which no SQL predicate on the rule row can answer. Bounded by the ids the
  // operator selected — not by fleet size — and it reads three small columns.
  if (trimmed.length === 0) {
    const candidates = await prisma.notification.findMany({
      where: { id: { in: ids }, acknowledged: false },
      select: { severity: true, rule: { select: { requireAckNote: true, severity: true, severityBands: true } } },
    });
    const needy = candidates.filter(ackNotePolicyOf).length;
    const problem = ackNoteProblem(needy, ids.length, trimmed);
    if (problem) throw new AppError(400, problem);
  }
  const res = await prisma.notification.updateMany({
    where: { id: { in: ids }, acknowledged: false },
    data: {
      acknowledged: true,
      acknowledgedBy: actor,
      acknowledgedAt: new Date(),
      acknowledgeNote: trimmed.length > 0 ? trimmed : null,
      // Provenance of the acknowledgement (polaris's column; there it also
      // names an inherited root-cause acknowledgement).
      acknowledgedVia: { source: opts?.source ?? "ui" } as Prisma.InputJsonValue,
    },
  });
  await logEvent({
    action: "notification.acknowledged",
    resourceType: "notification",
    actor,
    message: `Acknowledged ${res.count} notification${res.count === 1 ? "" : "s"}`,
    details: { ids, count: res.count, hasNote: trimmed.length > 0, source: opts?.source ?? "ui" },
  });
  return res.count;
}

/**
 * What a NotificationRuleState row becomes when the alert behind it is ended
 * from outside the engine (an operator clear, the suppression sweep). Every
 * timer AND the poll-counted runs: a stale `metRun` would let the next
 * qualifying reading fire at once, skipping the hold the condition is meant to
 * re-earn (the engine's own CLEARED_RUNS, same reason).
 */
const RELEASED_RULE_STATE = {
  state: "clear",
  conditionMetSince: null,
  recoveredSince: null,
  notificationId: null,
  bandMetSince: Prisma.DbNull,
  metRun: 0,
  clearRun: 0,
  lastReadingAt: null,
} satisfies Prisma.NotificationRuleStateUpdateManyMutationInput;

/** Soft-clear a batch (cleared=true → filtered from the default list). */
export async function clearNotifications(ids: string[], actor: string): Promise<number> {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AppError(400, "No notification ids provided");
  }
  // An operator clearing an alert IS the alert ending, so the automation's
  // reset actions run — the recovery message names who ended it, since "it
  // recovered" and "someone closed it out" are different facts. Best-effort
  // and before the write, so the actions' deliveries attach to a live
  // notification; a failure here must never block the clear.
  await runResetActionsForCleared(ids, actor).catch(() => {});
  // The state machine lets go too, the same handoff clearSuppressedAlerts
  // makes. Left `firing` behind a cleared alert, the key reads "already
  // raised" on every tick the condition still holds — a device cleared by hand
  // while still down would never alert again until it came back up. Released,
  // a still-bad condition re-earns its debounce and raises a NEW alert.
  // Unconditional on the ids (not just the ones this call flips), so clearing
  // an already-cleared alert also frees a row left stranded before this fix.
  const [res] = await prisma.$transaction([
    prisma.notification.updateMany({
      where: { id: { in: ids }, cleared: false },
      data: { cleared: true, clearedBy: actor, clearedAt: new Date() },
    }),
    prisma.notificationRuleState.updateMany({
      where: { notificationId: { in: ids } },
      data: RELEASED_RULE_STATE,
    }),
  ]);
  await logEvent({
    action: "notification.cleared",
    resourceType: "notification",
    actor,
    message: `Cleared ${res.count} notification${res.count === 1 ? "" : "s"}`,
    details: { ids, count: res.count },
  });
  return res.count;
}

/** Alerts retired by one sweep — a runaway guard, not a real bound; the
 *  remainder is picked up by the next 60s pass. */
const SUPPRESSION_SWEEP_CAP = 2000;

/** `clearedBy` on an alert retired because its endpoint was revoked or deleted. */
const ENDPOINT_GONE_CLEARED_BY = "system:endpoint-gone";

/** `clearedBy` on a down alert retired because its endpoint entered maintenance (polaris's value). */
export const MAINTENANCE_CLEARED_BY = "system:maintenance";

/**
 * Retire every ACTIVE alert about an endpoint that has been REVOKED or DELETED.
 *
 * Polaris's sweep retires alerts on devices that went dark behind a down parent
 * or into maintenance (polaris business rule 16). Charon has no dependency tree;
 * the maintenance half is ported (rule 22(k), clearMaintenanceDownAlerts below).
 * The one way an endpoint stops being something an alert can be about is
 * revocation (its
 * bearer is dead, it will never report again) or deletion. Left live, such an
 * alert would sit on the Alerts panel forever: the engine no longer loads the
 * endpoint (assetCanTrigger refuses a revoked one), so no recovery path can
 * ever close it.
 *
 * Handoff semantics, not recovery — polaris's contract kept verbatim:
 *  - the alert is SOFT-cleared (history preserved, ack state intact);
 *  - its `NotificationRuleState` row is released;
 *  - NO reset actions run. Nothing recovered.
 *
 * A sweep over Notification rows (event / change alerts carry no state row),
 * run by the 60s evaluateNotificationRules tick ahead of the rules. Two
 * bounded reads: the live alerts that name an endpoint (capped), then the
 * endpoints among those ids that still exist and are not revoked.
 */
export async function clearSuppressedAlerts(): Promise<number> {
  const maintenance = await clearMaintenanceDownAlerts();
  const open = await prisma.notification.findMany({
    where: { cleared: false, assetId: { not: null }, testRun: false },
    select: { id: true, assetId: true, assetHostname: true, rule: { select: { name: true } } },
    take: SUPPRESSION_SWEEP_CAP,
  });
  if (open.length === 0) return maintenance;
  const ids = Array.from(new Set(open.map((n) => n.assetId as string)));
  const alive = await prisma.endpoint.findMany({
    where: { id: { in: ids }, status: { not: "revoked" } },
    select: { id: true },
  });
  const aliveIds = new Set(alive.map((e) => e.id));
  const gone = open.filter((n) => !aliveIds.has(n.assetId as string));
  if (gone.length === 0) return maintenance;
  const goneIds = gone.map((n) => n.id);
  const now = new Date();
  await prisma.$transaction([
    prisma.notification.updateMany({
      where: { id: { in: goneIds }, cleared: false },
      data: { cleared: true, clearedBy: ENDPOINT_GONE_CLEARED_BY, clearedAt: now },
    }),
    // The state machine has to let go of the alert it just lost.
    prisma.notificationRuleState.updateMany({
      where: { notificationId: { in: goneIds } },
      data: RELEASED_RULE_STATE,
    }),
  ]);
  // One summary Event per sweep, not one per alert
  // (a fleet-wide revocation must not write thousands of rows here).
  await logEvent({
    action: "notification.suppressed",
    resourceType: "notification",
    actor: "system:notification-engine",
    message: `Cleared ${gone.length} alert${gone.length === 1 ? "" : "s"} about revoked or deleted endpoints`,
    details: {
      count: gone.length,
      reason: "endpoint_gone",
      alerts: gone.slice(0, 100).map((n) => ({ id: n.id, assetId: n.assetId, hostname: n.assetHostname, rule: n.rule?.name ?? null })),
    },
  });
  return gone.length + maintenance;
}

/**
 * The maintenance arm (rule 22(k); polaris rule 16(a)): a window RETIRES only
 * DOWN alerts on its endpoints — being offline is the planned part of the work,
 * and the engine will not raise it again while the window holds — and FREEZES
 * every other live alert (the engine skips in-window endpoints; they may still
 * recover on fresh evidence). Soft-clear, state row released, no reset actions,
 * exactly like the revoked sweep.
 *
 * In-window endpoints first: on almost every tick there are none, and the sweep
 * ends on that one indexed read instead of loading open alerts.
 */
async function clearMaintenanceDownAlerts(): Promise<number> {
  const silenced = await prisma.assetMaintenanceWindow.findMany({
    where: { endedAt: null },
    select: { assetId: true, asset: { select: { hostname: true } } },
    distinct: ["assetId"],
  });
  if (silenced.length === 0) return 0;
  const hostById = new Map(silenced.map((w) => [w.assetId, w.asset.hostname ?? w.assetId]));
  const open = await prisma.notification.findMany({
    where: { cleared: false, testRun: false, assetId: { in: [...hostById.keys()] } },
    select: { id: true, assetId: true, rule: { select: { name: true, trigger: true } } },
    take: SUPPRESSION_SWEEP_CAP,
  });
  const down = open.filter((n) => n.rule?.trigger && isDownDetectionTrigger(n.rule.trigger as unknown as Trigger));
  if (down.length === 0) return 0;
  const ids = down.map((n) => n.id);
  const now = new Date();
  await prisma.$transaction([
    prisma.notification.updateMany({
      where: { id: { in: ids }, cleared: false },
      data: { cleared: true, clearedBy: MAINTENANCE_CLEARED_BY, clearedAt: now },
    }),
    prisma.notificationRuleState.updateMany({
      where: { notificationId: { in: ids } },
      data: RELEASED_RULE_STATE,
    }),
  ]);
  await logEventsBatch(down.map((n) => {
    const name = n.rule?.name ?? "alert";
    return {
      action: "notification.suppressed",
      resourceType: "notification",
      resourceId: n.id,
      resourceName: name,
      actor: "system:notification-engine",
      message: `Cleared: ${name} — ${hostById.get(n.assetId as string)} is in maintenance, so being down is planned`,
      details: { assetId: n.assetId, reason: "maintenance" },
    };
  }));
  return down.length;
}

/** How long a wizard "Test delivery" alert stays on the board before it
 *  retires itself. An hour is long enough to open the email, follow its
 *  Acknowledge link and see the row it points at, and short enough that a
 *  test is gone by the next time anyone looks at the device. */
export const TEST_ALERT_TTL_MS = 60 * 60 * 1000;

/**
 * Retire wizard test alerts older than an hour.
 *
 * A test fire is a REAL Notification row — that is what makes the delivery
 * path, the email body and the acknowledge link testable at all — so it lands
 * on the asset-details Alerts tab, in the View list and in every active-alert
 * count exactly like a fire that meant something. But nothing can ever clear
 * it: it carries `ruleId: null` by design (automationTestService, safety
 * property 1), so it sits outside every recovery path the engine has — no state
 * row for the engine to release, no rule for `runEventRuleTimedClear` to
 * sweep, no condition that could recover. Testing one automation therefore
 * left a permanent alert on whichever device the wizard happened to pick, and
 * the only way to remove it was for an operator to recognize it as a test and
 * clear it by hand.
 *
 * So the clear is a TTL rather than a reset: nothing recovered, so no reset
 * actions run (there is no rule to define any) and no state row is touched (a
 * test never wrote one). Soft-clear keeps the history and the ack state, so an
 * acknowledge link in an old test email still resolves — the page just reports
 * the alert as closed.
 *
 * One indexed `updateMany` per tick, independent of fleet size.
 */
export async function clearExpiredTestAlerts(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TEST_ALERT_TTL_MS);
  const res = await prisma.notification.updateMany({
    where: { testRun: true, cleared: false, triggeredAt: { lte: cutoff } },
    data: { cleared: true, clearedBy: "system:test-expired", clearedAt: now },
  });
  if (res.count > 0) {
    // One summary line per sweep rather than one per row: the fire itself was
    // already audited as automation.test_delivery, and this is its bookend.
    await logEvent({
      action: "notification.auto_cleared",
      resourceType: "notification",
      actor: "system:notification-engine",
      message: `Cleared ${res.count} expired test alert${res.count === 1 ? "" : "s"}`,
      details: { count: res.count, reason: "test_expired", ttlMs: TEST_ALERT_TTL_MS },
    }).catch(() => {});
  }
  return res.count;
}

export interface AssetActiveAlertSummary {
  /** The most severe active alert's severity — what the indicator is coloured by. */
  severity: string;
  /** Every uncleared alert on the asset, acknowledged ones included. */
  count: number;
  /** How many of those nobody has taken yet. Zero = the indicator stops asking. */
  unacknowledged: number;
}

/**
 * "Does this endpoint have an active alert, and how bad is the worst one?" for a
 * page of endpoints — a list's per-row indicator.
 *
 * ONE indexed findMany over the uncleared notifications for the ids on screen
 * (covered by @@index([assetId]) + [cleared, ...]), reduced in JS. Deliberately
 * not a per-row count: the list ships up to 10 000 rows on the export path, and
 * a query per row is the shape that makes a page of assets cost a page of
 * queries.
 *
 * Two things it deliberately does NOT do. It applies no automation-relevance
 * filter — unlike the NOC widgets, whose pills answer "is there an alert about
 * the thing THIS panel measures", the list's indicator answers "is anything
 * wrong with this device", so every uncleared alert counts. And it applies no
 * region scope: the assets list itself is unscoped, so scoping only the
 * indicator would mark a row quiet that the operator can open and find noisy.
 *
 * `unacknowledged` rides along because it decides whether the indicator strobes
 * or sits still. An acknowledged alert is still active and still shown — it has
 * simply stopped needing to catch an eye.
 */
export async function activeAlertSummaryByAsset(
  assetIds: string[],
): Promise<Map<string, AssetActiveAlertSummary>> {
  const out = new Map<string, AssetActiveAlertSummary>();
  if (assetIds.length === 0) return out;
  const rows = await prisma.notification.findMany({
    where: { assetId: { in: assetIds }, cleared: false },
    select: { assetId: true, severity: true, acknowledged: true },
  });
  for (const r of rows) {
    if (!r.assetId) continue;
    const cur = out.get(r.assetId);
    if (!cur) {
      out.set(r.assetId, {
        severity: r.severity,
        count: 1,
        unacknowledged: r.acknowledged ? 0 : 1,
      });
      continue;
    }
    cur.count += 1;
    if (!r.acknowledged) cur.unacknowledged += 1;
    cur.severity = higherAlertSeverity(cur.severity, r.severity) ?? cur.severity;
  }
  return out;
}

/**
 * What an asset's Alerts tab may show of a matching automation to a caller
 * WITHOUT Automations read (polaris business rule 114(b)): enough to say what watches
 * the device — name, trigger, severity ladder, scope — and nothing that
 * delivers: no actions, recipients, escalation, email composition, API-call
 * URLs or headers, scripts. Severity bands keep only their comparison fields.
 * Pure.
 */
export function summarizeMatchingRule(rule: Record<string, unknown>): Record<string, unknown> {
  const bands = Array.isArray(rule.severityBands)
    ? (rule.severityBands as Array<Record<string, unknown>>).map((b) => ({
        threshold: b.threshold,
        severity: b.severity,
        ...(b.operator !== undefined ? { operator: b.operator } : {}),
        ...(b.forDurationSec !== undefined ? { forDurationSec: b.forDurationSec } : {}),
      }))
    : null;
  return {
    id: rule.id,
    name: rule.name,
    description: rule.description ?? null,
    enabled: rule.enabled,
    severity: rule.severity,
    trigger: rule.trigger,
    scope: rule.scope,
    severityBands: bands,
  };
}

/**
 * An endpoint's alert bundle: active (non-cleared) notifications for the
 * endpoint + the enabled rules that can trigger for it (scope matches, and no
 * more-specific same-signature automation supersedes).
 */
export async function getAssetNotifications(assetId: string, opts: { fullRules?: boolean } = {}) {
  const [active, matchingRules] = await Promise.all([
    prisma.notification.findMany({
      where: { assetId, cleared: false },
      orderBy: { triggeredAt: "desc" },
      take: 200,
      include: ACK_POLICY_INCLUDE,
    }),
    findRulesMatchingAsset(assetId, { carveOut: true }),
  ]);
  return {
    active: active.map((row) => ({
      ...withAckPolicy(row),
      // Named for the Alerts tab's group dialog (rule 22(e) (polaris 75)): a grouped
      // alert is named by its Alert Group when one delivers it, else by the
      // automation folding its own components. Read off the relations this
      // query already includes.
      ruleName: row.rule?.name ?? null,
      groupName: row.alertGroup?.name ?? null,
    })),
    // Full rows only for a caller who may read automations; everyone else
    // sees the summary (polaris rule 114(b)).
    matchingRules: opts.fullRules === false
      ? (matchingRules as unknown as Array<Record<string, unknown>>).map(summarizeMatchingRule)
      : matchingRules,
  };
}

/** Live alert counts for the Events page Alerts badge and the sidebar Events
 *  dot (rule 22(h)): every uncleared, non-test alert, split by acknowledgement,
 *  with the unacknowledged ones counted per severity. One groupBy over the
 *  (cleared, acknowledged) index — independent of fleet size. */
export interface LiveAlertCounts {
  live: number;
  unacknowledged: number;
  acknowledged: number;
  /** Unacknowledged live alerts per severity. */
  bySeverity: Record<string, number>;
}

export async function liveAlertCounts(): Promise<LiveAlertCounts> {
  const rows = await prisma.notification.groupBy({
    by: ["acknowledged", "severity"],
    where: { cleared: false, testRun: false },
    _count: { _all: true },
  });
  const out: LiveAlertCounts = { live: 0, unacknowledged: 0, acknowledged: 0, bySeverity: {} };
  for (const r of rows) {
    const n = r._count._all;
    out.live += n;
    if (r.acknowledged) out.acknowledged += n;
    else {
      out.unacknowledged += n;
      out.bySeverity[r.severity] = (out.bySeverity[r.severity] ?? 0) + n;
    }
  }
  return out;
}
