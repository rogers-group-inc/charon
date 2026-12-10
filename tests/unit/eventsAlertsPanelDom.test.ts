/**
 * tests/unit/eventsAlertsPanelDom.test.ts — the Events page's Alerts
 * slide-over (public/js/events.js + public/events.html).
 *
 * Ported from polaris's test of the same name. Polaris's panel held discovery
 * conflicts, the reservation push queue and stale reservations; Charon's holds
 * live automation alerts, acknowledged alerts and computed conflicts
 * (enforcement drift / errors, duplicate endpoints). What carries over is the
 * shape being pinned:
 *
 *   - ONE badge for the whole panel, RED when a conflict or a serious /
 *     critical alert is in it, YELLOW when it is only lower-severity alerts —
 *     the reading the sidebar Events dot (app.js refreshConflictDot) shares;
 *   - opening picks the first view that holds something, most urgent first;
 *   - My / All conflicts is kept on the ACCOUNT (PUT /conflicts/scope), and
 *     the badge counts by it;
 *   - each verb is gated on its own permission (alerts:write to acknowledge,
 *     alertClear:write to clear), and a rule that requires an ack note cannot
 *     be acknowledged without one;
 *   - a view the account cannot read is REMOVED from the selector.
 *
 * @vitest-environment happy-dom
 */

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const html = readFileSync(resolve(__dirname, "../../public/events.html"), "utf8");
const js = readFileSync(resolve(__dirname, "../../public/js/events.js"), "utf8");

function slice(src: string, from: string, to: string): string {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`marker not found: ${from} / ${to}`);
  return src.slice(a, b);
}

const button = slice(html, '<button class="btn btn-secondary" id="btn-alerts"', '<button class="btn btn-secondary" id="btn-columns"');
const overlay = slice(html, '<div class="slideover-overlay" id="alerts-overlay">', "<script ");
// The alerts controller is events.js's second IIFE; the first is the log table.
const controller = js.slice(js.indexOf("/**\n * The Alerts panel"));

type Alert = Record<string, unknown>;
interface Fixture {
  live?: Alert[];
  acked?: Alert[];
  conflicts?: Record<string, unknown>[];
  mineConflicts?: Record<string, unknown>[];
  scope?: "all" | "mine";
  perms?: Record<string, string>;
}

const RANK: Record<string, number> = { none: 0, read: 1, write: 2, fullwrite: 3 };

interface Booted {
  calls: string[];
  toasts: string[];
  dotRefreshes: () => number;
}

