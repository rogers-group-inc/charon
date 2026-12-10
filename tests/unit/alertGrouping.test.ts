/**
 * tests/unit/alertGrouping.test.ts
 *
 * The pure fold layer behind grouped alerts (Polaris business rule 75): one
 * alert may name many contributions, and it ends only when the last of them
 * does. Ported from Polaris; every Charon trigger is whole-endpoint (no
 * per-component dimensions, no subnet fold, no path checks), so the cases for
 * those are gone or inverted.
 *
 * Everything here decides; nothing here touches the database. The engine owns
 * the I/O — whether a contribution is still firing is asked of the
 * NotificationRuleState rows, never of the `members` snapshot these functions
 * fold.
 */

import { describe, it, expect } from "vitest";
import { ruleInputSchema, buildSchemaCatalog, type AlertMember, groupKeyOf, ruleGroupsByAsset, activeMembers, mergeMembers, markMemberLeft, groupSeverity, primaryMember, renderMemberList, triggerCanJoinGroup, alertScopeOf, alertOwnerOf, classifyGroupChanges, describeGroupChanges, memberMatches, automationFoldTarget, WHOLE_GROUP_FOLD_TARGET, wholeGroupSubject, countNoun, foldSpansDevices, ALERT_GROUP_FOLD_BY, queueGroupChanges, refreshMemberContext } from "../../src/services/notificationTypes.js";
import { MAX_GROUP_MEMBERS, GROUP_LABEL_CAP, naturalCompare, mergeGroupChanges } from "../../src/services/notificationTypes/alertGroups.js";
import { triggerIsPerDimension } from "../../src/services/notificationTypes/dimensions.js";

const RULE = "11111111-1111-4111-8111-111111111111";
const RULE_B = "22222222-2222-4222-8222-222222222222";
const T0 = new Date("2026-09-18T10:00:00.000Z");
const T1 = new Date("2026-09-18T10:05:00.000Z");
const T2 = new Date("2026-09-18T10:10:00.000Z");

/** A live contribution, the way the engine hands one to mergeMembers. */
function member(key: string, over: Partial<AlertMember> = {}): AlertMember {
  return {
    key,
    label: over.label ?? key,
    ruleId: over.ruleId ?? RULE,
    ruleName: over.ruleName ?? "PoE fault",
    severity: over.severity ?? "warning",
    joinedAt: over.joinedAt ?? "",
    ...over,
  };
}

describe("groupKeyOf", () => {
  it("scopes the key so a rule fold and a group fold can never collide", () => {
    expect(groupKeyOf("rule", "r1", "a1")).toBe("rule:r1|a1");
    expect(groupKeyOf("grp", "r1", "a1")).toBe("grp:r1|a1");
    expect(groupKeyOf("rule", "r1", "a1")).not.toBe(groupKeyOf("grp", "r1", "a1"));
  });
});

describe("triggerIsPerDimension", () => {
  it("is false for every Charon trigger — each is reported once per endpoint", () => {
    expect(triggerIsPerDimension({ type: "asset_metric", metric: "enforcementDriftCount", operator: ">=", threshold: 1 } as never)).toBe(false);
    expect(triggerIsPerDimension({ type: "asset_state", field: "status", operator: "==", value: "offline" } as never)).toBe(false);
    expect(triggerIsPerDimension({ type: "composite", kind: "asset", condition: { op: "and", children: [] } } as never)).toBe(false);
    expect(triggerIsPerDimension({ type: "event", actionPattern: "agent.*" } as never)).toBe(false);
    expect(triggerIsPerDimension({ type: "change", changeType: "endpoint_enrolled" } as never)).toBe(false);
    expect(triggerIsPerDimension(null)).toBe(false);
  });
});

