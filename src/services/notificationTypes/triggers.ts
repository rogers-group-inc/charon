/**
 * src/services/notificationTypes/triggers.ts — the trigger vocabulary (ported from polaris,
 * business rule 22): severity bands, per-tier sustained durations, poll-counted holds, and
 * the endpoint-metric (`asset_metric`), endpoint-state (`asset_state`), event, change and
 * composite (AND / OR) trigger schemas and helpers. The band / sustain / hold machinery is
 * polaris's verbatim; the VOCABULARY (metrics, state fields, change types, dimensions) is
 * Charon's — see ASSET_METRICS, ASSET_STATE_FIELDS, CHANGE_TYPES. notificationTypes.ts
 * re-exports every public name.
 */

import { z } from "zod";
import { EVENT_LEVELS, COMPARATORS, AGGREGATIONS, type Severity, type Comparator, severityRank, scopeSchema } from "./scopeConditions.js";

// ─── Severity bands (value-driven severity escalation) ──────────────────────
// One automation can escalate severity by value: a base trigger threshold +
// severity (tier 0) plus higher tiers ("bands"). severityForValue walks the
// effective tiers [tier0, ...bands] and returns the MOST-severe tier a value
// satisfies (or null when it satisfies none — below tier 0 = not firing). Bands
// live at the rule level alongside actions/reset/escalation; each also carries
// its own actions + escalation (see severityBandSchema).

/** The value/severity part of a band tier that severityForValue reads. A full
 *  band (severityBandSchema) additionally carries actions + escalation. */
export interface SeverityTier {
  threshold: number;
  severity: Severity;
  /** Per-tier comparison operator (falls back to the base trigger's). */
  operator?: Comparator;
  /**
   * Per-tier sustained duration (falls back to the base trigger's
   * forDurationSec). See resolveTierLadder / sustainedSeverity. The BUILDER no
   * longer writes one — every tier shares the trigger's hold (polaris business rule 19)
   * — but an API-authored band may still carry it, and a band that does keeps
   * the wall-clock path even when the trigger counts readings: a per-tier count
   * would need a per-tier run map on the state row for a shape the wizard
   * cannot produce.
   */
  forDurationSec?: number;
}

/**
 * THE six-way numeric comparator for automation thresholds. Exported so the
 * engine's trigger evaluation uses the SAME function as band evaluation
 * here — the two carried byte-identical private copies until the 2026-08
 * audit, and threshold semantics must never diverge between them.
 */
export function numMeets(value: number, operator: Comparator | string, threshold: number): boolean {
  switch (operator) {
    case ">": return value > threshold;
    case ">=": return value >= threshold;
    case "<": return value < threshold;
    case "<=": return value <= threshold;
    case "==": return value === threshold;
    case "!=": return value !== threshold;
    default: return false;
  }
}

/**
 * The severity a numeric value lands in. Effective tiers are the base
 * `{baseThreshold, baseSeverity}` plus `bands`; returns the most-severe tier the
 * value satisfies under `operator`, or null when it satisfies none. A no-band
 * trigger returns `baseSeverity` (when met) or null — identical to the pre-band
 * fire/clear decision.
 */
export function severityForValue(
  operator: Comparator,
  baseThreshold: number,
  baseSeverity: Severity,
  bands: SeverityTier[] | null | undefined,
  value: number | null | undefined,
): Severity | null {
  if (value == null || Number.isNaN(value)) return null;
  const tiers: SeverityTier[] = [{ threshold: baseThreshold, severity: baseSeverity }, ...(bands ?? [])];
  let best: Severity | null = null;
  let bestRank = -1;
  for (const tier of tiers) {
    const r = severityRank(tier.severity);
    // Tiers share the base sampling (aggregation/window/dimensionFilter) but may
    // carry their own comparison operator; fall back to the base operator.
    if (r > bestRank && numMeets(value, tier.operator ?? operator, tier.threshold)) {
      best = tier.severity;
      bestRank = r;
    }
  }
  return best;
}

// ─── Per-tier sustained durations ───────────────────────────────────────────
// "Sustained for" is per TIER, not per rule: warning may need 30 minutes while
// critical pages after 5. One shared conditionMetSince can't express that (a
// value that climbs from warning into critical has been critical for seconds
// but above the base threshold for half an hour), so the engine keeps a per-tier
// "continuously satisfied since" map on the state row and resolves the alert's
// severity from it. The three functions below are the whole decision, kept pure
// here beside severityForValue so the engine and the tests share them.

/** A tier with its comparison + sustain resolved (no inheritance left). */
export interface ResolvedTier {
  threshold: number;
  severity: Severity;
  operator: Comparator;
  forDurationSec: number;
  /** The hold as READINGS, inherited from the trigger. When set it is the
   *  authority and `forDurationSec` is only its mirror (see FOR_POLLS_NOTE);
   *  absent on a tier carrying its own wall-clock duration. */
  forPolls?: number;
}

/**
 * The effective tier ladder `[base, ...bands]` with each tier's operator and
 * sustained duration resolved. A band inherits the base trigger's operator /
 * `forDurationSec` when it carries none — which is exactly how rules authored
 * before per-band sustain existed keep behaving.
 */
