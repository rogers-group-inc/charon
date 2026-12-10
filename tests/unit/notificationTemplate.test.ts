/**
 * tests/unit/notificationTemplate.test.ts
 *
 * The shared notification template renderer: token catalog completeness,
 * single-pass {token} interpolation, unknown-token passthrough, HTML-escaping
 * of interpolated values (not template markup), and the small helpers
 * (escapeHtml / templateNeedsAsset / formatElapsed). Ported from polaris; the
 * endpoint tokens are Charon's, and polaris's dependency-down, chart, path
 * check and forecast token cases are not carried.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  TEMPLATE_VARIABLES,
  TEMPLATE_VARIABLE_SECTIONS,
  TEMPLATE_VARIABLE_PLACEMENT,
  buildTemplateContext,
  renderNotificationTemplate,
  jsonStringFragment,
  templateIsJson,
  escapeHtml,
  templateNeedsAsset,
  formatElapsed,
  formatLocalTime,
  isDeferredToken,
  setRecoverySentence,
  type TemplateContextParts,
} from "../../src/utils/notificationTemplate.js";
import { DEFAULT_ALERT_TEXT, DEFAULT_ALERT_HTML, DEFAULT_ALERT_SUBJECT } from "../../src/utils/alertEmailTemplate.js";

const FULL_PARTS: TemplateContextParts = {
  asset: "ws-example-01",
  metric: "minutesSinceSeen",
  value: "42",
  threshold: "30",
  metricLabel: "Minutes since last seen",
  valueDisplay: "42 min",
  thresholdDisplay: "above 30 min",
  dimension: "ws-a",
  // Grouped alerts (polaris rule 75): the three ways back to the parts of a
  // multi-member {dimension}. Set on every alert, so they are set here too.
  dimensionCount: "3",
  dimensionFirst: "ws-a",
  dimensionList: "ws-a, ws-b, ws-c",
  conditionSuffix: " is offline",
  conditions: "2 of 3 conditions met",
  message: "Endpoint silent: ws-example-01 — minutesSinceSeen = 42 (threshold 30)",
  severity: "critical",
  time: new Date("2026-07-04T12:00:00.000Z"),
  link: "https://charon.example.com/automations.html",
  ruleName: "Endpoint silent",
  ruleDescription: "Fires when an agent stops reporting",
  assetDetail: {
    id: "endpoint-1",
    ipAddress: "192.0.2.10",
    macAddress: "00:00:5e:00:53:01",
    assetType: "workstation",
    status: "offline",
    os: "windows",
    osVersion: "11 23H2",
    boundUser: "user@example.com",
    postureState: "compliant",
    agentVersion: "1.2.3",
    domain: "example.com",
    managedBy: ["Intune", "SCCM"],
    tags: ["contractors", "finance"],
  },
  triggerSummary: "Minutes since last seen is 42 min",
  // An event-triggered alert usually fires on something that isn't an
  // endpoint, so these are the only identifying facts its email gets.
  event: {
    action: "integration.discovery.failed",
    level: "error",
    resourceType: "integration",
    resourceName: "Example AD",
    actor: "system:scheduler",
    message: "Discovery failed: LDAP bind refused",
  },
  escalationTier: 2,
  escalationElapsed: "1h 30m",
  repeatAttempt: 3,
  repeatElapsed: "45m",
  // The reminder that ends a quiet-time hold (rule 22(j), polaris 44).
  repeatQuiet: "Reminders resumed after a quiet period — this alert has been active for 9h 12m.",
  groupChange: "Update: ws-d joined.",
  // The follow-up policy the alert was RAISED under — snapshotted at fire
  // time so a reminder describes the same automation the first email did.
  repeatPolicy: "Reminders every 15 minutes until acknowledged.",
  escalationPolicy: "Escalates in 30 minutes if not acknowledged.",
};

/**
 * Tokens with NO context key, by design — they are filled later, and both rely
 * on unknown tokens surviving the render:
 *
 *  - `{ack}` is built from the Notification's own id, and the context is
 *    finished BEFORE that row exists (prisma.notification.create is handed the
 *    completed ctx to snapshot onto templateCtx). Filled by
 *    substituteAckToken() at delivery expansion.
 *  - `{brand.*}` / `{push.*}` / `{email.recipients}` are built at DELIVERY
 *    time (letterhead, who else the alert reached).
 *
 * The set is read from the implementation rather than restated here: a local
 * copy is what let polaris blank a deferred token before the pass that fills
 * it ever ran.
 */
