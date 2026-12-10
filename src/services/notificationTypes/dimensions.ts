/**
 * src/services/notificationTypes/dimensions.ts — the alertable dimensions (ported from polaris,
 * business rule 22): which metrics and state fields alert per COMPONENT rather than once per
 * endpoint, and triggerIsPerDimension.
 *
 * Charon divergence: polaris alerts per interface / storage mount / sensor / IPsec tunnel /
 * SD-WAN member / path check. A Charon endpoint has no component inventory the engine reads —
 * every Charon metric and state field is ONE reading per endpoint — so the maps are empty and
 * every trigger is whole-endpoint. The maps, the catalog entries that publish them and the
 * predicate stay, so the engine, the reset-tree lookup and the wizard port verbatim and a
 * future per-component reading (e.g. per integration) is one entry here. Polaris's
 * SD-WAN member-IP and interface-tag filter targets are not carried.
 */

import { type Trigger } from "./triggers.js";

/** Which dimensionFilter inputs KEY each asset_metric's readings (none in Charon). */
export const METRIC_DIMENSIONS: Record<string, string[]> = {};

/** Which dimensionFilter inputs apply per asset_state FIELD — the state twin of
 *  METRIC_DIMENSIONS (none in Charon). Device-identifier dimensions are NOT
 *  listed per metric/field — DEVICE_FILTER_DIMENSIONS applies to every leaf. */
export const FIELD_DIMENSIONS: Record<string, string[]> = {};

/**
 * Which asset-STATE fields the engine reports per dimension rather than once
 * per endpoint (none in Charon). Exists so a surface can ask "does this trigger
 * raise one alert per component?", which decides whether a custom reset
 * condition clears one alert or all of them.
 */
export const STATE_FIELD_DIMENSIONS: Record<string, string[]> = {};

/** Does this trigger report one reading PER COMPONENT (rather than one per
 *  endpoint)? The server-side twin of the wizard's `triggerDimensions(tr)`. */
export function triggerIsPerDimension(trigger: Trigger | null | undefined): boolean {
  if (!trigger) return false;
  if (trigger.type === "asset_metric") return (METRIC_DIMENSIONS[trigger.metric] ?? []).length > 0;
  if (trigger.type === "asset_state") return (STATE_FIELD_DIMENSIONS[trigger.field] ?? []).length > 0;
  // A composite already fires once per endpoint (dimensionKey ""), and
  // event/change write no state row at all.
  return false;
}
