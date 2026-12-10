/**
 * src/utils/notificationTemplate.ts
 *
 * Shared variable-token vocabulary + renderer for notification templating:
 * the in-app messageTemplate, rule-level email composition (subject / text /
 * HTML bodies), and escalation-tier overrides all render through here so the
 * token vocabulary lives in exactly one place. Syntax is single-brace
 * `{token}` (consistent with the original messageTemplate tokens — NOT
 * `{{ }}`). Unknown tokens are left literal so a typo stays visible in the
 * delivered message instead of silently vanishing.
 *
 * The engine snapshots the built context onto Notification.templateCtx at
 * fire time (when the rule has emailComposition/escalation), so escalation
 * emails render at T+delay with the exact fire-time values even if the
 * endpoint has since been deleted.
 *
 * Ported from polaris (Charon business rule 22). Token names keep polaris's
 * `{asset.*}` spelling so stored templates and the builder share one
 * vocabulary; in Charon an "asset" is an ENDPOINT, and every operator-facing
 * label says so. Polaris's chart, interface, process, dependency-down, path
 * graph, forecast and Path Monitor check tokens are not part of Charon.
 */

import { severityCss } from "./severityStyle.js";
import { assetOpenPath } from "./assetOpenLink.js";
import { publicBaseUrl } from "./publicUrl.js";

/**
 * Where the automation wizard's variable list files a token, in the order the
 * list shows them. Presentation only — rendering never reads it.
 */
export const TEMPLATE_VARIABLE_SECTIONS = [
  { key: "alert", label: "Alert" },
  { key: "component", label: "Component" },
  { key: "device", label: "Endpoint" },
  { key: "event", label: "Audit event" },
  { key: "time", label: "Time & links" },
  { key: "rule", label: "Automation" },
  { key: "escalation", label: "Reminders & escalation" },
  { key: "email", label: "Email furniture" },
] as const;
type TemplateVariableSection = (typeof TEMPLATE_VARIABLE_SECTIONS)[number]["key"];

/**
 * Which triggers can give a token a value — answered per trigger by
 * notificationEngine.applicableTemplateTokens. Absent = every trigger.
 *   device      there is an endpoint (an event trigger may name none)
 *   metric      one metric, field or change type (not composite, not event)
 *   threshold   a threshold or state comparison (endpoint metric / state)
 *   component   the alert names components (a grouped alert's members)
 *   composite   a multiple-conditions trigger
 *   event       an audit-event or change-detection trigger
 */
export type TemplateVariableScope =
  | "device" | "metric" | "threshold" | "component" | "composite" | "event";

/**
 * When a token is filled. Absent = at fire time, so the wizard's example can
 * show it. The rest are filled later and the example can only describe them:
 *   delivery    when the email is built (recipients, letterhead, the ack link)
 *   escalation  only on an escalation send
 *   reminder    only on a reminder
 *   update      only on a grouped alert's [UPDATED] send
 */
type TemplateVariableSentOn = "delivery" | "escalation" | "reminder" | "update";

export interface TemplateVariable {
  token: string;
  label: string;
  description: string;
  group: "notification" | "rule" | "asset" | "escalation";
  section: TemplateVariableSection;
  appliesTo?: TemplateVariableScope;
  sentOn?: TemplateVariableSentOn;
}

type Placement = Pick<TemplateVariable, "section" | "appliesTo" | "sentOn">;

/** Section / trigger scope / send time per token. Every catalogued token has
 *  exactly one entry (tests/unit/notificationTemplate.test.ts holds the two
 *  lists together). */
