/**
 * src/services/notifications/evaluation.ts — threshold / state and composite trigger evaluation (ported from Polaris,
 * business rule 22): the specificity / carve-out shadow index, the per-rule sweep that
 * turns readings into fire / hold / reset decisions and its sweep state, and the composite
 * (AND / OR) trigger tree.
 */

import { prisma } from "../../db.js";
import { Prisma } from "../../generated/prisma/client.js";
import { logEvent } from "../eventService.js";
import { scopeForTrigger, type Trigger, type CompositeTrigger, type CompositeLeaf, type TriggerConditionGroup, severityRank, updateTierMetSince, sustainedSeverity, bandDescent, tierMetSinceChanged, ruleGroupsByAsset, METRIC_META, FIELD_META, isTriggerLeaf, triggerSignature, scopeRank, triggerHoldPolls, advanceRun, sustainedSeverityByRun, isAssetShadowed, type ShadowIndex as ShadowIndexOf } from "../notificationTypes.js";
import { withRecoveryLookback, type DbRule, type ScopeAssetRow, type Reading, engineSustainPolls, type LeafRef, collectLeafRefs } from "./ruleModel.js";
import { loadScopeAssets, isSuppressedForNotifications, frozenFreshnessFor } from "./scope.js";
import { resolveAssetMetricReadings, resolveAssetStateReadings, readingMeets, engineSustainSec, recoveredMeets, type SweepStateRow } from "./readings.js";
import { type CompositeFireInfo, round2 } from "./templating.js";
import { ruleHasBands, bandSeverityFor, tierLadderFor, readingRuns, tierRuns, CLEARED_RUNS, metSinceJson, metSinceOf, tierForSeverity } from "./severityBands.js";
import { type GroupBuffer, type PendingSends, TickAlertIndex, liveAlertsByAsset, flushGroupFires, fire, applyBandTransition, fireResolved, readingFromState, fireReset, recover, clearActiveNotification, stillFiringElsewhere, clearAlertRow, recordFoldReporting } from "./alertLifecycle.js";

type ShadowIndex = ShadowIndexOf<DbRule>;

/**
 * Clear firing/pending state rows the readings loop can no longer SEE — the
 * asset left the rule's scope (scope edit, tag drift, asset deleted or
 * unmonitored) or its dimension stopped being covered (interface unpinned or
 * admin-downed, mount/tunnel gone, dimensionFilter edit). Without this they
 * sit firing forever: the loop only re-evaluates keys that produce readings.
 * Two rows are deliberately left alone: suppressed assets (maintenance /
 * dependency — polaris business rule 16; re-checked here for assets whose scope
 * condition drops them WHILE suppressed, e.g. a `status = active` condition,
 * so their alert is retired by the suppression sweep under its own reason
 * rather than mislabelled "left the scope") and in-scope assets that produced
 * no readings at all this tick (a collection gap is not evidence of
 * recovery). The no-readings freeze has one
 * carve-out: a PIN-gated dimension (interface / IPsec tunnel) whose pin is
 * gone clears anyway — the operator unpinning it is a configuration edge,
 * not a collection gap, and without the carve-out unpinning a device's ONLY
 * alerting interface left its alert firing forever (the asset then produces
 * zero readings for the rule, so the freeze swallowed the unpin). Zero extra
 * queries on the steady-state tick — the scope re-check only runs when
 * orphans exist.
 */