describe("ruleGroupsByAsset", () => {
  const drift = { type: "asset_metric", metric: "enforcementDriftCount", operator: ">=", threshold: 1 } as never;

  it("a flag that survived on a whole-endpoint trigger never takes the grouping path", () => {
    expect(ruleGroupsByAsset({ groupByAsset: true, trigger: drift })).toBe(false);
    expect(ruleGroupsByAsset({ groupByAsset: false, trigger: drift })).toBe(false);
    expect(ruleGroupsByAsset({ trigger: drift })).toBe(false);
  });
});

describe("mergeMembers", () => {
  it("stamps joinedAt on a first appearance", () => {
    const out = mergeMembers([], [member("port12"), member("port14")], T0);
    expect(out.map((m) => m.key)).toEqual(["port12", "port14"]);
    expect(out.every((m) => m.joinedAt === T0.toISOString())).toBe(true);
  });

  it("keeps the ORIGINAL joinedAt when a contribution is still firing", () => {
    const first = mergeMembers([], [member("port12")], T0);
    const again = mergeMembers(first, [member("port12")], T1);
    expect(again).toHaveLength(1);
    expect(again[0]!.joinedAt).toBe(T0.toISOString());
  });

  it("refreshes the label, severity and value without moving the row", () => {
    const first = mergeMembers([], [member("port12", { label: "port12" }), member("port14")], T0);
    const again = mergeMembers(
      first,
      [member("port12", { label: "port12 (AP-1)", severity: "critical", value: "fault" })],
      T1,
    );
    expect(again.map((m) => m.key)).toEqual(["port12", "port14"]);
    expect(again[0]!.label).toBe("port12 (AP-1)");
    expect(again[0]!.severity).toBe("critical");
    expect(again[0]!.value).toBe("fault");
  });

  it("does NOT drop a stored contribution just because this tick had no reading for it", () => {
    // A collection gap is not a recovery. Departure is stamped on the recovery
    // transition by markMemberLeft, which is the only place that knows.
    const first = mergeMembers([], [member("port12"), member("port14")], T0);
    const again = mergeMembers(first, [member("port12")], T1);
    expect(again.map((m) => m.key)).toEqual(["port12", "port14"]);
    expect(again[1]!.leftAt).toBeUndefined();
  });

  it("treats a re-join as the same contribution returning, clearing leftAt", () => {
    const first = mergeMembers([], [member("port12")], T0);
    const left = markMemberLeft(first, RULE, "port12", T1);
    expect(left[0]!.leftAt).toBe(T1.toISOString());
    const back = mergeMembers(left, [member("port12")], T2);
    expect(back).toHaveLength(1);
    expect(back[0]!.leftAt).toBeUndefined();
    expect(back[0]!.joinedAt).toBe(T0.toISOString());
  });

  it("keeps contributions from two automations about the same component apart", () => {
    const out = mergeMembers(
      [],
      [member("port12", { ruleName: "PoE fault" }), member("port12", { ruleId: RULE_B, ruleName: "Interface down" })],
      T0,
    );
    expect(out).toHaveLength(2);
    expect(out.map((m) => m.ruleName)).toEqual(["PoE fault", "Interface down"]);
  });

  it("caps the snapshot, shedding DEPARTED entries before any live one", () => {
    const departed = Array.from({ length: MAX_GROUP_MEMBERS }, (_, i) =>
      ({ ...member(`old${i}`), joinedAt: T0.toISOString(), leftAt: new Date(T0.getTime() + i * 1000).toISOString() }));
    const out = mergeMembers(departed, [member("live1"), member("live2")], T2);
    expect(out).toHaveLength(MAX_GROUP_MEMBERS);
    expect(out.some((m) => m.key === "live1")).toBe(true);
    expect(out.some((m) => m.key === "live2")).toBe(true);
    // The two oldest departures gave way, not the newest ones.
    expect(out.some((m) => m.key === "old0")).toBe(false);
    expect(out.some((m) => m.key === "old1")).toBe(false);
  });
});

