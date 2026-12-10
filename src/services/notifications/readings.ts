/**
 * src/services/notifications/readings.ts — the reading resolvers (ported from Polaris,
 * business rule 22): for each trigger metric / state field, the value an endpoint
 * currently reads. Polaris resolves sample tables (telemetry, interfaces, sensors,
 * storage, SD-WAN, path checks); Charon keeps no device time series, so every reading
 * here is CURRENT-STATE, computed off the Endpoint row (the scope row already carries
 * it) and one batched EnforcementState groupBy per tick.
 *
 * Every reading is stamped `readingAt` = the moment it was resolved — the engine tick.
 * A poll-counted hold ("for 3 polls") therefore counts engine evaluations, one per
 * tick, which is the Charon meaning of a "poll" (advanceRun).
 */

import { prisma } from "../../db.js";
import { type Trigger, type ResetConfig, DEVICE_FILTER_DIMENSIONS, deviceFilterMatch, type DeviceFilterAsset } from "../notificationTypes.js";
import { type ScopeAssetRow, type Reading, compareNum, compareValue } from "./ruleModel.js";

// ─── Device filters ─────────────────────────────────────────────────────────

/**
 * The device-identifier dimensions (hostname / IP / MAC — DEVICE_FILTER_DIMENSIONS):
 * narrow the ENDPOINT SET before any reading is resolved. Every asset_metric and
 * asset_state trigger takes them, so a composite tree can mix endpoint-specific
 * branches in one automation. The predicate is notificationTypes.deviceFilterMatch,
 * shared with getMetricSeverityTiers. No patterns set = no filtering.
 */
export function applyDeviceFilters<T extends DeviceFilterAsset>(
  assets: T[],
  df: Parameters<typeof deviceFilterMatch>[0],
): T[] {
  if (!df) return assets;
  const rec = df as Record<string, string | undefined>;
  if (!DEVICE_FILTER_DIMENSIONS.some((d) => rec[d])) return assets;
  return assets.filter((a) => deviceFilterMatch(df, a));
}

// ─── Per-tick enforcement-state cache ───────────────────────────────────────
//
// enforcementDriftCount / enforcementErrorCount / enforcementSyncStatus all read
// the same aggregate: per endpoint, how many Charon-owned Fortinet objects naming
// it sit in each SyncStatus. One groupBy answers every endpoint in scope; armed
// for one engine pass by clearTickSampleCache(true) so the ~N rules of a tick
// share a single read, and disarmed (live reads) for operator previews.

type SyncCounts = Map<string, Map<string, number>>; // endpointId → status → count
let _tickSync: Promise<SyncCounts> | null = null;
let _tickSampleCacheActive = false;

export function clearTickSampleCache(active: boolean): void {
  _tickSync = null;
  _tickSampleCacheActive = active;
}

async function fetchSyncCounts(ids: string[] | null): Promise<SyncCounts> {
  const rows = await prisma.enforcementState.groupBy({
    by: ["endpointId", "status"],
    where: ids ? { endpointId: { in: ids } } : { endpointId: { not: null } },
    _count: { _all: true },
  });
  const out: SyncCounts = new Map();
  for (const r of rows) {
    if (!r.endpointId) continue;
    const m = out.get(r.endpointId) ?? new Map<string, number>();
    m.set(String(r.status), r._count._all);
    out.set(r.endpointId, m);
  }
  return out;
}

/** The sync counts for these endpoints. During a tick the fleet-wide aggregate
 *  is read once and shared (it is one row per endpoint × status, so even at 2000
 *  endpoints it is small); outside one, only the asked ids are read. */
async function syncCountsFor(ids: string[]): Promise<SyncCounts> {
  if (ids.length === 0) return new Map();
  if (!_tickSampleCacheActive) return fetchSyncCounts(ids);
  if (!_tickSync) {
    const p = fetchSyncCounts(null);
    _tickSync = p;
    p.catch(() => { if (_tickSync === p) _tickSync = null; });
  }
  return _tickSync;
}

/** Worst first: what `enforcementSyncStatus` reports when an endpoint's objects disagree. */
const SYNC_SEVERITY_ORDER = ["error", "drift", "pending", "dry_run", "in_sync"] as const;

/** The worst SyncStatus across an endpoint's objects, or null when none exist. Pure. */
export function worstSyncStatus(counts: Map<string, number> | undefined): string | null {
  if (!counts) return null;
  for (const s of SYNC_SEVERITY_ORDER) if ((counts.get(s) ?? 0) > 0) return s;
  return null;
}

function minutesSince(at: Date | null | undefined, now: Date): number | null {
  if (!at) return null;
  return Math.max(0, Math.floor((now.getTime() - at.getTime()) / 60_000));
}

function readingOf(a: ScopeAssetRow, value: number | string | boolean | null, now: Date): Reading {
  return { assetId: a.id, hostname: a.hostname, tags: a.tags, dimKey: "", dimLabel: "", value, readingAt: now };
}

// ─── asset_metric ───────────────────────────────────────────────────────────

/**
 * One reading per endpoint (dimensionKey "") — Charon's metrics have no
 * components. An endpoint with no value for the metric (never seen, never
 * evaluated) produces NO reading, which the engine treats as "nothing to judge"
 * (a firing alert stays frozen rather than recovering on absence).
 */
