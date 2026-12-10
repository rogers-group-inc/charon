/**
 * tests/unit/enforcementModeEmail.test.ts — the email an enforcement-mode
 * change sends (business rule 23): both directions named, values escaped, the
 * letterhead placeholder left for the sender to fill.
 */

import { describe, it, expect } from "vitest";
import { modeLabel, renderEnforcementModeEmail } from "../../src/utils/enforcementModeEmail.js";

describe("the email", () => {
  const base = { surface: "host" as const, subjectName: "web-01", detail: "Linux", from: "monitor", to: "enforce", enabling: true, actor: "admin", at: new Date("2026-12-10T15:00:00Z"), url: null, hostLabel: null };

  it("names the change in both directions, escapes, and keeps the letterhead placeholder", () => {
    const on = renderEnforcementModeEmail({ ...base, subjectName: "<b>web</b>" }, "UTC");
    expect(on.subject).toBe("Charon: host firewall enforcement on for <b>web</b>");
    expect(on.html).toContain("&lt;b&gt;web&lt;/b&gt;");
    expect(on.html).toContain("{brand.header}");
    const off = renderEnforcementModeEmail({ ...base, surface: "integration", from: "enforce", to: "dry_run", enabling: false }, "UTC");
    expect(off.subject).toBe("Charon: enforcement for web-01 is now dry-run");
    expect(off.text).toContain("Was: Enforce (live Fortinet writes)");
    expect(modeLabel("host", "monitor")).toBe("Monitor");
  });
});
