/**
 * tests/unit/rowMenuGestures.test.ts — polaris's row gestures in
 * public/js/row-menu.js (ported 2026-10-29): on a `<tr data-row-menu-row>`, a
 * DOUBLE click anywhere replays a plain click on the row's trigger (its primary
 * verb, or its menu); the trigger itself, buttons, fields, labels and real
 * links keep their own double click; a row without the marker does nothing.
 *
 * Charon carries no DOM library, so row-menu.js runs in a vm context with a
 * stub `document` that captures the listeners it registers, and stub elements
 * whose `closest()` answers from a declared ancestry.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const read = (p: string) => readFileSync(join(PUBLIC, p), "utf-8");

type Handler = (e: unknown) => void;

function loadRowMenu() {
  const listeners: Record<string, Handler> = {};
  const document = { addEventListener: (type: string, fn: Handler) => { listeners[type] = fn; } };
  class MouseEvent { constructor(public type: string, public init: unknown) {} }
  const window = { MouseEvent, getSelection: () => ({ removeAllRanges() {} }) };
  vm.runInNewContext(read("js/row-menu.js"), { document, window });
  return listeners;
}

/**
 * A stub element. `matches` lists the selector fragments this element itself
 * satisfies (e.g. "button", "tr[data-row-menu-row]"); `parent` is its ancestor.
 */
interface Stub {
  id: string;
  matches: string[];
  parent?: Stub;
  dispatched: string[];
  closest(sel: string): Stub | null;
  querySelector(sel: string): Stub | null;
  dispatchEvent(ev: { type: string }): void;
  children?: Stub[];
}

function el(id: string, matches: string[], parent?: Stub, children: Stub[] = []): Stub {
  const s: Stub = {
    id, matches, parent, children, dispatched: [],
    closest(sel) {
      const parts = sel.split(",").map((p) => p.trim());
      let cur: Stub | undefined = this;
      while (cur) {
        if (parts.some((p) => cur!.matches.includes(p))) return cur;
        cur = cur.parent;
      }
      return null;
    },
    querySelector(sel) {
      const parts = sel.split(",").map((p) => p.trim());
      const walk = (n: Stub): Stub | null => {
        for (const c of n.children ?? []) {
          if (parts.some((p) => c.matches.includes(p))) return c;
          const deep = walk(c);
          if (deep) return deep;
        }
        return null;
      };
      return walk(this);
    },
    dispatchEvent(ev) { this.dispatched.push(ev.type); },
  };
  return s;
}

function rowWithTrigger(marked: boolean) {
  const row = el("row", marked ? ["tr[data-row-menu-row]"] : []);
  const trigger = el("trigger", [".row-menu-trigger", "button"], row);
  const cell = el("cell", [], row);
  const btn = el("btn", ["button"], row);
  const field = el("field", ["input"], row);
  const link = el("link", ['a[href]:not([href="#"])'], row);
  row.children = [trigger, cell, btn, field, link];
  return { row, trigger, cell, btn, field, link };
}

const dbl = (target: Stub) => ({ type: "dblclick", target, button: 0, defaultPrevented: false });

describe("row-menu.js double click on a data-row-menu-row", () => {
  it("registers both the right-click and the double-click listener", () => {
    const l = loadRowMenu();
    expect(typeof l.contextmenu).toBe("function");
    expect(typeof l.dblclick).toBe("function");
  });

  it("replays a plain click on the row's trigger from a plain cell", () => {
    const { dblclick } = loadRowMenu();
    const r = rowWithTrigger(true);
    dblclick(dbl(r.cell));
    expect(r.trigger.dispatched).toEqual(["click"]);
  });

  it("leaves the trigger, buttons, fields and real links alone", () => {
    const { dblclick } = loadRowMenu();
    const r = rowWithTrigger(true);
    for (const t of [r.trigger, r.btn, r.field, r.link]) dblclick(dbl(t));
    expect(r.trigger.dispatched).toEqual([]);
  });

  it("does nothing on a row without the marker, or on a non-left button", () => {
    const { dblclick } = loadRowMenu();
    const unmarked = rowWithTrigger(false);
    dblclick(dbl(unmarked.cell));
    expect(unmarked.trigger.dispatched).toEqual([]);
    const marked = rowWithTrigger(true);
    dblclick({ ...dbl(marked.cell), button: 2 });
    expect(marked.trigger.dispatched).toEqual([]);
  });
});

// Each opt-in is one attribute on a <tr> built in a string, so a rewrite of the
// row template silently drops the double-click open and the right-click menu.
describe("pages that opt rows into the gestures", () => {
  it("users.js marks its three list tables (users, roles, group mappings)", () => {
    expect(read("js/users.js").match(/<tr data-row-menu-row>/g)?.length).toBe(3);
  });
});
