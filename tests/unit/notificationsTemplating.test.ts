/**
 * tests/unit/notificationsTemplating.test.ts — own unit suite for
 * src/services/notifications/templating.ts (CQ-T010).
 *
 * Ported from Polaris (Charon business rule 22). The reading context an alert
 * message carries, the follow-up sentences, the default in-app message (single,
 * grouped, automation-folded, composite), and the "does this rule need a
 * template snapshot / the asset detail" switches. Polaris's subnet / path-check
 * / dependency-down / per-core / forecast / quiet-time cases have no Charon
 * counterpart and are not carried. All pure; the notificationTypes helpers run real.
 */

import { describe, it, expect } from "vitest";
import {
  readingContextParts,
  followUpParts,
  applyFollowUpPolicy,
  renderMessage,
  round2,
  ruleWantsContext,
  groupWantsContext,
  groupWantsAssetDetail,
  ruleWantsAssetDetail,
} from "../../src/services/notifications/templating.js";
import type { DbRule, Reading } from "../../src/services/notifications/ruleModel.js";
import { followUpPolicy, type AlertMember } from "../../src/services/notificationTypes.js";

const NOW = new Date("2026-11-14T12:00:00Z");

function rule(extra: Partial<DbRule> = {}): DbRule {
  return {
    id: "r1", name: "Silent endpoint", description: null, severity: "warning",
    trigger: { type: "asset_metric", metric: "minutesSinceSeen", operator: ">=", threshold: 90 } as never,
    scope: {} as never, reset: { mode: "auto" } as never, actions: [],
    cooldownSec: null, messageTemplate: null, emailComposition: null, escalation: null,
    severityBands: null, bandNotify: null, resetActions: null, repeat: null,
    groupByAsset: false, alertGroupId: null,
    ...extra,
  };
}

function reading(extra: Partial<Reading> = {}): Reading {
  return { assetId: "a1", hostname: "ws-01", tags: [], dimKey: "", dimLabel: "", value: 95, ...extra };
}

function member(extra: Partial<AlertMember>): AlertMember {
  return { key: "k", label: "k", ruleId: "r1", ruleName: "Silent endpoint", severity: "warning", joinedAt: NOW.toISOString(), ...extra };
}

const pathOkTrigger = { type: "asset_metric", metric: "pathOk", operator: "==", threshold: 0 } as never;

describe("round2", () => {
  it("rounds to at most two decimals and drops trailing zeros", () => {
    expect(round2(95.456)).toBe("95.46");
    expect(round2(3)).toBe("3");
    expect(round2(0.1 + 0.2)).toBe("0.3");
    expect(round2(-1.234)).toBe("-1.23");
  });
});

