/**
 * tests/unit/ruleSchema.test.ts — the automation input schema and read-path
 * normalizer (src/services/notificationTypes/ruleSchema.ts).
 *
 * Ported from Polaris and adapted to Charon's endpoint metrics / state fields.
 * Complements (does not repeat):
 *  - notificationRuleShapeV2.test.ts — normalizeReset legacy folding, the
 *    targets <-> actions round trip, legacyMirrorOfV2, normalizeRuleToV2 over
 *    pre-v2 rows, hysteresis ordering, event / condition reset modes;
 *  - alertGrouping.test.ts — the groupByAsset refusals.
 * New here: the severity-band validators (non-numeric trigger, equality
 * operator, non-increasing severities, per-band equality operator), the
 * repeat-needs-a-notify rule incl. band actions, the tag-condition refusal,
 * the condition-reset caps, the retired event action being stripped,
 * multi-channel expansion into targets and parseSeverityBands. Charon dropped
 * quiet time, down detection, path monitoring and priority tags, so the
 * Polaris cases for those are gone. Pure — no database.
 */

import { describe, it, expect } from "vitest";
import {
  ruleInputSchema,
  previewInputSchema,
  normalizeReset,
  actionsToTargets,
  targetsToNotifyActions,
  legacyMirrorOfV2,
  normalizeRuleToV2,
  parseSeverityBands,
  REPEATABLE_ACTION_TYPES,
} from "../../src/services/notificationTypes/ruleSchema.js";
import type { AutomationAction } from "../../src/services/notificationTypes/actions.js";

const drift = { type: "asset_metric", metric: "enforcementDriftCount", operator: ">", threshold: 5 };
const notify = { type: "notify", channelId: "c1" };
const body = (over: Record<string, unknown> = {}) => ({ name: "r", scope: { allAssets: true }, trigger: drift, ...over });

function issues(input: unknown, schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } } } = ruleInputSchema) {
  const r = schema.safeParse(input);
  return r.success ? [] : r.error!.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}
const messages = (input: unknown) => issues(input).map((i) => i.message).join(" | ");

describe("severity bands", () => {
  it("accepts strictly increasing severities on an ordered numeric trigger", () => {
    expect(issues(body({ severity: "warning", severityBands: [{ threshold: 10, severity: "serious" }, { threshold: 20, severity: "critical" }] }))).toEqual([]);
  });

  it("refuses bands on a non-numeric trigger", () => {
    const t = { type: "asset_state", field: "status", operator: "==", value: "offline" };
    expect(messages(body({ trigger: t, severityBands: [{ threshold: 1, severity: "critical" }] }))).toContain("only to numeric endpoint metric triggers");
  });

  it("refuses bands under an equality operator, on the trigger or on a tier", () => {
    expect(messages(body({ trigger: { ...drift, operator: "==" }, severityBands: [{ threshold: 1, severity: "critical" }] }))).toContain("ordered operator");
    const r = issues(body({ severityBands: [{ threshold: 1, severity: "critical", operator: "!=" }] }));
    expect(r.map((i) => i.path)).toContain("severityBands.0.operator");
  });

  it("refuses a band that is not more severe than the one before it", () => {
    const r = issues(body({ severity: "serious", severityBands: [{ threshold: 10, severity: "warning" }, { threshold: 20, severity: "critical" }] }));
    expect(r.map((i) => i.path)).toEqual(["severityBands.0.severity"]);
    const dup = issues(body({ severity: "warning", severityBands: [{ threshold: 10, severity: "critical" }, { threshold: 20, severity: "critical" }] }));
    expect(dup.map((i) => i.path)).toEqual(["severityBands.1.severity"]);
  });

  it("an empty band list is normalized to null", () => {
    const r = ruleInputSchema.parse(body({ severityBands: [] }));
    expect(r.severityBands).toBeNull();
  });
});

describe("repeat needs a Notify action", () => {
  const repeat = { everyMin: 15 };

  it("refuses a rule-level repeat with no notify anywhere", () => {
    expect(messages(body({ repeat, actions: [] }))).toContain("needs at least one Notify action");
    expect(messages(body({ repeat, actions: [{ type: "api_call", url: "https://example.com/hook", method: "POST" }] }))).toContain("Notify action");
  });

  it("a notify on a severity band counts", () => {
    expect(issues(body({ repeat, actions: [], severityBands: [{ threshold: 20, severity: "critical", actions: [notify] }] }))).toEqual([]);
  });

  it("only notify is repeatable", () => {
    expect([...REPEATABLE_ACTION_TYPES]).toEqual(["notify"]);
  });
});

