/**
 * tests/unit/seedBaselineAutomations.test.ts — the baseline-automation seed
 * (ported from polaris's suite, rule 22): every seed body parses through the
 * real ruleInputSchema, the set is gated by its run-once marker (seed-ONCE, so
 * an edited or deleted rule stays that way), every event rule is storm-proofed
 * (a cooldown, and a counterpart or timed reset), and each actionPattern glob
 * is pinned against the action strings Charon's services actually log.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const settings = new Map<string, { key: string; value: unknown }>();
const createdRules: string[] = [];

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: vi.fn(async ({ where }: any) => settings.get(where.key) ?? null),
      upsert: vi.fn(async ({ where, create }: any) => {
        settings.set(where.key, { key: where.key, value: create.value });
        return create;
      }),
    },
  },
}));

vi.mock("../../src/services/notificationRuleService.js", () => ({
  createRule: vi.fn(async (input: { name: string }) => {
    createdRules.push(input.name);
    return { id: `r-${createdRules.length}`, ...input };
  }),
}));

import { ruleInputSchema } from "../../src/services/notificationTypes.js";
import { compileGlob } from "../../src/utils/wildcard.js";
// The event tail's own matcher (notifications/eventTail.ts globToRegExp).
const globToRegExp = (g: string) => compileGlob(g, { ignoreCase: true, questionMark: false });
import {
  seedBaselineAutomations,
  BASELINE_RULES,
  EVENT_BASELINE_RULES,
  MARKER_KEY,
} from "../../src/jobs/seedBaselineAutomations.js";

beforeEach(() => {
  settings.clear();
  createdRules.length = 0;
});

/** Every `action: "…"` literal the server logs, read off src/ once (the ground truth the globs must hit). */
let ACTIONS: Set<string> | null = null;
function loggedActions(): Set<string> {
  if (ACTIONS) return ACTIONS;
  const out = new Set<string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "generated") continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) {
        const src = readFileSync(p, "utf8");
        for (const m of src.matchAll(/action: "([a-z_.]+)"/g)) out.add(m[1]);
        for (const m of src.matchAll(/"(agent\.[a-z]+_failed)"/g)) out.add(m[1]);
      }
    }
  };
  walk(resolve(__dirname, "../../src"));
  ACTIONS = out;
  return out;
}

describe("seedBaselineAutomations", () => {
  it("every seed body parses through the real ruleInputSchema", () => {
    for (const body of [...BASELINE_RULES, ...EVENT_BASELINE_RULES]) {
      const r = ruleInputSchema.safeParse(body);
      expect(r.success, `${(body as { name: string }).name}: ${r.success ? "" : JSON.stringify(r.error.issues)}`).toBe(true);
    }
  });

  it("seeds the whole set once, then never again (an edited or deleted rule stays that way)", async () => {
    const first = await seedBaselineAutomations();
    expect(first.skipped).toBe(false);
    expect(first.created).toBe(BASELINE_RULES.length + EVENT_BASELINE_RULES.length);
    expect(settings.has(MARKER_KEY)).toBe(true);
    const second = await seedBaselineAutomations();
    expect(second).toEqual({ created: 0, skipped: true });
    expect(createdRules.length).toBe(first.created);
  });

  it("names are unique", () => {
    const names = [...BASELINE_RULES, ...EVENT_BASELINE_RULES].map((b) => (b as { name: string }).name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("every event rule is storm-proofed: a cooldown and a reset", () => {
    for (const b of EVENT_BASELINE_RULES as any[]) {
      expect(b.cooldownSec, b.name).toBeGreaterThan(0);
      expect(["event", "timed"]).toContain(b.reset.mode);
    }
  });

  it("every trigger and reset glob matches an action the server actually logs", () => {
    const actions = [...loggedActions()];
    for (const b of EVENT_BASELINE_RULES as any[]) {
      const re = globToRegExp(b.trigger.actionPattern);
      expect(actions.filter((a) => re.test(a)), `${b.name} trigger ${b.trigger.actionPattern}`).not.toEqual([]);
      if (b.reset.mode === "event") {
        const rr = globToRegExp(b.reset.resetEvent.actionPattern);
        expect(actions.filter((a) => rr.test(a)), `${b.name} reset ${b.reset.resetEvent.actionPattern}`).not.toEqual([]);
        // A reset must never match its own trigger, or the alert clears the moment it opens.
        expect(rr.test(b.trigger.actionPattern.replace(/\*/g, "x"))).toBe(false);
      }
    }
  });

  it("the key-mismatch glob reaches exactly the two pin mismatches", () => {
    const b = (EVENT_BASELINE_RULES as any[]).find((r) => r.name === "Pinned key or certificate changed");
    const re = globToRegExp(b.trigger.actionPattern);
    expect([...loggedActions()].filter((a) => re.test(a)).sort()).toEqual(["ssh.host_key.mismatch", "tls.cert.mismatch"]);
  });
});
