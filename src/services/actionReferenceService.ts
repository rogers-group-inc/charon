/**
 * src/services/actionReferenceService.ts
 *
 * "What still names this?" for the thing an automation action points at by
 * id: a notification channel (polaris business rule 167, Charon rule 22).
 *
 * A channel id is a plain id inside JSON columns — no foreign key — so
 * deleting the channel left the reference behind and the automation went
 * quiet without a word: a notify action whose channel is gone delivers
 * nothing.
 *
 * This walks EVERY place an action can live, through the one canonical walker
 * (`allRuleActionRefs`): a rule's actions, its rule-level and per-action
 * escalation tiers, each severity band's actions and tiers, the all-clear
 * list, and reset actions with their escalation-reset overrides — on
 * automations AND alert groups, which carry the same shapes. A new action
 * location added to that walker is covered here with no change.
 *
 * Polaris's script, firmware-upgrade, reboot, path-check and custom-widget
 * referrers are not part of Charon (no such objects).
 *
 * Read-only. Two small reads (rules, groups); only called on a delete.
 */

import { prisma } from "../db.js";
import {
  allRuleActionRefs,
  normalizeRuleToV2,
  notifyChannelIds,
  escalatableActionSchema,
  actionSchema,
  type AutomationAction,
  type EscalatableAction,
} from "./notificationTypes.js";

/** Human label of one referrer, ready for an error message. */
export type ActionReferrer = string;

function parseList<T>(raw: unknown, schema: { safeParse: (v: unknown) => { success: boolean; data?: T } }): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const item of raw) {
    const r = schema.safeParse(item);
    if (r.success && r.data !== undefined) out.push(r.data);
  }
  return out;
}

/** One automation or alert group and every action it holds, in ANY location. */
interface ActionHolder {
  kind: "automation" | "alertGroup";
  id: string;
  name: string;
  enabled: boolean;
  actions: AutomationAction[];
}

/** Every automation and alert group with the actions each one holds. Two reads. */
async function loadActionHolders(): Promise<ActionHolder[]> {
  const [rules, groups] = await Promise.all([
    prisma.notificationRule.findMany({
      select: {
        id: true, enabled: true, name: true, trigger: true, targets: true, emailComposition: true, escalation: true, clearBehavior: true,
        clearAfterSec: true, reset: true, actions: true, severityBands: true, bandNotify: true, resetActions: true, repeat: true,
      },
      orderBy: { name: "asc" },
    }),
    prisma.alertGroup.findMany({
      select: { id: true, enabled: true, name: true, actions: true, resetActions: true, escalation: true },
      orderBy: { name: "asc" },
    }),
  ]);

  const out: ActionHolder[] = [];
  for (const r of rules) {
    // normalizeRuleToV2 folds a pre-v2 row's legacy targets into actions, so a
    // rule that has never been re-saved is still walked.
    const v2 = normalizeRuleToV2(r);
    const refs = allRuleActionRefs({
      actions: v2.actions,
      escalation: v2.escalation ?? r.escalation,
      severityBands: v2.severityBands,
      bandNotify: v2.bandNotify,
      resetActions: v2.resetActions,
    });
    out.push({ kind: "automation", id: r.id, name: r.name, enabled: r.enabled, actions: refs.map((ref) => ref.action) });
  }
  for (const g of groups) {
    const refs = allRuleActionRefs({
      actions: parseList<EscalatableAction>(g.actions, escalatableActionSchema),
      escalation: g.escalation,
      resetActions: parseList<AutomationAction>(g.resetActions, actionSchema),
    });
    out.push({ kind: "alertGroup", id: g.id, name: g.name, enabled: g.enabled, actions: refs.map((ref) => ref.action) });
  }
  return out;
}

/**
 * Every automation and alert group with an action, in ANY location, that
 * `match` accepts. Labels read `automation "Name"` / `alert group "Name"`.
 */
export async function findActionReferrers(match: (a: AutomationAction) => boolean): Promise<ActionReferrer[]> {
  const holders = await loadActionHolders();
  return holders
    .filter((h) => h.actions.some(match))
    .map((h) => (h.kind === "automation" ? `automation "${h.name}"` : `alert group "${h.name}"`));
}

