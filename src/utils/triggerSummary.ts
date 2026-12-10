/**
 * src/utils/triggerSummary.ts — "what fired, and what the reading was", in the
 * same words the automation wizard uses (ported from polaris; Charon rule 22).
 *
 * The wizard's "When should it fire?" step phrases a trigger as
 *
 *     When Minutes since last seen is above 30 min — warning.
 *
 * so the email leads with the same subject and the observed value:
 *
 *     Minutes since last seen is 42 min
 *
 * Pure, and deliberately mirroring `triggerSentence` / `humanDuration` /
 * `AGG_PHRASE` in public/js/automations-wizard.js. The two must agree.
 *
 * Polaris's host-metric, sensor, path-check, custom-widget, table-row,
 * forecast, windowed-ratio and failed-polls phrasings are not part of Charon:
 * every Charon metric is a current-state endpoint reading (triggers.ts).
 */

import { METRIC_META, FIELD_META, CHANGE_TYPE_META } from "../services/notificationTypes.js";

/** "5 minutes" / "1 hour" / "45 seconds" — mirrors the wizard's humanDuration. */
export function humanDuration(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return "";
  if (sec % 3600 === 0) {
    const h = sec / 3600;
    return `${h} ${h === 1 ? "hour" : "hours"}`;
  }
  if (sec % 60 === 0) {
    const m = sec / 60;
    return `${m} ${m === 1 ? "minute" : "minutes"}`;
  }
  return `${sec} seconds`;
}

/** Mirrors `comparatorPhrases` in buildSchemaCatalog + CMP_PHRASE in the wizard. */
const CMP_PHRASE: Record<string, string> = {
  ">": "is above",
  ">=": "is at or above",
  "<": "is below",
  "<=": "is at or below",
  "==": "equals",
  "!=": "is not",
};

const AGG_PHRASE: Record<string, string> = {
  latest: "",
  avg: "avg over",
  median: "median over",
  min: "min over",
  max: "max over",
};

export interface SummarizableTrigger {
  type: string;
  metric?: string;
  field?: string;
  aggregation?: string;
  windowSec?: number;
  /** A COUNT window (rule 22(c) (polaris 66)) — the last N readings that produced a
   *  value. Wins over `windowSec`, which is only its wall-clock mirror here. */
  windowPolls?: number | null;
  operator?: string;
  threshold?: number | string | boolean | null;
  /** asset_state triggers compare against `value`, not `threshold`. */
  value?: number | string | boolean | null;
  dimensionFilter?: Record<string, string | undefined> | null;
  changeType?: string;
  actionPattern?: string;
}

/**
 * The metric's subject phrase, aggregation included:
 *   "Minutes since last seen"
 *   "Fortinet objects in drift (max over 5 minutes)"
 *
 * `dimensionLabel` is the member the reading belongs to, when a caller names one.
 */
export function triggerSubject(trigger: SummarizableTrigger, dimensionLabel?: string | null): string {
  const meta = trigger.metric ? METRIC_META[trigger.metric] : undefined;
  const subject = meta?.label ?? trigger.metric ?? "The condition";
  // A COUNT window is named as READINGS, never as the seconds it also carries
  // (polaris rule 66): `windowSec` is only its wall-clock mirror.
  const countWindow =
    trigger.aggregation && trigger.aggregation !== "latest" &&
    typeof trigger.windowPolls === "number" && trigger.windowPolls > 0
      ? Math.round(trigger.windowPolls)
      : 0;
  const agg = countWindow
    ? ` (${AGG_PHRASE[trigger.aggregation!] ?? trigger.aggregation} the last ${countWindow} readings)`
    : trigger.aggregation && trigger.aggregation !== "latest" && trigger.windowSec
      ? ` (${AGG_PHRASE[trigger.aggregation] ?? trigger.aggregation} ${humanDuration(trigger.windowSec)})`
      : "";
  const on = dimensionLabel ? ` on ${dimensionLabel}` : "";
  return `${subject}${agg}${on}`;
}

/** The unit to print after a value. */
function triggerUnit(trigger: SummarizableTrigger): string {
  return trigger.metric ? METRIC_META[trigger.metric]?.unit ?? "" : "";
}

/** Round for reading, not for precision: "42 min", "93.8". */

function formatValue(value: number | string | boolean | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "string") return value;
  if (!Number.isFinite(value)) return null;
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export interface TriggerSummaryParts {
  trigger: SummarizableTrigger;
  value?: number | string | boolean | null;
  /** The member this reading belongs to, when a caller names one. */
  dimensionLabel?: string | null;
  /** Kept for polaris's call shape; Charon has no sensors, so it is unused. */
  sensorUnit?: string | null;
  /** Event path: the action that actually fired, not the rule's glob. */
  eventAction?: string | null;
  /** Event path: what it happened TO (resource name, else its type). */
  eventResource?: string | null;
}

/**
 * "Minutes since last seen is 42 min".
 *
 * Falls back to just the subject when there's no value to state (an event
 * rule, or a test with nothing currently reported) rather than printing
 * "is —", which reads like a broken template.
 */
