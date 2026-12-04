/**
 * table-sf.js is loaded by pages of both client layers. A bare global it calls
 * but does not define exists only where some other script happens to provide
 * it — the Events page loads no settings-api.js, so `new TableSF()` threw
 * "escapeHtml is not defined" before the table loaded and the page sat at
 * "Loading…". The file must carry its own helpers.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = readFileSync(fileURLToPath(new URL("../../public/js/table-sf.js", import.meta.url)), "utf-8");

describe("table-sf.js is self-contained", () => {
  // Globals some pages define and others do not (settings-api.js, settings-ui.js,
  // agent-tab-bridge.js). A call must be preceded by `.` (a namespaced call such
  // as Charon.escapeHtml) or be the file's own declaration.
  for (const name of ["escapeHtml", "showToast", "showConfirm", "permAtLeast", "openModal", "formatBytes"]) {
    it(`does not call the page-dependent global ${name}()`, () => {
      const bare = SRC.match(new RegExp(`(^|[^.\\w])${name}\\(`, "gm")) ?? [];
      const declared = new RegExp(`function ${name}\\(`).test(SRC) ? 1 : 0;
      expect(bare.length - declared).toBe(0);
    });
  }

  it("escapes what it interpolates with its own helper", () => {
    expect(SRC).toMatch(/function _sfEscapeHtml\(/);
  });
});