const PLACEMENT: Record<string, Placement> = {
  "{trigger.summary}": { section: "alert" },
  "{message}": { section: "alert" },
  "{metric.label}": { section: "alert", appliesTo: "metric" },
  "{value.display}": { section: "alert", appliesTo: "threshold" },
  "{threshold.display}": { section: "alert", appliesTo: "threshold" },
  "{metric}": { section: "alert" },
  "{value}": { section: "alert" },
  "{threshold}": { section: "alert", appliesTo: "threshold" },
  "{conditions}": { section: "alert", appliesTo: "composite" },
  "{severity}": { section: "alert" },
  "{severity.upper}": { section: "alert" },
  "{severity.color}": { section: "alert" },
  "{repeat.quiet}": { section: "escalation", sentOn: "reminder" },
  "{alert.change}": { section: "alert", appliesTo: "component", sentOn: "update" },
  "{dimension}": { section: "component", appliesTo: "component" },
  "{dimension.label}": { section: "component", appliesTo: "component" },
  "{dimension.suffix}": { section: "component", appliesTo: "component" },
  "{condition.suffix}": { section: "component", appliesTo: "component" },
  "{dimension.count}": { section: "component", appliesTo: "component" },
  "{dimension.first}": { section: "component", appliesTo: "component" },
  "{dimension.list}": { section: "component", appliesTo: "component" },
  "{asset}": { section: "device" },
  "{asset.link}": { section: "device", appliesTo: "device" },
  "{asset.ip}": { section: "device", appliesTo: "device" },
  "{asset.mac}": { section: "device", appliesTo: "device" },
  "{asset.type}": { section: "device", appliesTo: "device" },
  "{asset.status}": { section: "device", appliesTo: "device" },
  "{asset.os}": { section: "device", appliesTo: "device" },
  "{asset.osVersion}": { section: "device", appliesTo: "device" },
  "{asset.user}": { section: "device", appliesTo: "device" },
  "{asset.posture}": { section: "device", appliesTo: "device" },
  "{asset.agentVersion}": { section: "device", appliesTo: "device" },
  "{asset.domain}": { section: "device", appliesTo: "device" },
  "{asset.tags}": { section: "device", appliesTo: "device" },
  "{asset.managedBy}": { section: "device", appliesTo: "device" },
  "{event.action}": { section: "event", appliesTo: "event" },
  "{event.message}": { section: "event", appliesTo: "event" },
  "{event.resource}": { section: "event", appliesTo: "event" },
  "{event.resourceType}": { section: "event", appliesTo: "event" },
  "{event.actor}": { section: "event", appliesTo: "event" },
  "{event.level}": { section: "event", appliesTo: "event" },
  "{time.local}": { section: "time" },
  "{time}": { section: "time" },
  "{time.zone}": { section: "time" },
  "{link}": { section: "time" },
  "{ack}": { section: "time", sentOn: "delivery" },
  "{rule}": { section: "rule" },
  "{rule.description}": { section: "rule" },
  "{repeat.policy}": { section: "escalation" },
  "{escalation.policy}": { section: "escalation" },
  "{repeat.attempt}": { section: "escalation", sentOn: "reminder" },
  "{repeat.elapsed}": { section: "escalation", sentOn: "reminder" },
  "{escalation.tier}": { section: "escalation", sentOn: "escalation" },
  "{escalation.elapsed}": { section: "escalation", sentOn: "escalation" },
  "{brand.header}": { section: "email", sentOn: "delivery" },
  "{email.recipients}": { section: "email", sentOn: "delivery" },
  "{push.recipients}": { section: "email", sentOn: "delivery" },
};

/** Exported for the catalogue-coverage test only. */
export const TEMPLATE_VARIABLE_PLACEMENT: Readonly<Record<string, Placement>> = PLACEMENT;

/**
 * The token catalog — single source of truth, surfaced to the rule-builder UI
 * via buildSchemaCatalog().templateVariables. Adding a token requires a
 * matching key in buildTemplateContext() (and, for asset-sourced tokens, the
 * asset-detail select in notificationEngine).
 *
 * ONE DELIBERATE EXCEPTION: `{ack}` has NO key in buildTemplateContext. Its
 * value is built from the Notification's own id, and the context is finished
 * BEFORE that row exists — `prisma.notification.create` is handed the completed
 * ctx to snapshot onto templateCtx. Giving it a context key would render it to
 * "" at compose time and leave nothing for the later pass to substitute. It is
 * filled instead by substituteAckToken() during delivery expansion, which works
 * precisely because unknown tokens are left literal. (It is one URL per ALERT,
 * not per recipient — see polaris business rule 25.)
 */
