/**
 * src/services/notifications/eventTail.ts — event-tail evaluation (ported from Polaris, business rule 22): the incremental scan of new Event rows
 * that event-type triggers fire on, and its cursor.
 */

import { compileGlob, type PatternMatcher } from "../../utils/wildcard.js";
import { randomUUID } from "node:crypto";
import { prisma } from "../../db.js";
import { Prisma } from "../../generated/prisma/client.js";
import { logEvent } from "../eventService.js";
import { triggerSummary, triggerTokenParts } from "../../utils/triggerSummary.js";
import { eventSubjectLabel } from "../../utils/alertSubject.js";
import { scopeForTrigger, type Trigger, CHANGE_TYPE_ACTIONS, scopeIsUnconstrained, eventFeedsAutomations } from "../notificationTypes.js";
import { scopeMatchesAsset } from "../notificationRuleService.js";
import { buildTemplateContext, renderNotificationTemplate, notificationsPageUrl } from "../../utils/notificationTemplate.js";
import { DEFAULT_LOOKBACK_MS, type DbRule } from "./ruleModel.js";
import { ASSET_DETAIL_SELECT, _assetDetailCache, assetDetail, assetDetailFromRow } from "./assetDetail.js";
import { assetCanTrigger } from "./scope.js";
import { followUpParts, ruleWantsContext } from "./templating.js";
import { executeActionsSafe } from "./alertActions.js";
import { fireReset } from "./alertLifecycle.js";

const LAST_EVENT_SETTING_KEY = "notificationEngine.lastEventCursor";

/** The Event resourceType that names an endpoint (Polaris's "asset"). Charon's
 *  Event has no assetId column: the endpoint an Event is about is its
 *  resourceId when the resourceType is this. */
export const ENDPOINT_RESOURCE_TYPE = "endpoint";

/** The endpoint an Event names, or null (integration, user, system events). Pure. */
export function eventEndpointId(ev: { resourceType: string | null; resourceId: string | null }): string | null {
  return ev.resourceType === ENDPOINT_RESOURCE_TYPE ? ev.resourceId ?? null : null;
}

// ─── Event-tail evaluation ──────────────────────────────────────────────────

/**
 * An event trigger's action pattern as an anchored, case-insensitive matcher —
 * `*` is the only wildcard. Linear (utils/wildcard.compileGlob), never a regex:
 * the old `*` → `.*` translation let a stored `****…x` backtrack
 * combinatorially on every Event.action in the tail (polaris business rule 116). The
 * name is kept for its callers; the result has `.test` like a RegExp.
 */
export function globToRegExp(glob: string): PatternMatcher {
  return compileGlob(glob, { ignoreCase: true, questionMark: false });
}

const LEVEL_RANK: Record<string, number> = { info: 0, warning: 1, error: 2 };

/**
 * Timed reset for event/change rules. The two timed sweeps walk
 * NotificationRuleState rows, but the event tail never creates state rows —
 * so without this pass a timed event rule's notifications stayed uncleared
 * forever (and `timed` is the wizard DEFAULT for event triggers). One
 * updateMany per timed event rule per tick — independent of fleet size.
 */
export async function runEventRuleTimedClear(rules: DbRule[], now = new Date()): Promise<number> {
  const timedRules = rules.filter(
    (r) =>
      (r.trigger.type === "event" || r.trigger.type === "change") &&
      r.reset.mode === "timed" &&
      r.reset.afterSec != null,
  );
  let cleared = 0;
  for (const rule of timedRules) {
    const cutoff = new Date(now.getTime() - (rule.reset.afterSec as number) * 1000);
    // Reset actions need the alerts THEMSELVES, not a count — an action is
    // per-alert (its deliveries hang off a notification id). Select first when
    // the rule has any, then clear; without reset actions this stays the
    // single bulk update it always was.
    const doomed = rule.resetActions?.length
      ? await prisma.notification.findMany({
          where: { ruleId: rule.id, cleared: false, triggeredAt: { lte: cutoff } },
          select: { id: true, assetId: true, assetHostname: true },
          take: 500,
        })
      : [];
    for (const n of doomed) {
      await fireReset(
        rule,
        { assetId: n.assetId ?? "", hostname: n.assetHostname, tags: [], dimKey: "", dimLabel: "", value: null },
        { notificationId: n.id },
        "alert timed out",
        now,
      );
    }
    const res = await prisma.notification.updateMany({
      where: { ruleId: rule.id, cleared: false, triggeredAt: { lte: cutoff } },
      data: { cleared: true, clearedBy: "system:timed", clearedAt: now },
    });
    if (res.count > 0) {
      cleared += res.count;
      await logEvent({
        action: "notification.auto_cleared",
        resourceType: "notification",
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: `Timed reset: cleared ${res.count} alert(s) of "${rule.name}" older than ${rule.reset.afterSec}s`,
        details: { ruleId: rule.id, count: res.count, afterSec: rule.reset.afterSec },
      }).catch(() => {});
    }
  }
  return cleared;
}