describe("tag condition", () => {
  const tag = (value: unknown, operator = "==") => ({ type: "asset_state", field: "tag", operator, value });

  it("needs a non-blank string compared with is / is not", () => {
    expect(issues(body({ trigger: tag("finance") }))).toEqual([]);
    expect(issues(body({ trigger: tag("finance", "!=") }))).toEqual([]);
    expect(issues(body({ trigger: tag("   ") })).map((i) => i.path)).toContain("trigger.value");
    expect(issues(body({ trigger: tag(5) })).map((i) => i.path)).toContain("trigger.value");
    expect(issues(body({ trigger: tag("finance", ">=") })).map((i) => i.path)).toContain("trigger.value");
  });

  it("is checked on composite leaves too", () => {
    const t = { type: "composite", kind: "asset", op: "and", children: [tag(""), drift] };
    expect(issues(body({ trigger: t })).map((i) => i.path)).toContain("trigger.children");
  });
});

describe("condition reset tree", () => {
  const leaf = { type: "asset_metric", metric: "enforcementDriftCount", operator: "<", threshold: 1 };

  it("caps depth at 3 and leaves at 10", () => {
    const deep = { op: "and", children: [{ op: "or", children: [{ op: "and", children: [{ op: "or", children: [leaf] }] }] }] };
    expect(messages(body({ reset: { mode: "condition", condition: deep } }))).toContain("nest at most 3 deep");
    const wide = { op: "and", children: [{ op: "or", children: Array(10).fill(leaf) }, leaf] };
    expect(messages(body({ reset: { mode: "condition", condition: wide } }))).toContain("at most 10 conditions per reset tree");
  });

  it("accepts a well-formed condition reset on a continuous trigger", () => {
    expect(issues(body({ reset: { mode: "condition", condition: { op: "and", children: [leaf] } } }))).toEqual([]);
  });

  it("refuses a condition reset on an instantaneous trigger", () => {
    const ev = { type: "event", actionPattern: "integration.*" };
    expect(messages(body({ trigger: ev, reset: { mode: "condition", condition: { op: "and", children: [leaf] } } }))).toContain("continuous condition");
  });
});

describe("clear threshold on non-numeric triggers", () => {
  it("refuses hysteresis on a state trigger", () => {
    const t = { type: "asset_state", field: "status", operator: "==", value: "offline" };
    expect(messages(body({ trigger: t, reset: { mode: "auto", clearThreshold: 1 } }))).toContain("only applies to numeric metric triggers");
  });

  it("refuses it with an equality operator", () => {
    expect(messages(body({ trigger: { ...drift, operator: "==" }, reset: { mode: "auto", clearThreshold: 1 } }))).toContain("cannot be combined with the == operator");
  });
});

describe("the retired event action", () => {
  it("is dropped from actions, band actions and reset actions; an empty reset list becomes null", () => {
    const r = ruleInputSchema.parse(body({
      actions: [{ type: "event" }, notify],
      severityBands: [{ threshold: 20, severity: "critical", actions: [{ type: "event" }] }],
      resetActions: [{ type: "event" }],
    }));
    expect(r.actions).toEqual([notify]);
    expect(r.severityBands?.[0]?.actions).toEqual([]);
    expect(r.resetActions).toBeNull();
  });

  it("an explicit empty actions list is respected, and a legacy body folds targets forward", () => {
    expect(ruleInputSchema.parse(body({ actions: [] })).actions).toEqual([]);
    const legacy = ruleInputSchema.parse(body({ targets: [{ channelId: "c9" }] }));
    expect(legacy.actions).toEqual([{ type: "notify", channelId: "c9", emailComposition: null }]);
  });
});

describe("previewInputSchema", () => {
  it("defaults the name, keeps the edit id and carve-out trigger, and collapses the trigger", () => {
    const r = previewInputSchema.parse({ scope: { allAssets: true }, id: "rule-1", carveOutTrigger: drift });
    expect(r.name).toBe("Draft automation");
    expect(r.id).toBe("rule-1");
    expect(r.trigger).toBeUndefined();
    expect(r.carveOutTrigger).toMatchObject({ type: "asset_metric", metric: "enforcementDriftCount" });
  });
});