const RAW_TEMPLATE_VARIABLES: Array<Omit<TemplateVariable, keyof Placement>> = [
  { token: "{asset}", label: "Endpoint", description: "Endpoint hostname (or id)", group: "notification" },
  { token: "{metric}", label: "Metric", description: "Metric / field / event action that triggered", group: "notification" },
  { token: "{value}", label: "Value", description: "Observed value at fire time", group: "notification" },
  { token: "{threshold}", label: "Threshold", description: "Configured threshold / comparison value", group: "notification" },
  { token: "{metric.label}", label: "Metric name", description: "What fired, in the builder's own words — \"Minutes since last seen\", \"Endpoint status\", \"Endpoint enrolled\" — where {metric} prints the stored key (minutesSinceSeen). Empty on a multiple-conditions or audit-event trigger", group: "notification" },
  { token: "{value.display}", label: "Value with unit", description: "The observed value rounded for reading, with its unit — \"42 min\", \"offline\"", group: "notification" },
  { token: "{threshold.display}", label: "Threshold in words", description: "The comparison the trigger makes, with its unit — \"above 30 min\", \"is offline\"", group: "notification" },
  { token: "{dimension}", label: "Component", description: "On a grouped alert, every member it names — \"host-a, host-b and 5 more\". Blank on an alert about one endpoint", group: "notification" },
  { token: "{dimension.label}", label: "Component kind", description: "What those members are called. Blank when the alert is about one endpoint", group: "notification" },
  { token: "{dimension.suffix}", label: "Component suffix", description: "The members with their own separator (\" · host-a, host-b\"), for appending to a subject line — blank when the alert is about one endpoint", group: "notification" },
  { token: "{condition.suffix}", label: "Problem suffix", description: "What is wrong, with its own leading space, for appending after {asset} in a subject line. Blank unless the alert sets it", group: "notification" },
  { token: "{dimension.count}", label: "Component count", description: "How many members this alert names (1 when it is about a single one)", group: "notification" },
  { token: "{dimension.first}", label: "Leading component", description: "The one member the alert leads with", group: "notification" },
  { token: "{dimension.list}", label: "Component list", description: "Every affected member, uncapped — for a body rather than a subject line", group: "notification" },
  { token: "{conditions}", label: "Conditions", description: "Multi-condition summary, e.g. \"2 of 3 conditions met\" (composite triggers; empty otherwise)", group: "notification" },
  { token: "{message}", label: "Message", description: "The rendered in-app notification message", group: "notification" },
  { token: "{severity}", label: "Severity", description: "Rule severity (e.g. warning)", group: "notification" },
  { token: "{severity.upper}", label: "SEVERITY", description: "Rule severity upper-cased (e.g. WARNING)", group: "notification" },
  { token: "{severity.color}", label: "Severity color", description: "Hex colour for this severity (e.g. #d97706) — for styling an HTML email", group: "notification" },
  { token: "{brand.header}", label: "Letterhead", description: "This install's logo and application name — the block in the top-right corner of the default email. Filled at send time (the logo rides as an inline image); renders away when there is nothing to show", group: "notification" },
  { token: "{push.recipients}", label: "Web push recipients", description: "The Charon accounts this alert was also sent to by web push, named — the footer line under the default email. Filled at send time from the alert's own push deliveries (one name per account, however many browsers it has enrolled); renders away entirely on an automation that pushes to nobody", group: "notification" },
  { token: "{email.recipients}", label: "Email recipients", description: "Who this alert was also emailed to — the footer line beside {push.recipients}. Filled at send time from the alert's own email deliveries, deduped by address; an address with a Charon account prints as that account's name, anything else prints as the address. Bcc is never listed, and the line renders away entirely when there is nothing to name", group: "notification" },
  { token: "{time}", label: "Time", description: "Trigger time (ISO-8601)", group: "notification" },
  { token: "{time.local}", label: "Time (readable)", description: "Trigger time in this install's own timezone, e.g. \"Aug 12, 2026, 1:46 PM CDT\" — what the default email prints. Every copy of an alert reads the same clock, whichever zone its recipients sit in", group: "notification" },
  { token: "{time.zone}", label: "Timezone", description: "The timezone every time in this email is rendered in, named in full — e.g. \"CDT (America/Chicago)\"", group: "notification" },
  { token: "{link}", label: "Link", description: "Automations page URL (empty if CHARON_PUBLIC_URL is unset)", group: "notification" },
  { token: "{ack}", label: "Acknowledge link", description: "URL of this alert's acknowledge page in Charon — the reader signs in (unless they already are), adds a note and acknowledges. The same link for every recipient; empty when CHARON_PUBLIC_URL is unset", group: "notification" },
  { token: "{asset.link}", label: "Open endpoint", description: "URL that opens this endpoint on the Endpoints page (empty if CHARON_PUBLIC_URL is unset)", group: "asset" },
  { token: "{asset.managedBy}", label: "Managed by", description: "The management tools the endpoint's agent reported (e.g. \"Intune, SCCM\"); empty when none", group: "asset" },
  { token: "{trigger.summary}", label: "What fired", description: "The trigger in the builder's own words, with the observed value — e.g. \"Minutes since last seen is 42 min\"", group: "notification" },
  { token: "{event.action}", label: "Event action", description: "Event-triggered alerts: the audit action that fired (e.g. integration.discovery.failed)", group: "notification" },
  { token: "{event.resource}", label: "Event resource", description: "Event-triggered alerts: what it happened to — the integration, user or endpoint name", group: "notification" },
  { token: "{event.resourceType}", label: "Event resource type", description: "Event-triggered alerts: the kind of thing it happened to (integration / endpoint / user …)", group: "notification" },
  { token: "{event.actor}", label: "Event actor", description: "Event-triggered alerts: who or what caused it (an operator, or a system: actor)", group: "notification" },
  { token: "{event.message}", label: "Event detail", description: "Event-triggered alerts: the audit event's own text — the REASON, e.g. \"Discovery failed: LDAP bind refused\". Empty on every other trigger type", group: "notification" },
  { token: "{event.level}", label: "Event level", description: "Event-triggered alerts: the audit level of the source event (info / warning / error)", group: "notification" },
  { token: "{rule}", label: "Rule name", description: "Name of the triggering rule", group: "rule" },
  { token: "{rule.description}", label: "Rule description", description: "Description of the triggering rule", group: "rule" },
  { token: "{asset.ip}", label: "Endpoint IP", description: "The endpoint's current IP address", group: "asset" },
  { token: "{asset.mac}", label: "Endpoint MAC", description: "The endpoint's current MAC address", group: "asset" },
  { token: "{asset.type}", label: "Endpoint kind", description: "What the agent reported the endpoint is (e.g. workstation, server)", group: "asset" },
  { token: "{asset.status}", label: "Endpoint status", description: "Enrollment / connection status (e.g. online, offline)", group: "asset" },
  { token: "{asset.os}", label: "OS", description: "Operating system platform (windows / macos / linux)", group: "asset" },
  { token: "{asset.osVersion}", label: "OS version", description: "Operating system version", group: "asset" },
  { token: "{asset.user}", label: "Bound user", description: "The user bound to the endpoint (empty when none)", group: "asset" },
  { token: "{asset.posture}", label: "Posture", description: "The endpoint's posture state (compliant / noncompliant / unknown)", group: "asset" },
  { token: "{asset.agentVersion}", label: "Agent version", description: "The Charon agent version the endpoint runs", group: "asset" },
  { token: "{asset.domain}", label: "Domain", description: "The directory domain the agent reported (empty when not joined)", group: "asset" },
  { token: "{asset.tags}", label: "ZTNA tags", description: "The endpoint's ZTNA tags, comma-joined", group: "asset" },
  { token: "{escalation.tier}", label: "Escalation tier", description: "Escalation tier number (empty on the initial email)", group: "escalation" },
  { token: "{escalation.elapsed}", label: "Escalation elapsed", description: "Time since the notification fired (e.g. 1h 30m)", group: "escalation" },
  { token: "{repeat.attempt}", label: "Reminder number", description: "Which reminder this is (empty on the initial notification)", group: "escalation" },
  { token: "{repeat.elapsed}", label: "Reminder elapsed", description: "Time since the alert fired, on a reminder (e.g. 1h 30m)", group: "escalation" },
  { token: "{repeat.quiet}", label: "Quiet period ended", description: "On the first reminder after a quiet period, a sentence saying reminders have resumed and how long the alert has been active. Empty on every other send", group: "escalation" },
  { token: "{alert.change}", label: "What changed", description: "On the update sent when a grouped alert gains a member, what changed — e.g. \"Update: host-b joined.\" Empty on every other send", group: "notification" },
  { token: "{repeat.policy}", label: "Reminder policy", description: "Whether this alert will keep reminding, in words — e.g. \"Reminders every 15 minutes until acknowledged.\" Empty (and its row prunes away) when the automation doesn't repeat", group: "escalation" },
  { token: "{escalation.policy}", label: "Escalation policy", description: "Whether this alert goes over the reader's head if they leave it — e.g. \"Escalates in 30 minutes if not acknowledged.\" Empty when the automation has no escalation at the severity it fired at", group: "escalation" },
];