export function resolveTierLadder(
  operator: Comparator,
  baseThreshold: number,
  baseSeverity: Severity,
  baseForDurationSec: number,
  bands: SeverityTier[] | null | undefined,
  baseForPolls?: number | null,
): ResolvedTier[] {
  const polls = typeof baseForPolls === "number" && baseForPolls > 0 ? Math.round(baseForPolls) : undefined;
  const base: ResolvedTier = { threshold: baseThreshold, severity: baseSeverity, operator, forDurationSec: Math.max(0, baseForDurationSec || 0), forPolls: polls };
  const rest = (bands ?? []).map((b) => ({
    threshold: b.threshold,
    severity: b.severity,
    operator: b.operator ?? operator,
    forDurationSec: Math.max(0, b.forDurationSec ?? baseForDurationSec ?? 0),
    // A band with a hold of its OWN is a wall-clock band: it stated seconds, so
    // it is measured in seconds. One that inherits inherits both spellings.
    forPolls: b.forDurationSec == null ? polls : undefined,
  }));
  return [base, ...rest];
}

/**
 * Roll the per-tier met-since map forward for one reading. A tier the value
 * satisfies KEEPS its existing timestamp (the run continues) or starts one at
 * `nowMs`; a tier it no longer satisfies drops out, so its next entry restarts
 * the clock. Severities are unique across the ladder (validateSeverityBands
 * enforces strictly-increasing tiers), so severity is a safe key.
 */
export function updateTierMetSince(
  prev: Record<string, number> | null | undefined,
  tiers: ResolvedTier[],
  value: number | null | undefined,
  nowMs: number,
): Record<string, number> {
  const next: Record<string, number> = {};
  if (value == null || Number.isNaN(value)) return next;
  for (const tier of tiers) {
    if (!numMeets(value, tier.operator, tier.threshold)) continue;
    const since = prev?.[tier.severity];
    // A stored timestamp in the future (clock step) restarts rather than
    // locking the tier out forever.
    next[tier.severity] = typeof since === "number" && Number.isFinite(since) && since <= nowMs ? since : nowMs;
  }
  return next;
}

/**
 * The severity the alert should be at: the MOST-SEVERE tier whose own run has
 * lasted at least its own `forDurationSec`. Null = nothing has sustained yet
 * (the alert stays pending, or an already-firing alert holds its severity).
 */
export function sustainedSeverity(
  metSince: Record<string, number> | null | undefined,
  tiers: ResolvedTier[],
  nowMs: number,
): Severity | null {
  let best: Severity | null = null;
  let bestRank = -1;
  for (const tier of tiers) {
    const since = metSince?.[tier.severity];
    if (typeof since !== "number" || !Number.isFinite(since)) continue;
    if (nowMs - since < tier.forDurationSec * 1000) continue;
    const rank = severityRank(tier.severity);
    if (rank > bestRank) {
      best = tier.severity;
      bestRank = rank;
    }
  }
  return best;
}

// ─── Poll-counted holds ─────────────────────────────────────────────────────
// The reading-counting counterpart of the met-since machinery above. A hold
// written as `forPolls` is satisfied by N consecutive qualifying READINGS, not
// by N × cadence seconds of engine ticks — see FOR_POLLS_NOTE for why that
// distinction is the whole point.
//
// Two shapes reach the engine, because two shapes of source exist:
//  - a SERIES source (every sample table, and the Polaris host's own metrics)
//    hands over its recent readings newest-first, and the run is computed from
//    them here — stateless, so it is exact whatever the engine's tick spacing
//    is, and a device that stopped reporting simply has no readings to count.
//  - a CURRENT-STATE source (the Asset columns, the SD-WAN rule table, and the
//    windowed-ratio metrics that are recomputed per tick) has no series at all,
//    so the engine counts observations on the state row instead, advancing only
//    when that stream's own poll anchor moved. `advanceRun` is that rule.

/**
 * How many of the leading (newest-first) readings satisfy `meets`. Stops at the
 * first one that doesn't — a run is CONSECUTIVE by definition, so one reading
 * back under the line resets it to zero however long the run before it was.
 */
export function leadingRun<T>(readings: readonly T[], meets: (v: T) => boolean): number {
  let n = 0;
  for (const r of readings) {
    if (!meets(r)) break;
    n += 1;
  }
  return n;
}