describe("markMemberLeft", () => {
  it("stamps only the named (automation, component) pair", () => {
    const members = mergeMembers(
      [],
      [member("port12"), member("port14"), member("port12", { ruleId: RULE_B })],
      T0,
    );
    const out = markMemberLeft(members, RULE, "port12", T1);
    expect(out[0]!.leftAt).toBe(T1.toISOString());
    expect(out[1]!.leftAt).toBeUndefined();
    expect(out[2]!.leftAt).toBeUndefined(); // same component, different automation
  });

  it("never re-stamps a contribution that already left", () => {
    const members = markMemberLeft(mergeMembers([], [member("port12")], T0), RULE, "port12", T1);
    const again = markMemberLeft(members, RULE, "port12", T2);
    expect(again[0]!.leftAt).toBe(T1.toISOString());
  });
});

describe("groupSeverity", () => {
  it("is the worst of what is STILL wrong", () => {
    const members = mergeMembers(
      [],
      [member("port12", { severity: "warning" }), member("port14", { severity: "critical" })],
      T0,
    );
    expect(groupSeverity(members, "warning")).toBe("critical");
  });

  it("falls back when the only critical contribution has recovered", () => {
    const members = markMemberLeft(
      mergeMembers([], [member("port12", { severity: "warning" }), member("port14", { severity: "critical" })], T0),
      RULE,
      "port14",
      T1,
    );
    expect(groupSeverity(members, "warning")).toBe("warning");
  });

  it("returns the rule's base severity when nothing is active", () => {
    expect(groupSeverity([], "critical")).toBe("critical");
    expect(groupSeverity(null, "notice")).toBe("notice");
  });
});

describe("primaryMember", () => {
  it("leads with the worst severity", () => {
    const members = mergeMembers(
      [],
      [member("port2", { severity: "warning" }), member("port40", { severity: "critical" })],
      T0,
    );
    expect(primaryMember(members)!.key).toBe("port40");
  });

  it("breaks a tie naturally, so port2 precedes port10", () => {
    const members = mergeMembers([], [member("port10"), member("port2")], T0);
    expect(primaryMember(members)!.key).toBe("port2");
  });

  it("is stable across re-renders — the email's chart must not change component", () => {
    const a = mergeMembers([], [member("port2"), member("port10"), member("port7")], T0);
    const b = mergeMembers(a, [member("port7"), member("port2"), member("port10")], T1);
    expect(primaryMember(a)!.key).toBe(primaryMember(b)!.key);
  });

  it("ignores recovered contributions while any remain active", () => {
    const members = markMemberLeft(
      mergeMembers([], [member("port2", { severity: "critical" }), member("port40", { severity: "warning" })], T0),
      RULE,
      "port2",
      T1,
    );
    expect(primaryMember(members)!.key).toBe("port40");
  });

  it("returns null for an empty snapshot", () => {
    expect(primaryMember([])).toBeNull();
    expect(primaryMember(null)).toBeNull();
  });
});

describe("renderMemberList", () => {
  it("names LABELS, never keys — the alert says which port that is", () => {
    const members = mergeMembers([], [member("port12", { label: "port12 (Indoor AP)" })], T0);
    expect(renderMemberList(members)).toBe("port12 (Indoor AP)");
  });

  it("caps and counts the rest", () => {
    const members = mergeMembers([], Array.from({ length: 9 }, (_, i) => member(`port${i + 1}`)), T0);
    const out = renderMemberList(members, 3);
    expect(out).toBe("port1, port2, port3 and 6 more");
  });

  it("defaults to the published cap", () => {
    const members = mergeMembers([], Array.from({ length: GROUP_LABEL_CAP + 2 }, (_, i) => member(`p${i + 1}`)), T0);
    expect(renderMemberList(members)).toMatch(/ and 2 more$/);
  });

  it("leads with the worst contribution", () => {
    const members = mergeMembers(
      [],
      [member("port2", { severity: "warning" }), member("port40", { severity: "critical" })],
      T0,
    );
    expect(renderMemberList(members)).toBe("port40, port2");
  });

  it("names only what is still wrong", () => {
    const members = markMemberLeft(mergeMembers([], [member("port12"), member("port14")], T0), RULE, "port12", T1);
    expect(renderMemberList(members)).toBe("port14");
  });

  it("is empty when everything recovered, so a sentence can drop the clause", () => {
    const members = markMemberLeft(mergeMembers([], [member("port12")], T0), RULE, "port12", T1);
    expect(renderMemberList(members)).toBe("");
  });
});

