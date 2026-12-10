/**
 * tests/unit/assetsMaintenanceEditMode.test.ts — the Endpoints page's
 * Maintenance modal (public/js/assets-maintenance.js, ported from polaris with
 * its Edit-mode test; business rule 22(k)). Opening a stored schedule renames
 * the editor tab "Edit Schedule" and the banner names who created it; Cancel
 * Edit clears the form; the Schedules list carries a Created by column and
 * hides the controls of a schedule the caller may not change; the filter
 * offers the endpoint vocabulary (no polaris-only fields) and Save posts no
 * polaris-only keys.
 */

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const g = globalThis as Record<string, unknown>;

let win: Window;
let openMaintenanceModal: (opts?: { scheduleId?: string; assetIds?: string[] }) => Promise<void>;
const created: unknown[] = [];

const SCHEDULES = [
  {
    id: "s1", name: "Web tier patching", enabled: true, canEdit: true,
    criteria: { rules: [{ field: "hostname", op: "contains", values: ["web"] }] }, assetIds: [],
    schedule: { kind: "oneshot", startAt: "2026-11-10T20:00", endAt: "2026-11-10T22:00" },
    createdBy: "jsmith", createdAt: "2026-11-01T14:00:00.000Z",
  },
  {
    id: "s2", name: "Someone else's window", enabled: true, canEdit: false,
    criteria: null, assetIds: ["e9"],
    schedule: { kind: "oneshot", startAt: "2026-11-11T20:00", endAt: "2026-11-11T22:00" },
    createdBy: null, createdAt: "2026-01-01T00:00:00.000Z",
  },
];

function renderTabbedBody(prefix: string, tabs: { key: string; label: string; html: string }[]): string {
  return '<div class="page-tabs" id="' + prefix + '-tabs">' +
    tabs.map((t) => '<button type="button" class="page-tab" data-tab="' + t.key + '">' + t.label + "</button>").join("") +
    "</div>" + tabs.map((t) => '<div id="' + prefix + "-tab-" + t.key + '">' + t.html + "</div>").join("");
}

beforeAll(() => {
  win = new Window();
  g.window = win;
  g.document = win.document;
  g.escapeHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
  g.showToast = () => {};
  g.showConfirm = async () => false;
  g.closeModal = () => {};
  g.loadAssets = () => {};
  g.wireModalTabs = () => {};
  g.tabbedBodyHTML = renderTabbedBody;
  g.collectTagCriteria = () => ({ version: 1, match: "all", rules: [{ field: "hostname", op: "contains", values: ["web"] }] });
  g.openModal = (_title: string, body: string, footer: string) => {
    win.document.body.innerHTML = body + footer;
  };
  g.api = {
    maintenanceSchedules: {
      list: async () => ({ schedules: SCHEDULES }),
      preview: async () => ({ total: 0, assets: [] }),
      serverTime: async () => ({ now: "2026-11-01T12:00", timeZone: "UTC" }),
      create: async (body: unknown) => { created.push(body); return { schedule: {} }; },
      update: async () => ({ schedule: {} }),
    },
  };
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/recurrence-editor.js"), "utf8"));
  (0, eval)(readFileSync(resolve(__dirname, "../../public/js/assets-maintenance.js"), "utf8"));
  openMaintenanceModal = (win as unknown as { openMaintenanceModal: typeof openMaintenanceModal }).openMaintenanceModal;
});

beforeEach(() => { win.document.body.innerHTML = ""; created.length = 0; });

const tabLabel = () => win.document.querySelector('#maint-tabs .page-tab[data-tab="create"]')!.textContent;
const el = (id: string) => win.document.getElementById(id) as unknown as
  { value: string; textContent: string; style: { display: string }; click: () => void };

describe("Endpoints Maintenance modal", () => {
  it("a fresh modal's editor tab reads Create Schedule, with the endpoint vocabulary", async () => {
    await openMaintenanceModal();
    expect(tabLabel()).toBe("Create Schedule");
    expect(el("maint-cancel-edit").style.display).toBe("none");
    const fields = Array.from(win.document.querySelectorAll("#maint-rules .maint-rule-field option")).map((o) => (o as unknown as { value: string }).value);
    expect(fields).toEqual(["hostname", "subnet", "os", "osVersion", "assetType", "tag", "domain", "managedBy", "boundUser", "agentVersion"]);
    expect(win.document.getElementById("maint-suppress-children")).toBeNull();
    expect(el("maint-tz-hint").textContent).toContain("Charon server");
  });

  it("opening a schedule renames the tab to Edit Schedule and names its creator", async () => {
    await openMaintenanceModal({ scheduleId: "s1" });
    expect(tabLabel()).toBe("Edit Schedule");
    expect(el("maint-name").value).toBe("Web tier patching");
    expect(el("maint-edit-banner").textContent).toContain("created by jsmith");
    expect(el("maint-save").textContent).toBe("Save Changes");
  });

  it("Cancel Edit clears the form and renames the tab back", async () => {
    await openMaintenanceModal({ scheduleId: "s1" });
    el("maint-cancel-edit").click();
    expect(tabLabel()).toBe("Create Schedule");
    expect(el("maint-name").value).toBe("");
    expect(el("maint-edit-banner").style.display).toBe("none");
  });

  it("the Schedules list has a Created by column and locks a schedule the caller may not change", async () => {
    await openMaintenanceModal();
    await new Promise((r) => setTimeout(r, 10));
    const body = win.document.getElementById("maint-list-body")!;
    const heads = Array.from(body.querySelectorAll("th")).map((th) => th.textContent);
    expect(heads).toContain("Created by");
    expect(heads).not.toContain("Dependents");
    const rows = Array.from(body.querySelectorAll("tbody tr"));
    expect(rows[0]!.querySelector(".maint-delete-btn")).not.toBeNull();
    expect(rows[1]!.querySelector(".maint-delete-btn")).toBeNull();
    expect(rows[1]!.textContent).toContain("Not yours to change");
  });

  it("pinned endpoints prefill the name; Save posts the endpoint body with no polaris-only keys", async () => {
    await openMaintenanceModal({ assetIds: ["e1", "e2"] });
    expect(el("maint-name").value).toBe("Maintenance — 2 endpoints");
    el("maint-save").click();
    await new Promise((r) => setTimeout(r, 10));
    expect(created).toHaveLength(1);
    const body = created[0] as Record<string, unknown>;
    expect(body.assetIds).toEqual(["e1", "e2"]);
    expect(Object.keys(body).sort()).toEqual(["assetIds", "criteria", "enabled", "name", "schedule"]);
  });
});