/**
 * The token catalog with each entry's section / scope / send time attached,
 * in PLACEMENT's order — the order the wizard lists them in, readable tokens
 * ahead of their raw twins ({metric.label} before {metric}).
 */
export const TEMPLATE_VARIABLES: TemplateVariable[] = Object.keys(PLACEMENT).map((token) => ({
  ...RAW_TEMPLATE_VARIABLES.find((v) => v.token === token)!,
  ...PLACEMENT[token]!,
}));

/** Escape a string for safe embedding in HTML text/attribute content. */
export function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Endpoint fields the template context draws on. Kept under polaris's name so
 * every caller ports verbatim; the engine builds it from the Endpoint row
 * (currentIp → ipAddress, currentMac → macAddress, deviceFacts.kind →
 * assetType, osPlatform → os, boundUserName ?? boundUserKey → boundUser,
 * deviceFacts.managedBy / .domain, EndpointTag → tags).
 */
export interface AssetTemplateDetail {
  /** Needed for {asset.link}; the rest are rendered directly. */
  id?: string | null;
  ipAddress?: string | null;
  macAddress?: string | null;
  assetType?: string | null;
  status?: string | null;
  os?: string | null;
  osVersion?: string | null;
  boundUser?: string | null;
  postureState?: string | null;
  agentVersion?: string | null;
  domain?: string | null;
  /** Management tools the agent reported (deviceFacts.managedBy). */
  managedBy?: string[] | null;
  tags?: string[] | null;
}

/** The `{asset.managedBy}` value — the reported management tools, joined. */
export function managedByLabel(a: AssetTemplateDetail | null | undefined): string {
  return (a?.managedBy ?? []).filter((m) => typeof m === "string" && m.trim()).join(", ");
}

