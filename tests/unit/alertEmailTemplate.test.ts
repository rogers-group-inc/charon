/**
 * tests/unit/alertEmailTemplate.test.ts
 *
 * The default alert email. The point of expressing it as a TEMPLATE (rather
 * than server-side string building) is that what Charon sends and what the
 * operator can edit in a Notify action are the same text — so these tests pin
 * the template's shape, and the two prune passes that keep an under-populated
 * endpoint from mailing a column of blank cells.
 */

import { describe, it, expect } from "vitest";
import {
  defaultAlertEmailTemplate,
  pruneEmptyDivs,
  pruneEmptyRows,
  pruneEmptyTextLines,
  DEFAULT_ALERT_HTML,
  DEFAULT_ALERT_TEXT,
  DEFAULT_ALERT_SUBJECT,
  RETIRED_DEFAULT_ALERT_SUBJECTS,
  isOperatorSubject,
  isRetiredDefaultSubject,
} from "../../src/utils/alertEmailTemplate.js";
import { buildComposedEmail } from "../../src/services/notificationRecipientService.js";
import { renderNotificationTemplate, buildTemplateContext } from "../../src/utils/notificationTemplate.js";

const CTX = buildTemplateContext({
  asset: "EXAMPLE-WS-01",
  message: "EXAMPLE-WS-01 has not been seen for 42 minutes",
  severity: "critical",
  time: new Date("2026-08-12T10:00:00Z"),
  ruleName: "Endpoint silent",
  assetDetail: {
    id: "e-1",
    ipAddress: "192.0.2.40",
    boundUser: "jdoe@example.com",
    os: "Windows 11",
    osVersion: "24H2",
    postureState: "noncompliant",
    tags: ["contractors"],
    managedBy: ["Intune"],
  },
});

describe("a grouped alert's subject says what is wrong", () => {
  const path = buildTemplateContext({
    asset: "Branch endpoints", conditionSuffix: " are offline", dimensionSuffix: " · 3 endpoints",
    dimension: "EXAMPLE-WS-02", severity: "warning", time: new Date("2026-10-27T12:00:00Z"), ruleName: "Endpoints offline",
  });

  it("puts the problem after the subject and before the count", () => {
    expect(renderNotificationTemplate(DEFAULT_ALERT_SUBJECT, path)).toBe("[WARNING] Branch endpoints are offline · 3 endpoints — Endpoints offline");
  });

  it("is unchanged on every alert that carries no problem phrase", () => {
    expect(renderNotificationTemplate(DEFAULT_ALERT_SUBJECT, CTX)).toBe("[CRITICAL] EXAMPLE-WS-01 — Endpoint silent");
  });

  it("reaches automations that stored a copy of an earlier default", () => {
    for (const old of RETIRED_DEFAULT_ALERT_SUBJECTS) {
      expect(buildComposedEmail({ subjectTemplate: old }, path).subject).toBe("[WARNING] Branch endpoints are offline · 3 endpoints — Endpoints offline");
    }
  });

  it("leaves a subject the operator wrote alone", () => {
    expect(buildComposedEmail({ subjectTemplate: "Branch: {asset}" }, path).subject).toBe("Branch: Branch endpoints");
  });
});

describe("isRetiredDefaultSubject / isOperatorSubject", () => {
  it("knows every earlier default, and not the current one", () => {
    for (const old of RETIRED_DEFAULT_ALERT_SUBJECTS) expect(isRetiredDefaultSubject(old)).toBe(true);
    expect(isRetiredDefaultSubject(`  ${RETIRED_DEFAULT_ALERT_SUBJECTS[0]}  `)).toBe(true);
    expect(isRetiredDefaultSubject(DEFAULT_ALERT_SUBJECT)).toBe(false);
    expect(RETIRED_DEFAULT_ALERT_SUBJECTS).not.toContain(DEFAULT_ALERT_SUBJECT);
  });

  it("an operator subject is non-blank and not a retired default", () => {
    expect(isOperatorSubject("Branch: {asset}")).toBe(true);
    expect(isOperatorSubject(DEFAULT_ALERT_SUBJECT)).toBe(true);
    expect(isOperatorSubject(RETIRED_DEFAULT_ALERT_SUBJECTS[2])).toBe(false);
    expect(isOperatorSubject("   ")).toBe(false);
    expect(isOperatorSubject(null)).toBe(false);
    expect(isOperatorSubject(undefined)).toBe(false);
  });
});

