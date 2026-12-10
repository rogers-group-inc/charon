/**
 * tests/unit/addressBookDom.test.ts — DOM smoke for the address book
 * (public/js/automations-address-book.js, rule 22(l)). Ported from polaris and
 * adapted: no Tags pane, no directory tabs / Adopt, the device filter's value
 * suggestions come from scope-vocabulary.js, and pinning searches
 * GET /contacts/endpoint-search.
 *
 * The module is a plain browser script, so this loads it via eval into a
 * happy-dom Window with the app-shell globals stubbed. It covers the wiring no
 * server test can see:
 *
 *   - the tab table, and the Edit/Delete affordances appearing ONLY on rows the
 *     ownership dimension lets this caller touch (the client mirror of the
 *     route's ownership gate — if this drifts, operators get buttons that 403);
 *   - the STACKED-OVERLAY contract: the picker/editor build their own overlay
 *     at a z-index above the base modal, or opening one from the automation
 *     wizard destroys the wizard's form DOM;
 *   - the picker returning the field it was opened from alongside the chosen
 *     entries, so the caller knows whether they land in To, Cc or Bcc.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const JS = resolve(__dirname, "../../public/js");
const g = globalThis as Record<string, unknown>;
let doc: Window["document"];
let win: InstanceType<typeof Window>;

let contacts: Record<string, unknown>[];
let searchEntries: Record<string, unknown>[];
let deleted: string[];
let created: Record<string, unknown>[];
let updated: Record<string, unknown>[];
let toasts: string[];
let searchCalls: unknown[][];
let endpointSearches: string[];
let previewed: Record<string, unknown>[];
let confirmAnswer = true;
let level = "fullwrite";

const PAGE_HTML = '<div id="contacts-list"></div>';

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

/** Let the module's awaited fetch + render settle. */
function flush(times = 3) {
  let p = Promise.resolve();
  for (let i = 0; i < times; i++) p = p.then(() => new Promise((r) => setTimeout(r, 0)));
  return p;
}

async function settleDebounce() {
  await new Promise((r) => setTimeout(r, 320));
  await flush();
}

function click(el: unknown) {
  (el as { dispatchEvent: (e: unknown) => void }).dispatchEvent(new win.Event("click", { bubbles: true }));
}

function overlays() {
  return Array.from(doc.body.querySelectorAll(".modal-overlay"));
}

type AB = {
  renderTab: () => Promise<void>;
  openEditor: (c: unknown) => Promise<unknown>;
  openPicker: (o: unknown) => Promise<unknown>;
  dynamicEntries: (n?: number) => Array<{ source: string }>;
};
const ab = () => (window as unknown as { PolarisAddressBook: AB }).PolarisAddressBook;

function reloadAddressBook(): void {
  (0, eval)(readFileSync(resolve(JS, "automations-address-book.js"), "utf8"));
}