async function clearVanishedStates(
  rule: DbRule,
  states: SweepStateRow[],
  seenKeys: Set<string>,
  scopeIds: Set<string>,
  handledIds: Set<string>,
  assetsWithReadings: Set<string>,
): Promise<void> {
  const vanished: Array<{ st: SweepStateRow; reason: "scope" | "dimension" }> = [];
  const scopeChecks: SweepStateRow[] = [];
  for (const st of states) {
    if (!st.assetId) continue; // no endpoint ⇒ no scope to leave
    if (st.state !== "firing" && st.state !== "pending") continue;
    if (seenKeys.has(`${st.assetId}|${st.dimensionKey}`)) continue;
    if (handledIds.has(st.assetId)) continue; // the carve-out handoff owns these
    if (scopeIds.has(st.assetId)) {
      // In scope and reporting, but not this key: the dimension is gone. In
      // scope with no reading at all: a collection gap, not recovery — frozen.
      if (assetsWithReadings.has(st.assetId)) vanished.push({ st, reason: "dimension" });
    } else {
      scopeChecks.push(st);
    }
  }
  if (scopeChecks.length > 0) {
    const ids = Array.from(new Set(scopeChecks.map((s) => s.assetId as string)));
    const rows = await prisma.endpoint.findMany({
      where: { id: { in: ids } },
      select: { id: true, status: true, maintenanceWindows: { where: { endedAt: null }, select: { id: true }, take: 1 } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const st of scopeChecks) {
      const a = byId.get(st.assetId as string);
      // Revoked: the revoked sweep (clearSuppressedAlerts) owns these. In a
      // maintenance window (rule 22(k)): frozen, not "left the scope".
      if (a && isSuppressedForNotifications({ status: String(a.status), inMaintenance: a.maintenanceWindows.length > 0 })) continue;
      vanished.push({ st, reason: "scope" });
    }
  }
  for (const { st, reason } of vanished) {
    if (st.state === "firing") {
      // On a GROUPED alert (rule 22(e) (polaris 75)) most departures are not clears:
      // ask before logging, so the audit trail does not say "Cleared" about an
      // alert that is still up.
      const alsoFiring = await stillFiringElsewhere(st, rule);
      await clearActiveNotification(st, "system:out-of-scope", rule);
      await logEvent({
        action: alsoFiring ? "notification.member_left" : "notification.out_of_scope",
        resourceType: "notification",
        resourceId: st.notificationId ?? undefined,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: alsoFiring
          ? `${rule.name}: ${st.dimensionKey || "a component"} is no longer reported — it left this alert`
          : reason === "scope"
            ? `Cleared: ${rule.name} — endpoint is no longer covered by this automation's scope`
            : `Cleared: ${rule.name} — ${st.dimensionKey || "the dimension"} is no longer reported`,
        details: { ruleId: rule.id, assetId: st.assetId, dimension: st.dimensionKey, reason },
      }).catch(() => {});
    }
    await prisma.notificationRuleState.update({
      where: { id: st.id },
      data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null },
    });
  }
}

/** Tick order. Polaris runs per-core CPU rules last (polaris rule 89 handoff);
 *  Charon has no such pair, so the order is the rules' own. Kept so the
 *  engine's entry point ports verbatim. */
export function evaluationOrder<T extends { trigger: unknown }>(rules: T[]): T[] {
  return rules.slice();
}

export async function evaluateThresholdRule(
  rule: DbRule,
  shadowIndex?: ShadowIndex,
  /** The TICK's pending sends (rule 22(e) (polaris 75)). Owned by
   *  evaluateAllNotificationRules and drained once every rule has run, so a
   *  grouped alert sends once however many contributions arrived. */
  pendingSends: PendingSends = new Map(),
  /** The TICK's live-alert index (rule 22(e) (polaris 75)). Only an AlertGroup member
   *  needs it: its alert may have been opened by a different automation. */
  tickIndex: TickAlertIndex | null = null,
): Promise<void> {
  // Widened for the FETCH when the reset clears on a count of readings, so the
  // series that count is taken off can hold them (withRecoveryLookback).
  const trigger = withRecoveryLookback(rule.trigger, rule.reset);
  if (trigger.type !== "asset_metric" && trigger.type !== "asset_state") return;
  const assets = await loadScopeAssets(scopeForTrigger(rule.scope, trigger), { monitoredOnly: true });
  // Every endpoint the scope resolved this tick (incl. carved-out ones).
  const scopeIds: Set<string> | null = new Set(assets.map((a) => a.id));
  // Endpoints silenced this tick by an open maintenance window (rule 22(k)).
  const suppressedIds = new Set<string>();
  // The rows behind suppressedIds — the frozen-recovery pass re-reads them.
  const suppressedAssets: ScopeAssetRow[] = [];
  // Endpoints carved out this tick by a more-specific same-signature automation.
  const shadowedIds = new Set<string>();
  // The endpoints this tick actually evaluated (scope minus suppressed / carved
  // out). A custom reset condition resolves its own leaves against them.
  const activeAssets: ScopeAssetRow[] = [];
  // Precedence: only worth checking when this rule isn't already the most
  // specific in its signature group (and the group has a higher-rank peer).
  const sig = shadowIndex ? triggerSignature(rule.trigger) : null;
  const rank = sig ? scopeRank(rule.scope) : 0;
  const shadowable = !!(sig && shadowIndex && (shadowIndex.maxRankBySig.get(sig) ?? 0) > rank);
  for (const a of assets) {
    if (isSuppressedForNotifications(a)) { suppressedIds.add(a.id); suppressedAssets.push(a); }
    else if (shadowable && isAssetShadowed(shadowIndex!, rule, sig!, rank, a)) shadowedIds.add(a.id);
    else activeAssets.push(a);
  }
  const readings: Reading[] = trigger.type === "asset_metric"
    ? await resolveAssetMetricReadings(trigger, activeAssets)
    : await resolveAssetStateReadings(trigger, activeAssets);

  // Existing firing/pending state for this rule.
  const states = await prisma.notificationRuleState.findMany({ where: { ruleId: rule.id } });
  const stateMap = new Map(states.map((s) => [`${s.assetId ?? ""}|${s.dimensionKey}`, s]));
  const now = new Date();
  // FROZEN, NOT DEAF (polaris rule 16 → 22(k) — frozenReadingIsFresh). An
  // in-window endpoint holding a FIRING row of this rule is re-read so the
  // alert can recover on evidence the agent reported during the window. These
  // readings only ever reach the recovery half of the loop below: never a
  // fire, a pending row or a band change. Narrowed to firing rows first, so at
  // 2000 endpoints this is the handful currently frozen.
  let frozenReadings: Reading[] = [];
  const frozenFreshIds = new Set<string>();
  if (suppressedAssets.length > 0) {
    const firingFrozen = new Set(
      states.filter((s) => s.state === "firing" && s.assetId && suppressedIds.has(s.assetId)).map((s) => s.assetId as string),
    );
    const isFresh = frozenFreshnessFor(suppressedAssets);
    const candidates = suppressedAssets.filter((a) => firingFrozen.has(a.id) && isFresh(a.id));
    if (candidates.length > 0) {
      frozenReadings = trigger.type === "asset_metric"
        ? await resolveAssetMetricReadings(trigger, candidates)
        : await resolveAssetStateReadings(trigger, candidates);
      for (const r of frozenReadings) frozenFreshIds.add(r.assetId);
    }
  }
  const seen = new Set<string>();
  const hasBands = ruleHasBands(rule);
  // Per-tier sustained durations: every severity (base + each band) carries its
  // own "sustained for", so the tier ladder + the state row's per-tier
  // met-since map — not one shared conditionMetSince — decide which severity
  // has actually earned its time. Null for non-banded rules (unchanged path).
  const tiers = hasBands ? tierLadderFor(rule) : null;
  // Custom reset conditions: while an alert is firing, this tree is the SOLE
  // recovery authority — the trigger going false does not clear it and the
  // trigger re-meeting does not cancel its sustain timer. Owned by the
  // dedicated pass after this loop, which is why the firing branches below
  // hand recovery off rather than acting on the trigger's own reading.
  const resetTree = rule.reset.mode === "condition" ? (rule.reset.condition ?? null) : null;
  // GROUPED ALERTS (rule 22(e) (polaris 75)). When this rule consolidates per device,
  // fire() stops writing and starts BUFFERING: the eight ports a failing PSU
  // faults land in one `readings` loop, and a read-modify-write per reading
  // would be eight reads, eight updates and eight sends on precisely the tick
  // the feature exists to quieten. flushGroupFires (after the loop) turns each
  // asset's buffer into ONE alert.
  //
  // `liveByAsset` is seeded from the `states` snapshot already loaded above, so
  // finding the alert a contribution should join costs ZERO extra queries.
  const groupBuf: GroupBuffer | null = ruleGroupsByAsset(rule) ? new Map() : null;
  const liveByAsset = await liveAlertsByAsset(rule, states, tickIndex);
  for (const reading of frozenReadings.length ? [...readings, ...frozenReadings] : readings) {
    const key = `${reading.assetId || ""}|${reading.dimKey}`;
    seen.add(key);
    const lastValue = typeof reading.value === "number" ? reading.value : null;
    const st = stateMap.get(key);
    // Banded rules fire/clear by the resolved band severity (null = below tier
    // 0); non-banded rules use the single-threshold decision unchanged.
    const bandSev = hasBands ? bandSeverityFor(rule, lastValue) : null;
    const meets = hasBands ? bandSev !== null : readingMeets(trigger, reading.value);
    // Roll each tier's run forward, then resolve the most-severe tier whose OWN
    // duration has elapsed. null = nothing has sustained yet (stay pending, or
    // hold the firing alert's current severity).
    const prevMetSince = tiers ? metSinceOf(st) : null;
    const metSince = tiers ? updateTierMetSince(prevMetSince, tiers, meets ? lastValue : null, now.getTime()) : null;
    const metSinceChanged = !!tiers && tierMetSinceChanged(prevMetSince, metSince);
    // POLL-COUNTED HOLDS (FOR_POLLS_NOTE). A rule that states its hold or its
    // clear-sustain as a count of readings is decided by counting readings; one
    // that states seconds keeps the wall-clock path below, untouched. Both runs
    // are resolved once per reading and reused by the fire and the clear side.
    const holdPolls = triggerHoldPolls(trigger);
    const sustainPolls = engineSustainPolls(rule);
    const tierPolls = tiers ? tierRuns(reading, tiers) : null;
    const recoveredNow = recoveredMeets(trigger, rule.reset, reading.value);
    const runs = holdPolls > 0 || sustainPolls > 0 || (tiers && tierPolls)
      ? readingRuns(reading, st ?? undefined, trigger, rule.reset, meets, recoveredNow)
      : null;
    // A banded ladder counts readings only when its tiers carry counts AND the
    // source has a series to count (tierRuns is null for a windowed ratio).
    const sustainedSev = tiers
      ? (tierPolls && tiers.some((t) => t.forPolls != null)
        ? sustainedSeverityByRun(tierPolls, tiers)
        : sustainedSeverity(metSince, tiers, now.getTime()))
      : null;
    /** Polaris business rule 19(a): may a FIRING banded alert ease from its current
     *  band down to `target` yet? Only once the value has stayed out of the
     *  current band for that band's own hold — else one reading under the line
     *  eases it and the next hold re-escalates it, re-notifying every time. */
    const descentTo = (target: string) => {
      const current = st?.firingSeverity ?? rule.severity;
      if (!tiers || severityRank(target) >= severityRank(current)) return { due: true, metSince: metSince ?? {} };
      return bandDescent({
        tiers, current, value: lastValue, series: reading.series,
        countsReadings: !!tierPolls, metSince, prevMetSince, nowMs: now.getTime(),
      });
    };
    const firedSev = sustainedSev;
    /** Persist the current-state counters, but only when this reading moved
     *  them — a series-backed rule stores nothing, having nothing to remember. */
    const runPatch = (): Prisma.NotificationRuleStateUpdateInput =>
      runs && runs.stateful && runs.advanced
        ? { metRun: runs.metRun, clearRun: runs.clearRun, lastReadingAt: reading.readingAt ?? now }
        : {};
    // The grouping buffer rides fireOpts so the six fire() sites below stay
    // untouched — every one of them already threads it.
    const fireOpts = firedSev || groupBuf
      ? {
        ...(firedSev ? { severity: firedSev, actions: tierForSeverity(rule, firedSev).actions } : {}),
        ...(groupBuf ? { group: groupBuf } : {}),
      }
      : undefined;

    // A FROZEN endpoint's reading (rule 22(k) — only in-window endpoints with
    // fresh evidence get here at all) may end a live alert and nothing else:
    // no fire, no pending row, no band move. A still-bad reading just breaks
    // any recovery run in progress.
    if (reading.assetId && suppressedIds.has(reading.assetId)) {
      if (!st || st.state !== "firing") continue;
      if (meets) {
        const data: Prisma.NotificationRuleStateUpdateInput = { ...(resetTree || !st.recoveredSince ? {} : { recoveredSince: null }), ...runPatch() };
        if (Object.keys(data).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data });
        continue;
      }
      // Not met → the ordinary firing-row recovery branch below.
    }

    if (meets) {
      if (!st || st.state === "clear") {
        if (hasBands) {
          // A tier whose sustain is 0 fires on the first reading; otherwise the
          // per-tier timer starts here and the row sits pending.
          if (sustainedSev) await fire(rule, reading, lastValue, now, undefined, fireOpts, metSince);
          else await upsertState(rule.id, reading, "pending", { conditionMetSince: now, lastValue, bandMetSince: metSince });
        } else if (holdPolls > 0) {
          // Counted in READINGS: this one is the first of the run, so it fires
          // only when the hold is a single poll. The run itself is stored only
          // for a current-state source; a series-backed one recomputes it.
          if (runs && runs.metRun >= holdPolls) await fire(rule, reading, lastValue, now, undefined, fireOpts);
          else await upsertState(rule.id, reading, "pending", {
            conditionMetSince: now, lastValue,
            ...(runs?.stateful ? { metRun: runs.metRun, clearRun: runs.clearRun, lastReadingAt: reading.readingAt ?? now } : {}),
          });
        } else if ((trigger as any).forDurationSec > 0) {
          // start the sustained-duration timer
          await upsertState(rule.id, reading, "pending", { conditionMetSince: now, lastValue });
        } else {
          await fire(rule, reading, lastValue, now, undefined, fireOpts);
        }
      } else if (st.state === "pending") {
        if (hasBands) {
          if (sustainedSev) await fire(rule, reading, lastValue, now, undefined, fireOpts, metSince);
          else if (metSinceChanged) {
            // A tier entered or dropped out while pending — persist the runs.
            await prisma.notificationRuleState.update({ where: { id: st.id }, data: { bandMetSince: metSinceJson(metSince), lastValue } });
          }
        } else if (holdPolls > 0) {
          if (runs && runs.metRun >= holdPolls) await fire(rule, reading, lastValue, now, undefined, fireOpts);
          else {
            const patch = runPatch();
            if (Object.keys(patch).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data: { ...patch, lastValue } });
          }
        } else {
          const since = st.conditionMetSince ?? now;
          if (now.getTime() - since.getTime() >= (trigger as any).forDurationSec * 1000) {
            await fire(rule, reading, lastValue, now, undefined, fireOpts);
          }
          // else keep pending
        }
      } else if (st.state === "firing") {
        // A move DOWN the ladder waits out the band's hold (polaris rule 19(a)); the
        // map it returns carries a wall-clock descent timer while one runs.
        const descent = hasBands && sustainedSev && sustainedSev !== (st.firingSeverity ?? rule.severity)
          ? descentTo(sustainedSev)
          : null;
        const bandMap = descent ? descent.metSince : metSince;
        const bandMapChanged = !!tiers && tierMetSinceChanged(prevMetSince, bandMap);
        if (hasBands && sustainedSev && descent?.due) {
          // Crossed into a band that has now held for its own duration —
          // escalate/de-escalate the live alert.
          await applyBandTransition(rule, reading, st, sustainedSev, now, bandMap);
        } else if (st.recoveredSince || bandMapChanged) {
          // Re-met mid-recovery: cancel the clear-sustain timer (transition-only
          // write — a steadily-firing condition costs nothing per tick). Also
          // where a climbing-but-not-yet-sustained tier's run is persisted, and
          // a pending descent's timer (polaris rule 19(a)).
          // Under a custom reset condition `recoveredSince` is the RESET tree's
          // sustain timer, not this trigger's, so the trigger re-meeting must
          // not cancel it (parity with the composite path's same contract).
          const data: Prisma.NotificationRuleStateUpdateInput = resetTree ? {} : { recoveredSince: null };
          if (hasBands) data.bandMetSince = metSinceJson(bandMap);
          Object.assign(data, runPatch()); // the recovery run just broke
          if (Object.keys(data).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data });
        } // same band / firing without a pending recovery → already active; suppress
      }
    } else {
      // condition not met for this reading
      if (st && st.state === "pending") {
        // Zeroed with the timer: a run is CONSECUTIVE, so a reading under the
        // line ends it however long it was.
        await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, bandMetSince: Prisma.DbNull, metRun: 0, clearRun: 0, lastReadingAt: reading.readingAt ?? now } });
      } else if (st && st.state === "firing") {
        if (resetTree) {
          // The reset tree owns recovery — the trigger falling away is not
          // itself evidence the alert should clear. Handled after this loop.
        } else if (rule.reset.mode !== "auto") {
          // manual re-arms the state; timed waits for its sweep — same as ever.
          await recover(rule, st, reading, now);
        } else if (!recoveredMeets(trigger, rule.reset, reading.value)) {
          // Hysteresis dead band (below fire, above clear): stay firing — but
          // a BANDED alert eases to the base severity here. The value is out
          // of every band (only anti-flap keeps the alert active), and a CPU
          // that crashes from the critical band straight into the dead band
          // in one tick never passes through the lower bands — parked at the
          // old band it would read critical indefinitely.
          // Easing waits out the band's hold like any other descent (polaris rule 19(a)).
          const descent = hasBands && (st.firingSeverity ?? rule.severity) !== rule.severity ? descentTo(rule.severity) : null;
          const bandMap = descent ? descent.metSince : metSince;
          if (descent?.due) {
            await applyBandTransition(rule, reading, st, rule.severity, now, bandMap);
          } else if (st.recoveredSince || (!!tiers && tierMetSinceChanged(prevMetSince, bandMap)) || Object.keys(runPatch()).length) {
            await prisma.notificationRuleState.update({
              where: { id: st.id },
              // A dead-band reading is neither met nor recovered, so it ends the
              // recovery run (advanceRun zeroes it) without starting a new one.
              data: { recoveredSince: null, ...(hasBands ? { bandMetSince: metSinceJson(bandMap) } : {}), ...runPatch() },
            });
          }
        } else if (sustainPolls > 0) {
          // "Must stay cleared for N polls": N consecutive RECOVERED readings,
          // counted the same way the fire side counts qualifying ones.
          if (runs && runs.clearRun >= sustainPolls) {
            if (hasBands) await fireResolved(rule, reading, st, now);
            await recover(rule, st, reading, now);
          } else {
            const patch = runPatch();
            if (Object.keys(patch).length) await prisma.notificationRuleState.update({ where: { id: st.id }, data: patch });
          }
        } else {
          const sustainSec = engineSustainSec(rule);
          if (sustainSec <= 0) {
            if (hasBands) await fireResolved(rule, reading, st, now);
            await recover(rule, st, reading, now);
          } else if (!st.recoveredSince) {
            // Recovery observed — start the clear-sustain timer.
            await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: now } });
          } else if (now.getTime() - st.recoveredSince.getTime() >= sustainSec * 1000) {
            if (hasBands) await fireResolved(rule, reading, st, now);
            await recover(rule, st, reading, now);
          }
          // else: recovered but not sustained long enough yet — keep firing.
        }
      }
    }
  }

  // GROUPED ALERTS (rule 22(e) (polaris 75)). Every contribution that crossed into
  // firing this tick is in the buffer; turn each asset's into ONE alert.
  //
  // Placed HERE, straight after the readings loop, for one hard reason: the
  // custom-reset pass further down re-reads firing rows from the database
  // rather than from the pre-loop snapshot, so these state rows have to exist
  // by then. The sweeps between the two (suppressed-pending, carve-out,
  // device-down, vanished-state) all read `states`, which is the snapshot —
  // they cannot see these rows and have no business with them: a contribution
  // that only just fired has not gone out of scope or been superseded.
  // Rule 22(e) (polaris 193): the devices this rule READ (not only the failing ones)
  // are the denominator of a group's percent threshold. Live readings only —
  // a device in maintenance is neither failing nor reporting.
  if (groupBuf) await recordFoldReporting(rule, readings, tickIndex);
  if (groupBuf?.size) await flushGroupFires(rule, groupBuf, liveByAsset, now, pendingSends, tickIndex);

  // In-window endpoints produced no fire-side readings this tick. Reset their
  // `pending` rows — the debounce restarts from scratch after the window. Their
  // `firing` rows are left alone here: frozen through the window (rule 22(k)),
  // or — a down alert — retired by clearSuppressedAlerts ahead of this tick.
  // One statement, not one per row: a window opening on a large group resets
  // them all at once.
  const suppressedPendingIds = states
    .filter((st) => st.state === "pending" && st.assetId && suppressedIds.has(st.assetId))
    .map((st) => st.id);
  if (suppressedPendingIds.length) {
    await prisma.notificationRuleState.updateMany({
      where: { id: { in: suppressedPendingIds } },
      data: { state: "clear", conditionMetSince: null },
    });
  }

  // Carved-out assets: a more-specific same-signature automation has taken them
  // over. Unlike maintenance suppression (which freezes firing rows), the
  // takeover is a real handoff — clear any active alert (superseded) and reset
  // pending debounce so the general rule no longer alerts for these assets.
  for (const st of states) {
    if (!st.assetId) continue;
    if (!shadowedIds.has(st.assetId)) continue;
    if (st.state === "firing") {
      await clearActiveNotification(st, "system:superseded", rule);
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null },
      });
      await logEvent({
        action: "notification.superseded",
        resourceType: "notification",
        resourceId: st.notificationId ?? undefined,
        resourceName: rule.name,
        actor: "system:notification-engine",
        message: `Cleared: ${rule.name} superseded by a more-specific automation`,
        details: { ruleId: rule.id, assetId: st.assetId },
      }).catch(() => {});
    } else if (st.state === "pending") {
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { state: "clear", conditionMetSince: null },
      });
    }
  }

  // Vanished states: assets that left the scope or dimensions that stopped
  // being reported — the readings loop never sees them, so clear them here
  // (suppressed assets stay frozen, in-scope assets with no readings at all
  // stay frozen; see clearVanishedStates).
  if (scopeIds) {
    const assetsWithReadings = new Set(readings.map((r) => r.assetId).filter(Boolean));
    await clearVanishedStates(rule, states, seen, scopeIds, new Set([...suppressedIds, ...shadowedIds]), assetsWithReadings);
  }

  // ── Custom reset conditions ──────────────────────────────────────────────
  // Recovery for a condition-reset rule is decided HERE rather than in the
  // readings loop, because the reset tree is the sole authority and its leaves
  // need not be the trigger's metric at all: a firing alert whose trigger
  // stopped reporting entirely must still be able to clear.
  //
  // Firing rows are re-read from the DB rather than taken from `states`, which
  // is a pre-loop snapshot the sweeps above have since invalidated — a row this
  // tick cleared as superseded / out-of-scope must not then be "recovered", and
  // a row that only just fired must not be recovered in the same tick it fired.
  if (resetTree) {
    const firing = (await prisma.notificationRuleState.findMany({ where: { ruleId: rule.id, state: "firing" } }))
      // An in-window endpoint is frozen — unless the agent has reported during
      // the window, the same evidence test the readings loop applies (22(k)).
      .filter((st) => !(st.assetId && suppressedIds.has(st.assetId) && !frozenFreshIds.has(st.assetId)));
    // Resolve the tree against the FIRING endpoints only — usually a handful
    // out of the whole scope.
    const firingAssetIds = new Set(firing.map((st) => st.assetId ?? ""));
    const resetAssets = [...activeAssets, ...suppressedAssets.filter((a) => frozenFreshIds.has(a.id))].filter((a) => firingAssetIds.has(a.id));
    if (firing.length > 0 && resetAssets.length > 0) {
      const resetLeaves = collectLeafRefs(resetTree);
      const truthAt = await resolveResetTruths(resetLeaves, resetAssets);
      const readingByKey = new Map([...readings, ...frozenReadings].map((r) => [`${r.assetId || ""}|${r.dimKey}`, r]));
      for (const st of firing) {
        const assetId = st.assetId ?? "";
        const recovered = evalTriggerTree(resetTree, (leafId) => truthAt(leafId, assetId, st.dimensionKey));
        // The trigger's own reading when there is one (it carries hostname/tags
        // for the reset actions' template), else a reading rebuilt from the row.
        const reading = readingByKey.get(`${assetId}|${st.dimensionKey}`) ?? readingFromState(st);
        await applySustainedRecovery(rule, st, recovered, now, reading, { fireResolvedFirst: hasBands });
      }
    }
  }

  // Timed auto-clear: firing states past their timer, even without an explicit
  // recovery reading (e.g. the asset stopped reporting).
  if (rule.reset.mode === "timed" && rule.reset.afterSec) {
    const afterSec = rule.reset.afterSec;
    if (ruleGroupsByAsset(rule)) {
      // GROUPED ALERTS (rule 22(e) (polaris 75)): a timed reset times the ALERT, not
      // each contribution.
      //
      // `firedAt` is per state row and contributions join on different ticks,
      // so timing them individually would expire the first-joined port while
      // seven were still faulted — the alert would shrink port by port instead
      // of ending, and each departure would mail its own reset. The alert's own
      // `triggeredAt` is the only clock that means "this alert has been up for
      // an hour", which is what the operator asked for.
      const byAlert = new Map<string, typeof states>();
      for (const st of states) {
        if (st.state !== "firing" || !st.notificationId) continue;
        const rows = byAlert.get(st.notificationId) ?? [];
        rows.push(st);
        byAlert.set(st.notificationId, rows);
      }
      if (byAlert.size) {
        const alerts = await prisma.notification.findMany({
          where: { id: { in: [...byAlert.keys()] }, cleared: false },
          select: { id: true, triggeredAt: true },
        });
        for (const a of alerts) {
          if (now.getTime() - a.triggeredAt.getTime() < afterSec * 1000) continue;
          const rows = byAlert.get(a.id) ?? [];
          if (!rows.length) continue;
          // One reset for the alert, from its lead contribution — not one per
          // component.
          await fireReset(rule, readingFromState(rows[0]!), rows[0]!, "alert timed out", now);
          await clearAlertRow(rows[0]!, "system:timed");
          await prisma.notificationRuleState.updateMany({
            where: { id: { in: rows.map((r) => r.id) } },
            data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS },
          });
        }
      }
    } else {
      for (const st of states) {
        if (st.state === "firing" && st.firedAt && now.getTime() - st.firedAt.getTime() >= afterSec * 1000) {
          // A timed clear may have no reading at all (the asset stopped
          // reporting), so the reset context is built from the state row.
          await fireReset(rule, readingFromState(st), st, "alert timed out", now);
          await clearActiveNotification(st, "system:timed", rule);
          await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS } });
        }
      }
    }
  }
}