export interface TemplateContextParts {
  /** The `{asset}` label — the endpoint hostname, or its id. */
  asset?: string;
  metric?: string;
  value?: string;
  threshold?: string;
  /** "Minutes since last seen" / "42 min" / "above 30 min" — utils/triggerSummary.triggerTokenParts. */
  metricLabel?: string;
  valueDisplay?: string;
  thresholdDisplay?: string;
  dimension?: string;
  /** GROUPED ALERTS (rule 22(e) (polaris 75)). On an alert that names several
   *  components, `{dimension}` is the capped list, so these three are the ways
   *  back to the parts of it a sentence may want on its own. All three are set
   *  on every alert — on an ungrouped one they describe its single component,
   *  which is exactly what they mean there, so a template using them is never
   *  broken by the automation not being grouped. */
  dimensionCount?: string;
  /** The component the alert leads with. */
  dimensionFirst?: string;
  /** Every affected component, uncapped. For a body, not a subject line. */
  dimensionList?: string;
  /** What the members ARE, so a surface can LABEL `{dimension}`. Blank on a
   *  single-endpoint alert; `{dimension.label}` falls back to the generic
   *  "Component" whenever there is a dimension but no noun for it. */
  dimensionNoun?: string;
  /** Overrides `{dimension.suffix}` (separator included). */
  dimensionSuffix?: string;
  /** What is wrong, as the verb of `{asset}` with its leading space. Blank
   *  unless a caller sets it. */
  conditionSuffix?: string;
  /** Composite triggers only — "k of n conditions met". */
  conditions?: string;
  message?: string;
  severity?: string;
  time?: Date | string;
  link?: string | null;
  ruleName?: string;
  ruleDescription?: string | null;
  /** "Minutes since last seen is 42 min" — utils/triggerSummary. */
  triggerSummary?: string;
  /**
   * What happens if nobody acts — the two sentences from
   * notificationTypes.followUpPolicy, resolved for the severity this alert
   * FIRED at. Supplied only on a fire (and a band change); deliberately absent
   * on a recovery or a reset, where an alert that is already over has no
   * follow-up left to describe.
   */
  repeatPolicy?: string;
  escalationPolicy?: string;
  /**
   * Event-path alerts: the source Event's own identity. Most event automations
   * fire on things that are NOT endpoints (an integration, a user),
   * where the endpoint facts prune away and this is the only thing the body can
   * say about what happened.
   */
  event?: {
    action?: string | null;
    level?: string | null;
    resourceType?: string | null;
    resourceName?: string | null;
    actor?: string | null;
    /**
     * The Event's own message — the REASON, which the action name alone never
     * gives ("integration.discover.error" vs "Discovery failed: RPC -11 no
     * valid session"). It reaches the email as its own facts row rather than
     * through `{message}`, so it survives an operator replacing the rule's
     * message template — and the 12 seeded event automations, which set
     * `messageTemplate: "{value}"` precisely to surface this text, no longer
     * depend on that indirection to say why anything failed.
     */
    message?: string | null;
  } | null;
  assetDetail?: AssetTemplateDetail | null;
  escalationTier?: number;
  escalationElapsed?: string;
  /** Which reminder this is; empty on the initial notification. */
  repeatAttempt?: number;
  repeatElapsed?: string;
  /**
   * On the reminder that ENDS a quiet-time hold: reminders have resumed, and
   * the alert has been active this long (rule 22(j), polaris 44). Supplied by the
   * escalation sweep's repeat pass; empty everywhere else, including on the
   * ordinary reminders inside a repeat schedule with no quiet time at all.
   */
  repeatQuiet?: string;
  /**
   * On the `[UPDATED]` send of a grouped alert (rule 22(e) (polaris 75)): which
   * components joined or came back (`describeGroupChanges`). Empty on every
   * other send, and never written into the stored templateCtx — a reminder
   * replaying that snapshot must not repeat an old update as news.
   */
  groupChange?: string;
  /**
   * IANA zone to render `{time.local}` and `{time.zone}` in. Omitted — which
   * is every caller today — means the INSTALL's own zone, and that is now the
   * whole story: an alert email is one message to one To line, so there is no
   * recipient whose zone could claim a copy of its own (polaris business rule 25).
   *
   * Kept as a parameter rather than inlined because the pair must always be
   * rendered in the SAME zone: a body whose timestamp says one thing and whose
   * footer names another is worse than either alone.
   */
  timeZone?: string | null;
}

const str = (v: string | null | undefined): string => v ?? "";

/**
 * "Aug 12, 2026, 1:46 PM CDT" — the trigger time as a person reads it, in
 * `timeZone` when one is given, otherwise the SERVER's zone.
 *
 * The zone used to be unconditionally the server's, on the reasoning that a
 * recipient's was unknowable from an email. That stopped being true with
 * User.timezone: the delivery layer now groups an alert's To list by the
 * recipients' zones and rebuilds the body once per group, so each copy names
 * the reader's own wall clock. Callers with no recipient in hand (webhooks,
 * a Slack post, the automation test preview) pass nothing and keep the server
 * zone, which is what they always had.
 *
 * `timeZoneName: "short"` is NOT optional here and must survive any edit: two
 * operators comparing the same alert in different zones need the label to tell
 * the copies apart, and it is the only thing that makes an "auto" recipient's
 * server-zone rendering self-describing.
 *
 * An unresolvable zone falls back to the server's rather than throwing — an
 * alert must never fail to send over a bad timezone string.
 *
 * ISO-8601 stays available as `{time}` for anything machine-read. It is a poor
 * default for a body, though: besides being unfriendly it is a 24-character
 * string with no break opportunity, which wrapped mid-token inside the facts
 * table. Returns "" for an unparseable input rather than "Invalid Date", so the
 * row prunes away instead of mailing an error.
 */
export function formatLocalTime(value: Date | string | null | undefined, timeZone?: string | null): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return d.toLocaleString("en-US", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
  } catch {
    // Either the zone is one this build's ICU cannot apply, or there is no
    // ICU data at all. Retry once WITHOUT the zone before giving up, so a bad
    // User.timezone costs the reader only the label they asked for and not the
    // whole legible timestamp.
    if (timeZone) return formatLocalTime(value, null);
    // A Node build without full ICU: the ISO form beats nothing.
    return d.toISOString();
  }
}

/**
 * "CDT (America/Chicago)" — the zone `{time.local}` was rendered in, named so
 * a reader somewhere else converts rather than guesses.
 *
 * Every alert email is ONE message now (polaris business rule 25), so its times are on
 * the install's clock rather than each reader's, and the email has to say
 * whose clock that is. The abbreviation alone is not enough to say it: "CST"
 * names zones six hours apart depending on who is reading, and a zone with no
 * abbreviation at all renders as "GMT+5:30". The IANA name in brackets is the
 * unambiguous half; the abbreviation is there because it is what the reader
 * sees stamped on the timestamp itself.
 *
 * Labelled AT the alert's own instant, not at render time: an alert raised in
 * July is "CDT" even if the escalation re-renders it in December.
 *
 * Degrades in both halves independently — a build whose ICU cannot name the
 * zone still prints the abbreviation, and one that cannot abbreviate still
 * prints the zone. "" requires BOTH to fail, which takes a Node with no ICU
 * data at all; there `formatLocalTime` has already fallen back to an ISO
 * string, so the footer reading "Times shown in" with nothing after it is the
 * least of that install's problems. Note it is NOT pruned if it happens: the
 * default body's line carries no colon (deliberately — `pruneEmptyTextLines`
 * deletes a "Label:" line with nothing after it, which would take the line out
 * on every alert), so nothing downstream is watching for an empty value.
 */