describe("readingContextParts", () => {
  it("builds the single-reading context from the trigger and the reading", () => {
    const p = readingContextParts(rule(), reading({ value: 95.456 }), NOW);
    expect(p.asset).toBe("ws-01");
    expect(p.metric).toBe("minutesSinceSeen");
    expect(p.value).toBe("95.46");
    expect(p.threshold).toBe("90");
    expect(p.severity).toBe("warning");
    expect(p.ruleName).toBe("Silent endpoint");
    expect(p.time).toBe(NOW);
    expect(p.dimension).toBe("");
    expect(p.dimensionNoun).toBe("");
    expect(p.dimensionCount).toBe("0");
    expect(typeof p.triggerSummary).toBe("string");
    expect(p.metricLabel).toBeTruthy();
  });

  it("falls back from hostname to assetId to 'host'", () => {
    expect(readingContextParts(rule(), reading({ hostname: null }), NOW).asset).toBe("a1");
    expect(readingContextParts(rule(), reading({ hostname: null, assetId: "" }), NOW).asset).toBe("host");
  });

  it("renders a null reading as n/a and a string reading verbatim", () => {
    expect(readingContextParts(rule(), reading({ value: null }), NOW).value).toBe("n/a");
    const st = rule({ trigger: { type: "asset_state", field: "monitorStatus", operator: "==", value: "down" } as never });
    const p = readingContextParts(st, reading({ value: "down" }), NOW);
    expect(p.value).toBe("down");
    expect(p.metric).toBe("monitorStatus");
    expect(p.threshold).toBe("down");
  });

  it("labels a per-component reading and counts it as one", () => {
    // No Charon metric has components, so the noun is blank — the label and
    // counts still follow the reading.
    const iface = rule();
    const p = readingContextParts(iface, reading({ dimKey: "port12", dimLabel: "port12 (AP-1)" }), NOW);
    expect(p.dimension).toBe("port12 (AP-1)");
    expect(p.dimensionCount).toBe("1");
    expect(p.dimensionFirst).toBe("port12 (AP-1)");
    expect(p.dimensionList).toBe("port12 (AP-1)");
    expect(p.dimensionNoun).toBe("");
  });

  it("names the whole set on a grouped alert, counting only active members", () => {
    const members = [
      member({ key: "port2", label: "port2", severity: "warning" }),
      member({ key: "port10", label: "port10", severity: "critical" }),
      member({ key: "port3", label: "port3", leftAt: NOW.toISOString() }),
    ];
    const p = readingContextParts(rule(), reading({ dimLabel: "port2" }), NOW, undefined, members);
    expect(p.dimension).toBe("port10, port2");
    expect(p.dimensionCount).toBe("2");
    expect(p.dimensionFirst).toBe("port10");
  });

  it("carries the composite summary in {metric} with no value or threshold", () => {
    const comp = rule({ trigger: { type: "composite", op: "and", children: [] } as never });
    const p = readingContextParts(comp, reading(), NOW, { summary: "CPU ≥ 90 (95) and Mem ≥ 80 (85)", conditions: "2 of 2 conditions met" });
    expect(p.metric).toBe("CPU ≥ 90 (95) and Mem ≥ 80 (85)");
    expect(p.value).toBe("");
    expect(p.threshold).toBe("");
    expect(p.conditions).toBe("2 of 2 conditions met");
    expect(readingContextParts(comp, reading(), NOW).metric).toBe("conditions met");
  });

  it("counts the devices on an automation fold, preferring the true span count", () => {
    const members = [
      member({ key: "", label: "h1", assetId: "a1" }),
      member({ key: "", label: "h2", assetId: "a2" }),
      member({ key: "", label: "h1b", assetId: "a1" }),
    ];
    expect(readingContextParts(rule(), reading(), NOW, undefined, members).asset).toBe("2 endpoints");
    const counts = { devices: 80, automations: 1 };
    expect(readingContextParts(rule(), reading(), NOW, undefined, members, counts).asset).toBe("80 endpoints");
  });

});

describe("followUpParts / applyFollowUpPolicy", () => {
  const repeating = rule({
    actions: [{ type: "notify", channelId: "c1" }] as never,
    repeat: { everyMin: 15, stopOn: "acknowledge" } as never,
  });

  it("wraps followUpPolicy's two sentences", () => {
    const p = followUpPolicy(repeating as never, "warning");
    expect(followUpParts(repeating, "warning")).toEqual({ repeatPolicy: p.repeat, escalationPolicy: p.escalation });
    expect(followUpParts(repeating, "warning").repeatPolicy).toMatch(/Reminders every 15 minutes/);
  });

  it("states the automation's own quiet time in the reminder sentence (rule 22(j), polaris 92)", () => {
    const quiet = rule({
      ...repeating,
      quietTime: { windows: [{ version: 1, kind: "recurring", freq: "daily", startTime: "22:00", endTime: "06:00" }], holds: "followUps" },
    });
    expect(followUpParts(quiet, "warning").repeatPolicy).toBe(
      "Reminders every 15 minutes until acknowledged, paused daily 22:00–06:00.",
    );
  });

  it("says nothing for a rule that neither repeats nor escalates", () => {
    expect(followUpParts(rule(), "warning")).toEqual({ repeatPolicy: "", escalationPolicy: "" });
  });

  it("applyFollowUpPolicy writes the same sentences in place and keeps the rest", () => {
    const parts = { asset: "x" } as never as Record<string, unknown>;
    applyFollowUpPolicy(parts as never, repeating, "warning");
    expect(parts.asset).toBe("x");
    expect(parts.repeatPolicy).toBe(followUpParts(repeating, "warning").repeatPolicy);
  });
});