async function boot(f: Fixture): Promise<Booted> {
  document.body.innerHTML = button + overlay;
  const calls: string[] = [];
  const toasts: string[] = [];
  let scope: "all" | "mine" = f.scope ?? "all";
  let dots = 0;
  const perms = { alerts: "write", alertClear: "write", events: "read", ...(f.perms || {}) };
  const live = (f.live ?? []).slice();
  const acked = (f.acked ?? []).slice();
  const sev = new Set(["serious", "critical"]);
  const g = globalThis as any;
  g.Charon = {
    init: () => Promise.resolve({}),
    escapeHtml: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    toast: (m: string, k: string) => { toasts.push(k + ":" + m); },
    can: (key: string, level: string) => RANK[(perms as Record<string, string>)[key] ?? "none"] >= RANK[level],
  };
  g.refreshConflictDot = () => { dots++; };
  g.formatDateTime = (v: unknown) => String(v);
  g.confirm = () => true;
  g.api = {
    alerts: {
      list: async (q: { acknowledged: string; severity?: string; limit?: number }) => {
        calls.push(`alerts.list:${q.acknowledged}${q.severity ? ":" + q.severity : ""}`);
        const src = q.acknowledged === "true" ? acked : live;
        const rows = q.severity ? src.filter((a) => sev.has(String(a.severity))) : src;
        return { notifications: rows.slice(0, q.limit ?? 200), total: rows.length };
      },
      acknowledge: async (ids: string[], note?: string) => {
        calls.push(`ack:${ids.join(",")}:${note ?? ""}`);
        for (const id of ids) {
          const i = live.findIndex((a) => a.id === id);
          if (i >= 0) acked.push({ ...live.splice(i, 1)[0], acknowledged: true, acknowledgeNote: note });
        }
        return { acknowledged: ids.length };
      },
      clear: async (ids: string[]) => {
        calls.push(`clear:${ids.join(",")}`);
        for (const id of ids) { const i = live.findIndex((a) => a.id === id); if (i >= 0) live.splice(i, 1); }
        return { cleared: ids.length };
      },
    },
    conflicts: {
      count: async () => {
        calls.push(`conflicts.count:${scope}`);
        const rows = scope === "mine" ? (f.mineConflicts ?? []) : (f.conflicts ?? []);
        return { count: rows.length, scope };
      },
      setScope: async (s: "all" | "mine") => { calls.push(`conflicts.setScope:${s}`); scope = s; return { scope }; },
      list: async (q: { mine?: number }) => {
        calls.push(`conflicts.list${q.mine ? ":mine" : ""}`);
        return { conflicts: q.mine ? (f.mineConflicts ?? []) : (f.conflicts ?? []) };
      },
    },
  };
  // The controller waits for DOMContentLoaded; happy-dom has already fired it.
  new Function(controller)();
  document.dispatchEvent(new Event("DOMContentLoaded"));
  await settle();
  return { calls, toasts, dotRefreshes: () => dots };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

const $ = (id: string) => document.getElementById(id) as HTMLElement;

async function openAlerts(): Promise<void> {
  ($("btn-alerts") as HTMLButtonElement).click();
  await settle();
}

function badge(): { shown: boolean; text: string; warning: boolean } {
  const el = $("alerts-badge");
  return { shown: el.style.display === "block", text: el.textContent || "", warning: el.classList.contains("alerts-badge--warning") };
}

function view(): string {
  return ($("alerts-panel-filter") as HTMLSelectElement).value;
}

function optionTexts(): string[] {
  return Array.from(($("alerts-panel-filter") as HTMLSelectElement).options).map((o) => o.textContent || "");
}

const warn = (id: string, extra: Alert = {}): Alert => ({ id, severity: "warning", message: "Endpoint " + id + " silent", assetId: "ep-" + id, assetHostname: "host-" + id, triggeredAt: "2026-12-01T10:00:00Z", rule: { name: "Silent endpoint" }, members: [], ...extra });
const crit = (id: string, extra: Alert = {}): Alert => warn(id, { severity: "critical", ...extra });

beforeEach(() => { document.body.innerHTML = ""; });

describe("Events Alerts panel — markup", () => {
  it("offers exactly the three views, each carrying its bare label", () => {
    const opts = [...overlay.matchAll(/<option value="([^"]+)" data-label="([^"]+)"/g)].map((m) => m[1] + "=" + m[2]);
    expect(opts).toEqual(["alerts=Alerts", "acknowledged=Acknowledged", "conflicts=Conflicts"]);
  });

  it("has no conflict STATUS selector — conflicts are computed and end when fixed", () => {
    expect(html).not.toContain('id="alerts-conflict-status"');
  });

  it("keeps the TableSF event log beside the panel", () => {
    expect(html).toContain('id="events-table"');
    expect(js).toContain("new TableSF(");
  });

  it("loads the Components modal before events.js", () => {
    expect(html.indexOf("/js/alert-members-modal.js")).toBeGreaterThan(0);
    expect(html.indexOf("/js/alert-members-modal.js")).toBeLessThan(html.indexOf("/js/events.js"));
  });
});

describe("Events Alerts panel — badge", () => {
  it("is hidden with nothing live", async () => {
    await boot({});
    expect(badge().shown).toBe(false);
  });

  it("is YELLOW when the only signal is lower-severity live alerts", async () => {
    await boot({ live: [warn("a"), warn("b")] });
    expect(badge()).toEqual({ shown: true, text: "2", warning: true });
  });

  it("is RED once a serious or critical alert is live", async () => {
    await boot({ live: [warn("a"), crit("b")] });
    expect(badge()).toEqual({ shown: true, text: "2", warning: false });
  });

  it("is RED for a conflict alone, and counts it", async () => {
    await boot({ conflicts: [{ kind: "duplicate_endpoint", message: "Two endpoints share a hostname" }] });
    expect(badge()).toEqual({ shown: true, text: "1", warning: false });
  });

  it("refreshes the sidebar dot whenever it repaints, so the two never disagree", async () => {
    const b = await boot({ live: [warn("a")] });
    expect(b.dotRefreshes()).toBeGreaterThan(0);
  });

  it("names every view's count in the selector", async () => {
    await boot({ live: [warn("a")], acked: [warn("x"), warn("y")], conflicts: [{ kind: "enforcement" }] });
    expect(optionTexts()).toEqual(["Alerts (1)", "Acknowledged (2)", "Conflicts (1)"]);
  });
});

describe("Events Alerts panel — opening", () => {
  it("opens on Conflicts when one is pending, ahead of live alerts", async () => {
    await boot({ live: [crit("a")], conflicts: [{ kind: "enforcement" }] });
    await openAlerts();
    expect(view()).toBe("conflicts");
    expect($("alerts-conflict-scope").style.display).toBe("");
  });

  it("opens on Alerts when only alerts are live, and hides the scope selector", async () => {
    const b = await boot({ live: [warn("a")] });
    await openAlerts();
    expect(view()).toBe("alerts");
    expect($("alerts-conflict-scope").style.display).toBe("none");
    expect(b.calls).toContain("alerts.list:false");
  });

  it("lists live alerts most severe first", async () => {
    await boot({ live: [warn("a"), crit("b")] });
    await openAlerts();
    const ids = Array.from(document.querySelectorAll("[data-alert-id]")).map((e) => e.getAttribute("data-alert-id"));
    expect(ids).toEqual(["b", "a"]);
  });

  it("links an alert's endpoint to the Endpoints page", async () => {
    await boot({ live: [warn("a")] });
    await openAlerts();
    const a = document.querySelector('[data-alert-id="a"] a') as HTMLAnchorElement;
    expect(a.getAttribute("href")).toBe("/endpoints.html?id=ep-a");
    expect(a.textContent).toBe("host-a");
  });

  it("closes on Escape", async () => {
    await boot({ live: [warn("a")] });
    await openAlerts();
    expect($("alerts-overlay").classList.contains("open")).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect($("alerts-overlay").classList.contains("open")).toBe(false);
  });
});

describe("Events Alerts panel — verbs", () => {
  it("acknowledges with the operator's note, then repaints", async () => {
    const b = await boot({ live: [warn("a")] });
    await openAlerts();
    (document.querySelector('[data-alert-action="ack"]') as HTMLButtonElement).click();
    await settle();
    ($("ack-note-input") as HTMLTextAreaElement).value = "  rebooted the agent  ";
    ($("ack-note-ok") as HTMLButtonElement).click();
    await settle();
    expect(b.calls).toContain("ack:a:rebooted the agent");
    expect(document.querySelector('[data-alert-id="a"]')).toBeNull();
  });

  it("refuses a blank note when the rule requires one", async () => {
    const b = await boot({ live: [warn("a", { rule: { name: "R", requireAckNote: true } })] });
    await openAlerts();
    (document.querySelector('[data-alert-action="ack"]') as HTMLButtonElement).click();
    await settle();
    expect(document.querySelector('label[for="ack-note-input"]')!.textContent).toBe("Note (required)");
    ($("ack-note-ok") as HTMLButtonElement).click();
    await settle();
    expect(b.calls.some((c) => c.startsWith("ack:"))).toBe(false);
    expect($("ack-note-error").style.display).toBe("");
  });

  it("cancelling the note acknowledges nothing", async () => {
    const b = await boot({ live: [warn("a")] });
    await openAlerts();
    (document.querySelector('[data-alert-action="ack"]') as HTMLButtonElement).click();
    await settle();
    ($("ack-note-cancel") as HTMLButtonElement).click();
    await settle();
    expect(b.calls.some((c) => c.startsWith("ack:"))).toBe(false);
  });

  it("clears after confirmation", async () => {
    const b = await boot({ live: [warn("a")] });
    await openAlerts();
    (document.querySelector('[data-alert-action="clear"]') as HTMLButtonElement).click();
    await settle();
    expect(b.calls).toContain("clear:a");
  });

  it("hides Acknowledge below alerts:write and Clear below alertClear:write", async () => {
    await boot({ live: [warn("a")], perms: { alerts: "read", alertClear: "none" } });
    await openAlerts();
    expect(document.querySelector('[data-alert-action="ack"]')).toBeNull();
    expect(document.querySelector('[data-alert-action="clear"]')).toBeNull();
  });

  it("honours the server's per-alert canAcknowledge / canClear", async () => {
    await boot({ live: [warn("a", { canAcknowledge: false, canClear: false })] });
    await openAlerts();
    expect(document.querySelector('[data-alert-action="ack"]')).toBeNull();
    expect(document.querySelector('[data-alert-action="clear"]')).toBeNull();
  });

  it("offers Components only for a grouped alert", async () => {
    (globalThis as any).PolarisAlertMembers = { open: () => {} };
    await boot({ live: [warn("a", { members: [{ id: "m1" }, { id: "m2" }] }), warn("b", { members: [{ id: "m3" }] })] });
    await openAlerts();
    expect(document.querySelector('[data-alert-id="a"] [data-alert-action="members"]')!.textContent).toBe("Components (2)");
    expect(document.querySelector('[data-alert-id="b"] [data-alert-action="members"]')).toBeNull();
  });

  it("shows who acknowledged, when, and the note on the Acknowledged view", async () => {
    await boot({ acked: [warn("x", { acknowledged: true, acknowledgedBy: "operator1", acknowledgedAt: "2026-12-02", acknowledgeNote: "fixed <it>" })] });
    await openAlerts();
    const sel = $("alerts-panel-filter") as HTMLSelectElement;
    sel.value = "acknowledged";
    sel.dispatchEvent(new Event("change"));
    await settle();
    const card = document.querySelector('[data-alert-id="x"]')!;
    expect(card.textContent).toContain("Acknowledged by operator1");
    expect(card.querySelector(".alert-card-note")!.innerHTML).toBe("fixed &lt;it&gt;");
    expect(card.querySelector('[data-alert-action="ack"]')).toBeNull();
  });
});

describe("Events Alerts panel — conflicts", () => {
  it("links an enforcement conflict to its integration and a duplicate to each endpoint", async () => {
    await boot({
      conflicts: [
        { kind: "enforcement", integrationId: "i1", integrationName: "Lab FortiGate", message: "3 objects drifted" },
        { kind: "duplicate_endpoint", endpoints: [{ id: "e1", hostname: "ws-01" }, { id: "e2", hostname: "ws-01" }], message: "Two endpoints share a hostname" },
      ],
    });
    await openAlerts();
    const hrefs = Array.from(document.querySelectorAll(".conflict-card-actions a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/integrations.html?id=i1", "/endpoints.html?id=e1", "/endpoints.html?id=e2"]);
  });

  it("keeps My / All on the account, and the badge counts by it", async () => {
    const b = await boot({
      conflicts: [{ kind: "enforcement" }, { kind: "enforcement" }],
      mineConflicts: [{ kind: "enforcement" }],
    });
    expect(badge().text).toBe("2");
    await openAlerts();
    const scope = $("alerts-conflict-scope") as HTMLSelectElement;
    scope.value = "mine";
    scope.dispatchEvent(new Event("change"));
    await settle();
    expect(b.calls).toContain("conflicts.setScope:mine");
    expect(b.calls).toContain("conflicts.list:mine");
    expect(badge().text).toBe("1");
  });

  it("reads the stored scope back into the selector", async () => {
    await boot({ scope: "mine", mineConflicts: [{ kind: "enforcement" }] });
    expect(($("alerts-conflict-scope") as HTMLSelectElement).value).toBe("mine");
  });
});

describe("Events Alerts panel — permission gates", () => {
  it("removes the alert views below alerts:read and never asks for alerts", async () => {
    const b = await boot({ perms: { alerts: "none" }, conflicts: [{ kind: "enforcement" }] });
    expect(optionTexts()).toEqual(["Conflicts (1)"]);
    expect(b.calls.some((c) => c.startsWith("alerts."))).toBe(false);
  });

  it("removes the Conflicts view below events:read", async () => {
    const b = await boot({ perms: { events: "none" }, live: [warn("a")] });
    expect(optionTexts()).toEqual(["Alerts (1)", "Acknowledged (0)"]);
    expect(b.calls.some((c) => c.startsWith("conflicts."))).toBe(false);
  });

  it("hides the button entirely when neither is readable", async () => {
    await boot({ perms: { alerts: "none", events: "none" } });
    expect($("btn-alerts").style.display).toBe("none");
  });
});