describe("activeMembers", () => {
  it("excludes departed contributions and tolerates a null snapshot", () => {
    const members = markMemberLeft(mergeMembers([], [member("a"), member("b")], T0), RULE, "a", T1);
    expect(activeMembers(members).map((m) => m.key)).toEqual(["b"]);
    expect(activeMembers(null)).toEqual([]);
  });
});

describe("naturalCompare", () => {
  it("compares digit runs as numbers", () => {
    expect(naturalCompare("port2", "port10")).toBeLessThan(0);
    expect(["port10", "port2", "port1"].sort(naturalCompare)).toEqual(["port1", "port2", "port10"]);
  });
});

describe("validateGrouping (via ruleInputSchema)", () => {
  const rule = (trigger: unknown, groupByAsset = true) => ({
    name: "r", scope: { allAssets: true }, groupByAsset, trigger,
  });
  /** The issue paths a refusal reports, so a 400 points the wizard at the box. */
  const paths = (r: ReturnType<typeof ruleInputSchema.safeParse>) =>
    r.success ? [] : r.error.issues.map((i) => i.path.join("."));

  it("refuses it on every Charon trigger — there is nothing to fold, naming the box", () => {
    const refused = [
      { type: "asset_metric", metric: "enforcementDriftCount", operator: ">=", threshold: 1 },
      { type: "asset_state", field: "status", operator: "==", value: "offline" },
      { type: "composite", kind: "asset", op: "and", children: [
        { type: "asset_metric", metric: "tagCount", operator: "<", threshold: 1 },
        { type: "asset_state", field: "status", operator: "==", value: "online" },
      ] },
      { type: "event", actionPattern: "agent.*" },
    ];
    for (const t of refused) {
      expect(paths(ruleInputSchema.safeParse(rule(t))), JSON.stringify(t)).toContain("groupByAsset");
    }
  });

  it("says WHY, so an operator knows which choice to change", () => {
    const res = ruleInputSchema.safeParse(rule({ type: "asset_metric", metric: "enforcementDriftCount", operator: ">=", threshold: 1 }));
    const msg = res.success ? "" : res.error.issues.find((i) => i.path.join(".") === "groupByAsset")?.message ?? "";
    expect(msg).toMatch(/enforcementDriftCount/);
    expect(msg).toMatch(/already raises one alert per endpoint/);
  });

  it("leaves every un-ticked automation alone", () => {
    const res = ruleInputSchema.safeParse(rule({ type: "asset_metric", metric: "enforcementDriftCount", operator: ">=", threshold: 1 }, false));
    expect(paths(res)).not.toContain("groupByAsset");
  });

  it("defaults to off", () => {
    const res = ruleInputSchema.safeParse({
      name: "r", scope: { allAssets: true },
      trigger: { type: "asset_state", field: "status", operator: "==", value: "offline" },
    });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.groupByAsset).toBe(false);
  });

  it("publishes the capability so a pre-upgrade client renders no checkbox", () => {
    const cat = buildSchemaCatalog() as Record<string, any>;
    expect(cat.alertGrouping?.supported).toBe(true);
    expect(cat.alertGrouping?.labelCap).toBe(GROUP_LABEL_CAP);
  });
});

// ─── Alert groups: folding alerts ACROSS automations ────────────────────────