describe("rule 22(j) (polaris 92): an automation's own quiet time", () => {
  const NIGHTLY = { version: 1, kind: "recurring", freq: "daily", startTime: "22:00", endTime: "06:00" };
  it("keeps an explicit quietTime; none at all stays null", () => {
    expect(ruleInputSchema.parse(body({ actions: [notify], quietTime: { ignoreGlobal: true } })).quietTime).toEqual({ ignoreGlobal: true });
    expect(ruleInputSchema.parse(body()).quietTime).toBeNull();
  });

  it("refuses an alert-kind filter and unknown severities in an automation's own quiet time", () => {
    expect(issues(body({ quietTime: { windows: [NIGHTLY], alertKinds: ["automation"] } })).length).toBeGreaterThan(0);
    expect(issues(body({ quietTime: { windows: [NIGHTLY], severities: ["fatal"] } })).length).toBeGreaterThan(0);
  });
});

describe("pure helpers", () => {
  it("normalizeReset: an unknown stored mode is manual; legacy auto carries no hysteresis keys", () => {
    expect(normalizeReset({ mode: "bogus" } as never)).toEqual({ mode: "manual" });
    expect(normalizeReset(null, "auto")).toEqual({ mode: "auto" });
    expect(normalizeReset(undefined, "something-else", 60)).toEqual({ mode: "manual" });
    expect(normalizeReset({ mode: "event", resetEvent: { actionPattern: "agent.up" } } as never)).toEqual({ mode: "event", resetEvent: { actionPattern: "agent.up", resourceType: null } });
  });

  it("actionsToTargets expands a multi-channel action to one target per distinct channel", () => {
    const targets = actionsToTargets([{ type: "notify", channelId: "a", channelIds: ["a", "b", "a"], addresses: ["x@example.com"] } as AutomationAction]);
    expect(targets).toEqual([{ channelId: "a", addresses: ["x@example.com"] }, { channelId: "b", addresses: ["x@example.com"] }]);
  });

  it("role recipients survive both directions", () => {
    const actions = targetsToNotifyActions([{ channelId: "a", recipientRoles: ["r1"] } as never], null);
    expect(actions[0]).toMatchObject({ recipientRoles: ["r1"] });
    expect(actionsToTargets(actions)[0]).toMatchObject({ recipientRoles: ["r1"] });
  });

  it("legacyMirrorOfV2: manual / auto keep their mode with no timer", () => {
    expect(legacyMirrorOfV2({ mode: "manual" }, [])).toEqual({ clearBehavior: "manual", clearAfterSec: null, targets: [] });
    expect(legacyMirrorOfV2({ mode: "auto", sustainSec: 60 } as never, []).clearAfterSec).toBeNull();
  });

  it("parseSeverityBands keeps valid bands, drops outgrown ones, null when none survive", () => {
    expect(parseSeverityBands([{ threshold: 1, severity: "critical" }, { threshold: "x", severity: "critical" }])).toEqual([{ threshold: 1, severity: "critical", actions: [] }]);
    expect(parseSeverityBands([{ bogus: true }])).toBeNull();
    expect(parseSeverityBands("nope")).toBeNull();
  });
});

describe("normalizeRuleToV2 read path", () => {
  it("a valid repeat reads back; an unknown key (Polaris's retired quiet blob) reads as never repeats", () => {
    expect(normalizeRuleToV2({ repeat: { everyMin: 15, stopOn: "clear" } }).repeat).toEqual({ everyMin: 15, stopOn: "clear" });
    expect(normalizeRuleToV2({ repeat: { everyMin: 15, quiet: { windows: [] } } }).repeat).toBeNull();
  });

  it("a repeat broken elsewhere still reads as never repeats", () => {
    expect(normalizeRuleToV2({ repeat: { everyMin: 1 } }).repeat).toBeNull();
  });

  it("drops malformed reset actions and bandNotify; empty reset list is null", () => {
    const v = normalizeRuleToV2({ resetActions: [{ type: "bogus" }, notify], bandNotify: { resolvedMode: "nope" } });
    expect(v.resetActions).toEqual([notify]);
    expect(v.bandNotify).toBeNull();
    expect(normalizeRuleToV2({ resetActions: [{ type: "bogus" }] }).resetActions).toBeNull();
  });

  it("an unparseable stored reset falls back to the legacy columns", () => {
    expect(normalizeRuleToV2({ reset: { mode: "nope" }, clearBehavior: "timed", clearAfterSec: 600 }).reset).toEqual({ mode: "timed", afterSec: 600 });
  });

  it("an invalid stored emailComposition is not copied onto folded legacy targets", () => {
    const v = normalizeRuleToV2({ targets: [{ channelId: "c1" }], emailComposition: { subjectTemplate: 42 } });
    expect(v.actions).toEqual([{ type: "notify", channelId: "c1", emailComposition: null }]);
  });
});