export function triggerSummary(parts: TriggerSummaryParts): string {
  const { trigger } = parts;
  if (trigger.type === "event") {
    // Name what actually happened, not the rule's glob: "integration.discovery
    // .failed on Corp AD" beats "An audit event matching integration.*
    // occurred", which is a restatement of the automation, not the event.
    const action = parts.eventAction ?? trigger.actionPattern ?? "an audit event";
    const on = parts.eventResource ? ` on ${parts.eventResource}` : "";
    return `${action}${on}`;
  }
  if (trigger.type === "change") {
    const label = (trigger.changeType ? CHANGE_TYPE_META[trigger.changeType] : null) ?? trigger.changeType ?? "A change";
    return `${label} was detected`;
  }
  if (trigger.type === "composite") {
    return "Several conditions were met together";
  }
  if (trigger.type === "asset_state") {
    // The builder's own label, not the column name: "Endpoint status is
    // offline", never "status is offline". FIELD_META is what the wizard
    // renders from, so the two read alike.
    const label = (trigger.field ? FIELD_META[trigger.field]?.label : null) ?? trigger.field ?? "State";
    const on = parts.dimensionLabel ? ` on ${parts.dimensionLabel}` : "";
    // A tag reading is the tag when the endpoint holds it and blank when not,
    // so "Holds ZTNA tag is contractors" would read wrongly for the absent case.
    if (trigger.field === "tag") {
      const name = formatValue(trigger.value ?? null) ?? "";
      return `Endpoint ${formatValue(parts.value) ? "holds" : "does not hold"} the tag "${name}"`;
    }
    // The READING when we have one; the configured value otherwise (a test
    // with nothing reported still reads as a sentence).
    const v = formatValue(parts.value) ?? formatValue(trigger.value ?? null);
    return v ? `${label}${on} is ${v}` : `${label}${on} changed`;
  }

  const subject = triggerSubject(trigger, parts.dimensionLabel);
  const unit = triggerUnit(trigger);
  const v = formatValue(parts.value);
  if (v === null) {
    // No reading to quote — a test, or an alert whose value didn't survive.
    // State the CONDITION instead, which is what the builder shows: a bare
    // subject is a sentence fragment.
    const thr = formatValue(trigger.threshold ?? null);
    if (thr === null) return subject;
    const cmp = CMP_PHRASE[trigger.operator ?? ""] ?? trigger.operator ?? "meets";
    return `${subject} ${cmp} ${thr}${unit ? ` ${unit}` : ""}`;
  }
  return `${subject} is ${v}${unit ? ` ${unit}` : ""}`;
}

/**
 * The all-clear's form of a `{condition.suffix}`, so a Resolved subject keeps
 * the fire's shape without repeating its problem: " is down" → " is up",
 * " are down" → " are up", anything else → " recovered". Blank stays blank.
 * Pure.
 */
export function recoveredConditionSuffix(suffix: string | null | undefined): string {
  if (!suffix) return "";
  const m = /^ (is|are) down$/.exec(suffix);
  if (m) return ` ${m[1]} up`;
  return " recovered";
}

/**
 * The readable halves of `{metric} = {value} (threshold {threshold})`:
 *   metricLabel      "Minutes since last seen"   (not "minutesSinceSeen")
 *   valueDisplay     "42 min"                    (unit included)
 *   thresholdDisplay "above 30 min"              (the comparison included)
 * Each is "" where the trigger has nothing to say — a composite has no single
 * metric, an event has no threshold — so a template using them never prints
 * a dangling unit.
 */
export function triggerTokenParts(
  trigger: SummarizableTrigger,
  value?: number | string | boolean | null,
): { metricLabel: string; valueDisplay: string; thresholdDisplay: string } {
  const cmp = (op: string | undefined): string => (CMP_PHRASE[op ?? ""] ?? op ?? "").replace(/^is /, "");
  if (trigger.type === "asset_metric") {
    const metricLabel = (trigger.metric ? METRIC_META[trigger.metric]?.label : null) ?? trigger.metric ?? "";
    const unit = triggerUnit(trigger);
    const withUnit = (v: string | null): string => (v === null ? "" : `${v}${unit ? ` ${unit}` : ""}`);
    const thr = formatValue(trigger.threshold ?? null);
    return {
      metricLabel,
      valueDisplay: withUnit(formatValue(value)),
      thresholdDisplay: thr === null ? "" : `${cmp(trigger.operator)} ${withUnit(thr)}`,
    };
  }
  if (trigger.type === "asset_state") {
    const metricLabel = (trigger.field ? FIELD_META[trigger.field]?.label : null) ?? trigger.field ?? "";
    const state = (v: number | string | boolean | null | undefined): string => formatValue(v) ?? "";
    const target = state(trigger.value ?? null);
    // A state reads "is offline" / "is not online", never "equals offline".
    const op = trigger.operator === "==" ? "is" : trigger.operator === "!=" ? "is not" : cmp(trigger.operator);
    return { metricLabel, valueDisplay: state(value), thresholdDisplay: target ? `${op} ${target}` : "" };
  }
  if (trigger.type === "change") {
    return { metricLabel: (trigger.changeType ? CHANGE_TYPE_META[trigger.changeType] : null) ?? trigger.changeType ?? "", valueDisplay: "", thresholdDisplay: "" };
  }
  return { metricLabel: "", valueDisplay: "", thresholdDisplay: "" };
}