beforeAll(() => {
  win = new Window();
  doc = win.document;
  g.window = win;
  g.document = doc;
  g.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);

  g.escapeHtml = (s: unknown) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  g.showToast = (msg: string) => { toasts.push(msg); };
  g.showConfirm = async () => confirmAnswer;
  g.permAtLeast = (_key: string, want: string) => {
    const rank: Record<string, number> = { none: 0, read: 1, write: 2, fullwrite: 3 };
    return rank[level] >= rank[want];
  };
  g._trapFocus = () => () => {};
  g._focusFirstIn = () => {};
  // The REAL buildOverlay (settings-ui.js): these tests assert on overlay
  // structure and the z-index rungs, which a stub would trivially satisfy.
  (0, eval)(extractFn(readFileSync(resolve(JS, "settings-ui.js"), "utf8"), "buildOverlay"));
  (win as unknown as Record<string, unknown>).currentUsername = "alice";

  g.api = {
    contacts: {
      list: async (params?: { q?: string; limit?: number; origin?: string }) => {
        const term = String(params?.q ?? "").toLowerCase();
        const matched = term
          ? contacts.filter((c) =>
              String(c.email ?? "").toLowerCase().includes(term) ||
              String(c.name ?? "").toLowerCase().includes(term))
          : contacts;
        const limit = params?.limit ?? 50;
        return {
          contacts: matched.slice(0, limit), total: matched.length, limit, offset: 0,
          directoryVisible: false, directorySyncAvailable: false, directorySources: [],
        };
      },
      get: async (id: string) => ({ contact: contacts.find((c) => c.id === id) ?? null }),
      search: async (...args: unknown[]) => {
        searchCalls.push(args);
        const term = String(args[0] ?? "").toLowerCase();
        return {
          entries: searchEntries.filter((e) => !term ||
            String(e.email ?? "").toLowerCase().includes(term) ||
            String(e.name ?? "").toLowerCase().includes(term)),
        };
      },
      preview: async (body: Record<string, unknown>) => { previewed.push(body); return { matchCount: 0, unmonitoredCount: 0, sample: [] }; },
      filterSchema: async () => ({
        scopeCondition: {
          groupOps: ["and", "or", "none", "notAll"],
          groupOpLabels: { and: "AND", or: "OR", none: "NONE", notAll: "NOT ALL" },
          operatorLabels: { equals: "is equal to", contains: "contains" },
          fields: [
            { field: "hostname", label: "Hostname", ops: ["equals", "contains"], optionsFrom: null },
            { field: "os", label: "Operating system", ops: ["equals", "contains"], optionsFrom: "osPlatforms" },
          ],
          maxDepth: 5,
          maxRules: 100,
        },
        options: { osPlatforms: [{ value: "linux", label: "Linux" }], assetTypes: [{ name: "server", label: "Server" }] },
      }),
      endpointSearch: async (q: string) => {
        endpointSearches.push(q);
        return { endpoints: [{ id: "e1", hostname: "ws-001", ipAddress: "10.0.0.5" }] };
      },
      create: async (body: Record<string, unknown>) => { created.push(body); return { contact: { id: "new", ...body } }; },
      update: async (_id: string, body: Record<string, unknown>) => { updated.push(body); return { contact: { id: _id, ...body } }; },
      delete: async (id: string) => { deleted.push(id); },
    },
  };

  doc.body.innerHTML = PAGE_HTML;
  (0, eval)(readFileSync(resolve(JS, "condition-builder.js"), "utf8"));
  (0, eval)(readFileSync(resolve(JS, "scope-vocabulary.js"), "utf8"));
  reloadAddressBook();
});

beforeEach(() => {
  deleted = [];
  created = [];
  updated = [];
  toasts = [];
  searchCalls = [];
  endpointSearches = [];
  previewed = [];
  confirmAnswer = true;
  level = "fullwrite";
  reloadAddressBook();
  contacts = [
    { id: "c1", email: "mine@example.test", name: "Mine", description: "d1", origin: "manual", assetCondition: null, assetConditionEffective: null, assetFilterUnconvertible: [], assetIds: [], createdBy: "alice" },
    {
      id: "c2", email: "theirs@example.test", name: "Theirs", description: "d2", origin: "manual",
      assetCondition: { op: "and", children: [{ field: "hostname", operator: "contains", value: "prod" }] },
      assetConditionEffective: { op: "and", children: [{ field: "hostname", operator: "contains", value: "prod" }] },
      assetFilterUnconvertible: [], assetIds: ["e1", "e2"], createdBy: "bob",
    },
  ];
  searchEntries = [
    { source: "user", id: "u1", email: "jane@example.test", name: "Jane Doe", description: "Charon user account", kind: "person", pushDevices: 2 },
    { source: "contact", id: "c1", email: "mine@example.test", name: "Mine", description: "d1", kind: "person", owned: true },
  ];
  overlays().forEach((o) => o.remove());
  doc.body.innerHTML = PAGE_HTML;
});