describe("triggerCanJoinGroup", () => {
  it("admits a COMPOSITE, which the per-rule checkbox refuses", () => {
    // Redundant as a self-fold (it already fires once per endpoint), but a
    // perfectly good whole-endpoint contribution to a group.
    const composite = { type: "composite", kind: "asset", op: "and", children: [] } as never;
    expect(triggerCanJoinGroup(composite)).toBe(true);
    expect(triggerIsPerDimension(composite)).toBe(false);
  });

  it("refuses what could never contribute", () => {
    // event/change: no state row, so the alert could never learn their part
    // in it had ended. A whole-endpoint trigger has nothing to fold per device.
    expect(triggerCanJoinGroup({ type: "asset_state", field: "status", operator: "==", value: "offline" } as never)).toBe(false);
    expect(triggerCanJoinGroup({ type: "event", actionPattern: "agent.*" } as never)).toBe(false);
    expect(triggerCanJoinGroup({ type: "change", changeType: "endpoint_enrolled" } as never)).toBe(false);
    expect(triggerCanJoinGroup(null)).toBe(false);
  });
});

describe("ruleGroupsByAsset with a group", () => {
  const offline = { type: "asset_state", field: "status", operator: "==", value: "offline" } as never;
  const composite = { type: "composite", kind: "asset", op: "and", children: [] } as never;

  it("membership implies the fold for anything that can join", () => {
    expect(ruleGroupsByAsset({ alertGroupId: "g1", trigger: composite })).toBe(true);
    expect(ruleGroupsByAsset({ groupByAsset: false, alertGroupId: "g1", alertGroupFoldBy: "automation", trigger: offline })).toBe(true);
  });

  it("still refuses a member whose trigger could never contribute to its fold", () => {
    expect(ruleGroupsByAsset({ alertGroupId: "g1", alertGroupFoldBy: "device", trigger: offline })).toBe(false);
    expect(ruleGroupsByAsset({ alertGroupId: "g1", alertGroupFoldBy: "automation", trigger: { type: "event", actionPattern: "x" } as never })).toBe(false);
  });
});

describe("alertScopeOf", () => {
  it("keys a group member on the GROUP, so every member folds into one alert", () => {
    expect(alertScopeOf({ id: "r1", alertGroupId: "g1" })).toEqual({ scope: "grp", id: "g1" });
    expect(alertScopeOf({ id: "r1" })).toEqual({ scope: "rule", id: "r1" });
  });

  it("changes the key when a rule joins or leaves, so two episodes cannot collide", () => {
    const solo = alertScopeOf({ id: "r1", alertGroupId: null });
    const joined = alertScopeOf({ id: "r1", alertGroupId: "g1" });
    expect(groupKeyOf(solo.scope, solo.id, "a1")).not.toBe(groupKeyOf(joined.scope, joined.id, "a1"));
  });
});

describe("alertOwnerOf", () => {
  const rule = { id: "r1", name: "PoE fault", severity: "warning", requireAckNote: false, actions: [{ type: "notify" }], escalation: { tiers: [] }, repeat: null, emailComposition: null, resetActions: null, messageTemplate: null };
  const group = { id: "g1", name: "Switch health", enabled: true, requireAckNote: true, actions: [{ type: "notify" }], escalation: null, repeat: { everyMin: 15 }, emailComposition: null, resetActions: null, messageTemplate: null };

  it("hands delivery to the GROUP when there is one", () => {
    const owner = alertOwnerOf({ severity: "warning", rule, alertGroup: group })!;
    expect(owner.kind).toBe("group");
    expect(owner.name).toBe("Switch health");
    expect(owner.requireAckNote).toBe(true);
    expect(owner.repeat).toEqual({ everyMin: 15 });
  });

  it("carries NO severity bands for a group — the alert's severity is its contributions'", () => {
    expect(alertOwnerOf({ severity: "critical", rule: { ...rule, severityBands: [{ threshold: 1, severity: "critical" }] }, alertGroup: group })!.severityBands).toBeNull();
  });

  it("falls back to the automation when the group is DISABLED", () => {
    // A disabled group hands delivery back rather than owning nothing: an
    // alert outliving the switch-off must not lose its escalation entirely.
    const owner = alertOwnerOf({ severity: "warning", rule, alertGroup: { ...group, enabled: false } })!;
    expect(owner.kind).toBe("rule");
    expect(owner.name).toBe("PoE fault");
  });

  it("is the automation when there is no group at all", () => {
    expect(alertOwnerOf({ severity: "warning", rule })!.kind).toBe("rule");
  });

  it("is null when there is neither — a test alert, or a deleted automation", () => {
    expect(alertOwnerOf({ severity: "warning" })).toBeNull();
    expect(alertOwnerOf(null)).toBeNull();
  });
});

