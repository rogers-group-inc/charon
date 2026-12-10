/**
 * tests/unit/automationsWizardDom.test.ts — the automation wizard rendered in
 * happy-dom against the REAL server schema catalog.
 *
 * Trimmed port of polaris's 5.5k-line test of the same name. Polaris's file
 * pins a great deal Charon does not carry (hardware sensors, scripts, reboot
 * booking, the capacity alert hold, the address book, region /
 * tag recipient pills, path checks, poll cadence). What is kept is the spine
 * every Charon automation walks through:
 *
 *   - the modal opens (with every module it reads at assembly loaded — a
 *     missing one reproduces the "wizard silently fails to open" bug);
 *   - seven steps, Name → Devices → Trigger → Reset → Actions → Quiet time →
 *     Summary (the Quiet time step is rule 22(j), polaris 92);
 *   - the Devices step offers Charon's endpoint fields and their live values
 *     (GET /automations/scope-options), not polaris's manufacturer / model;
 *   - the Trigger step offers Charon's three categories and seeds a new rule
 *     with Charon's first endpoint metric;
 *   - the Quiet time step defaults to Off (the global quiet times apply), so a
 *     rule walked to the Summary saves `quietTime: null` in a body the REAL
 *     ruleInputSchema accepts, carrying no polaris-only key;
 *   - view mode (automationManagement:read without write) locks the dialog.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSchemaCatalog, ruleInputSchema } from "../../src/services/notificationTypes.js";
import { wizardSource } from "./_automationsWizardSource.js";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const JS = resolve(__dirname, "../../public/js");
const g = globalThis as Record<string, any>;
let toastErrors: string[] = [];
const savedPayloads: Record<string, unknown>[] = [];
let lastModalOptions: Record<string, unknown> | undefined;

/** Slice one brace-balanced function out of a browser script. */
function extractFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced braces`);
}

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as unknown as T;
const click = (sel: string) => ($<HTMLButtonElement>(sel)).click();
const visibleStep = () => {
  const el = document.querySelector('[id^="aw-step-"].visible');
  return el ? el.id : null;
};

beforeAll(() => {
  g.escapeHtml = (s: unknown) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  g.showToast = (msg: string, kind: string) => { if (kind === "error") { toastErrors.push(msg); if (process.env.WIZ_DEBUG) console.log("TOAST", msg); } };
  g.showConfirm = async () => true;
  g.formatDate = (s: string) => String(s);
  g.permAtLeast = () => true;
  g.closeModal = () => {};
  g.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  g._trapFocus = () => () => {};
  g._focusFirstIn = () => {};
  // Declared by settings-ui.js, which the page loads before automations-ui.js.
  g._modalStepKeyTeardown = null;
  // The REAL view-only lock (settings-ui.js), applied as openModal applies it.
  (0, eval)(extractFn(readFileSync(resolve(JS, "settings-ui.js"), "utf8"), "_lockModalReadOnly"));
  let roTeardown: (() => void) | null = null;
  // Mirror production: ONE #modal-overlay, reused and refilled on every call.
  g.openModal = (title: string, body: string, footer: string, options?: Record<string, unknown>) => {
    lastModalOptions = options;
    if (roTeardown) { roTeardown(); roTeardown = null; }
    let overlay = document.getElementById("modal-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "modal-overlay";
      overlay.innerHTML = '<div class="modal"><div class="modal-header"><h3></h3></div><div class="modal-body"></div><div class="modal-footer"></div></div>';
      document.body.appendChild(overlay);
    }
    overlay.querySelector(".modal-header h3")!.textContent = title;
    overlay.querySelector(".modal-body")!.innerHTML = body;
    overlay.querySelector(".modal-footer")!.innerHTML = footer;
    if (options && options.readOnly) roTeardown = g._lockModalReadOnly(overlay.querySelector(".modal"));
  };
  g.api = {
    automations: {
      create: async (p: Record<string, unknown>) => { savedPayloads.push(p); return { rule: {} }; },
      update: async (_id: string, p: Record<string, unknown>) => { savedPayloads.push(p); return { rule: {} }; },
      schema: async () => ({ ...buildSchemaCatalog(), dimensionPickers: {} }),
      list: async () => [],
      recipientUsers: async () => ({ users: [{ id: "u1", username: "op", displayName: "Op", email: "op@example.com", pushDevices: 0 }] }),
      // fork C's shape: {assetTypes, osPlatforms, managedBy, domains, tags, roles}
      scopeOptions: async () => ({
        assetTypes: ["server", "workstation"],
        osPlatforms: ["linux", "windows"],
        managedBy: ["intune"],
        domains: ["corp.example.com"],
        tags: ["prod", "finance"],
        roles: [{ id: "r1", name: "Operator" }],
      }),
      preview: async () => ({ supported: true, totalEvaluated: 3, meetsCount: 0, matches: [] }),
      dimensionValues: async () => ({ values: [], noun: "values", narrowLabel: "", scopedAssets: 0, sampledAssets: 0, assetsWithData: 0 }),
    },
    deliveryChannels: { list: async () => ({ channels: [{ id: "c1", name: "NOC email", type: "smtp", enabled: true }] }) },
  };
  // Module-scope caches normally owned by automations.js.
  g._ruleSchema = null;
  g._ruleTagList = null;
  g._ruleAssetTypes = null;
  g._ruleChannels = null;
  g._ruleRecipientUsers = null;
  g._looksLikeDeviceId = () => false;
  // Page order: automations-ui, condition-builder, recurrence-editor,
  // quiet-time-editor, scope-vocabulary, recipient-picker, the wizard split.
  for (const f of ["automations-ui.js", "condition-builder.js", "recurrence-editor.js", "quiet-time-editor.js", "scope-vocabulary.js", "recipient-picker.js"]) {
    (0, eval)(readFileSync(resolve(JS, f), "utf8"));
  }
  (0, eval)(wizardSource());
});

describe("automation wizard (Charon)", () => {
  it("opens a seven-step wizard with a Quiet time step", async () => {
    await g.openAutomationWizard(null);
    expect(toastErrors).toEqual([]);
    const steps = Array.from(document.querySelectorAll("#aw-stepper .stepper-step")).map((s) => (s.textContent || "").replace(/^\s*\d+\s*/, "").trim());
    expect(steps).toEqual(["Name", "Devices", "Trigger", "Reset", "Actions", "Quiet time", "Summary"]);
    expect(lastModalOptions).toMatchObject({ wide: true, stepper: true });
    expect(document.querySelector("#aw-step-7")).not.toBeNull();
    expect(visibleStep()).toBe("aw-step-1");
  });

  it("Devices defaults to every endpoint and offers Charon's endpoint fields", async () => {
    ($<HTMLInputElement>("#aw-name")).value = "Silent endpoint";
    click("#aw-next");
    await wait();
    expect(visibleStep()).toBe("aw-step-2");
    const all = $<HTMLInputElement>("#aw-all-assets");
    expect(all.checked).toBe(true);
    all.checked = false;
    all.dispatchEvent(new Event("change", { bubbles: true }));
    const fields = Array.from(document.querySelectorAll("#aw-cond-root .scr-row .scr-field option")).map((o) => (o as HTMLOptionElement).value);
    for (const f of ["assetType", "hostname", "os", "tag", "managedBy", "postureState"]) expect(fields).toContain(f);
    expect(fields).not.toContain("manufacturer");
    expect(fields).not.toContain("model");
  });

  it("suggests live values from scope-options (osPlatforms)", async () => {
    const row = document.querySelector("#aw-cond-root .scr-row")!;
    const field = row.querySelector(".scr-field") as HTMLSelectElement;
    field.value = "os";
    field.dispatchEvent(new Event("change", { bubbles: true }));
    const input = row.querySelector(".scr-value") as HTMLInputElement;
    input.click();
    const items = Array.from(row.querySelectorAll(".aw-suggest.open .aw-suggest-item")).map((i) => i.textContent);
    expect(items).toEqual(["linux", "windows"]);
    // Back to every endpoint so the step validates.
    const all = $<HTMLInputElement>("#aw-all-assets");
    all.checked = true;
    all.dispatchEvent(new Event("change", { bubbles: true }));
  });

  it("Trigger offers Charon's three categories and seeds the first endpoint metric", async () => {
    click("#aw-next");
    await wait();
    expect(toastErrors).toEqual([]);
    expect(visibleStep()).toBe("aw-step-3");
    const cats = Array.from(document.querySelectorAll("#aw-trigger-type option")).map((o) => (o as HTMLOptionElement).value);
    expect(cats).toEqual(["device", "event", "change"]);
    expect(document.querySelector("#aw-step-3")!.innerHTML).toContain("minutesSinceSeen");
  });

  it("walks to the Summary and saves a body the real ruleInputSchema accepts", async () => {
    // A threshold for the seeded leaf, so the Trigger step validates.
    document.querySelectorAll<HTMLInputElement>('#aw-step-3 input[type="number"]').forEach((el) => {
      if (!el.value) { el.value = "30"; el.dispatchEvent(new Event("input", { bubbles: true })); }
    });
    for (let i = 0; i < 4 && visibleStep() !== "aw-step-6"; i++) {
      click("#aw-next");
      await wait();
    }
    expect(toastErrors).toEqual([]);
    expect(visibleStep()).toBe("aw-step-6");
    // The Quiet time step: Off (the global quiet times apply) by default, the
    // editor hidden until "Override Global Quiet Time" is picked.
    expect($<HTMLInputElement>("#aw-quiet-off").checked).toBe(true);
    expect(document.querySelector<HTMLElement>("#aw-quiet-fields")!.hidden).toBe(true);
    expect(document.querySelector("#aw-quiet-fields .qte")).not.toBeNull();
    click("#aw-next");
    await wait();
    expect(visibleStep()).toBe("aw-step-7");
    click("#aw-save");
    await wait(50);
    expect(toastErrors).toEqual([]);
    expect(savedPayloads).toHaveLength(1);
    const body = savedPayloads[0]!;
    expect(body.name).toBe("Silent endpoint");
    expect(body.quietTime).toBeNull();
    expect(body).not.toHaveProperty("severityFromPriorityTag");
    expect(() => ruleInputSchema.parse(body)).not.toThrow();
  });

  it("view mode locks every field and hides Save", async () => {
    const rule = {
      id: "r1", name: "Stale posture", enabled: true, severity: "warning",
      trigger: { type: "asset_metric", metric: "postureAgeMinutes", operator: ">", threshold: 120 },
      scope: { allAssets: true }, reset: { mode: "auto" }, actions: [], cooldownSec: 0,
    };
    await g.openAutomationWizard(rule, { readOnly: true });
    await wait();
    expect(lastModalOptions).toMatchObject({ readOnly: true });
    expect(document.querySelector(".modal")!.classList.contains("modal-readonly")).toBe(true);
    expect(($<HTMLInputElement>("#aw-name")).disabled).toBe(true);
    expect(($<HTMLElement>("#aw-save")).style.display).toBe("none");
  });
});