/**
 * POLL-GROUP AGGREGATION (rule 22(c) (polaris 66)): the readings that produced a value
 * are cut into DISJOINT groups of N, newest-first, and each group is aggregated
 * into one reading.
 *
 * `values` arrives newest-first and may be holed — a failed probe writes a row
 * with a NULL value, and for `responseTimeMs` that is the only thing a NULL
 * means. The holes are DROPPED rather than filled, which is what makes the
 * window a count of measurements instead of a count of opportunities: a device
 * dropping three quarters of its packets still averages its last N real
 * responses, over more wall-clock time than a healthy one. Neither a shrinking
 * denominator (the time window's failure) nor an invented value (0 ms flatters
 * a dying device, the timeout turns a latency metric into a loss alarm) can
 * arise, because a miss contributes nothing to a window it is not counted in.
 *
 * The RESULT is itself a series, newest-first, of DISJOINT group aggregates:
 * `out[0]` covers the newest N values, `out[1]` the N before those, and so on.
 * Each group is an independent look at the device, which is what lets a hold
 * above it mean something — `leadingRun` over this answers "how many groups in
 * a row came out over the line", and three groups agreeing is three separate
 * measurements agreeing. (Stepping by 1 instead of N would make consecutive
 * entries overlap by N-1 samples, so "sustained for 3" would be three
 * near-identical numbers and barely stronger than one. That is why the groups
 * do not slide.) It also makes the wall clock legible: time to alert is
 * groupSize x sustained polls, not groupSize + sustained - 1.
 *
 * Returns EMPTY when fewer than N values exist, and DROPS a trailing partial
 * group. An aggregate over a partial group is a different statistic wearing the
 * same threshold, and the one thing a rule must not do is fire off a number it
 * did not describe — so a device that has not yet answered N times simply has
 * no reading, exactly as one that has not answered at all does.
 */
export function rollingAggregate(
  values: readonly (number | null)[],
  windowPolls: number,
  aggregation: string,
): number[] {
  const n = Math.max(1, Math.round(windowPolls));
  const vals: number[] = [];
  for (const v of values) if (v !== null && v !== undefined && Number.isFinite(v)) vals.push(v);
  if (vals.length < n) return [];
  const out: number[] = [];
  // DISJOINT groups, newest-first: [0..n), [n..2n), [2n..3n). Stepping by n
  // rather than by 1 is the whole difference between a poll GROUP and a rolling
  // average, and it is what makes the hold above mean something. Consecutive
  // ROLLING windows overlap by n-1 samples, so three of them agreeing is three
  // near-identical numbers agreeing — almost no more evidence than one. Three
  // disjoint groups are three INDEPENDENT looks at the device, which is what an
  // operator means by "it has been slow for a while", and it makes the time to
  // alert exactly groupSize x sustained instead of groupSize + sustained - 1.
  //
  // A trailing partial group is dropped for the same reason a partial window is
  // (the aggregate would be a different statistic under the same threshold), so
  // the series is floor(vals.length / n) long.
  for (let k = 0; k + n <= vals.length; k += n) {
    out.push(aggregateOver(vals.slice(k, k + n), aggregation));
  }
  return out;
}

/** The five aggregations over a non-empty slice. `latest` is the newest member,
 *  which is what it means everywhere else — a count window of 1 under any
 *  aggregation is therefore the raw reading, not a special case. */
function aggregateOver(slice: readonly number[], aggregation: string): number {
  switch (aggregation) {
    case "avg": return slice.reduce((a, b) => a + b, 0) / slice.length;
    case "median": {
      const s = [...slice].sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
    }
    case "min": return Math.min(...slice);
    case "max": return Math.max(...slice);
    default: return slice[0]!; // latest
  }
}

/** One response-time probe as the count window sees it, newest-first. */
export interface ProbeEntry {
  /** The measured RTT, or null when the probe failed. */
  responseTimeMs: number | null;
  /** How long the failed probe waited. Null on a success, and on any failure
   *  recorded before the column existed. */
  timeoutMs: number | null;
  /** True when this failed probe is the one that declared (or continued) an
   *  outage — `AssetMonitorSample.assetDown`, polaris business rule 29h. */
  assetDown: boolean;
}

/**
 * RESPONSE TIME'S OWN WINDOW (polaris business rule 67), applied before the rolling
 * aggregate turns it into readings.
 *
 * Two things happen here that no other metric wants, and both exist because a
 * response-time poll has a failure mode with a DURATION attached:
 *
 *  1. **A miss that did not put the asset Down is the timeout.** The probe
 *     genuinely waited that long and heard nothing, so the honest reading is
 *     "at least this slow" — not a gap (which would let a device answering once
 *     an hour read as fast as one answering every minute) and not a zero (which
 *     would make the worst device on the network look like the best). A failure
 *     with no recorded timeout is a row written before the column existed;
 *     those are EXCLUDED, which is exactly the pre-feature behaviour and
 *     self-heals within one window.
 *
 *  2. **An outage RESETS the window.** Walking newest-first, everything at and
 *     before the most recent `assetDown` probe is discarded. Without this, the
 *     timeouts of an outage would sit in the window for ten polls after the
 *     device came back, so a recovered device would keep alerting about a
 *     slowness that was really the outage the down automation already owns —
 *     the same failure polaris rule 29h exists to stop for packet loss, in the metric
 *     next door. It is also what keeps (1) safe: filling misses with the
 *     timeout is only honest while the device is still considered reachable.
 *
 * The consequence is deliberate: a device that has just recovered has NO
 * reading until its window refills, because `rollingAggregate` refuses a
 * partial window. At a 60s cadence that is ten quiet minutes after every
 * outage — a settling period, not a blind spot, since `down` is a different
 * automation's subject the whole time.
 */
