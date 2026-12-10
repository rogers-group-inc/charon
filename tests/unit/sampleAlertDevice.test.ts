/**
 * tests/unit/sampleAlertDevice.test.ts
 *
 * The invented endpoint a test alert is about, and the TEST marking stitched
 * onto the email that carries it.
 *
 * These are not cosmetic assertions. A test send is fired on demand to an
 * address the operator types, and the result lands in an inbox nobody treats
 * as inventory — so two properties have to hold or the feature leaks: every
 * fact in it is invented (and provably so, via the documentation-reserved
 * ranges), and the reader is told it is a test in a way the automation's own
 * template cannot delete.
 */

import { describe, it, expect } from "vitest";
import { SAMPLE_ALERT_DEVICE, SAMPLE_ALERT_HOSTNAME } from "../../src/utils/sampleAlertDevice.js";
import { markEmailAsTest, TEST_SUBJECT_PREFIX } from "../../src/utils/alertEmailTemplate.js";

describe("SAMPLE_ALERT_DEVICE", () => {
  it("addresses come from the documentation-reserved ranges", () => {
    // RFC 5737 TEST-NET-1 and the RFC 7042 documentation MAC block.
    expect(SAMPLE_ALERT_DEVICE.ipAddress).toMatch(/^192\.0\.2\./);
    expect(SAMPLE_ALERT_DEVICE.macAddress).toMatch(/^00:00:5e:00:53:/i);
  });

  it("every name a reader could mistake for their own says example", () => {
    for (const value of [
      SAMPLE_ALERT_HOSTNAME,
      SAMPLE_ALERT_DEVICE.osVersion,
      SAMPLE_ALERT_DEVICE.boundUser,
      SAMPLE_ALERT_DEVICE.agentVersion,
      SAMPLE_ALERT_DEVICE.domain,
      ...(SAMPLE_ALERT_DEVICE.managedBy ?? []),
      ...(SAMPLE_ALERT_DEVICE.tags ?? []),
    ]) {
      expect(String(value).toLowerCase()).toContain("example");
    }
    // Reserved for documentation (RFC 2606), so it cannot be a real tenant.
    expect(SAMPLE_ALERT_DEVICE.boundUser).toMatch(/@example\.com$/);
  });

  it("carries NO id, so the email's Open-endpoint button is pruned", () => {
    // A link to an endpoint page that does not exist is worse than no button;
    // pruneDeadLinks removes it once {asset.link} renders empty.
    expect(SAMPLE_ALERT_DEVICE.id).toBeNull();
  });

  it("fills the same fields a real fire's endpoint detail does", () => {
    // A specimen must prune the same rows the real thing prunes; a field left
    // undefined here mails a blank row for a fact a real alert prints.
    for (const key of [
      "ipAddress", "macAddress", "assetType", "status", "os", "osVersion",
      "boundUser", "postureState", "agentVersion", "domain",
    ] as const) {
      expect(SAMPLE_ALERT_DEVICE[key], key).toBeTruthy();
    }
    expect(SAMPLE_ALERT_DEVICE.managedBy?.length).toBeGreaterThan(0);
    expect(SAMPLE_ALERT_DEVICE.tags?.length).toBeGreaterThan(0);
  });
});

describe("markEmailAsTest", () => {
  const msg = { subject: "[WARNING] EXAMPLE-WS-01 — Endpoint offline", text: "body", html: "<table>body</table>" };

  it("marks all three surfaces a forwarded alert is read on", () => {
    const out = markEmailAsTest(msg);
    expect(out.subject.startsWith(TEST_SUBJECT_PREFIX)).toBe(true);
    expect(out.text).toContain("TEST MESSAGE");
    expect(out.html).toContain("Test message");
  });

  it("puts the banner ABOVE the composed body, not inside it", () => {
    // Stitched on after every substitution and pruning pass, so a fully
    // customized template still carries it.
    const out = markEmailAsTest(msg);
    expect(out.html!.indexOf("Test message")).toBeLessThan(out.html!.indexOf("<table>body</table>"));
    expect(out.text.indexOf("TEST MESSAGE")).toBeLessThan(out.text.indexOf("body"));
  });

  it("does not say TEST twice", () => {
    const once = markEmailAsTest(msg);
    expect(markEmailAsTest(once).subject).toBe(once.subject);
  });

  it("leaves a text-only message without an html half", () => {
    const out = markEmailAsTest({ subject: "s", text: "t" });
    expect(out).not.toHaveProperty("html");
  });
});