interface LeafTruth {
  met: boolean;
  /** Newest reading time across this leaf's dimensions — the composite's own
   *  poll anchor (a tree has no series of its own to count, so its hold counts
   *  observations and this is what says a NEW one happened). */
  readingAt?: Date | null;
  /** The first meeting dimension — names the sensor/mount/interface in the alert. */
  witness: { dimLabel: string; value: number | string | boolean | null } | null;
  /** A representative reading regardless of met (preview shows current values). */
  sample: { dimLabel: string; value: number | string | boolean | null } | null;
  hasReading: boolean;
}

async function resolveOneLeafReadings(leaf: CompositeLeaf, assets: ScopeAssetRow[]): Promise<Reading[]> {
  if (leaf.type === "asset_metric") return resolveAssetMetricReadings({ ...leaf, forDurationSec: 0 }, assets);
  if (leaf.type === "asset_state") return resolveAssetStateReadings({ ...leaf, forDurationSec: 0 }, assets);
  return []; // host_metric: Charon has no host series (HOST_METRICS is empty)
}

/** Resolve every leaf's readings (identical leaves share one query) and fold
 *  them to per-asset truths. Host leaves land on the pseudo-asset id "". */
export async function resolveLeafTruths(leaves: LeafRef[], assets: ScopeAssetRow[]): Promise<Map<string, Map<string, LeafTruth>>> {
  const byResolverKey = new Map<string, Promise<Reading[]>>();
  const out = new Map<string, Map<string, LeafTruth>>();
  for (const { leafId, leaf } of leaves) {
    const key = JSON.stringify(leaf);
    let p = byResolverKey.get(key);
    if (!p) {
      p = resolveOneLeafReadings(leaf, assets);
      byResolverKey.set(key, p);
    }
    out.set(leafId, leafTruthByAsset(leaf, await p));
  }
  return out;
}