export function prepareResponseTimeWindow(entries: readonly ProbeEntry[]): Array<number | null> {
  const out: Array<number | null> = [];
  for (const e of entries) {
    if (e.assetDown) break; // the outage ends the window; everything older is its
    if (e.responseTimeMs !== null && e.responseTimeMs !== undefined) { out.push(e.responseTimeMs); continue; }
    // A miss. Worth the timeout it waited, or nothing at all if we never
    // recorded one — `rollingAggregate` drops the nulls.
    out.push(typeof e.timeoutMs === "number" && e.timeoutMs > 0 ? e.timeoutMs : null);
  }
  return out;
}

/** The measurement window as a COUNT OF READINGS, or 0 when the trigger states
 *  a wall-clock window instead. Only ever set alongside a real aggregation:
 *  `latest` has nothing to measure over, and a windowed ratio's window IS its
 *  reading (polaris business rule 29f), so neither accepts one. */
export function triggerWindowPolls(
  trigger: { windowPolls?: number | null; aggregation?: string } | null | undefined,
): number {
  const n = trigger?.windowPolls;
  if (typeof n !== "number" || !(n > 0)) return 0;
  if (!trigger?.aggregation || trigger.aggregation === "latest") return 0;
  return Math.round(n);
}

/**
 * One step of a current-state source's run counter. `readingAt` is the poll
 * anchor for this reading; `lastAt` is the anchor that last advanced it.
 *
 * Three properties, all load-bearing:
 *  - **A repeat is not a reading.** An anchor that hasn't moved means the
 *    engine is looking at the same poll again (its 60s tick against a 5-minute
 *    cadence), so the run is returned unchanged and the caller writes nothing.
 *  - **An unknown anchor counts once.** A source with no anchor at all (null)
 *    still has to make progress, or its hold could never be satisfied.
 *  - **A qualifying reading extends, a non-qualifying one zeroes.** There is no
 *    decay: this is a consecutive run, not the leaky bucket the probe loop
 *    keeps for down detection (polaris business rule 30), which is counting something
 *    else — misses outstanding, not a condition holding.
 */
export function advanceRun(
  run: number,
  meets: boolean,
  readingAt: Date | null | undefined,
  lastAt: Date | null | undefined,
): { run: number; advanced: boolean } {
  const cur = Number.isFinite(run) && run > 0 ? Math.round(run) : 0;
  if (readingAt && lastAt && readingAt.getTime() <= lastAt.getTime()) return { run: cur, advanced: false };
  return { run: meets ? cur + 1 : 0, advanced: true };
}

/**
 * The severity the alert should be at when the ladder counts READINGS: the
 * most-severe tier whose OWN run has reached its OWN `forPolls`. `runs` is per
 * severity, computed by the caller from the series (each tier tests its own
 * threshold, so a value climbing into critical starts critical's run at 1 while
 * warning's keeps climbing).
 *
 * A tier carrying no `forPolls` is skipped — it is a wall-clock tier and
 * `sustainedSeverity` owns it. A tier whose count is 0 fires on its first
 * qualifying reading, matching a 0-second hold.
 */
export function sustainedSeverityByRun(
  runs: Record<string, number> | null | undefined,
  tiers: ResolvedTier[],
): Severity | null {
  let best: Severity | null = null;
  let bestRank = -1;
  for (const tier of tiers) {
    if (tier.forPolls == null) continue;
    const run = runs?.[tier.severity] ?? 0;
    if (run < Math.max(1, tier.forPolls)) continue;
    const rank = severityRank(tier.severity);
    if (rank > bestRank) {
      best = tier.severity;
      bestRank = rank;
    }
  }
  return best;
}

/** The hold this trigger states as a COUNT, or 0 when it states one in seconds
 *  (or none at all). The one place the "count wins where present" rule lives. */
export function triggerHoldPolls(trigger: { forPolls?: number | null } | null | undefined): number {
  const n = trigger?.forPolls;
  return typeof n === "number" && n > 0 ? Math.round(n) : 0;
}

/** The reset's clear-sustain as a COUNT, same contract. */
export function resetSustainPolls(reset: { sustainPolls?: number | null } | null | undefined): number {
  const n = reset?.sustainPolls;
  return typeof n === "number" && n > 0 ? Math.round(n) : 0;
}

/** Key prefix, inside `bandMetSince`, of a wall-clock descent timer: when the
 *  value first stopped satisfying the band the live alert sits at. Never a
 *  severity name, so `sustainedSeverity` ignores it. */
export const BAND_DESCENT_KEY_PREFIX = "descent:";

/**
 * Polaris business rule 19(a) — a band is LEFT on the same hold it was ENTERED on.
 *
 * A firing banded alert asked to ease from `current` down to a lower severity
 * steps down only once the value has stayed OUT of `current`'s tier for that
 * tier's own hold: `forPolls` consecutive readings off the series when the
 * tier counts readings and the source has one, else `forDurationSec` of wall
 * clock timed from a `descent:<severity>` entry carried in the met-since map.
 *
 * Without it, one reading under a band's line eased the alert and the next N
 * readings over it escalated it again — and every escalation re-runs the
 * band's notify actions (`bandNotify.onIncrease`), so a metric idling at a
 * band threshold (memory at 95-97% against a 95% critical band) emailed every
 * few minutes from an alert that never cleared.
 *
 * Returns whether the descent is due now and the met-since map to persist
 * (with the descent entry set while one is pending, dropped otherwise). A
 * current severity that is not on the ladder, or a hold of zero, descends at
 * once — the pre-19(a) behaviour.
 */