export function describeTimeZone(
  value: Date | string | null | undefined,
  timeZone?: string | null,
): string {
  let zone = (timeZone ?? "").trim();
  if (!zone) {
    // The same resolution `toLocaleString` performs with no timeZone option —
    // read here rather than imported from userTimezoneService, because a util
    // must not reach up into a service.
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      zone = "";
    }
  }
  const at = value instanceof Date ? value : value ? new Date(value) : new Date();
  const when = Number.isNaN(at.getTime()) ? new Date() : at;
  let short: string;
  try {
    short =
      new Intl.DateTimeFormat("en-US", {
        ...(zone ? { timeZone: zone } : {}),
        timeZoneName: "short",
      })
        .formatToParts(when)
        .find((part) => part.type === "timeZoneName")?.value ?? "";
  } catch {
    short = "";
  }
  if (short && zone && short !== zone) return `${short} (${zone})`;
  return short || zone;
}

/**
 * Flatten the fire-time parts into the token→string map the renderer consumes.
 * Every cataloged token gets a key (missing parts render as ""), so the map
 * serializes cleanly onto Notification.templateCtx.
 */
export function buildTemplateContext(parts: TemplateContextParts): Record<string, string> {
  const a = parts.assetDetail;
  const severity = str(parts.severity);
  const time = parts.time instanceof Date ? parts.time.toISOString() : str(parts.time);
  return {
    "asset": str(parts.asset),
    "metric": str(parts.metric),
    "value": str(parts.value),
    "threshold": str(parts.threshold),
    "metric.label": str(parts.metricLabel),
    "value.display": str(parts.valueDisplay),
    "threshold.display": str(parts.thresholdDisplay),
    "dimension": str(parts.dimension),
    "dimension.count": str(parts.dimensionCount),
    "dimension.first": str(parts.dimensionFirst),
    "dimension.list": str(parts.dimensionList),
    // Both derived from `{dimension}` itself rather than from the parts, so a
    // caller that renders the dimension differently — a grouped alert naming
    // every affected component — gets a label and a subject tag that agree with
    // it for free.
    "dimension.label": str(parts.dimension) ? (str(parts.dimensionNoun) || "Component") : "",
    // Carries its own separator so a subject line can append it unconditionally
    // and read correctly when there is no component: the token is the whole
    // phrase or nothing at all.
    "dimension.suffix": parts.dimensionSuffix ?? (str(parts.dimension) ? ` · ${str(parts.dimension)}` : ""),
    "condition.suffix": str(parts.conditionSuffix),
    "conditions": str(parts.conditions),
    "message": str(parts.message),
    "severity": severity,
    "severity.upper": severity.toUpperCase(),
    "severity.color": severityCss(severity),
    "time": time,
    // A pre-upgrade Notification.templateCtx has no key for this, so an
    // escalation re-rendering that snapshot renders it blank (unknown:"blank"
    // for our own default body) and the "Raised" row prunes away — a missing
    // row, never a literal "{time.local}" in an operator's inbox.
    "time.local": formatLocalTime(parts.time ?? null, parts.timeZone ?? null),
    // Which clock the line above is on. Rendered from the SAME zone argument,
    // so the two can never disagree — see describeTimeZone.
    "time.zone": describeTimeZone(parts.time ?? null, parts.timeZone ?? null),
    "link": str(parts.link),
    "rule": str(parts.ruleName),
    "rule.description": str(parts.ruleDescription),
    "trigger.summary": str(parts.triggerSummary),
    "event.action": str(parts.event?.action),
    "event.level": str(parts.event?.level),
    "event.resource": str(parts.event?.resourceName),
    "event.resourceType": str(parts.event?.resourceType),
    "event.actor": str(parts.event?.actor),
    "event.message": str(parts.event?.message),
    "asset.ip": str(a?.ipAddress),
    "asset.mac": str(a?.macAddress),
    "asset.type": str(a?.assetType),
    "asset.status": str(a?.status),
    "asset.os": str(a?.os),
    "asset.osVersion": str(a?.osVersion),
    "asset.user": str(a?.boundUser),
    "asset.posture": str(a?.postureState),
    "asset.agentVersion": str(a?.agentVersion),
    "asset.domain": str(a?.domain),
    "asset.tags": (a?.tags ?? []).join(", "),
    "asset.managedBy": managedByLabel(a),
    "asset.link": a?.id ? (assetPageUrl(a.id) ?? "") : "",
    // NOTE: no "ack" key — see the TEMPLATE_VARIABLES comment. It is
    // substituted per recipient at delivery-expansion time.
    "escalation.tier": parts.escalationTier !== undefined ? String(parts.escalationTier) : "",
    "escalation.elapsed": str(parts.escalationElapsed),
    // Present-but-EMPTY on the initial send, exactly like the escalation pair
    // above. The renderer leaves an unknown token in place, so a subject
    // containing {repeat.attempt} would print the literal braces on the first
    // email if these keys were absent. The sweep's repeat pass supplies them.
    "repeat.attempt": parts.repeatAttempt !== undefined ? String(parts.repeatAttempt) : "",
    "repeat.elapsed": str(parts.repeatElapsed),
    // Same present-but-empty contract as the pair above, and for the same
    // reason: the default body prints this token on EVERY send, so a missing
    // key would show the literal braces on the initial alert.
    "repeat.quiet": str(parts.repeatQuiet),
    // Same contract again: the default body prints it on every send.
    "alert.change": str(parts.groupChange),
    // Present-but-empty everywhere they don't apply, for the same reason the
    // four above are: the renderer leaves an UNKNOWN token in place, so a
    // body printing {repeat.policy} on a non-repeating alert would show the
    // literal braces if the key were absent instead of blank.
    "repeat.policy": str(parts.repeatPolicy),
    "escalation.policy": str(parts.escalationPolicy),
  };
}