/** Everything that would send through this channel: automations and alert
 *  groups with a notify action naming it. */
export function channelReferrers(channelId: string): Promise<ActionReferrer[]> {
  return findActionReferrers((a) => a.type === "notify" && notifyChannelIds(a).includes(channelId));
}

/** One thing an automation names that no longer exists (polaris rule 177). */
export interface BrokenReference {
  kind: "channel";
  /** A sentence for the operator: where it is and what it means. */
  message: string;
}

type BrokenRuleRow = {
  id: string;
  trigger: unknown;
  reset: unknown;
  actions: unknown;
  escalation?: unknown;
  severityBands?: unknown;
  bandNotify?: unknown;
  resetActions?: unknown;
  targets?: unknown;
  emailComposition?: unknown;
  clearBehavior?: unknown;
  clearAfterSec?: unknown;
  repeat?: unknown;
};

/** "Action 1" / "Rule escalation tier 2" / "critical band action 1" → sentence case. */
function sentenceStart(label: string): string {
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : "An action";
}

/**
 * For each automation, the delivery channels it names in ANY action location
 * that no longer exist. The channel delete guard stops new ones; this is how
 * the ones made in a way the guard cannot see (a restore, a SQL edit, an
 * import) are pointed out instead of doing nothing silently.
 *
 * Read-only: one `IN` read for every channel the rows name, never per
 * automation. Rows whose stored actions no longer parse are walked as far as
 * they parse.
 */
export async function brokenReferencesByRule(rules: readonly BrokenRuleRow[]): Promise<Map<string, BrokenReference[]>> {
  const out = new Map<string, BrokenReference[]>();
  if (rules.length === 0) return out;

  type Found = { label: string; id: string };
  const perRule = rules.map((r) => {
    const channels: Found[] = [];
    try {
      const v2 = normalizeRuleToV2(r as never);
      const refs = allRuleActionRefs({
        actions: v2.actions,
        escalation: v2.escalation ?? (r.escalation as never),
        severityBands: v2.severityBands,
        bandNotify: v2.bandNotify,
        resetActions: v2.resetActions,
      });
      for (const ref of refs) {
        const a = ref.action as AutomationAction;
        if (a.type === "notify") for (const id of notifyChannelIds(a)) channels.push({ label: ref.label, id });
      }
    } catch { /* a row that no longer normalizes: nothing to point at here */ }
    return { id: r.id, channels };
  });

  const channelIds = [...new Set(perRule.flatMap((p) => p.channels.map((c) => c.id)))];
  const liveChannels = channelIds.length
    ? new Set((await prisma.notificationChannel.findMany({ where: { id: { in: channelIds } }, select: { id: true } })).map((c) => c.id))
    : new Set<string>();

  for (const p of perRule) {
    const found: BrokenReference[] = [];
    const seen = new Set<string>();
    for (const c of p.channels) {
      if (liveChannels.has(c.id)) continue;
      const message = `${sentenceStart(c.label)} sends to a delivery channel that was deleted, so it sends nothing through it.`;
      if (!seen.has(message)) { seen.add(message); found.push({ kind: "channel", message }); }
    }
    if (found.length) out.set(p.id, found);
  }
  return out;
}

/**
 * The automations list's rows, each carrying `brokenReferences` (empty when
 * nothing is broken). The list route's one call.
 */
export async function withBrokenReferences<T extends BrokenRuleRow>(rules: T[]): Promise<Array<T & { brokenReferences: BrokenReference[] }>> {
  const broken = await brokenReferencesByRule(rules);
  return rules.map((r) => ({ ...r, brokenReferences: broken.get(r.id) ?? [] }));
}

/** "a, b, c, … (+N more)" — the list an error message can carry. */
export function summarizeReferrers(refs: readonly ActionReferrer[], max = 5): string {
  const shown = refs.slice(0, max).join(", ");
  return refs.length > max ? `${shown}, … (+${refs.length - max} more)` : shown;
}
