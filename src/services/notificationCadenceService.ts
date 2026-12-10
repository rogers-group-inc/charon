/**
 * Notification cadence — how often a reading behind an alert is taken.
 *
 * Polaris resolved a per-device, per-collector poll interval here (monitor
 * settings, SD-WAN sidecars, path checks). Charon has none of that: the
 * engine evaluates current endpoint state on a fixed tick, so every reading
 * shares one cadence. What survives is the per-alert question the alert
 * lifecycle asks (how long to hold a grouped alert's first send — one
 * evaluation interval) and the pure interval summariser the wizard captions
 * can reuse.
 */

/** The engine's evaluation tick, in seconds (the evaluate job runs every 60 s). */
export const EVALUATION_CADENCE_SEC = 60;

/**
 * Pure: modal / min / max of a list of intervals. Ties on the mode go to the
 * SMALLER interval — erring toward telling the operator the alert fires
 * sooner rather than later.
 */
export function summarizeIntervals(values: number[]): { mode: number; min: number; max: number } | null {
  const nums = values.filter((v) => Number.isFinite(v) && v > 0);
  if (!nums.length) return null;
  const counts = new Map<number, number>();
  for (const v of nums) counts.set(v, (counts.get(v) ?? 0) + 1);
  let mode = nums[0]!;
  let best = -1;
  for (const [v, c] of counts) {
    if (c > best || (c === best && v < mode)) { mode = v; best = c; }
  }
  return { mode, min: Math.min(...nums), max: Math.max(...nums) };
}

/**
 * How often the reading behind an alert is re-taken, in seconds. In Charon
 * this is the engine tick for every endpoint and metric; null only when there
 * is no subject at all (the caller then uses its own fallback). The metric and
 * dimension arguments are kept so the lifecycle's call site matches Polaris.
 */
export async function resolveAssetCadenceSec(
  assetId: string | null | undefined,
  _metric?: string | null,
  _dimKey?: string | null,
): Promise<number | null> {
  return assetId ? EVALUATION_CADENCE_SEC : null;
}