export function bandDescent(opts: {
  tiers: ResolvedTier[];
  current: string;
  value: number | null | undefined;
  series: readonly (number | string | boolean | null)[] | null | undefined;
  /** Counted per-tier runs this tick (null = no series / wall-clock ladder). */
  countsReadings: boolean;
  /** This tick's rolled-forward met-since map (tier keys only). */
  metSince: Record<string, number> | null | undefined;
  /** The map stored on the state row before this tick (carries the timer). */
  prevMetSince: Record<string, number> | null | undefined;
  nowMs: number;
}): { due: boolean; metSince: Record<string, number> } {
  const base: Record<string, number> = { ...(opts.metSince ?? {}) };
  const tier = opts.tiers.find((t) => t.severity === opts.current);
  if (!tier) return { due: true, metSince: base };
  const inTier = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && numMeets(v, tier.operator, tier.threshold);

  if (opts.countsReadings && tier.forPolls != null && opts.series) {
    const out = leadingRun(opts.series, (v) => !inTier(v));
    return { due: out >= Math.max(1, tier.forPolls), metSince: base };
  }

  const holdMs = Math.max(0, tier.forDurationSec) * 1000;
  if (holdMs === 0 || inTier(opts.value)) return { due: holdMs === 0, metSince: base };
  const key = BAND_DESCENT_KEY_PREFIX + tier.severity;
  const prev = opts.prevMetSince?.[key];
  const since = typeof prev === "number" && Number.isFinite(prev) && prev <= opts.nowMs ? prev : opts.nowMs;
  if (opts.nowMs - since >= holdMs) return { due: true, metSince: base };
  return { due: false, metSince: { ...base, [key]: since } };
}

/** Whether two met-since maps differ — the engine only writes the state row
 *  when they do, keeping the hot path transition-write-only. */
export function tierMetSinceChanged(
  a: Record<string, number> | null | undefined,
  b: Record<string, number> | null | undefined,
): boolean {
  const ak = Object.keys(a ?? {});
  const bk = Object.keys(b ?? {});
  if (ak.length !== bk.length) return true;
  return ak.some((k) => (a as Record<string, number>)[k] !== (b ?? {})[k]);
}

// ─── Asset-metric trigger ───────────────────────────────────────────────────
// ─── Endpoint metric trigger (Charon, business rule 22) ──────────────────────
// Numeric thresholds over an endpoint's CURRENT state. Polaris reads its sample
// tables here (CPU, memory, interfaces, sensors, SD-WAN …); Charon has no
// device telemetry series, so every Charon metric is a current-state reading
// computed off the Endpoint row and its enforcement rows at evaluation time.
// In polaris's terms they are all CURRENT-STATE sources: a poll-counted hold
// counts observations on the state row (advanceRun), advancing only when the
// reading's anchor (`readingAt`) moved. The metric KEY stays `asset_metric`
// so the whole threshold / band / hysteresis / composite machinery ports
// unchanged.
export const ASSET_METRICS = [
  // Minutes since the endpoint's agent last reached Charon (lastSeenAt). No
  // reading for an endpoint that has never reported.
  "minutesSinceSeen",
  // How many Charon-owned Fortinet objects naming this endpoint are in drift
  // (EnforcementState.status = drift) / error (status = error).
  "enforcementDriftCount", "enforcementErrorCount",
  // How many ZTNA tags the endpoint currently holds (EndpointTag rows).
  "tagCount",
  // Minutes since the endpoint's posture was last evaluated (postureAt).
  "postureAgeMinutes",
] as const;

/**
 * Metrics whose readings are BOOLEAN (0/1) rather than a magnitude. Charon has
 * none — every endpoint boolean is an `asset_state` field — but the set (and
 * its helpers) stay so the band / chart / builder code paths port verbatim.
 */
export const BOOLEAN_METRICS = [] as const;

export function isBooleanMetric(metric: string | null | undefined): boolean {
  return !!metric && (BOOLEAN_METRICS as readonly string[]).includes(metric);
}

/** Operator-facing names for a boolean metric's two states (none in Charon). */
export const BOOLEAN_METRIC_LABELS: Record<string, { trueLabel: string; falseLabel: string; trueIsProblem: boolean }> = {};

/** The scope the engine resolves for a rule. Polaris narrows a Path Monitor
 *  trigger to agent hosts here; Charon has no path checks, so it is the rule's
 *  own scope. Kept so every caller ports verbatim. */
export function scopeForTrigger(scope: RuleScope, _trigger: unknown): RuleScope {
  return scope;
}