/** ANY-dimension fold: a leaf is met for an asset when any of its readings meets. */
function leafTruthByAsset(leaf: CompositeLeaf, readings: Reading[]): Map<string, LeafTruth> {
  const out = new Map<string, LeafTruth>();
  const leafTrigger = leaf as unknown as Trigger; // readingMeets reads type/operator/threshold|value only
  for (const r of readings) {
    const id = r.assetId || "";
    let t = out.get(id);
    if (!t) {
      t = { met: false, witness: null, sample: null, hasReading: true };
      out.set(id, t);
    }
    if (!t.sample) t.sample = { dimLabel: r.dimLabel, value: r.value };
    if (r.readingAt && (!t.readingAt || r.readingAt.getTime() > t.readingAt.getTime())) t.readingAt = r.readingAt;
    if (!t.met && readingMeets(leafTrigger, r.value)) {
      t.met = true;
      t.witness = { dimLabel: r.dimLabel, value: r.value };
    }
  }
  return out;
}

/** Per-(asset, dimension) truths — one entry per reading, no ANY fold. The
 *  dimension-aware half of a reset tree's lookup (see resolveResetTruths). */
function leafTruthByAssetDim(leaf: CompositeLeaf, readings: Reading[]): Map<string, LeafTruth> {
  const out = new Map<string, LeafTruth>();
  const leafTrigger = leaf as unknown as Trigger;
  for (const r of readings) {
    const key = `${r.assetId || ""}|${r.dimKey}`;
    if (out.has(key)) continue; // a resolver yields at most one reading per (asset, dimension)
    const met = readingMeets(leafTrigger, r.value);
    out.set(key, {
      met,
      witness: met ? { dimLabel: r.dimLabel, value: r.value } : null,
      sample: { dimLabel: r.dimLabel, value: r.value },
      hasReading: true,
    });
  }
  return out;
}