/**
 * One matched clearing event → the alerts it closes.
 *
 * Scoped to the SAME subject the alert is about: `agent.connected` for one
 * asset says nothing about another asset's agent, so the clear is keyed on the
 * identity the notification already stores (assetId when the event names an
 * asset, else the resource label the alert was filed under). `triggeredAt <=`
 * the clearing event keeps a batch that contains disconnect → reconnect →
 * disconnect from clearing the SECOND outage with the FIRST reconnect.
 */
async function applyEventReset(
  rule: DbRule,
  hit: { assetId: string | null; subjectLabel: string; at: Date },
): Promise<void> {
  const where: Prisma.NotificationWhereInput = {
    ruleId: rule.id,
    cleared: false,
    triggeredAt: { lte: hit.at },
    ...(hit.assetId ? { assetId: hit.assetId } : { assetId: null, assetHostname: hit.subjectLabel || null }),
  };
  // Reset actions are per-alert (their delivery rows hang off a notification
  // id), so select first when the rule has any — otherwise this stays the one
  // bulk update it would be without them.
  const doomed = rule.resetActions?.length
    ? await prisma.notification.findMany({ where, select: { id: true, assetId: true, assetHostname: true }, take: 500 })
    : [];
  for (const n of doomed) {
    await fireReset(
      rule,
      { assetId: n.assetId ?? "", hostname: n.assetHostname, tags: [], dimKey: "", dimLabel: "", value: null },
      { notificationId: n.id },
      "recovered",
      hit.at,
    );
  }
  const res = await prisma.notification.updateMany({
    where,
    data: { cleared: true, clearedBy: "system:event-reset", clearedAt: new Date() },
  });
  if (res.count > 0) {
    await logEvent({
      action: "notification.auto_cleared",
      resourceType: "notification",
      resourceName: rule.name,
      actor: "system:notification-engine",
      message: `Event reset: cleared ${res.count} alert(s) of "${rule.name}" — ${rule.reset.resetEvent?.actionPattern} occurred for ${hit.subjectLabel || "the same resource"}`,
      details: { ruleId: rule.id, count: res.count, resetPattern: rule.reset.resetEvent?.actionPattern ?? null },
    }).catch(() => {});
  }
}