const DEFERRED_TOKENS = new Set(TEMPLATE_VARIABLES.map((v) => v.token).filter((t) => isDeferredToken(t.slice(1, -1))));
const CONTEXT_TOKENS = TEMPLATE_VARIABLES.filter((v) => !DEFERRED_TOKENS.has(v.token));

// {asset.link} is only a URL when the install has a public URL to build one
// from — the same rule {link} follows.
const PREV_PUBLIC_URL = process.env.CHARON_PUBLIC_URL;
beforeAll(() => { process.env.CHARON_PUBLIC_URL = "https://charon.example.com"; });
afterAll(() => {
  if (PREV_PUBLIC_URL === undefined) delete process.env.CHARON_PUBLIC_URL;
  else process.env.CHARON_PUBLIC_URL = PREV_PUBLIC_URL;
});

describe("buildTemplateContext", () => {
  it("provides a context key for every cataloged token except the deferred ones", () => {
    const ctx = buildTemplateContext(FULL_PARTS);
    for (const v of CONTEXT_TOKENS) {
      const name = v.token.slice(1, -1); // strip { }
      expect(ctx, `missing context key for ${v.token}`).toHaveProperty([name]);
    }
  });

  it("keeps the deferred tokens OUT of the context", () => {
    const ctx = buildTemplateContext(FULL_PARTS);
    for (const token of DEFERRED_TOKENS) {
      const name = token.slice(1, -1);
      // A context key here would render the token to "" at compose time and
      // leave the per-recipient substitution nothing to fill.
      expect(ctx, `${token} must not be a context key`).not.toHaveProperty([name]);
      expect(renderNotificationTemplate(token, ctx)).toBe(token);
    }
  });

  it("leaves every deferred token in the DEFAULT body intact through a blank render", () => {
    // The regression that motivated the prefix rule. The default body
    // renders with unknown:"blank" (so a pre-upgrade templateCtx can't leak
    // "{rule}" into a subject), which means a deferred token the renderer
    // doesn't recognize is DELETED here — silently, and only in production,
    // since the delivery pass then finds nothing to substitute.
    const ctx = buildTemplateContext(FULL_PARTS);
    for (const body of [DEFAULT_ALERT_SUBJECT, DEFAULT_ALERT_TEXT, DEFAULT_ALERT_HTML]) {
      const rendered = renderNotificationTemplate(body, ctx, { unknown: "blank" });
      for (const [, name] of body.matchAll(/\{([a-zA-Z][\w.]*)\}/g)) {
        if (!isDeferredToken(name!)) continue;
        expect(rendered, `{${name}} was blanked before its delivery-time pass`).toContain(`{${name}}`);
      }
    }
  });

  it("defers the brand and push families by prefix, including ones not yet invented", () => {
    expect(isDeferredToken("brand.header")).toBe(true);
    expect(isDeferredToken("brand.somethingWeAddNextYear")).toBe(true);
    expect(isDeferredToken("push.recipients")).toBe(true);
    expect(isDeferredToken("ack")).toBe(true);
    expect(isDeferredToken("email.recipients")).toBe(true);
    expect(isDeferredToken("asset")).toBe(false);
    // Polaris's chart family is not part of Charon — an operator's leftover
    // {chart.cpu} is an unknown token like any other.
    expect(isDeferredToken("chart.cpu")).toBe(false);
  });

  it("renders every cataloged context token to a non-empty value with full parts", () => {
    const ctx = buildTemplateContext(FULL_PARTS);
    for (const v of CONTEXT_TOKENS) {
      expect(renderNotificationTemplate(v.token, ctx), `${v.token} rendered empty`).not.toBe("");
      expect(renderNotificationTemplate(v.token, ctx)).not.toBe(v.token);
    }
  });

  it("files every cataloged token in exactly one section", () => {
    const sections = new Set(TEMPLATE_VARIABLE_SECTIONS.map((x) => x.key));
    const tokens = TEMPLATE_VARIABLES.map((v) => v.token);
    expect(new Set(tokens).size).toBe(tokens.length);
    // No placement for a token that left the catalogue, none missing for one in it.
    expect(Object.keys(TEMPLATE_VARIABLE_PLACEMENT).sort()).toEqual([...tokens].sort());
    for (const v of TEMPLATE_VARIABLES) expect(sections.has(v.section), `${v.token} section`).toBe(true);
  });

  it("marks every deferred token as filled at delivery, and nothing else", () => {
    for (const v of TEMPLATE_VARIABLES) {
      expect(v.sentOn === "delivery", `${v.token} sentOn`).toBe(isDeferredToken(v.token.slice(1, -1)));
    }
  });

  it("maps the derived fields correctly", () => {
    const ctx = buildTemplateContext(FULL_PARTS);
    expect(ctx["severity.upper"]).toBe("CRITICAL");
    expect(ctx["time"]).toBe("2026-07-04T12:00:00.000Z");
    expect(ctx["asset.tags"]).toBe("contractors, finance");
    expect(ctx["asset.managedBy"]).toBe("Intune, SCCM");
    expect(ctx["asset.user"]).toBe("user@example.com");
    expect(ctx["asset.posture"]).toBe("compliant");
    expect(ctx["asset.link"]).toBe("https://charon.example.com/endpoints.html#endpoint=endpoint-1");
    expect(ctx["escalation.tier"]).toBe("2");
  });

  it("renders empty strings when parts are missing", () => {
    const empty = buildTemplateContext({});
    expect(empty["asset.ip"]).toBe("");
    expect(empty["escalation.tier"]).toBe("");
    expect(empty["asset.tags"]).toBe("");
  });
});