// The [UPDATED] email of a grouped alert used to be the first email again plus
// a count — and a port that recovers and faults again inside one alert leaves
// the count unchanged, so the reader saw identical mail with nothing to say why.
describe("classifyGroupChanges", () => {
  it("calls a component never on the alert 'joined'", () => {
    const prev = [{ ...member("port7"), joinedAt: T0.toISOString() }];
    expect(classifyGroupChanges(prev, [member("port8")], T1)).toEqual([{ label: "port8", kind: "joined" }]);
  });

  it("calls a recovered component that faults again 'returned', with how long it was away", () => {
    const prev = markMemberLeft([{ ...member("port7"), joinedAt: T0.toISOString() }], RULE, "port7", T1);
    expect(classifyGroupChanges(prev, [member("port7")], T2)).toEqual([{ label: "port7", kind: "returned", awayMs: 5 * 60_000 }]);
  });

  it("leaves out a component that is still active — it is not a change", () => {
    const prev = [{ ...member("port7"), joinedAt: T0.toISOString() }];
    expect(classifyGroupChanges(prev, [member("port7")], T1)).toEqual([]);
  });

  it("tells two automations' contributions on one port apart", () => {
    const prev = markMemberLeft([{ ...member("port7"), joinedAt: T0.toISOString() }], RULE, "port7", T1);
    expect(classifyGroupChanges(prev, [member("port7", { ruleId: RULE_B })], T2)).toEqual([{ label: "port7", kind: "joined" }]);
  });
});

describe("describeGroupChanges", () => {
  it("is null with nothing to report", () => {
    expect(describeGroupChanges([])).toBeNull();
  });

  it("names a returning port and how long it had recovered", () => {
    expect(describeGroupChanges([{ label: "port7", kind: "returned", awayMs: 32 * 60_000 }])).toEqual({
      sentence: "Update: port7 is in fault again after recovering for 32m.",
      subjectTag: "port7 back",
    });
  });

  it("names new components", () => {
    expect(describeGroupChanges([{ label: "port9", kind: "joined" }, { label: "port10", kind: "joined" }])).toEqual({
      sentence: "Update: port9 and port10 joined this alert.",
      subjectTag: "+port9, +port10",
    });
  });

  it("says who had acknowledged an alert the update re-opened", () => {
    const d = describeGroupChanges([{ label: "port9", kind: "joined" }], { reopenedFrom: "jdoe" });
    expect(d?.sentence).toBe("Update: port9 joined this alert. Re-opened — jdoe had acknowledged it.");
  });

  it("caps the subject tag", () => {
    const many = ["a", "b", "c", "d", "e"].map((label) => ({ label, kind: "joined" as const }));
    expect(describeGroupChanges(many)?.subjectTag).toBe("+a, +b, +c +2 more");
  });

  it("caps the sentence's list at GROUP_LABEL_CAP", () => {
    const many = Array.from({ length: GROUP_LABEL_CAP + 2 }, (_, i) => ({ label: `p${i}`, kind: "joined" as const }));
    expect(describeGroupChanges(many)?.sentence).toMatch(/and 2 more joined this alert\.$/);
  });
});