describe("renderTab", () => {
  function peopleRows() {
    return Array.from(doc.querySelectorAll("#ab-tab-results tbody tr"));
  }
  const text = () => (doc.getElementById("contacts-list") as unknown as { textContent: string }).textContent;

  it("renders the contacts with a device summary, and the searchable people beside them", async () => {
    await ab().renderTab();
    await flush();
    // 2 contacts + Jane; the search's own copy of mine@ is deduped away.
    expect(peopleRows()).toHaveLength(3);
    expect(text()).toContain("jane@example.test");
    expect(text().match(/mine@example\.test/g)).toHaveLength(1);
    expect(text()).toContain("1 condition + 2 pinned devices");
    expect(text()).toContain("Charon user");
    expect(text()).toContain("Contact");
  });

  it("has no Tags pane — Charon operators carry no region or scope tags", async () => {
    await ab().renderTab();
    await flush();
    expect(doc.querySelector('[data-ab-ttab="tags"]')).toBeNull();
    expect(doc.getElementById("ab-tab-tags")).toBeNull();
  });

  it("offers All / Charon users / Manual and no directory tab", async () => {
    await ab().renderTab();
    await flush();
    const labels = Array.from(doc.querySelectorAll("#ab-tab-sources [data-ab-source]"))
      .map((b) => (b as unknown as { textContent: string }).textContent.trim());
    expect(labels).toEqual(["All", "Charon users", "Manual"]);
  });

  it("never asks the search for a live directory lookup", async () => {
    await ab().renderTab();
    await flush();
    expect(searchCalls.length).toBeGreaterThan(0);
    for (const args of searchCalls) expect(args.length).toBe(1);
  });

  it("narrows the people list from the search box", async () => {
    await ab().renderTab();
    await flush();
    const box = doc.getElementById("ab-tab-search") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    box.value = "theirs";
    box.dispatchEvent(new win.Event("input", { bubbles: true }));
    await settleDebounce();
    const rows = peopleRows().map((r) => (r as unknown as { textContent: string }).textContent);
    expect(rows.some((t) => t.includes("theirs@example.test"))).toBe(true);
    expect(rows.some((t) => t.includes("mine@example.test"))).toBe(false);
  });

  it("says the address book is empty even when Charon accounts fill the table", async () => {
    contacts = [];
    await ab().renderTab();
    await flush();
    expect(peopleRows().length).toBeGreaterThan(0);
    expect(text()).toMatch(/no contacts yet/i);
  });

  it("at fullwrite offers Edit/Delete on EVERY row", async () => {
    level = "fullwrite";
    await ab().renderTab();
    await flush();
    expect(doc.querySelectorAll("[data-ab-edit]")).toHaveLength(2);
    expect(doc.querySelectorAll("[data-ab-del]")).toHaveLength(2);
  });

  it("at write offers them ONLY on rows the caller created", async () => {
    level = "write";
    await ab().renderTab();
    await flush();
    const edits = Array.from(doc.querySelectorAll("[data-ab-edit]"));
    expect(edits).toHaveLength(1);
    expect((edits[0] as unknown as { getAttribute: (a: string) => string }).getAttribute("data-ab-edit")).toBe("c1");
  });

  it("at read offers neither", async () => {
    level = "read";
    await ab().renderTab();
    await flush();
    expect(doc.querySelectorAll("[data-ab-edit]")).toHaveLength(0);
    expect(doc.querySelectorAll("[data-ab-del]")).toHaveLength(0);
  });

  it("deletes behind a confirm, and not when it is declined", async () => {
    await ab().renderTab();
    await flush();
    confirmAnswer = false;
    click(doc.querySelector('[data-ab-del="c1"]'));
    await flush();
    expect(deleted).toEqual([]);
    confirmAnswer = true;
    click(doc.querySelector('[data-ab-del="c1"]'));
    await flush();
    expect(deleted).toEqual(["c1"]);
  });

  it("counts a user's push browsers and says a contact has no Charon account", async () => {
    await ab().renderTab();
    await flush();
    const rows = peopleRows().map((r) => (r as unknown as { textContent: string }).textContent);
    expect(rows.find((t) => t.includes("Jane Doe"))).toContain("2 devices");
    expect(rows.find((t) => t.includes("Theirs"))).toContain("no Charon account");
  });
});

