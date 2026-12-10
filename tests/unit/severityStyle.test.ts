/**
 * tests/unit/severityStyle.test.ts
 *
 * Off-browser severity colours (Teams cards, alert emails): the alert palette
 * and its fallbacks (ported from polaris; its "down" palette is not carried).
 */

import { describe, it, expect } from "vitest";
import { severityHex, severityCss } from "../../src/utils/severityStyle.js";

describe("severityHex / severityCss", () => {
  it("colours every notification severity and the recovery pseudo-severity", () => {
    expect(severityHex("notice")).toBe("6b7280");
    expect(severityHex("informational")).toBe("2563eb");
    expect(severityHex("warning")).toBe("d97706");
    expect(severityHex("serious")).toBe("ea580c");
    expect(severityHex("critical")).toBe("dc2626");
    expect(severityHex("resolved")).toBe("16a34a");
  });

  it("paints the legacy levels like their modern equivalents", () => {
    expect(severityHex("info")).toBe(severityHex("informational"));
    expect(severityHex("error")).toBe(severityHex("critical"));
  });

  it("falls back to grey for absent or unknown severities, without a '#'", () => {
    expect(severityHex(null)).toBe("808080");
    expect(severityHex(undefined)).toBe("808080");
    expect(severityHex("bogus")).toBe("808080");
    expect(severityHex("critical")).not.toMatch(/^#/);
  });

  it("severityCss adds the '#'", () => {
    expect(severityCss("critical")).toBe("#dc2626");
    expect(severityCss(null)).toBe("#808080");
  });

  // Was a bug until 2026-11-12 (CQ-T012): the plain-object lookup answered inherited members.
  it("falls back for Object.prototype member names too", () => {
    expect(severityHex("constructor")).toBe("808080");
  });
});