/**
 * A reset tree's truths, resolved DIMENSION-FIRST with a per-asset fallback.
 *
 * A composite trigger alerts once per device, so its leaves only ever need the
 * per-asset ANY fold. A reset tree can sit on a PER-DIMENSION single trigger,
 * where the firing alert belongs to one interface / sensor / mount — and the
 * seeded reset (the trigger inverted) is a leaf on that same dimension space.
 * Reading it per-asset would clear every pinned port on a switch the moment one
 * of them recovered, so the lookup tries the firing row's own dimension first.
 *
 * The fallback is what makes a MIXED tree work: a leaf on another dimension
 * space (CPU, whose dimKey is "") reports nothing at `assetId|port2`, so it
 * falls through to the ANY fold and contributes its device-wide truth. So
 * "clear port2 when port2's error rate drops AND the box's CPU is under 70"
 * evaluates each half where that half actually lives.
 *
 * And the fallback is EXACTLY as wrong for a leaf in the firing row's OWN
 * dimension space (polaris business rule 32(b)). A leaf that is about interfaces and has
 * no reading for port2 has not said port2 recovered — it has said nothing
 * about port2 — and folding in "some other port on this switch is fine"
 * answered a question nobody asked. That is not hypothetical: a
 * `poeStatus == fault` automation covers UNPINNED ports (polaris rule 57's carve-out)
 * while its seeded reset leaf, `poeStatus != fault`, does not qualify for the
 * carve-out, so the faulted port produced no reset reading at all — and every
 * healthy port on the switch stood in for it and cleared the alert. Hence
 * `sameSpace`: in the firing row's own vocabulary the answer is the component's
 * own reading or nothing, and nothing leaves the alert standing (a reset tree
 * never fires on absent evidence).
 *
 * `coverUnpinnedPoe` is the other half of that fix: a reset leaf inherits the
 * TRIGGER's port coverage, so the tree that has to end a carve-out alert can
 * see the same ports the trigger that raised it could. Without it the leaf is
 * silent about the one port that matters and the alert never clears at all.
 *
 * One query pass, folded twice — identical leaves still share their resolver.
 */