// ─── Endpoint state trigger ─────────────────────────────────────────────────
// Current Endpoint (or current-state child row) field conditions.
export const ASSET_STATE_FIELDS = [
  // EndpointStatus: pending | enrolled | online | offline | revoked. The
  // endpoint-silence job flips online → offline; the next heartbeat flips it
  // back — "endpoint offline" is `status == offline`.
  "status",
  // PostureState: unknown | compliant | noncompliant.
  "postureState",
  // HostEnforcementMode: monitor | enforce (rule 17).
  "hostEnforcementMode",
  // What the agent last said it did with its host-firewall policies
  // (hostEnforcementReport.status): monitoring | applied | rolled_back |
  // error | unsupported | held. No reading before the first report.
  "hostEnforcementStatus",
  // The WORST sync status across the Charon-owned Fortinet objects naming this
  // endpoint (EnforcementState): error > drift > pending > dry_run > in_sync.
  // No reading for an endpoint no integration enforces.
  "enforcementSyncStatus",
  // Whether a user is bound to the endpoint: "yes" | "no".
  "userBound",
  // Whether the endpoint holds ONE named ZTNA tag. The tag is the rule's
  // `value`; `== contractors` is "holds contractors", `!= contractors` is
  // "does not hold it".
  "tag",
] as const;

// ─── Host-metric trigger ────────────────────────────────────────────────────
// Polaris alerts on its own host (HostMetricsSample). Charon keeps no host
// metric series, so the vocabulary is EMPTY and no host_metric trigger can be
// authored; the constant stays because the composite `kind` and the builder
// read it.
export const HOST_METRICS = [] as const;

// ─── Change trigger ─────────────────────────────────────────────────────────
// Sugar over Charon's own audit Events: each change type is one Event action
// the event tail matches. All are written unconditionally by their write sites
// (they are rare and edge-triggered), so the entry here only gives the wizard a
// picker over an Event that is already in the log. The endpoint-naming ones
// carry resourceType "endpoint" + resourceId = Endpoint.id, which is how the
// tail finds the endpoint the alert is about; the integration ones name the
// integration (resourceType "integration") and raise an alert about no
// endpoint.
export const CHANGE_TYPES = [
  "endpoint_enrolled",
  "endpoint_revoked",
  "endpoint_hostname_changed",
  "endpoint_posture_changed",
  "host_enforcement_mode_changed",
  "host_enforcement_rolled_back",
  "enforcement_error",
  "enforcement_mode_changed",
  "integration_test_failed",
  "integration_test_recovered",
  "discovery_failed",
] as const;

// Map a change type → the audit Event action its write site emits and the event
// path matches on. Single source of truth for both ends.
export const CHANGE_TYPE_ACTIONS: Record<(typeof CHANGE_TYPES)[number], string> = {
  endpoint_enrolled: "endpoint.enrolled",
  endpoint_revoked: "endpoint.revoked",
  endpoint_hostname_changed: "endpoint.hostname_changed",
  // Written by postureService when an endpoint's PostureState changes.
  endpoint_posture_changed: "endpoint.posture.changed",
  host_enforcement_mode_changed: "host_enforcement.mode.changed",
  // hostEnforcementService writes `host_enforcement.<status>` per agent report.
  host_enforcement_rolled_back: "host_enforcement.rolled_back",
  enforcement_error: "enforcement.error",
  // The dry-run ⇄ enforce switch on an integration (rule 2).
  enforcement_mode_changed: "enforcement.mode.changed",
  integration_test_failed: "integration.test.failed",
  integration_test_recovered: "integration.test.recovered",
  discovery_failed: "integration.discovery.failed",
};

const dimensionFilterSchema = z
  .object({
    // ── Device-identifier dimensions ────────────────────────────────────────
    // The endpoint's own identity — hostname / IP / MAC — available on EVERY
    // endpoint metric and state field. They narrow the ENDPOINT SET (the
    // engine's applyDeviceFilters), which is what lets one composite tree mix
    // endpoint-specific branches. hostname is substring; IP and MAC have their
    // own matchers (CIDR/prefix-aware and separator-insensitive). Polaris's
    // component dimensions (interfaces, sensors, mounts, SD-WAN, probes, path
    // checks) have no Charon counterpart and are not carried.
    hostnamePattern: z.string().max(200).optional(),
    ipPattern: z.string().max(200).optional(),
    macPattern: z.string().max(200).optional(),
  })
  .strict()
  .optional();

/**
 * THE HOLD IS A COUNT OF READINGS, and `forDurationSec` is its mirror.
 *
 * A threshold can only be tested when a reading arrives, so "sustained for 3"
 * means three readings. `forPolls` is the authority wherever it is set: the
 * engine counts consecutive qualifying READINGS and fires on the Nth.
 * `forDurationSec` stays written as the wall-clock mirror — it is what the
 * sentences and the alert email read, and a rule carrying only seconds keeps
 * the time-based behaviour exactly. In Charon every reading is current-state,
 * so a "reading" is one engine evaluation in which the reading's anchor moved.
 *
 * Capped at 100.
 */
const FOR_POLLS_FIELD = z.number().int().min(0).max(100).optional();

/**
 * THE MEASUREMENT WINDOW AS A COUNT OF READINGS — see polaris business rule 66.
 * Charon's metrics are current-state (no series to aggregate over), so a
 * window only ever spans the latest reading; the field is kept so stored rules
 * and the builder share polaris's shape.
 */
const WINDOW_POLLS_FIELD = z.number().int().min(1).max(100).optional();