describe("setRecoverySentence", () => {
  it("stamps the headline as well as {message}", () => {
    // The body prints no {message} line (it repeated the trigger sentence on a
    // fire), so a recovery whose only text lived there would have mailed a
    // severity colour, a hostname, and nothing about what happened.
    const ctx = buildTemplateContext({ asset: "ws-example-01", severity: "resolved", triggerSummary: "Response time is 120 ms" });
    setRecoverySentence(ctx, "Resolved: Endpoint silent — ws-example-01 recovered");
    expect(ctx["message"]).toBe("Resolved: Endpoint silent — ws-example-01 recovered");
    // It REPLACES the trigger sentence: re-rendering the recovered reading under
    // a green "resolved" header reads like a fresh alert about a healthy device.
    expect(ctx["trigger.summary"]).toBe("Resolved: Endpoint silent — ws-example-01 recovered");
    expect(renderNotificationTemplate(DEFAULT_ALERT_TEXT, ctx, { unknown: "blank" }))
      .toContain("Resolved: Endpoint silent — ws-example-01 recovered");
  });
});

describe("renderNotificationTemplate", () => {
  const ctx = buildTemplateContext(FULL_PARTS);

  it("interpolates known tokens", () => {
    expect(renderNotificationTemplate("{asset}: {metric} = {value} (limit {threshold})", ctx))
      .toBe("ws-example-01: minutesSinceSeen = 42 (limit 30)");
  });

  it("leaves unknown tokens literal (typos stay visible)", () => {
    expect(renderNotificationTemplate("{asset} {notAToken} {asset.nope}", ctx))
      .toBe("ws-example-01 {notAToken} {asset.nope}");
  });

  it("does not re-interpolate substituted values (single pass)", () => {
    const c = buildTemplateContext({ ...FULL_PARTS, value: "{threshold}" });
    expect(renderNotificationTemplate("{value}", c)).toBe("{threshold}");
  });

  it("HTML mode escapes interpolated values but not template markup", () => {
    const c = buildTemplateContext({ ...FULL_PARTS, asset: '<script>alert("x")</script>' });
    const out = renderNotificationTemplate("<p><strong>{asset}</strong></p>", c, { html: true });
    expect(out).toBe("<p><strong>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</strong></p>");
  });
});