async function resolveResetTruths(
  leaves: LeafRef[],
  assets: ScopeAssetRow[],
): Promise<(leafId: string, assetId: string, dimKey: string) => LeafTruth | undefined> {
  const byResolverKey = new Map<string, Promise<Reading[]>>();
  const byAsset = new Map<string, Map<string, LeafTruth>>();
  const byAssetDim = new Map<string, Map<string, LeafTruth>>();
  for (const { leafId, leaf } of leaves) {
    const key = JSON.stringify(leaf);
    let p = byResolverKey.get(key);
    if (!p) {
      p = resolveOneLeafReadings(leaf, assets);
      byResolverKey.set(key, p);
    }
    const readings = await p;
    byAsset.set(leafId, leafTruthByAsset(leaf, readings));
    byAssetDim.set(leafId, leafTruthByAssetDim(leaf, readings));
  }
  // Every Charon reading is per endpoint (dimKey ""), so the dimension lookup
  // and the per-endpoint fold agree; the two-step lookup is kept for parity.
  return (leafId, assetId, dimKey) =>
    byAssetDim.get(leafId)?.get(`${assetId}|${dimKey}`) ?? byAsset.get(leafId)?.get(assetId);
}

/** Where a tree walk gets each leaf's truth. Keyed by tree-path leafId so the
 *  same walker serves the per-asset fold (composite triggers) and the
 *  dimension-aware fold (a reset tree over a per-dimension single trigger). */
type LeafTruthLookup = (leafId: string) => LeafTruth | undefined;

function evalTriggerTree(
  node: { op: "and" | "or"; children: (TriggerConditionGroup | CompositeLeaf)[] },
  lookup: LeafTruthLookup,
  prefix = "",
): boolean {
  const results = node.children.map((c, i) => {
    const id = prefix ? `${prefix}.${i}` : String(i);
    if (isTriggerLeaf(c)) return lookup(id)?.met === true; // no reading ⇒ false (never fire on absent evidence)
    return evalTriggerTree(c as TriggerConditionGroup, lookup, id);
  });
  return node.op === "and" ? results.every(Boolean) : results.some(Boolean);
}

function evalTriggerTreeForAsset(
  node: { op: "and" | "or"; children: (TriggerConditionGroup | CompositeLeaf)[] },
  assetId: string,
  truths: Map<string, Map<string, LeafTruth>>,
  prefix = "",
): boolean {
  return evalTriggerTree(node, (leafId) => truths.get(leafId)?.get(assetId), prefix);
}

export interface CompositeOutcome {
  meets: boolean;
  /** Newest reading time across every leaf — see LeafTruth.readingAt. */
  readingAt?: Date | null;
  /** False when NO leaf produced a reading for this asset — the asset is
   *  skipped entirely (state frozen), matching the per-reading path's
   *  no-reading behavior. */
  hasAnyReading: boolean;
  metLeaves: Array<{ leafId: string; leaf: CompositeLeaf; witness: LeafTruth["witness"] }>;
  totalLeaves: number;
}

export function compositeOutcomeForAsset(
  tree: { op: "and" | "or"; children: (TriggerConditionGroup | CompositeLeaf)[] },
  assetId: string,
  leaves: LeafRef[],
  truths: Map<string, Map<string, LeafTruth>>,
): CompositeOutcome {
  const metLeaves: CompositeOutcome["metLeaves"] = [];
  let hasAnyReading = false;
  let readingAt: Date | null = null;
  for (const { leafId, leaf } of leaves) {
    const t = truths.get(leafId)?.get(assetId);
    if (t?.hasReading) hasAnyReading = true;
    // The NEWEST leaf reading is the tree's own: a poll on any leaf is a new
    // observation of the tree, and the alternative (the oldest) would stall the
    // count on the slowest-cadence leaf.
    if (t?.readingAt && (!readingAt || t.readingAt.getTime() > readingAt.getTime())) readingAt = t.readingAt;
    if (t?.met) metLeaves.push({ leafId, leaf, witness: t.witness });
  }
  return { meets: evalTriggerTreeForAsset(tree, assetId, truths), hasAnyReading, readingAt, metLeaves, totalLeaves: leaves.length };
}

/** Human label for a leaf condition ("CPU utilization >= 90"). */
export function leafConditionLabel(leaf: CompositeLeaf): string {
  if (leaf.type === "asset_state") {
    return `${FIELD_META[leaf.field]?.label ?? leaf.field} ${leaf.operator} ${leaf.value}`;
  }
  return `${METRIC_META[leaf.metric]?.label ?? leaf.metric} ${leaf.operator} ${leaf.threshold}`;
}

export function compositeFireInfo(outcome: CompositeOutcome): CompositeFireInfo {
  const parts = outcome.metLeaves.map(({ leaf, witness }) => {
    const base = leafConditionLabel(leaf);
    if (!witness) return base;
    const v = typeof witness.value === "number" ? round2(witness.value) : String(witness.value ?? "");
    return witness.dimLabel ? `${base} (${witness.dimLabel} = ${v})` : `${base} (${v})`;
  });
  return {
    summary: parts.join(" and ") || "conditions met",
    conditions: `${outcome.metLeaves.length} of ${outcome.totalLeaves} conditions met`,
  };
}