export async function resolveAssetMetricReadings(
  trigger: Extract<Trigger, { type: "asset_metric" }>,
  assets: ScopeAssetRow[],
): Promise<Reading[]> {
  const scoped = applyDeviceFilters(assets, trigger.dimensionFilter);
  if (scoped.length === 0) return [];
  const now = new Date();
  const out: Reading[] = [];
  switch (trigger.metric) {
    case "minutesSinceSeen":
      for (const a of scoped) {
        const v = minutesSince(a.lastSeenAt, now);
        if (v !== null) out.push(readingOf(a, v, now));
      }
      return out;
    case "postureAgeMinutes":
      for (const a of scoped) {
        const v = minutesSince(a.postureAt, now);
        if (v !== null) out.push(readingOf(a, v, now));
      }
      return out;
    case "tagCount":
      for (const a of scoped) out.push(readingOf(a, a.tags.length, now));
      return out;
    case "enforcementDriftCount":
    case "enforcementErrorCount": {
      const status = trigger.metric === "enforcementDriftCount" ? "drift" : "error";
      const counts = await syncCountsFor(scoped.map((a) => a.id));
      // An endpoint no integration enforces has nothing to be in drift: 0 is a
      // true reading (it lets a firing alert recover once the objects are gone).
      for (const a of scoped) out.push(readingOf(a, counts.get(a.id)?.get(status) ?? 0, now));
      return out;
    }
    default:
      return [];
  }
}

// ─── asset_state ────────────────────────────────────────────────────────────

/**
 * One reading per endpoint. `tag` reads the tag NAME the rule asks about when the
 * endpoint holds it and "" when it does not, so `== contractors` and
 * `!= contractors` both compare against the rule's own value.
 */
export async function resolveAssetStateReadings(
  trigger: Extract<Trigger, { type: "asset_state" }>,
  assets: ScopeAssetRow[],
): Promise<Reading[]> {
  const scoped = applyDeviceFilters(assets, trigger.dimensionFilter);
  if (scoped.length === 0) return [];
  const now = new Date();
  const out: Reading[] = [];
  switch (trigger.field) {
    case "status":
      for (const a of scoped) out.push(readingOf(a, a.status, now));
      return out;
    case "postureState":
      for (const a of scoped) if (a.postureState) out.push(readingOf(a, a.postureState, now));
      return out;
    case "hostEnforcementMode":
      for (const a of scoped) if (a.hostEnforcementMode) out.push(readingOf(a, a.hostEnforcementMode, now));
      return out;
    case "hostEnforcementStatus":
      for (const a of scoped) if (a.hostEnforcementStatus) out.push(readingOf(a, a.hostEnforcementStatus, now));
      return out;
    case "userBound":
      for (const a of scoped) out.push(readingOf(a, a.boundUserKey ? "yes" : "no", now));
      return out;
    case "tag": {
      const want = String(trigger.value).toLowerCase();
      for (const a of scoped) {
        const held = a.tags.find((t) => t.toLowerCase() === want);
        out.push(readingOf(a, held ?? "", now));
      }
      return out;
    }
    case "enforcementSyncStatus": {
      const counts = await syncCountsFor(scoped.map((a) => a.id));
      for (const a of scoped) {
        const worst = worstSyncStatus(counts.get(a.id));
        if (worst) out.push(readingOf(a, worst, now));
      }
      return out;
    }
    default:
      return [];
  }
}

/** Polaris's host_metric resolver. Charon keeps no host metric series
 *  (HOST_METRICS is empty), so there is never a host reading. */
export async function resolveHostMetricReading(_trigger: unknown): Promise<Reading | null> {
  return null;
}

// ─── Comparators ────────────────────────────────────────────────────────────

export function readingMeets(trigger: Trigger, value: number | string | boolean | null): boolean {
  if (value === null || value === undefined) return false;
  if (trigger.type === "asset_metric") {
    return typeof value === "number" && compareNum(value, trigger.operator, trigger.threshold);
  }
  if (trigger.type === "asset_state") {
    return compareValue(value, trigger.operator, trigger.value);
  }
  return false;
}

/** The clear-sustain the ENGINE owes, in seconds. Polaris zeroes it on a down
 *  automation whose monitor state machine already served it (polaris rule 36);
 *  Charon has no such state machine, so it is the reset's own sustain. */
export function engineSustainSec(rule: { trigger: Trigger; reset: ResetConfig }): number {
  return rule.reset.sustainSec ?? 0;
}

/**
 * Has a FIRING condition recovered, honoring hysteresis? Without a
 * clearThreshold (or for non-numeric readings) recovery is simply !meets.
 * With one, recovery requires the value to cross the CLEAR threshold: fire at
 * `minutesSinceSeen >= 30` with clearThreshold 10 recovers only below 10;
 * between is the dead band (the alert stays firing so a value hovering at the
 * line can't flap). A null/absent reading counts as recovered (!meets).
 */
export function recoveredMeets(trigger: Trigger, reset: ResetConfig, value: number | string | boolean | null): boolean {
  const meets = readingMeets(trigger, value);
  if (reset.mode !== "auto" || reset.clearThreshold == null) return !meets;
  if (trigger.type !== "asset_metric" || typeof value !== "number") return !meets;
  return !compareNum(value, trigger.operator, reset.clearThreshold);
}

// ─── Threshold / state evaluation ───────────────────────────────────────────

/** The rule-state subset the vanished-state sweep needs. */
export interface SweepStateRow {
  id: string;
  assetId: string | null;
  dimensionKey: string;
  state: string;
  notificationId: string | null;
}