export async function runEventTail(rules: DbRule[]): Promise<void> {
  const eventRules = rules.filter((r) => r.trigger.type === "event" || r.trigger.type === "change");
  if (eventRules.length === 0) return;

  const cursorRow = await prisma.setting.findUnique({ where: { key: LAST_EVENT_SETTING_KEY } });
  const cursorIso = (cursorRow?.value as any)?.lastTimestamp as string | undefined;
  const since = cursorIso ? new Date(cursorIso) : new Date(Date.now() - DEFAULT_LOOKBACK_MS);

  const events = await prisma.event.findMany({
    where: { timestamp: { gt: since } },
    orderBy: { timestamp: "asc" },
    take: 1000,
    // Only what the matchers, the fire and the cursor read.
    select: { timestamp: true, level: true, action: true, resourceType: true, resourceId: true, resourceName: true, actor: true, message: true, details: true },
  });
  if (events.length === 0) return;

  // Cooldown pre-pass: the event tail has no per-(rule,asset) state rows, so
  // cooldownSec is enforced against the recent Notification rows themselves —
  // one query for all cooldown-bearing event rules, keyed by the same
  // (rule, assetId-or-resourceName) identity the notifications store. The map
  // updates in-loop so a single 1000-event batch also self-dedupes.
  const cooldownRules = eventRules.filter((r) => r.cooldownSec && r.cooldownSec > 0);
  const lastFired = new Map<string, number>();
  if (cooldownRules.length > 0) {
    const maxCooldownMs = Math.max(...cooldownRules.map((r) => (r.cooldownSec as number) * 1000));
    const recent = await prisma.notification.findMany({
      where: {
        ruleId: { in: cooldownRules.map((r) => r.id) },
        triggeredAt: { gte: new Date(Date.now() - maxCooldownMs) },
      },
      select: { ruleId: true, assetId: true, assetHostname: true, triggeredAt: true },
    });
    for (const n of recent) {
      const key = `${n.ruleId}|${n.assetId ?? n.assetHostname ?? ""}`;
      const t = n.triggeredAt.getTime();
      if ((lastFired.get(key) ?? 0) < t) lastFired.set(key, t);
    }
  }

  // Precompile matchers. flatMap so non-event/change rules (shouldn't appear,
  // but the filter predicate isn't a type guard) are dropped and TS narrows.
  type CompiledMatcher = {
    rule: DbRule;
    re: PatternMatcher;
    trigger: Extract<Trigger, { type: "event" }> | Extract<Trigger, { type: "change" }>;
    /** Does this rule's scope name devices? Precomputed per rule, not per
     *  event: a 1000-event batch would otherwise re-walk the same scope object
     *  a thousand times. See polaris business rule 46. */
    scoped: boolean;
  };
  const compiled: CompiledMatcher[] = eventRules.flatMap((r): CompiledMatcher[] => {
    const scoped = !scopeIsUnconstrained(r.scope);
    if (r.trigger.type === "event") {
      return [{ rule: r, re: globToRegExp(r.trigger.actionPattern), trigger: r.trigger, scoped }];
    }
    if (r.trigger.type === "change") {
      const action = CHANGE_TYPE_ACTIONS[r.trigger.changeType];
      return [{ rule: r, re: globToRegExp(action), trigger: r.trigger, scoped }];
    }
    return [];
  });

  // Reset matchers: the counterpart event that says the thing came back. Kept
  // in the same pass as the trigger matchers because both read the same batch
  // and the same cursor — a second query would either re-read events or race
  // the cursor advance below.
  const resetMatchers = eventRules.flatMap((r) =>
    r.reset.mode === "event" && r.reset.resetEvent?.actionPattern
      ? [{ rule: r, re: globToRegExp(r.reset.resetEvent.actionPattern), resourceType: r.reset.resetEvent.resourceType ?? null }]
      : [],
  );
  const resetHits: { rule: DbRule; assetId: string | null; subjectLabel: string; at: Date }[] = [];

  const toCreate: Prisma.NotificationCreateManyInput[] = [];
  // Notifications from rules with actions get a client-generated id so we can
  // execute their actions after the batch insert (createMany returns no ids).
  // The fire-time template context rides along — api_call bodies render from it.
  const deliverAfter: { id: string; rule: DbRule; assetId: string | null; ctx: Record<string, string> }[] = [];
  // Warm the asset-detail cache for the whole batch up front — the loop below
  // reads it per matched event, and the miss-per-distinct-asset pattern is at
  // its worst exactly when a broad outage fills the batch with asset events.
  // Maintenance windows open at any point across this batch's span, for the
  // event-time gate below (rule 22(k)) — see loadMaintenanceSpansForEvents.
  let maintenanceSpans = new Map<string, MaintenanceSpan[]>();
  if (compiled.length > 0) {
    const eventAssetIds = [...new Set(events.flatMap((ev) => (eventEndpointId(ev) ? [ev.resourceId as string] : [])))];
    await primeAssetDetailCache(eventAssetIds);
    // `events` is ordered by timestamp asc, so the ends of the batch are the
    // ends of its span.
    maintenanceSpans = await loadMaintenanceSpansForEvents(
      eventAssetIds,
      events[0]!.timestamp,
      events[events.length - 1]!.timestamp,
    );
  }
  for (const ev of events) {
    // Rule 22(d) (polaris 106): the record that an alert email went out is never a
    // trigger or a reset. Skipped before BOTH matcher sets; the cursor still
    // advances past it with the rest of the batch.
    if (!eventFeedsAutomations(ev.action)) continue;
    // Which rules this same event FIRED — a rule whose trigger and reset globs
    // both match one event (`agent.*` on both sides) would otherwise clear the
    // alert it just raised, in the same tick, forever.
    const firedThisEvent = new Set<string>();
    const resetHitsBefore = resetHits.length;
    for (const m of resetMatchers) {
      if (!m.re.test(ev.action)) continue;
      if (m.resourceType && ev.resourceType !== m.resourceType) continue;
      resetHits.push({
        rule: m.rule,
        assetId: eventEndpointId(ev),
        subjectLabel: eventSubjectLabel(ev.resourceType, ev.resourceName),
        at: ev.timestamp,
      });
    }
    for (const c of compiled) {
      if (!c.re.test(ev.action)) continue;
      if (c.trigger.type === "event") {
        if (c.trigger.resourceType && ev.resourceType !== c.trigger.resourceType) continue;
        if (c.trigger.minLevel && (LEVEL_RANK[ev.level] ?? 0) < (LEVEL_RANK[c.trigger.minLevel] ?? 0)) continue;
        if (c.trigger.detailsMatch && !detailsMatch(ev.details, c.trigger.detailsMatch)) continue;
      }
      const assetId = eventEndpointId(ev);
      const detail = assetId ? await assetDetail(assetId) : null;
      // Device filter (polaris business rule 46). Read BEFORE the fired stamp below,
      // not with the state gates further down: an automation whose filter
      // doesn't name this device isn't watching this event at all, so it must
      // not suppress its own reset either. An event that names no asset — an
      // integration, a user, the host — cannot satisfy a device filter and is
      // therefore not a match for a filtered automation; nor is one whose
      // asset row is already gone (`asset.deleted`), because there is nothing
      // left to test the filter against. Unfiltered automations (`{}` or
      // "All assets") take neither branch and behave exactly as before.
      if (c.scoped && (!detail || !scopeMatchesAsset(scopeForTrigger(c.rule.scope, c.trigger), detail))) continue;
      // Stamped as soon as the TRIGGER matches, ahead of the gate and the
      // cooldown: "this event raises this automation" is a property of the two
      // globs overlapping, and a cooldown-suppressed fire must block the reset
      // exactly the same way — otherwise a wide glob clears the alert the
      // cooldown was protecting.
      firedThisEvent.add(c.rule.id);
      // What this alert is ABOUT, as a label. A system-scoped Event (capacity,
      // backups, updates) names no resource because the resource IS this
      // install, so without the fallback the alert had no subject at all. Used
      // for every field that has to agree on it: {asset}, the stored
      // assetHostname, and the cooldown key below.
      const subjectLabel = eventSubjectLabel(ev.resourceType, ev.resourceName);
      // Event/change rules honor the SAME trigger gate as threshold rules
      // (assetCanTrigger): no notifications about a revoked endpoint. (The
      // event cursor still advances — skipped events are skipped, not deferred.)
      //
      // A null detail is NOT a skip: the endpoint row is gone, and swallowing
      // those would silence the deletion audit trail. Events naming no
      // endpoint are unaffected.
      if (detail && !assetCanTrigger(detail)) continue;
      // ...and the maintenance gate asked as of WHEN THE EVENT HAPPENED (rule
      // 22(k), polaris rule 80a): an agent upgrade's hold window can open and
      // close between two ticks, so only the window HISTORY can suppress the
      // `agent.disconnected` it covered. The cursor still advances.
      if (suppressedAtEventTime(maintenanceSpans, assetId, ev.timestamp)) continue;
      // Cooldown: skip when this (rule, asset/resource) fired within
      // cooldownSec — and stamp the map so later events in this batch dedupe.
      if (c.rule.cooldownSec) {
        const cdKey = `${c.rule.id}|${assetId ?? subjectLabel}`;
        const last = lastFired.get(cdKey);
        const evT = ev.timestamp.getTime();
        if (last !== undefined && evT - last < c.rule.cooldownSec * 1000) continue;
        lastFired.set(cdKey, evT);
      }
      // Event-path token mapping: {asset}=resourceName, {metric}=action,
      // {value}=event message; threshold/dimension are empty.
      const ctx = buildTemplateContext({
        asset: subjectLabel,
        metric: ev.action,
        value: ev.message,
        threshold: "",
        // A change trigger names its change type ("LLDP neighbor appeared"); an
        // audit-event one has no metric of its own, so this stays empty.
        metricLabel: triggerTokenParts(c.rule.trigger as never).metricLabel,
        dimension: "",
        severity: c.rule.severity,
        time: ev.timestamp,
        link: notificationsPageUrl(),
        ruleName: c.rule.name,
        ruleDescription: c.rule.description,
        assetDetail: detail,
        // The EVENT's own identity. Most event automations fire on things that
        // aren't assets at all (an integration, a user, the host), so the
        // device facts prune away and this is the only thing the email can say
        // about what happened. Composed at fire time — the Event row is in
        // hand here and gone by delivery.
        event: {
          action: ev.action,
          level: ev.level,
          resourceType: ev.resourceType,
          resourceName: ev.resourceName,
          actor: ev.actor,
          // Why it happened, as its own token: the email prints it as a facts
          // row, so the reason survives whatever the rule's messageTemplate
          // says (the 12 seeded event automations use "{value}" to surface
          // exactly this text, and the body no longer relies on that).
          message: ev.message,
        },
        triggerSummary: triggerSummary({
          trigger: c.rule.trigger as never,
          eventAction: ev.action,
          // "… on Charon server" for a system-scoped event, where the bare
          // resourceType ("system") named nothing a reader recognizes.
          eventResource: subjectLabel || ev.resourceType || null,
        }),
        ...followUpParts(c.rule, c.rule.severity),
      });
      const tmpl = c.rule.messageTemplate;
      const message = tmpl && tmpl.trim()
        ? renderNotificationTemplate(tmpl, ctx)
        : `${c.rule.name}: ${ev.message}`;
      ctx["message"] = message;
      const hasActions = c.rule.actions.length > 0;
      const id = hasActions ? randomUUID() : undefined;
      if (hasActions && id) {
        deliverAfter.push({ id, rule: c.rule, assetId, ctx });
      }
      toCreate.push({
        ...(id ? { id } : {}),
        ruleId: c.rule.id,
        assetId,
        // The in-app / mobile alert lists render this as the alert's subject —
        // blank for a system-scoped event before the label existed.
        assetHostname: subjectLabel || null,
        severity: c.rule.severity,
        message,
        ...(ruleWantsContext(c.rule) ? { templateCtx: ctx } : {}),
      });
    }
    // Drop any reset hit THIS event also fired: an event cannot both raise and
    // clear the same automation's alert. Bounded to the hits this iteration
    // added, so an earlier event's hit for the same rule is untouched.
    if (firedThisEvent.size > 0) {
      for (let i = resetHits.length - 1; i >= resetHitsBefore; i--) {
        if (firedThisEvent.has(resetHits[i].rule.id)) resetHits.splice(i, 1);
      }
    }
  }

  if (toCreate.length > 0) {
    await prisma.notification.createMany({ data: toCreate });
  }
  for (const d of deliverAfter) {
    await executeActionsSafe(d.id, d.rule.actions, d.ctx, {
      assetId: d.assetId,
      ruleId: d.rule.id,
      ruleName: d.rule.name,
      ruleEmailComposition: d.rule.emailComposition,
      actor: "system:notification-engine",
    });
  }

  // Applied AFTER the batch's own fires land: within one batch a disconnect
  // and its reconnect can both arrive, and the disconnect alert genuinely
  // happened — it is raised, delivered, then cleared, rather than swallowed.
  //
  // Deduped to the LAST hit per (rule, subject) first: a Charon restart
  // reconnects the whole agent fleet at once, and without this a subject that
  // flapped twice inside one 1000-event batch would issue two updateManys for
  // the same (already cleared) alert. The later hit's `at` is the safe one to
  // keep — it can only ever clear MORE of what was already eligible.
  const dedupedHits = new Map<string, (typeof resetHits)[number]>();
  for (const hit of resetHits) dedupedHits.set(`${hit.rule.id}|${hit.assetId ?? hit.subjectLabel}`, hit);
  for (const hit of dedupedHits.values()) {
    try {
      await applyEventReset(hit.rule, hit);
    } catch (err) {
      await logEvent({ action: "notification.engine_error", actor: "system:notification-engine", level: "error", message: `Event reset for "${hit.rule.name}" failed`, details: { ruleId: hit.rule.id, err: (err as Error)?.message } }).catch(() => {});
    }
  }

  const newest = events[events.length - 1].timestamp.toISOString();
  await prisma.setting.upsert({
    where: { key: LAST_EVENT_SETTING_KEY },
    create: { key: LAST_EVENT_SETTING_KEY, value: { lastTimestamp: newest } },
    update: { value: { lastTimestamp: newest } },
  });
}