/** The auto/condition clear-sustain ladder — shared by both recovery signals
 *  (auto: !triggerTree; condition: the reset tree). Mirrors the legacy
 *  per-reading sustain block exactly. */
async function applySustainedRecovery(
  rule: DbRule,
  st: { id: string; notificationId: string | null; recoveredSince: Date | null; firingSeverity?: string | null; clearRun?: number; metRun?: number; lastReadingAt?: Date | null },
  recovered: boolean,
  now: Date,
  /** Carried purely so the reset actions have a device to talk about. */
  reading?: Reading,
  /** `fireResolvedFirst`: run the severity-band resolved actions before the
   *  clear, exactly as the auto path does. Only meaningful on a banded rule
   *  (bands need a numeric single trigger, so composites never set it). */
  opts?: { fireResolvedFirst?: boolean },
): Promise<void> {
  if (!recovered && engineSustainPolls(rule) <= 0) {
    if (st.recoveredSince) {
      await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: null } });
    }
    return;
  }
  const clear = async (): Promise<void> => {
    if (opts?.fireResolvedFirst && reading) {
      await fireResolved(rule, reading, { ...st, firingSeverity: st.firingSeverity ?? null }, now);
    }
    await recover(rule, st, reading, now);
  };
  // Counted in READINGS when the reset states a count: the recovery has to hold
  // across N consecutive observations, and an observation is one in which the
  // source actually produced a new reading (advanceRun). A non-recovered
  // reading lands here too — it is what ENDS the run.
  const sustainPolls = engineSustainPolls(rule);
  if (sustainPolls > 0) {
    const stepped = advanceRun(st.clearRun ?? 0, recovered, reading?.readingAt ?? null, st.lastReadingAt ?? null);
    if (recovered && stepped.run >= sustainPolls) {
      await clear();
      return;
    }
    if (stepped.advanced || st.recoveredSince) {
      await prisma.notificationRuleState.update({
        where: { id: st.id },
        data: { recoveredSince: null, clearRun: stepped.run, lastReadingAt: reading?.readingAt ?? now },
      });
    }
    return;
  }
  const sustainSec = engineSustainSec(rule);
  if (sustainSec <= 0) {
    await clear();
  } else if (!st.recoveredSince) {
    await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: now } });
  } else if (now.getTime() - st.recoveredSince.getTime() >= sustainSec * 1000) {
    await clear();
  }
  // else: recovered but not sustained long enough yet — keep firing.
}