const assetMetricTrigger = z.object({
  type: z.literal("asset_metric"),
  metric: z.enum(ASSET_METRICS),
  aggregation: z.enum(AGGREGATIONS).default("latest"),
  windowSec: z.number().int().min(0).max(86400).default(0),
  windowPolls: WINDOW_POLLS_FIELD,
  operator: z.enum(COMPARATORS),
  threshold: z.number(),
  forDurationSec: z.number().int().min(0).max(86400).default(0),
  /** The hold as a COUNT OF READINGS — see FOR_POLLS_FIELD. */
  forPolls: FOR_POLLS_FIELD,
  dimensionFilter: dimensionFilterSchema,
});

const assetStateTrigger = z.object({
  type: z.literal("asset_state"),
  field: z.enum(ASSET_STATE_FIELDS),
  operator: z.enum(COMPARATORS),
  // string for enum-like fields (status), number for counters, bool for flags
  value: z.union([z.string().max(200), z.number(), z.boolean()]),
  forDurationSec: z.number().int().min(0).max(86400).default(0),
  /** The hold as a COUNT OF READINGS — see FOR_POLLS_FIELD. */
  forPolls: FOR_POLLS_FIELD,
  dimensionFilter: dimensionFilterSchema,
});

const eventTrigger = z.object({
  type: z.literal("event"),
  actionPattern: z.string().min(1).max(200), // glob, e.g. "integration.test.*"
  resourceType: z.string().max(100).optional(),
  minLevel: z.enum(EVENT_LEVELS).optional(),
  detailsMatch: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

const changeTrigger = z.object({
  type: z.literal("change"),
  changeType: z.enum(CHANGE_TYPES),
  dimensionFilter: dimensionFilterSchema,
});

// ─── Composite trigger (nested AND/OR over metric/state leaves) ─────────────
// The wizard's multi-condition trigger: a tree of the threshold-ish leaf
// conditions above (event/change have no continuous reading to compose).
// Evaluated PER ASSET — a multi-dimension leaf (sensors, mounts, interfaces)
// counts as met when ANY of its dimensions meets, and the whole rule fires one
// alert per asset (dimensionKey "") instead of per dimension. Only and/or are
// allowed at group level: negation combinators would fire on missing data and
// on every healthy asset; single-condition negation is already expressible via
// the inverse comparator.
//
// Invariant (enforced by collapseCompositeTrigger in the input transforms):
// a stored composite always has ≥2 leaves — a single-leaf composite collapses
// to the legacy single trigger, keeping per-dimension alerting + hysteresis
// for the common case regardless of which client authored the rule.

export const TRIGGER_GROUP_OPS = ["and", "or"] as const;

type TriggerGroupOp = (typeof TRIGGER_GROUP_OPS)[number];

// Leaves are the existing threshold conditions minus the hold in BOTH its
// spellings (the sustain applies to the whole composite, not per leaf) — a leaf
// that kept `forPolls` would be a second hold the tree's own count already owns.
const compositeAssetMetricLeaf = assetMetricTrigger.omit({ forDurationSec: true, forPolls: true });

const compositeAssetStateLeaf = assetStateTrigger.omit({ forDurationSec: true, forPolls: true });

const compositeLeafSchema = z.discriminatedUnion("type", [
  compositeAssetMetricLeaf,
  compositeAssetStateLeaf,
]);

export type CompositeLeaf = z.infer<typeof compositeLeafSchema>;

export interface TriggerConditionGroup {
  op: TriggerGroupOp;
  children: (TriggerConditionGroup | CompositeLeaf)[];
}

/** A tree node is a leaf iff it carries the discriminator (groups are strict
 *  {op, children} objects and never have `type`). */
export function isTriggerLeaf(node: TriggerConditionGroup | CompositeLeaf): node is CompositeLeaf {
  return "type" in node;
}

export const triggerConditionGroupSchema: z.ZodType<TriggerConditionGroup> = z.lazy(() =>
  z
    .object({
      op: z.enum(TRIGGER_GROUP_OPS),
      children: z.array(z.union([compositeLeafSchema, triggerConditionGroupSchema])).min(1).max(10),
    })
    .strict(),
) as z.ZodType<TriggerConditionGroup>;

// Plain ZodObject (no superRefine — discriminated-union members must be), so
// the depth/leaf/kind caps live in validateCompositeTrigger, called from
// validateRuleV2 on both the save and preview paths.
const compositeTrigger = z.object({
  type: z.literal("composite"),
  // asset = asset_metric/asset_state leaves (scope-selected endpoints). Polaris's
  // second kind ("host", its own host metrics) has no Charon counterpart.
  kind: z.enum(["asset"]),
  op: z.enum(TRIGGER_GROUP_OPS),
  children: z.array(z.union([compositeLeafSchema, triggerConditionGroupSchema])).min(1).max(10),
  forDurationSec: z.number().int().min(0).max(86400).default(0),
  /** The hold as a COUNT OF READINGS — see FOR_POLLS_NOTE. One hold over the
   *  whole tree, counted on the leaves' own readings. */
  forPolls: FOR_POLLS_FIELD,
});

export const triggerSchema = z.discriminatedUnion("type", [
  assetMetricTrigger,
  assetStateTrigger,
  eventTrigger,
  changeTrigger,
  compositeTrigger,
]);

export type CompositeTrigger = z.infer<typeof compositeTrigger>;

/** Depth (root group = 1) + leaf count for a composite trigger tree. */
export function triggerConditionStats(node: { op: TriggerGroupOp; children: (TriggerConditionGroup | CompositeLeaf)[] }): {
  depth: number;
  leaves: number;
} {
  let leaves = 0;
  const depthOf = (g: { children: (TriggerConditionGroup | CompositeLeaf)[] }): number =>
    1 + Math.max(0, ...g.children.map((c) => {
      if (isTriggerLeaf(c)) { leaves++; return 0; }
      return depthOf(c);
    }));
  const depth = depthOf(node);
  return { depth, leaves };
}

/**
 * Canonicalize a composite trigger: unwrap single-child group wrappers, and
 * collapse a single-leaf tree to the legacy single trigger with forDurationSec
 * hoisted onto it. Applied in the input transforms so the "≥2 leaves ⇒
 * composite, 1 leaf ⇒ per-dimension legacy" invariant holds for every author
 * (wizard or raw API).
 */
export function collapseCompositeTrigger(trigger: Trigger): Trigger {
  if (trigger.type !== "composite") return trigger;
  let op = trigger.op;
  let children = trigger.children;
  while (children.length === 1 && !isTriggerLeaf(children[0])) {
    const g = children[0] as TriggerConditionGroup;
    op = g.op;
    children = g.children;
  }
  if (children.length === 1 && isTriggerLeaf(children[0])) {
    // The count rides down with its mirror — a collapsed single-leaf trigger
    // that kept only the seconds would silently fall back to the time path.
    return { ...(children[0] as CompositeLeaf), forDurationSec: trigger.forDurationSec, forPolls: trigger.forPolls } as Trigger;
  }
  return { ...trigger, op, children };
}

/** The four rule-118(b) fields whose count IS the hold. */
const FAILED_POLLS_FIELDS: ReadonlySet<string> = new Set<string>([
  // Polaris's four stream-failing counters; Charon has none, so the fold is a
  // pass-through kept for shape parity.
]);

/**
 * Polaris business rule 118(b) — a "failed polls in a row" condition states its own
 * count, and a poll-counted hold on top would wait that many polls AGAIN (the
 * engine's hold counts observations the device's counter already counted). So a
 * trigger carrying any such condition and a `forPolls` hold is folded: each
 * failed-polls condition becomes `>= forPolls` and the hold (count and its
 * seconds mirror) is cleared. The builder already saves this shape; the fold
 * makes a raw API author land on it too. Anything else passes through untouched.
 */
export function foldFailedPollsHold(trigger: Trigger): Trigger {
  const hold = (trigger as { forPolls?: number | null }).forPolls;
  if (!(typeof hold === "number" && hold >= 1)) return trigger;
  let found = false;
  const walk = (node: unknown): unknown => {
    const n = node as { type?: string; field?: string; children?: unknown[] };
    if (Array.isArray(n.children)) return { ...n, children: n.children.map(walk) };
    if (n.type === "asset_state" && n.field && FAILED_POLLS_FIELDS.has(n.field)) {
      found = true;
      return { ...n, operator: ">=", value: Math.round(hold) };
    }
    return n;
  };
  const out = walk(trigger) as Trigger & { forPolls?: number | null; forDurationSec?: number };
  if (!found) return trigger;
  return { ...out, forPolls: undefined, forDurationSec: 0 } as Trigger;
}

const COMPOSITE_MAX_DEPTH = 3;

const COMPOSITE_MAX_LEAVES = 10;

/** Structural caps + kind coherence for a composite trigger (save + preview). */
export function validateCompositeTrigger(trigger: CompositeTrigger, ctx: z.RefinementCtx): void {
  const stats = triggerConditionStats(trigger);
  if (stats.depth > COMPOSITE_MAX_DEPTH) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["trigger"], message: `condition groups nest at most ${COMPOSITE_MAX_DEPTH} deep` });
  }
  if (stats.leaves > COMPOSITE_MAX_LEAVES) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["trigger"], message: `at most ${COMPOSITE_MAX_LEAVES} conditions per trigger` });
  }
  if (stats.leaves < 2) {
    // collapseCompositeTrigger should have folded this to a single trigger; a
    // composite reaching validation with <2 leaves means a raw caller bypassed
    // the transform — reject rather than store a degenerate tree.
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["trigger"], message: "a composite trigger needs at least 2 conditions" });
  }
}

/** Flatten a composite tree's leaves in document order. */
export function collectTriggerLeaves(node: { children: (TriggerConditionGroup | CompositeLeaf)[] }): CompositeLeaf[] {
  const out: CompositeLeaf[] = [];
  for (const c of node.children) {
    if (isTriggerLeaf(c)) out.push(c);
    else out.push(...collectTriggerLeaves(c));
  }
  return out;
}

export type Trigger = z.infer<typeof triggerSchema>;

export type RuleScope = z.infer<typeof scopeSchema>;