describe("renderMessage", () => {
  const ctx = { asset: "ws-01", metric: "minutesSinceSeen", value: "95", threshold: "90", rule: "Silent endpoint" };

  it("renders the default single-reading sentence", () => {
    expect(renderMessage(rule(), reading(), ctx)).toBe("Silent endpoint: ws-01 — minutesSinceSeen = 95 (threshold 90)");
    expect(renderMessage(rule(), reading({ dimLabel: "port1" }), ctx)).toBe("Silent endpoint: ws-01 [port1] — minutesSinceSeen = 95 (threshold 90)");
  });

  it("renders the operator's own template when it has one, ignoring a blank one", () => {
    expect(renderMessage(rule({ messageTemplate: "{asset} is hot" }), reading(), ctx)).toBe("ws-01 is hot");
    expect(renderMessage(rule({ messageTemplate: "   " }), reading(), ctx)).toBe("Silent endpoint: ws-01 — minutesSinceSeen = 95 (threshold 90)");
  });

  it("states a composite's met-conditions with no threshold artifacts", () => {
    const comp = rule({ trigger: { type: "composite", op: "and", children: [] } as never });
    expect(renderMessage(comp, reading(), { ...ctx, metric: "CPU and Mem", conditions: "2 of 2 conditions met" }))
      .toBe("Silent endpoint: ws-01 — CPU and Mem (2 of 2 conditions met)");
    expect(renderMessage(comp, reading(), { ...ctx, metric: "CPU and Mem" })).toBe("Silent endpoint: ws-01 — CPU and Mem");
  });

  it("names a grouped alert's set and its size", () => {
    const members = [member({ key: "p1", label: "p1" }), member({ key: "p2", label: "p2" })];
    expect(renderMessage(rule(), reading(), ctx, members)).toBe("Silent endpoint: ws-01 [p1, p2] (2) — minutesSinceSeen = 95 (threshold 90)");
    const one = [member({ key: "p1", label: "p1" })];
    expect(renderMessage(rule(), reading(), ctx, one)).toBe("Silent endpoint: ws-01 [p1] — minutesSinceSeen = 95 (threshold 90)");
  });

  it("names an automation fold by its device count and list", () => {
    const members = [member({ key: "", label: "h1", assetId: "a1" }), member({ key: "", label: "h2", assetId: "a2" })];
    expect(renderMessage(rule(), reading(), { ...ctx, asset: "2 endpoints" }, members)).toBe("Silent endpoint: 2 endpoints — h1, h2");
  });

});

describe("ruleWantsContext / groupWantsContext", () => {
  it("is false for a bare rule", () => {
    expect(ruleWantsContext(rule())).toBe(false);
    expect(groupWantsContext(rule())).toBe(false);
  });

  it("is true for an email composition, any escalation chain, or any repeat", () => {
    expect(ruleWantsContext(rule({ emailComposition: { subjectTemplate: "x" } }))).toBe(true);
    expect(ruleWantsContext(rule({ escalation: { stopOn: "acknowledge", tiers: [{ afterMin: 5, actions: [{ type: "event" }] }] } as never }))).toBe(true);
    expect(ruleWantsContext(rule({ repeat: { everyMin: 15, stopOn: "acknowledge" } as never }))).toBe(true);
  });

  it("counts a repeat that lives only on one band's action", () => {
    const r = rule({
      severityBands: [{ severity: "critical", threshold: 99, actions: [{ type: "notify", channelId: "c", repeat: { everyMin: 5, stopOn: "acknowledge" } }] }] as never,
    });
    expect(ruleWantsContext(r)).toBe(true);
  });

  it("snapshots for any alert-group member", () => {
    expect(groupWantsContext(rule({ alertGroupId: "g1" }))).toBe(true);
  });
});

describe("ruleWantsAssetDetail / groupWantsAssetDetail", () => {
  it("is false for a rule with nothing that could quote the device", () => {
    expect(ruleWantsAssetDetail(rule())).toBe(false);
    expect(ruleWantsAssetDetail(rule({ actions: [{ type: "event" }] as never }))).toBe(false);
    expect(groupWantsAssetDetail(rule())).toBe(false);
  });

  it("is true for any notify action (the default email quotes the device)", () => {
    expect(ruleWantsAssetDetail(rule({ actions: [{ type: "notify", channelId: "c" }] as never }))).toBe(true);
  });

  it("is true for an {asset.*} token in the message or an api_call template", () => {
    expect(ruleWantsAssetDetail(rule({ messageTemplate: "{asset.ip} down" }))).toBe(true);
    expect(ruleWantsAssetDetail(rule({ actions: [{ type: "api_call", method: "POST", url: "https://x.example", bodyTemplate: "{asset.os}" }] as never }))).toBe(true);
    expect(ruleWantsAssetDetail(rule({ actions: [{ type: "api_call", method: "POST", url: "https://x.example", bodyTemplate: "{asset}" }] as never }))).toBe(false);
  });

  it("is true whenever the rule wants the context snapshot", () => {
    expect(ruleWantsAssetDetail(rule({ emailComposition: { subjectTemplate: "{asset}" } }))).toBe(true);
  });

  it("is true for any alert-group member", () => {
    expect(groupWantsAssetDetail(rule({ alertGroupId: "g1" }))).toBe(true);
  });
});