describe("device identity inside a multi-endpoint fold", () => {
  it("keeps two DEVICES with the same (rule, key) as two members", () => {
    // Both hosts are "down" at dimensionKey "": without the device in the
    // identity, the second would overwrite the first.
    const members = mergeMembers(
      [],
      [member("", { label: "plc-01", assetId: "a1", }),
       member("", { label: "plc-02", assetId: "a2", })],
      T0,
    );
    expect(members).toHaveLength(2);
    expect(activeMembers(members)).toHaveLength(2);
  });

  it("stamps only the device that recovered", () => {
    const members = mergeMembers(
      [],
      [member("", { label: "plc-01", assetId: "a1" }), member("", { label: "plc-02", assetId: "a2" })],
      T0,
    );
    const out = markMemberLeft(members, RULE, "", T1, "a2");
    expect(out[0]!.leftAt).toBeUndefined();
    expect(out[1]!.leftAt).toBe(T1.toISOString());
    expect(renderMemberList(out)).toBe("plc-01");
  });

  it("matches a member without a device on (rule, key) alone, as before", () => {
    expect(memberMatches(member("port12"), RULE, "port12", "any-asset")).toBe(true);
    expect(memberMatches(member("port12", { assetId: "a1" }), RULE, "port12", "a2")).toBe(false);
    expect(memberMatches(member("port12", { assetId: "a1" }), RULE, "port12", "a1")).toBe(true);
    expect(memberMatches(member("port12"), RULE_B, "port12", null)).toBe(false);
  });

  it("re-merges a returning device in place rather than appending it", () => {
    const first = mergeMembers([], [member("", { label: "plc-01", assetId: "a1" })], T0);
    const left = markMemberLeft(first, RULE, "", T1, "a1");
    const back = mergeMembers(left, [member("", { label: "plc-01", assetId: "a1" })], T2);
    expect(back).toHaveLength(1);
    expect(back[0]!.leftAt).toBeUndefined();
  });
});

describe("automation folding (foldBy = automation | deviceAutomation)", () => {
  const offline = { type: "asset_state", field: "status", operator: "==", value: "offline" } as never;
  const drift = { type: "asset_metric", metric: "enforcementDriftCount", operator: ">=", threshold: 1 } as never;

  it("offers the three folds, device first (the default)", () => {
    expect([...ALERT_GROUP_FOLD_BY]).toEqual(["device", "automation", "deviceAutomation"]);
  });

  it("spans endpoints by automation or by endpoint + automation (the whole group), never per endpoint", () => {
    expect(foldSpansDevices("automation")).toBe(true);
    expect(foldSpansDevices("deviceAutomation")).toBe(true);
    expect(foldSpansDevices("subnet")).toBe(false);
    expect(foldSpansDevices("device")).toBe(false);
    expect(foldSpansDevices(null)).toBe(false);
  });

  it("admits a whole-endpoint trigger to every fold that spans endpoints, and refuses it per endpoint", () => {
    expect(triggerCanJoinGroup(offline, "automation")).toBe(true);
    expect(triggerCanJoinGroup(offline, "deviceAutomation")).toBe(true);
    expect(triggerCanJoinGroup(offline, "device")).toBe(false);
    expect(triggerCanJoinGroup(drift, "automation")).toBe(true);
    expect(ruleGroupsByAsset({ alertGroupId: "g1", alertGroupFoldBy: "automation", trigger: offline })).toBe(true);
    expect(ruleGroupsByAsset({ alertGroupId: "g1", alertGroupFoldBy: "deviceAutomation", trigger: offline })).toBe(true);
    expect(ruleGroupsByAsset({ alertGroupId: null, alertGroupFoldBy: "automation", trigger: offline })).toBe(false);
  });

  it("keys every fold apart within one group", () => {
    const keys = [
      groupKeyOf("grp", "g1", "a1"),
      groupKeyOf("grp", "g1", automationFoldTarget(RULE)),
      groupKeyOf("grp", "g1", automationFoldTarget(RULE_B)),
      groupKeyOf("grp", "g1", WHOLE_GROUP_FOLD_TARGET),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[3]).toBe("grp:g1|all");
  });

  it("names a whole-group alert by its automations, else nothing", () => {
    expect(wholeGroupSubject({ devices: 9, automations: 2 })).toBe("2 automations");
    expect(wholeGroupSubject({ devices: 9, automations: 1 })).toBe("");
    expect(countNoun(1, "endpoint")).toBe("1 endpoint");
    expect(countNoun(80, "endpoint")).toBe("80 endpoints");
  });
});

