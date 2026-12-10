/**
 * tests/unit/operationNotifyDom.test.ts — the mode-change dialogs' policy
 * helpers (business rule 23; polaris recipientPickerPolicy.test.ts) and the
 * pages that load them. public/js/operation-notify.js is run in a node:vm
 * sandbox over the real recipient-picker.js.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const read = (p: string) => readFileSync(resolve(__dirname, "../../public", p), "utf8");

type Api = {
  policyLocksNotify: (d: unknown) => boolean;
  policyRecipientsText: (d: unknown) => string;
  policyNoteHTML: (d: unknown) => string;
  confirmModeChange: unknown;
  openPolicyModal: unknown;
};
let api: Api;
let sandbox: Record<string, any>;

beforeAll(() => {
  sandbox = { document: {}, requestAnimationFrame: () => 0, setTimeout: () => 0 };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("js/recipient-picker.js"), sandbox);
  vm.runInContext(read("js/operation-notify.js"), sandbox);
  api = sandbox.window.CharonOperationNotify;
});

const defaults = (policy: unknown) => ({
  policy,
  users: [{ id: "u1", username: "alice", displayName: "Alice <A>" }],
  catalog: { roles: [{ id: "r1", name: "Change board" }] },
});

describe("policy helpers", () => {
  it("lock only while required", () => {
    expect(api.policyLocksNotify(null)).toBe(false);
    expect(api.policyLocksNotify(defaults({ required: false, recipients: null }))).toBe(false);
    expect(api.policyLocksNotify(defaults({ required: true, recipients: null }))).toBe(true);
  });

  it("names who the policy adds, by label", () => {
    const d = defaults({ required: true, recipients: { to: { recipientRoles: ["r1"] }, bcc: { recipientUserIds: ["u1"], addresses: ["audit@example.com"] } } });
    expect(api.policyRecipientsText(d)).toBe("To: Change board; Bcc: Alice <A>, audit@example.com");
    expect(api.policyNoteHTML(d)).toContain("Alice &lt;A&gt;");
    expect(api.policyNoteHTML(d)).toContain("every enforcement-mode change");
    expect(api.policyNoteHTML(defaults({ required: false, recipients: null }))).toBe("");
  });

  it("supplies the picker's bare escapeHtml on the app.js layer", () => {
    expect(typeof sandbox.escapeHtml).toBe("function");
    expect(typeof api.confirmModeChange).toBe("function");
    expect(typeof api.openPolicyModal).toBe("function");
  });
});

describe("pages", () => {
  it.each(["endpoints.html", "integrations.html"])("%s loads the picker, then operation-notify.js, before its page script", (page) => {
    const html = read(page);
    const picker = html.indexOf('src="/js/recipient-picker.js"');
    const notify = html.indexOf('src="/js/operation-notify.js"');
    const own = html.indexOf(`src="/js/${page.replace(".html", ".js")}"`);
    expect(picker).toBeGreaterThan(-1);
    expect(notify).toBeGreaterThan(picker);
    expect(own).toBeGreaterThan(notify);
  });

  it("both mode switches go through the dialog and send its notify choice", () => {
    const ep = read("js/endpoints.js");
    const ig = read("js/integrations.js");
    for (const src of [ep, ig]) {
      expect(src).toContain("CharonOperationNotify.confirmModeChange(");
      expect(src).toContain("notify: choice.notify");
    }
    const toggle = ep.slice(ep.indexOf("function toggleEnforcement("), ep.indexOf("function enforcementCell("));
    expect(toggle).not.toContain("confirm(msg)");
    expect(read("endpoints.html")).toContain('id="enfNotifyBtn"');
  });
});