/**
 * Stamp a recovery sentence into BOTH the headline slot and `{message}`.
 *
 * The default alert body leads with `{trigger.summary}` — "what this email is
 * about" — and deliberately prints no `{message}` line under it, because on a
 * FIRE the two say the same thing. On a RECOVERY they don't: the trigger
 * sentence would re-render the recovered reading ("Response time … is 120 ms"),
 * which under a green "resolved" header reads like a fresh alert about a healthy
 * device — and the one sentence that says it came back would appear nowhere.
 *
 * So the recovery sentence takes the headline as well. `{message}` keeps it too,
 * which leaves the in-app card, the chat/push bodies and any operator template
 * that prints `{message}` exactly as they were.
 */
export function setRecoverySentence(ctx: Record<string, string>, sentence: string): void {
  ctx["message"] = sentence;
  ctx["trigger.summary"] = sentence;
}

const TOKEN_RE = /\{([a-zA-Z][\w.]*)\}/g;

/**
 * Tokens that are deliberately NOT in buildTemplateContext because they are
 * resolved after the context exists:
 *   - `ack` is per-ALERT, filled at fan-out (notificationRecipientService)
 *   - `email.recipients` / `push.*` name the alert's other recipients, read
 *     from its delivery rows at send (alertPushRecipientsService)
 *   - `brand.*` is the install's letterhead, built at send (alertBrandService):
 *     the logo rides as an inline CID attachment, and an escalation sent hours
 *     later carries the CURRENT branding rather than a fire-time snapshot
 *
 * The renderer must leave these alone no matter what `unknown` says, or the
 * later pass finds nothing to substitute. Matched by prefix where a family
 * exists, so a new member of the family cannot drift out of the list.
 */
const DEFERRED_TOKEN_NAMES: ReadonlySet<string> = new Set(["ack", "email.recipients"]);

export function isDeferredToken(name: string): boolean {
  return (
    DEFERRED_TOKEN_NAMES.has(name) ||
    name.startsWith("brand.") ||
    name.startsWith("push.")
  );
}

/**
 * Render a template against a context map. Single regex pass — substituted
 * values are never re-interpolated (a value containing "{threshold}" stays
 * literal). Unknown tokens are left as-is. With opts.html, interpolated
 * VALUES are HTML-escaped; the operator's own template markup is not.
 */
export function renderNotificationTemplate(
  template: string,
  ctx: Record<string, string>,
  opts?: { html?: boolean; unknown?: "keep" | "blank"; json?: boolean },
): string {
  return template.replace(TOKEN_RE, (match, name: string) => {
    if (!(name in ctx)) {
      // A deferred token is filled by a LATER pass — blanking it here would
      // leave that pass nothing to find.
      if (isDeferredToken(name)) return match;
      // Operator templates keep an unknown token literal so a typo is visible
      // in the delivered message. Charon's OWN default body passes
      // unknown:"blank": a context assembled before a token existed (an
      // escalation re-rendering a pre-upgrade Notification.templateCtx) must
      // not leak "{rule}" into a subject line.
      return opts?.unknown === "blank" ? "" : match;
    }
    const v = ctx[name];
    if (opts?.json) return jsonStringFragment(v);
    return opts?.html ? escapeHtml(v) : v;
  });
}

/**
 * A value as it must appear INSIDE a JSON string literal: quotes, backslashes
 * and control characters escaped, the surrounding quotes left off. A token's
 * value is endpoint-reported (a hostname, an OS version, an event message), so
 * spliced raw into a JSON body it could close the string and add members to the
 * document (scan finding F227).
 */
export function jsonStringFragment(value: unknown): string {
  return JSON.stringify(String(value ?? "")).slice(1, -1);
}

/**
 * Is this template a JSON document once its tokens are filled in? Each token
 * is replaced by `0` — which is valid both inside a string and as a bare value
 * — and the result is parsed. A body that is form-encoded or plain text fails
 * the parse and is rendered as before; only a JSON body gets JSON escaping.
 */
export function templateIsJson(template: string): boolean {
  try {
    JSON.parse(template.replace(TOKEN_RE, "0"));
    return true;
  } catch {
    return false;
  }
}

/** Do any of these templates reference an `{asset.*}` detail token? */
export function templateNeedsAsset(templates: Array<string | null | undefined>): boolean {
  return templates.some((t) => typeof t === "string" && /\{asset\.[\w.]*\}/.test(t));
}