describe("stacked overlay contract", () => {
  it("the picker builds its OWN overlay above the base modal layer", async () => {
    void ab().openPicker({ field: "cc" });
    await flush();
    const o = overlays();
    expect(o).toHaveLength(1);
    expect((o[0] as unknown as { id: string }).id).not.toBe("modal-overlay");
    expect(Number((o[0] as unknown as { style: { zIndex: string } }).style.zIndex)).toBeGreaterThanOrEqual(1300);
  });

  it("the editor stacks ABOVE the picker so both stay usable", async () => {
    void ab().openPicker({ field: "to" });
    await flush();
    click(doc.querySelector('[data-ab="new"]'));
    await flush(5);
    const z = overlays().map((o) => Number((o as unknown as { style: { zIndex: string } }).style.zIndex));
    expect(z).toHaveLength(2);
    expect(Math.max(...z)).toBeGreaterThan(Math.min(...z));
  });

  it("highlights the field it was opened from without hiding the others", async () => {
    void ab().openPicker({ field: "bcc" });
    await flush();
    expect((doc.querySelector('[data-ab="add-bcc"]') as unknown as { className: string }).className).toContain("btn-primary");
    expect((doc.querySelector('[data-ab="add-to"]') as unknown as { className: string }).className).toContain("btn-secondary");
  });
});

describe("device filter — the shared condition tree", () => {
  async function openEditor(contact: unknown) {
    void ab().openEditor(contact);
    await flush(5);
  }
  const allCb = () => doc.getElementById("ab-all-devices") as unknown as
    { checked: boolean; dispatchEvent: (e: unknown) => void };
  function setAllDevices(on: boolean) {
    const cb = allCb();
    cb.checked = on;
    cb.dispatchEvent(new win.Event("change", { bubbles: true }));
  }
  function save() { click(doc.querySelector('[data-ab="save"]')); }

  it("is the automations Devices control: All devices, checked by default", async () => {
    await openEditor(null);
    expect(allCb().checked).toBe(true);
    expect((doc.getElementById("ab-filter-wrap") as unknown as { style: { display: string } }).style.display).toBe("none");
  });

  it("unchecking reveals the builder with a starter row", async () => {
    await openEditor(null);
    expect(doc.querySelectorAll("#ab-cond-root .scr-row")).toHaveLength(0);
    setAllDevices(false);
    expect(doc.querySelectorAll("#ab-cond-root .scr-row").length).toBeGreaterThan(0);
  });

  it("renders the server's endpoint vocabulary", async () => {
    await openEditor(null);
    setAllDevices(false);
    const fields = Array.from(doc.querySelectorAll("#ab-cond-root .scr-field option"))
      .map((o) => (o as unknown as { value: string }).value);
    expect(fields).toEqual(["hostname", "os"]);
  });

  it("unchecked with an empty filter means pins-only, not all devices", async () => {
    await openEditor(null);
    (doc.getElementById("ab-email") as unknown as { value: string }).value = "bare@example.test";
    setAllDevices(false);
    click(doc.querySelector("#ab-cond-root .scr-remove"));
    save();
    await flush();
    expect(created).toHaveLength(1);
    expect(created[0]!.assetAllDevices).toBeUndefined();
    expect(created[0]!.assetCondition).toBeUndefined();
  });

  it("opens a stored condition into the builder", async () => {
    await openEditor(contacts[1]);
    expect(allCb().checked).toBe(false);
    const vals = Array.from(doc.querySelectorAll("#ab-cond-root .scr-value"))
      .map((i) => (i as unknown as { value: string }).value);
    expect(vals).toContain("prod");
  });

  it("saves the tree as assetCondition", async () => {
    await openEditor(null);
    (doc.getElementById("ab-email") as unknown as { value: string }).value = "new@example.test";
    setAllDevices(false);
    (doc.querySelector("#ab-cond-root .scr-value") as unknown as { value: string }).value = "ws-";
    save();
    await flush();
    expect(created).toHaveLength(1);
    expect(created[0]!.assetCondition).toMatchObject({ op: "and" });
  });

  it("sends the explicit all-devices flag rather than an empty tree", async () => {
    await openEditor(null);
    (doc.getElementById("ab-email") as unknown as { value: string }).value = "noc@example.test";
    save();
    await flush();
    expect(created[0]!.assetAllDevices).toBe(true);
    expect(created[0]!.assetCondition).toBeUndefined();
  });

  it("pins an endpoint through the bounded endpoint search", async () => {
    await openEditor(null);
    const box = doc.getElementById("ab-pin-search") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
    box.value = "ws";
    box.dispatchEvent(new win.Event("input", { bubbles: true }));
    await settleDebounce();
    expect(endpointSearches).toEqual(["ws"]);
    click(doc.querySelector('[data-ab-pin="e1"]'));
    await flush();
    (doc.getElementById("ab-email") as unknown as { value: string }).value = "pin@example.test";
    save();
    await flush();
    expect(created[0]!.assetIds).toEqual(["e1"]);
  });

  it("previews nothing for an address-only contact", async () => {
    await openEditor(null);
    await new Promise((r) => setTimeout(r, 500));
    previewed.length = 0;
    setAllDevices(false);
    click(doc.querySelector("#ab-cond-root .scr-remove"));
    await new Promise((r) => setTimeout(r, 500));
    expect(previewed).toHaveLength(0);
    expect((doc.getElementById("ab-preview") as unknown as { textContent: string }).textContent).toMatch(/address-only/i);
  });
});