export async function evaluateCompositeRule(
  rule: DbRule,
  /** The TICK's pending sends and live-alert index (rule 22(e) (polaris 75)) — a
   *  composite may be a member of an AlertGroup. */
  pendingSends: PendingSends = new Map(),
  tickIndex: TickAlertIndex | null = null,
): Promise<void> {
  const trigger = rule.trigger as CompositeTrigger;
  const scopeAssets: ScopeAssetRow[] = await loadScopeAssets(scopeForTrigger(rule.scope, trigger), { monitoredOnly: true });
  // Rule 22(k): in-window endpoints are frozen, not evaluated.
  const suppressedIds = new Set<string>();
  const activeAssets: ScopeAssetRow[] = [];
  for (const a of scopeAssets) {
    if (isSuppressedForNotifications(a)) suppressedIds.add(a.id);
    else activeAssets.push(a);
  }

  const leaves = collectLeafRefs(trigger);
  const truths = await resolveLeafTruths(leaves, activeAssets);

  const states = await prisma.notificationRuleState.findMany({ where: { ruleId: rule.id } });
  const now = new Date();

  // Orphan sweep: composite state lives at dimensionKey "" only. Rows at any
  // other key are stale BY CONSTRUCTION (a single→composite trigger edit that
  // bypassed the service cleanup — raw API, restored backup): clear their
  // notifications and delete the rows so they can't linger firing forever.
  for (const st of states) {
    if (st.dimensionKey !== "") {
      await clearActiveNotification(st, "system:rule-edited");
      await prisma.notificationRuleState.delete({ where: { id: st.id } });
    }
  }
  const stateMap = new Map(states.filter((s) => s.dimensionKey === "").map((s) => [s.assetId ?? "", s]));

  // FROZEN, NOT DEAF (polaris rule 16 → 22(k) — frozenReadingIsFresh): an
  // in-window endpoint holding a firing row is evaluated for RECOVERY only, and
  // only when the agent has reported during the window.
  let frozenAssets: ScopeAssetRow[] = [];
  let frozenTruths: Awaited<ReturnType<typeof resolveLeafTruths>> | null = null;
  const frozenCandidates = scopeAssets.filter((a) => suppressedIds.has(a.id) && stateMap.get(a.id)?.state === "firing");
  if (frozenCandidates.length > 0) {
    const isFresh = frozenFreshnessFor(frozenCandidates);
    frozenAssets = frozenCandidates.filter((a) => isFresh(a.id));
    if (frozenAssets.length > 0) frozenTruths = await resolveLeafTruths(leaves, frozenAssets);
  }

  // Condition-mode reset: resolve the reset tree ONLY against assets that are
  // actually firing — usually zero extra queries.
  const resetTree = rule.reset.mode === "condition" ? (rule.reset.condition ?? null) : null;
  let resetOutcomeFor: (assetId: string) => CompositeOutcome | null = () => null;
  if (resetTree) {
    const firingAssets = [...activeAssets, ...frozenAssets].filter((a) => stateMap.get(a.id)?.state === "firing");
    if (firingAssets.length > 0) {
      const resetLeaves = collectLeafRefs(resetTree);
      const resetTruths = await resolveLeafTruths(resetLeaves, firingAssets);
      resetOutcomeFor = (assetId) => compositeOutcomeForAsset(resetTree, assetId, resetLeaves, resetTruths);
    }
  }

  // GROUPED ALERTS (rule 22(e) (polaris 75)). A composite is the natural whole-device
  // contribution to an AlertGroup — it already fires once per asset at
  // dimensionKey "", which is exactly one contribution. It can never group on
  // its OWN (the per-rule checkbox refuses it as redundant), so the buffer is
  // armed only for a group member.
  const groupBuf: GroupBuffer | null = rule.alertGroupId && ruleGroupsByAsset(rule) ? new Map() : null;
  const liveByAsset = await liveAlertsByAsset(rule, states, tickIndex);

  // Assets actually evaluated this tick (≥1 leaf reading) — the composite
  // analogue of the per-reading path's `seen` set, for the vanished sweep.
  const evaluatedIds = new Set<string>();

  for (const a of frozenAssets.length ? [...activeAssets, ...frozenAssets] : activeAssets) {
    const frozen = suppressedIds.has(a.id);
    const outcome = compositeOutcomeForAsset(trigger, a.id, leaves, frozen ? frozenTruths! : truths);
    if (!outcome.hasAnyReading) continue; // no evidence either way — state frozen (parity with the per-reading path)
    evaluatedIds.add(a.id);
    const st = stateMap.get(a.id);
    // Frozen endpoints were narrowed to firing rows, so they take the firing
    // branch below and `continue` — the fire half is unreachable for them.
    if (frozen && st?.state !== "firing") continue;
    // `readingAt` is the tree's own poll anchor (the newest leaf reading), which
    // is what a poll-counted hold or clear-sustain counts observations against.
    const reading: Reading = { assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: "", dimLabel: "", value: null, readingAt: outcome.readingAt ?? null };
    const holdPolls = triggerHoldPolls(trigger);
    // A tree has no series of its own — its leaves' readings are of different
    // things — so the run lives on the state row.
    const stepped = holdPolls > 0
      ? advanceRun(st?.metRun ?? 0, outcome.meets, outcome.readingAt ?? null, st?.lastReadingAt ?? null)
      : null;

    if (st?.state === "firing") {
      if (rule.reset.mode === "condition") {
        // While firing, the reset tree is the SOLE recovery authority — the
        // trigger re-meeting does not independently cancel the sustain timer.
        // No reset reading ⇒ not recovered (never clear on absent evidence).
        const recovered = resetOutcomeFor(a.id)?.meets === true;
        await applySustainedRecovery(rule, st, recovered, now, reading);
      } else if (outcome.meets) {
        if (st.recoveredSince) {
          // Re-met mid-recovery under auto: cancel the clear-sustain timer.
          await prisma.notificationRuleState.update({ where: { id: st.id }, data: { recoveredSince: null } });
        }
      } else if (rule.reset.mode !== "auto") {
        await recover(rule, st, reading, now); // manual re-arms the state; timed waits for its sweep
      } else {
        // auto for composites = the tree is no longer true (no hysteresis
        // dead band — clearThreshold is rejected at save for composites).
        await applySustainedRecovery(rule, st, true, now, reading);
      }
      continue;
    }

    if (outcome.meets) {
      if (!st || st.state === "clear") {
        if (holdPolls > 0) {
          if (stepped && stepped.run >= holdPolls) await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
          else await upsertState(rule.id, reading, "pending", {
            conditionMetSince: now, lastValue: null,
            metRun: stepped?.run ?? 1, clearRun: 0, lastReadingAt: outcome.readingAt ?? now,
          });
        } else if (trigger.forDurationSec > 0) {
          await upsertState(rule.id, reading, "pending", { conditionMetSince: now, lastValue: null });
        } else {
          await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
        }
      } else if (st.state === "pending") {
        if (holdPolls > 0) {
          if (stepped && stepped.run >= holdPolls) await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
          else if (stepped?.advanced) {
            await prisma.notificationRuleState.update({
              where: { id: st.id },
              data: { metRun: stepped.run, clearRun: 0, lastReadingAt: outcome.readingAt ?? now },
            });
          }
        } else {
          const since = st.conditionMetSince ?? now;
          if (now.getTime() - since.getTime() >= trigger.forDurationSec * 1000) {
            await fire(rule, reading, null, now, compositeFireInfo(outcome), groupBuf ? { group: groupBuf } : undefined);
          }
          // else keep pending
        }
      }
    } else if (st?.state === "pending") {
      // Partial-missing under AND lands here too (missing leaf ⇒ false) — the
      // debounce restarts; accepted semantics (readings smooth over 15 min).
      // The counted run ends with it, for the same reason.
      await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, ...CLEARED_RUNS } });
    }
  }

  // In-window endpoints (rule 22(k)): reset pending rows (the debounce restarts
  // after the window). Firing rows stay frozen — same contract as the
  // per-reading path.
  const compositeSuppressedIds = states
    .filter((st) => st.dimensionKey === "" && st.state === "pending" && st.assetId && suppressedIds.has(st.assetId))
    .map((st) => st.id);
  if (compositeSuppressedIds.length) {
    await prisma.notificationRuleState.updateMany({
      where: { id: { in: compositeSuppressedIds } },
      data: { state: "clear", conditionMetSince: null },
    });
  }

  // GROUPED ALERTS (rule 22(e) (polaris 75)): land this composite's contributions
  // before the sweeps below, for the same reason the threshold path does —
  // a state row must never be left `firing` with no notification behind it.
  // Rule 22(e) (polaris 193): every live asset the tree had evidence for is reporting.
  if (groupBuf) {
    await recordFoldReporting(rule, activeAssets.filter((a) => evaluatedIds.has(a.id)).map((a) => ({ assetId: a.id, dimKey: "" })), tickIndex);
  }
  if (groupBuf?.size) await flushGroupFires(rule, groupBuf, liveByAsset, now, pendingSends, tickIndex);

  // Vanished states: assets that left the rule's scope (composite state lives
  // at dimensionKey "", so only the scope reason applies here — an evaluated
  // asset is always `seen`). Same freeze contracts as the legacy path.
  await clearVanishedStates(
    rule,
    states.filter((s) => s.dimensionKey === ""),
    new Set(Array.from(evaluatedIds, (id) => `${id}|`)),
    new Set(scopeAssets.map((a) => a.id)),
    suppressedIds,
    evaluatedIds,
  );

  // Timed auto-clear sweep (identical to the legacy path; orphan rows already
  // deleted above are excluded by the dimensionKey guard).
  if (rule.reset.mode === "timed" && rule.reset.afterSec) {
    const afterSec = rule.reset.afterSec;
    for (const st of states) {
      if (st.dimensionKey === "" && st.state === "firing" && st.firedAt && now.getTime() - st.firedAt.getTime() >= afterSec * 1000) {
        // A timed clear may have no reading at all (the asset stopped
        // reporting), so the reset context is built from the state row.
        await fireReset(rule, readingFromState(st), st, "alert timed out", now);
        await clearActiveNotification(st, "system:timed");
        await prisma.notificationRuleState.update({ where: { id: st.id }, data: { state: "clear", conditionMetSince: null, recoveredSince: null, notificationId: null, bandMetSince: Prisma.DbNull, ...CLEARED_RUNS } });
      }
    }
  }
}

async function upsertState(
  ruleId: string,
  reading: Reading,
  state: string,
  extra: {
    conditionMetSince?: Date | null;
    firedAt?: Date | null;
    lastValue?: number | null;
    notificationId?: string | null;
    /** Per-tier met-since runs (banded rules only); undefined leaves it alone. */
    bandMetSince?: Record<string, number> | null;
    /** Poll-counted run state — current-state sources only (a series-backed
     *  trigger recomputes its runs and stores none). */
    metRun?: number;
    clearRun?: number;
    lastReadingAt?: Date | null;
  },
) {
  const { bandMetSince, ...rest } = extra;
  const data = { ...rest, ...(bandMetSince !== undefined ? { bandMetSince: metSinceJson(bandMetSince) } : {}) };
  await prisma.notificationRuleState.upsert({
    where: { ruleId_assetId_dimensionKey: { ruleId, assetId: reading.assetId, dimensionKey: reading.dimKey } },
    create: { ruleId, assetId: reading.assetId, dimensionKey: reading.dimKey, state, ...data },
    update: { state, ...data },
  });
}
