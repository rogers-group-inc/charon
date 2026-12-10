/**
 * tests/unit/automationsWizardSplit.test.ts — the CQ-F051 split of
 * public/js/automations-wizard.js into the core (openAutomationWizard and its
 * module catalogs) plus four pure helper scripts (WIZARD_FILES in
 * ./_automationsWizardSource).
 *
 * The files share page globals and have no module system, so a page is only
 * correct when every page that loads one of them loads all of them, core
 * first, in order — and so does app-panels.js's asset bundle, which lazy-loads
 * the wizard onto any page; when each original top-level function / var is
 * declared exactly once across them; and when evaluating them in page order
 * publishes every window.Polaris* export the list page and the tests read.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import vm from "node:vm";
import { WIZARD_FILES, wizardFileSource } from "./_automationsWizardSource.js";

const PUBLIC = resolve(__dirname, "../../public");
// Charon divergence: Polaris pinned the pre-split declarations in a fixture
// inventory. Charon's wizard dropped the quiet-time step (and gained
// _awDefaultAssetMetric), so the inventory is replaced by the invariant it
// protected — no top-level name is declared in two files — plus the window
// exports the page reads.

const shellName = (s: string) => {
  const m = /^\/js\/([^/?]+\.js)(?:\?.*)?$/.exec(s);
  return m ? m[1] : "";
};
const scriptSrcs = (html: string) => [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((m) => shellName(m[1]));
const topLevel = (src: string, re: RegExp) => [...src.matchAll(re)].map((m) => m[1]);
const FN_RE = /^(?:async )?function ([A-Za-z_$][\w$]*)\(/gm;
const VAR_RE = /^(?:var|const|let) ([A-Za-z_$][\w$]*)/gm;

describe("automation wizard split — pages and the panel bundle", () => {
  const split = new Set<string>(WIZARD_FILES);
  const pages = readdirSync(PUBLIC)
    .filter((f) => f.endsWith(".html"))
    .map((f) => ({ page: f, srcs: scriptSrcs(readFileSync(join(PUBLIC, f), "utf8")) }))
    .filter((p) => p.srcs.some((s) => split.has(s)));

  it("every page that loads the wizard statically carries the whole split", () => {
    expect(pages.map((p) => p.page).sort()).toEqual(
      // Charon has no asset slide-over bundle and no path monitor page.
      ["automations.html"],
    );
  });

  it("every page loads all of them, core first, in order, as one consecutive run", () => {
    for (const { page, srcs } of pages) {
      const at = srcs.indexOf("automations-wizard.js");
      expect(srcs.slice(at, at + WIZARD_FILES.length), page).toEqual([...WIZARD_FILES]);
      expect(srcs.filter((s) => split.has(s)), page).toEqual([...WIZARD_FILES]);
    }
  });



  it("every public/js/automations-wizard*.js is in the split", () => {
    const onDisk = readdirSync(join(PUBLIC, "js")).filter((f) => /^automations-wizard.*\.js$/.test(f)).sort();
    expect(onDisk).toEqual([...WIZARD_FILES].sort());
  });
});

describe("automation wizard split — declarations", () => {
  const perFile = WIZARD_FILES.map((f) => {
    const src = wizardFileSource(f);
    return { file: f, fns: topLevel(src, FN_RE), vars: topLevel(src, VAR_RE) };
  });

  it("no top-level function or var is declared in two of the files", () => {
    const names = perFile.flatMap((p) => [...p.fns, ...p.vars]);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dupes).toEqual([]);
    expect(perFile[0].fns).toContain("openAutomationWizard");
  });

  it("the four helper files are pure: none declares wizard state or calls the wizard", () => {
    for (const { file } of perFile.slice(1)) {
      const src = wizardFileSource(file);
      expect(src, file).not.toMatch(/\bopenAutomationWizard\s*\(/);
      expect(src, file).not.toMatch(/\b_awDraftStash\b|\b_awScripts\b/);
    }
  });
});

describe("automation wizard split — evaluation in page order", () => {
  function evaluate() {
    const ctx: Record<string, unknown> = { document: { addEventListener() {} } };
    ctx.window = ctx;
    vm.createContext(ctx);
    for (const f of WIZARD_FILES) vm.runInContext(wizardFileSource(f), ctx, { filename: f });
    return ctx as Record<string, any>;
  }

  it("evaluates without a load-time ReferenceError", () => {
    expect(() => evaluate()).not.toThrow();
  });

  it("publishes the window exports the list page and the tests read", () => {
    const w = evaluate();
    expect(typeof w.openAutomationWizard).toBe("function");
    expect(typeof w.PolarisAutomationSentences?.make).toBe("function");
    expect(w.PolarisAutomationRecipients).toBeTruthy();
    expect(w.PolarisAutomationDimensions).toBeTruthy();
    expect(w.PolarisTriggerFilters).toBeTruthy();
    for (const f of WIZARD_FILES) for (const n of topLevel(wizardFileSource(f), FN_RE)) expect(typeof w[n], n).toBe("function");
  });
});