describe("picker selection", () => {
  it("resolves the chosen entries with the field the operator dropped them into", async () => {
    const p = ab().openPicker({ field: "to" });
    await flush();
    const cb = doc.querySelector('[data-ab-pick="jane@example.test"]') as unknown as {
      checked: boolean; dispatchEvent: (e: unknown) => void;
    };
    cb.checked = true;
    cb.dispatchEvent(new win.Event("change", { bubbles: true }));
    click(doc.querySelector('[data-ab="add-cc"]'));
    await flush();
    const res = (await p) as { field: string; entries: Array<{ email: string }> };
    expect(res.field).toBe("cc");
    expect(res.entries.map((e) => e.email)).toEqual(["jane@example.test"]);
  });

  it("refuses an empty selection with a toast instead of resolving nothing", async () => {
    void ab().openPicker({ field: "to" });
    await flush();
    click(doc.querySelector('[data-ab="add-to"]'));
    await flush();
    expect(toasts.join(" ")).toMatch(/select at least one/i);
    expect(overlays()).toHaveLength(1);
  });

  it("heads the People list with the responsible-contacts entry, and has no Tags tab", async () => {
    void ab().openPicker({ field: "to" });
    await flush(5);
    const rows = Array.from(doc.querySelectorAll('[data-ab-pane="people"] tbody tr'));
    expect((rows[0] as unknown as { textContent: string }).textContent).toContain("Responsible Contacts");
    expect((rows[1] as unknown as { textContent: string }).textContent).toContain("jane@example.test");
    expect(doc.querySelector('[data-ab-tab="tags"]')).toBeNull();
  });

  it("returns the dynamic entry with its own source", async () => {
    const p = ab().openPicker({ field: "to" });
    await flush(5);
    const cb = doc.querySelector('[data-ab-pick="assetContacts|assetContacts"]') as unknown as {
      checked: boolean; dispatchEvent: (e: unknown) => void;
    };
    cb.checked = true;
    cb.dispatchEvent(new win.Event("change", { bubbles: true }));
    click(doc.querySelector('[data-ab="add-to"]'));
    const res = (await p) as { entries: Array<{ source: string }> };
    expect(res.entries.map((e) => e.source)).toEqual(["assetContacts"]);
  });

  it("offers only the responsible-contacts dynamic entry to the typeahead", () => {
    expect(ab().dynamicEntries(3).map((e) => e.source)).toEqual(["assetContacts"]);
  });

  it("in push mode withholds the contacts entry and + New Contact", async () => {
    void ab().openPicker({ field: "to", mode: "push", pushDevices: { u1: 2 } });
    await flush(5);
    const pane = doc.querySelector('[data-ab-pane="people"]') as unknown as { textContent: string };
    expect(pane.textContent).not.toContain("Responsible Contacts");
    expect(doc.querySelector('[data-ab="new"]')).toBeNull();
    expect(doc.querySelector('[data-ab="add-cc"]')).toBeNull();
  });

  it("resolves null when dismissed", async () => {
    const p = ab().openPicker({ field: "to" });
    await flush();
    click(doc.querySelector(".modal-close"));
    expect(await p).toBeNull();
  });
});