/** Automations-page URL for the {link} token + the "View:" footer
 *  (null when CHARON_PUBLIC_URL is unset). */
export function notificationsPageUrl(): string | null {
  const base = publicBaseUrl();
  if (!base) return null;
  return `${base}/automations.html`;
}

/**
 * URL that opens ONE endpoint on the Endpoints page (utils/assetOpenLink).
 * Null when CHARON_PUBLIC_URL is unset (a relative URL is useless in mail).
 */
export function assetPageUrl(assetId: string | null | undefined): string | null {
  const base = publicBaseUrl();
  if (!base || !assetId) return null;
  return `${base}${assetOpenPath(assetId)}`;
}

/** The acknowledge page's path for ONE alert. Shared by both callers below. */
function ackPath(notificationId: string): string {
  return `/alert-ack.html?id=${encodeURIComponent(notificationId)}`;
}

/**
 * Acknowledge URL for an EMAIL body. Null without a public URL, mirroring
 * notificationsPageUrl: a relative link in a mail client resolves against
 * nothing.
 *
 * The URL names the ALERT, never the recipient — the page behind it is an
 * ordinary logged-in Charon page, so WHO acknowledged comes from the session
 * the reader signs into rather than from the link. That is what lets one
 * composed body carry a working button for every recipient at once, instead of
 * fanning the send out one message per person (polaris business rule 25).
 */
export function ackUrlForEmail(notificationId: string): string | null {
  const base = publicBaseUrl();
  if (!base) return null;
  return `${base}${ackPath(notificationId)}`;
}

/**
 * Same link for a WEB PUSH payload. Never null — like pushDeepLinkUrl it falls
 * back to a relative path, which the service worker resolves against its own
 * origin, so push acknowledgement keeps working on installs that never set a
 * public URL.
 */
export function ackUrlForPush(notificationId: string): string {
  const base = publicBaseUrl();
  const path = ackPath(notificationId);
  return base ? `${base}${path}` : path;
}

/**
 * The follow-up policy sentences as ONE line, for surfaces with no facts
 * table to prune — a push body, a chat message.
 *
 * Reads the rendered context rather than the rule, so it cannot disagree with
 * what the email said about the same alert: both are the strings the engine
 * snapshotted at fire time. Returns "" when the automation neither repeats nor
 * escalates, which is the signal to leave the body exactly as it was.
 *
 * The quiet-period sentence leads when there is one, because on that send it
 * is the news and the policy sentences behind it are the background — a phone
 * notification is read one line at a time.
 */
export function followUpLine(ctx: Record<string, string>): string {
  return [ctx["repeat.quiet"], ctx["repeat.policy"], ctx["escalation.policy"]]
    .filter((s) => s && s.trim())
    .join(" ");
}

/**
 * The endpoint page for a WEB PUSH payload — the `assetPageUrl` sibling of
 * `ackUrlForPush`. Null when the alert names no endpoint (an integration or a
 * user), so the tray button disappears rather than pointing nowhere. With an
 * endpoint it falls back to a relative path (which the service worker
 * resolves against its own origin) so the button works on installs that never
 * set a public URL.
 */
export function assetUrlForPush(assetId: string | null | undefined): string | null {
  if (!assetId) return null;
  const base = publicBaseUrl();
  const path = assetOpenPath(assetId);
  return base ? `${base}${path}` : path;
}

const ACK_TOKEN_RE = /\{ack\}/g;

/**
 * Fill the deferred `{ack}` token once the alert has an id. Called at delivery
 * expansion, not at compose time — see the TEMPLATE_VARIABLES note.
 * A null url (no CHARON_PUBLIC_URL, so nothing in the mail could resolve)
 * renders empty, so a template that mentions {ack} degrades to a body without a
 * link rather than mailing the literal token.
 */
export function substituteAckToken(
  text: string,
  url: string | null,
  opts?: { html?: boolean },
): string {
  if (!text) return text;
  const value = url ?? "";
  return text.replace(ACK_TOKEN_RE, opts?.html ? escapeHtml(value) : value);
}

/**
 * Where a push notification should land, per enrolling surface. Charon has no
 * mobile app, so both surfaces land on the Automations page; the map keeps
 * polaris's shape because PushSubscription.surface is stored per browser.
 */
export const PUSH_DEEP_LINK_PATHS = {
  desktop: "/automations.html",
  mobile: "/automations.html",
} as const;

export type PushSurface = keyof typeof PUSH_DEEP_LINK_PATHS;

export function normalizePushSurface(value: unknown): PushSurface {
  return value === "mobile" ? "mobile" : "desktop";
}

/**
 * Deep link for a web-push payload. Unlike `notificationsPageUrl` this NEVER
 * returns null: when CHARON_PUBLIC_URL is unset it emits a relative path,
 * which the service worker resolves via client.navigate()/openWindow().
 */
export function pushDeepLinkUrl(surface: unknown): string {
  const path = PUSH_DEEP_LINK_PATHS[normalizePushSurface(surface)];
  const base = publicBaseUrl();
  return base ? `${base}${path}` : path;
}

/** "92m" → "1h 32m"-style elapsed formatting for {escalation.elapsed}. */
export function formatElapsed(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}