function detailsMatch(details: unknown, match: Record<string, string | number | boolean>): boolean {
  if (!details || typeof details !== "object") return false;
  const d = details as Record<string, unknown>;
  return Object.entries(match).every(([k, v]) => String(d[k]) === String(v));
}

export type MaintenanceSpan = { startedAt: Date; endedAt: Date | null };

/**
 * ─── Suppression at EVENT time, not tick time (rule 22(k); polaris rule 80a) ─
 *
 * Events are a backlog read once a tick, so an event is routinely judged up to
 * a minute after it happened. A maintenance window shorter than that — an
 * agent upgrade's hold is seconds wide: hold taken, `agent.disconnected`,
 * reattach, hold released — opened and closed entirely between two ticks, and
 * the live endpoint row says nothing about it. So the tail asks the question
 * the event's own timestamp asks, against the window HISTORY
 * (`AssetMaintenanceWindow` keeps startedAt / endedAt, indexed
 * [assetId, startedAt]).
 *
 * The boundary is strict — no grace after `endedAt`, deliberately: a grace
 * would also swallow the failure event agentDeployService writes immediately
 * after dropping a hold, on purpose, so a dead agent still alerts.
 *
 * One query per tick, bounded by the endpoints IN THE BATCH, not the fleet.
 */
async function loadMaintenanceSpansForEvents(
  assetIds: string[],
  from: Date,
  to: Date,
): Promise<Map<string, MaintenanceSpan[]>> {
  const byAsset = new Map<string, MaintenanceSpan[]>();
  if (assetIds.length === 0) return byAsset;
  const rows = await prisma.assetMaintenanceWindow.findMany({
    where: {
      assetId: { in: assetIds },
      startedAt: { lte: to },
      OR: [{ endedAt: null }, { endedAt: { gte: from } }],
    },
    select: { assetId: true, startedAt: true, endedAt: true },
  });
  for (const r of rows) {
    const list = byAsset.get(r.assetId);
    if (list) list.push({ startedAt: r.startedAt, endedAt: r.endedAt });
    else byAsset.set(r.assetId, [{ startedAt: r.startedAt, endedAt: r.endedAt }]);
  }
  return byAsset;
}