describe("escapeHtml", () => {
  it("escapes the five significant characters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });
});

describe("templateNeedsAsset", () => {
  it("detects {asset.*} tokens across templates", () => {
    expect(templateNeedsAsset(["{asset} only", null, undefined])).toBe(false);
    expect(templateNeedsAsset([null, "IP: {asset.ip}"])).toBe(true);
  });
});

describe("formatElapsed", () => {
  it("formats minutes / hours / days", () => {
    expect(formatElapsed(5 * 60_000)).toBe("5m");
    expect(formatElapsed(92 * 60_000)).toBe("1h 32m");
    expect(formatElapsed(120 * 60_000)).toBe("2h");
    expect(formatElapsed(26 * 60 * 60_000)).toBe("1d 2h");
    expect(formatElapsed(-500)).toBe("0m");
  });
});

describe("formatLocalTime", () => {
  // The email's "Raised" row. {time}'s ISO form is right for a machine and
  // wrong for a body: unfriendly, and a 24-character string with no break
  // opportunity, which wrapped mid-token inside the facts table.
  it("reads as a date and a clock time, with the server's zone named", () => {
    const out = formatLocalTime(new Date("2026-08-12T18:46:01.561Z"));
    expect(out).toMatch(/Aug \d{1,2}, 2026/);
    expect(out).toMatch(/\d{1,2}:\d{2}\s?(AM|PM)/);
    // Which zone depends on the host; that it's NAMED is the point — an
    // unlabelled wall-clock time is worse than the ISO string it replaced.
    expect(out).not.toBe(new Date("2026-08-12T18:46:01.561Z").toISOString());
    expect(out.length).toBeGreaterThan("Aug 12, 2026, 1:46 PM".length);
  });

  it("accepts the string form a snapshotted context carries", () => {
    expect(formatLocalTime("2026-08-12T18:46:01.561Z")).toMatch(/Aug \d{1,2}, 2026/);
  });

  it("renders nothing it can't parse, so the row prunes instead of mailing Invalid Date", () => {
    expect(formatLocalTime("not a date")).toBe("");
    expect(formatLocalTime(null)).toBe("");
    expect(formatLocalTime(undefined)).toBe("");
    expect(formatLocalTime("")).toBe("");
  });
});

describe("JSON rendering (scan finding F227)", () => {
  it("jsonStringFragment escapes what would close or break a JSON string", () => {
    expect(jsonStringFragment('a"b')).toBe('a\\"b');
    expect(jsonStringFragment("a\\b")).toBe("a\\\\b");
    expect(jsonStringFragment("a\nb")).toBe("a\\nb");
    expect(jsonStringFragment("\u0001")).toBe("\\u0001");
    expect(jsonStringFragment(undefined)).toBe("");
  });

  it("renders every token JSON-escaped in json mode, and leaves other modes alone", () => {
    const tpl = '{"asset":"{asset}"}';
    const ctx = { asset: 'x","admin":true,"y":"' };
    expect(JSON.parse(renderNotificationTemplate(tpl, ctx, { json: true }))).toEqual({ asset: ctx.asset });
    expect(renderNotificationTemplate(tpl, ctx)).toBe('{"asset":"x","admin":true,"y":""}');
  });

  it("templateIsJson recognises a JSON body, with a token inside a string or standing as a value", () => {
    expect(templateIsJson('{"asset":"{asset}","v":{value}}')).toBe(true);
    expect(templateIsJson('[{"a":"{asset}"}]')).toBe(true);
    expect(templateIsJson('"{asset}"')).toBe(true);
  });

  it("templateIsJson is false for form-encoded and plain-text bodies", () => {
    expect(templateIsJson("asset={asset}&v={value}")).toBe(false);
    expect(templateIsJson("Alert on {asset}")).toBe(false);
    expect(templateIsJson("")).toBe(false);
  });
});