describe("the update cadence (Polaris business rule 75): queued changes", () => {
  it("keys an automation fold by rule, with an optional component split", () => {
    expect(automationFoldTarget(RULE, "chk1")).toBe(`auto:${RULE}/chk1`);
    expect(automationFoldTarget(RULE)).toBe(`auto:${RULE}`);
  });

  it("says what recovered, and tags it in the subject", () => {
    const d = describeGroupChanges([{ label: "pc-02", kind: "recovered" }, { label: "pc-03", kind: "joined" }]);
    expect(d?.sentence).toBe("Update: pc-03 joined this alert; pc-02 recovered.");
    expect(d?.subjectTag).toBe("−pc-02, +pc-03");
  });

  it("names each component once with its latest state", () => {
    expect(mergeGroupChanges([{ label: "a", kind: "joined" }], [{ label: "a", kind: "recovered" }])).toEqual([]);
    expect(mergeGroupChanges([{ label: "a", kind: "recovered" }], [{ label: "a", kind: "joined" }]))
      .toEqual([{ label: "a", kind: "returned" }]);
    expect(mergeGroupChanges([{ label: "a", kind: "joined" }], [{ label: "b", kind: "recovered" }]).map((c) => c.label)).toEqual(["a", "b"]);
  });

  it("queues onto what is stored, keeping who had acknowledged it", () => {
    expect(queueGroupChanges(null, [])).toBeNull();
    const first = queueGroupChanges(null, [{ label: "a", kind: "joined" }], "alice");
    expect(first).toEqual({ changes: [{ label: "a", kind: "joined" }], reopenedFrom: "alice" });
    expect(queueGroupChanges(first, [{ label: "b", kind: "recovered" }])).toEqual({
      changes: [{ label: "a", kind: "joined" }, { label: "b", kind: "recovered" }], reopenedFrom: "alice",
    });
  });

  it("refreshes the stored context's member tokens for an update that has no reading", () => {
    const members = [
      member("c1", { label: "pc-01", assetId: "a1" }),
      member("c1", { label: "pc-02", assetId: "a2", leftAt: T1.toISOString() }),
    ];
    const ctx = { dimension: "pc-01, pc-02", asset: "2 endpoints", "trigger.summary": "Status on pc-01, pc-02 is offline", message: "old" };
    const out = refreshMemberContext(ctx, members, "new message");
    expect(out["dimension"]).toBe("pc-01");
    expect(out["dimension.count"]).toBe("1");
    expect(out["asset"]).toBe("1 endpoint");
    expect(out["trigger.summary"]).toBe("Status on pc-01 is offline");
    expect(out["message"]).toBe("new message");
    expect(ctx["dimension"]).toBe("pc-01, pc-02");
  });

  it("counts a whole-group alert from the true counts, not the capped members", () => {
    const members = [
      member("", { label: "pc-01", assetId: "a1", group: "Fleet", ruleName: "Offline" }),
      member("", { label: "pc-02", assetId: "a2", group: "Fleet", ruleId: RULE_B, ruleName: "Drift" }),
    ];
    const out = refreshMemberContext({ rule: "Offline" }, members, null, { devices: 79, automations: 2 });
    expect(out["asset"]).toBe("2 automations");
    expect(out["dimension.suffix"]).toBe(" · 79 endpoints");
    expect(out["rule"]).toBe("Fleet");
    const single = refreshMemberContext({ rule: "x" }, [members[0]!], null, { devices: 79, automations: 1 });
    expect(single["asset"]).toBe("79 endpoints");
    expect(single["rule"]).toBe("Offline");
  });
});