/**
 * Was this endpoint inside a maintenance window at `at`? Pure. Both ends are
 * INCLUSIVE: an event stamped the same millisecond a window opened or closed
 * belongs to it, the common case when a window lasts two seconds.
 */
export function suppressedAtEventTime(
  spans: Map<string, MaintenanceSpan[]>,
  assetId: string | null,
  at: Date,
): boolean {
  if (!assetId) return false;
  const list = spans.get(assetId);
  if (!list || list.length === 0) return false;
  const t = at.getTime();
  return list.some(
    (w) => w.startedAt.getTime() <= t && (w.endedAt === null || t <= w.endedAt.getTime()),
  );
}

/** Warm the per-tick cache for a known id set in ONE query. A site-wide
 *  outage writes one monitor Event per asset, so the event tail's per-event
 *  assetDetail miss serialized one findUnique per distinct asset — inside the
 *  very tick raising the alerts about that outage. Only rows actually found
 *  are cached: an id the findMany didn't return falls through to assetDetail's
 *  own findUnique, so a genuinely-deleted asset (rare) costs one lookup and
 *  the null-means-deleted contract stays decided by the same read it always
 *  was. */
async function primeAssetDetailCache(assetIds: Iterable<string>): Promise<void> {
  const missing = [...new Set(assetIds)].filter((id) => !_assetDetailCache.has(id));
  if (missing.length === 0) return;
  const rows = await prisma.endpoint.findMany({ where: { id: { in: missing } }, select: ASSET_DETAIL_SELECT });
  for (const a of rows) _assetDetailCache.set(a.id, assetDetailFromRow(a));
}