describe("the default alert email is a template, not string building", () => {
  it("carries the endpoint facts the old two-line email never had", () => {
    const html = renderNotificationTemplate(DEFAULT_ALERT_HTML, CTX, { html: true });
    expect(html).toContain("EXAMPLE-WS-01");
    expect(html).toContain("192.0.2.40");
    expect(html).toContain("jdoe@example.com");
    expect(html).toContain("noncompliant");
    expect(html).toContain("contractors");
    expect(html).toContain("Intune");
    const text = renderNotificationTemplate(DEFAULT_ALERT_TEXT, CTX);
    expect(text).toContain("User:       jdoe@example.com");
    expect(text).toContain("Posture:    noncompliant");
  });

  it("drops the user row on an endpoint nobody is bound to", () => {
    // A server or a kiosk has no bound user; a blank "User" cell reads as a
    // broken email rather than as "not applicable".
    const bare = buildTemplateContext({ asset: "wks-1", assetDetail: { id: "e-2", ipAddress: "192.0.2.9" } });
    const html = pruneEmptyRows(renderNotificationTemplate(DEFAULT_ALERT_HTML, bare, { html: true, unknown: "blank" }));
    expect(html).not.toMatch(/>User</);
    expect(pruneEmptyTextLines(renderNotificationTemplate(DEFAULT_ALERT_TEXT, bare, { unknown: "blank" })))
      .not.toContain("User:");
  });

  it("says what fired ONCE — the message is not repeated under the headline", () => {
    // "Endpoint status is offline" (from the trigger) followed by a grey
    // "EXAMPLE-WS-01 is offline" (the message) said the same thing twice. The
    // message keeps its real homes — the in-app alert card, and the chat/push
    // bodies, which carry no trigger sentence — so this is about the EMAIL only.
    for (const body of [DEFAULT_ALERT_HTML, DEFAULT_ALERT_TEXT]) {
      expect(body).not.toContain("{message}");
      expect(body).toContain("{trigger.summary}");
    }
    const html = renderNotificationTemplate(DEFAULT_ALERT_HTML, CTX, { html: true });
    expect(html).not.toContain("has not been seen for 42 minutes");
  });

  it("still carries an event's REASON, as its own facts row", () => {
    // The 12 seeded event automations set messageTemplate "{value}" precisely to
    // surface the event's own text, so dropping {message} from the body would
    // have left "integration.discover.error on FMG-EXAMPLE" with no reason.
    // {event.message} is its own row instead — which also survives an operator
    // replacing the message template, as "{value}" never did.
    const ev = buildTemplateContext({
      asset: "FMG-EXAMPLE",
      severity: "serious",
      triggerSummary: "integration.discover.error on FMG-EXAMPLE",
      event: {
        action: "integration.discover.error",
        resourceType: "integration",
        resourceName: "FMG-EXAMPLE",
        actor: "system:scheduler",
        message: "Discovery failed: RPC -11 no valid session",
      },
    });
    const html = pruneEmptyRows(renderNotificationTemplate(DEFAULT_ALERT_HTML, ev, { html: true, unknown: "blank" }));
    expect(html).toContain("Detail");
    expect(html).toContain("Discovery failed: RPC -11 no valid session");
    // And it prunes away on a metric alert, which has no event behind it.
    const metric = pruneEmptyRows(renderNotificationTemplate(DEFAULT_ALERT_HTML, CTX, { html: true, unknown: "blank" }));
    expect(metric).not.toContain("Detail");
  });

  it("offers Acknowledge and Open endpoint as real links", () => {
    expect(DEFAULT_ALERT_HTML).toContain('href="{ack}"');
    expect(DEFAULT_ALERT_HTML).toContain('href="{asset.link}"');
    expect(DEFAULT_ALERT_TEXT).toContain("{ack}");
    expect(DEFAULT_ALERT_TEXT).toContain("{asset.link}");
  });

  it("survives every mail client's rendering quirks: tables, inline styles, no remote assets", () => {
    // Outlook renders through Word — flexbox/grid and <style> blocks are out.
    expect(DEFAULT_ALERT_HTML).not.toMatch(/display:\s*flex|display:\s*grid|<style/i);
    // Nothing to fetch: remote images are blocked by default in most clients.
    expect(DEFAULT_ALERT_HTML).not.toMatch(/<img[^>]+src="https?:/i);
    expect(DEFAULT_ALERT_HTML).not.toMatch(/<script/i);
  });

  it("colours itself by severity through a token, not a hardcoded hex", () => {
    const html = renderNotificationTemplate(DEFAULT_ALERT_HTML, CTX, { html: true });
    expect(html).toContain("#dc2626"); // critical
    expect(renderNotificationTemplate(DEFAULT_ALERT_HTML, buildTemplateContext({ severity: "warning" }), { html: true }))
      .toContain("#d97706");
  });

  it("gives the facts table's label column a fixed width so a long value wraps in its own column", () => {
    // Auto layout sized the two columns from their content: on a body whose
    // device rows pruned away, "Automation"/"Raised" claimed most of the 600px
    // and their values wrapped into a two-word gutter.
    expect(DEFAULT_ALERT_HTML).toContain('<td width="140" style="width:140px');
    expect(DEFAULT_ALERT_HTML).toContain("word-break:break-word");
  });

  it("prints the raised time as a person reads it, not as ISO-8601", () => {
    expect(DEFAULT_ALERT_HTML).toContain("{time.local}");
    expect(DEFAULT_ALERT_HTML).not.toMatch(/>\{time\}</);
    expect(DEFAULT_ALERT_TEXT).toContain("{time.local}");
  });

  it("says what the alert is about without calling the Charon server an Endpoint", () => {
    // Plenty of alerts are about Charon itself or an integration; "Endpoint:
    // Charon server" would read as though it were about somebody's laptop.
    expect(DEFAULT_ALERT_TEXT).toContain("Subject:");
    expect(DEFAULT_ALERT_TEXT).not.toMatch(/^Endpoint:/m);
  });

  it("is what defaultAlertEmailTemplate hands the wizard to prefill", () => {
    const t = defaultAlertEmailTemplate();
    expect(t.bodyHtmlTemplate).toBe(DEFAULT_ALERT_HTML);
    expect(t.bodyTextTemplate).toBe(DEFAULT_ALERT_TEXT);
    expect(t.subjectTemplate).toContain("{severity.upper}");
  });
});

describe("pruneEmptyRows", () => {
  it("drops a facts row whose value is empty", () => {
    const html = '<table><tr><td>User</td><td></td></tr><tr><td>IP</td><td>10.0.0.1</td></tr></table>';
    const out = pruneEmptyRows(html);
    expect(out).not.toContain(">User<");
    expect(out).toContain("10.0.0.1");
  });

  it("treats a whitespace-only value as empty", () => {
    expect(pruneEmptyRows("<tr><td>Posture</td><td>  &nbsp; </td></tr>")).toBe("");
  });

  it("never touches layout rows — only two-cell label/value pairs", () => {
    const bar = '<tr><td style="background:#dc2626">&nbsp;</td></tr>';
    expect(pruneEmptyRows(bar)).toBe(bar);
    const three = "<tr><td>a</td><td></td><td>c</td></tr>";
    expect(pruneEmptyRows(three)).toBe(three);
  });

  it("prunes the real body when the device knows little about itself", () => {
    const bare = buildTemplateContext({ asset: "host-9", triggerSummary: "Endpoint status is offline", severity: "warning" });
    const out = pruneEmptyRows(renderNotificationTemplate(DEFAULT_ALERT_HTML, bare, { html: true }));
    expect(out).not.toMatch(/>User</);
    expect(out).not.toMatch(/>Posture</);
    // What fired, and the scaffolding, survive.
    expect(out).toContain("Endpoint status is offline");
    expect(out).toContain("Acknowledge alert");
  });

  // The regression that produced the broken box: an alert about Charon itself
  // has NO asset, so the facts table's first row ({asset.ip}) is empty. The
  // pattern used to start at the row WRAPPING the table, run to that first
  // fact row's </tr>, read as a two-cell label/value pair, and take the
  // opening <table> tag with it — leaving an unmatched </table> that closed
  // the card early, so the buttons rendered outside the box.
  it("never eats the table a fact row lives in, however empty that row is", () => {
    const ctx = buildTemplateContext({ severity: "warning", ruleName: "Capacity severity escalated", time: new Date("2026-08-12T18:46:01Z") });
    const out = pruneEmptyRows(renderNotificationTemplate(DEFAULT_ALERT_HTML, ctx, { html: true, unknown: "blank" }));
    // The facts table still opens (its own font-size is what identifies it)...
    expect(out).toMatch(/<table[^>]*font-size:13px/);
    // ...and every <table> is still closed exactly once, which is the property
    // that keeps the card from ending early.
    expect((out.match(/<table\b/g) ?? []).length).toBe((out.match(/<\/table>/g) ?? []).length);
    // The surviving rows are the ones with something to say.
    expect(out).toContain("Automation");
    expect(out).not.toContain("IP address");
  });

});

describe("pruneEmptyDivs", () => {
  it("drops a header line whose token rendered empty", () => {
    expect(pruneEmptyDivs('<div style="font-size:19px"></div>\n<div>Charon server</div>')).toBe("<div>Charon server</div>");
  });

  it("leaves a div with content alone, unrendered tokens included", () => {
    const pending = '<div style="x">{brand.header}</div>';
    expect(pruneEmptyDivs(pending)).toBe(pending);
  });
});

describe("pruneEmptyTextLines", () => {
  it("drops label lines with nothing after the colon and collapses the gap", () => {
    const out = pruneEmptyTextLines("Subject:    host-9\nUser:       \nIP:         10.0.0.1");
    expect(out).toBe("Subject:    host-9\nIP:         10.0.0.1");
  });

  it("leaves prose alone — it only prunes Label: value lines", () => {
    expect(pruneEmptyTextLines("not seen for 42 minutes (fires above 30)")).toBe("not seen for 42 minutes (fires above 30)");
  });
});

// ── The component the alert is about ────────────────────────────────────────

describe("a grouped alert names its member", () => {
  // Several endpoints breaching one rule share one alert; the member that
  // fired is labelled so an inbox can tell the sends apart.
  const member = buildTemplateContext({
    asset: "Contractor laptops",
    severity: "critical",
    dimension: "EXAMPLE-WS-07",
    dimensionNoun: "Endpoint",
    triggerSummary: "Posture on EXAMPLE-WS-07 is noncompliant",
    ruleName: "Noncompliant posture",
    assetDetail: { id: "e-7", ipAddress: "192.0.2.47" },
  });

  it("puts the member in the SUBJECT, where an inbox shows it", () => {
    expect(renderNotificationTemplate(DEFAULT_ALERT_SUBJECT, member))
      .toBe("[CRITICAL] Contractor laptops · EXAMPLE-WS-07 — Noncompliant posture");
  });

  it("labels it in the body, in both halves", () => {
    const html = pruneEmptyRows(renderNotificationTemplate(DEFAULT_ALERT_HTML, member, { html: true, unknown: "blank" }));
    expect(html).toContain("EXAMPLE-WS-07");
    const text = pruneEmptyTextLines(renderNotificationTemplate(DEFAULT_ALERT_TEXT, member, { unknown: "blank" }));
    expect(text).toContain("Endpoint: EXAMPLE-WS-07");
  });

  it("names it generically rather than not at all when the noun is unknown", () => {
    const noNoun = buildTemplateContext({ asset: "WS-1", dimension: "member-3" });
    expect(pruneEmptyTextLines(renderNotificationTemplate(DEFAULT_ALERT_TEXT, noNoun, { unknown: "blank" })))
      .toContain("Component: member-3");
  });

  it("leaves a single-endpoint alert exactly as it was", () => {
    const one = buildTemplateContext({ asset: "EXAMPLE-WS-03", severity: "serious", ruleName: "Endpoint offline" });
    expect(renderNotificationTemplate(DEFAULT_ALERT_SUBJECT, one, { unknown: "blank" }))
      .toBe("[SERIOUS] EXAMPLE-WS-03 — Endpoint offline");
    const html = pruneEmptyRows(renderNotificationTemplate(DEFAULT_ALERT_HTML, one, { html: true, unknown: "blank" }));
    expect(html).not.toContain("Component");
    const text = pruneEmptyTextLines(renderNotificationTemplate(DEFAULT_ALERT_TEXT, one, { unknown: "blank" }));
    for (const line of text.split("\n")) expect(line.trim()).not.toBe(":");
  });
});
