/**
 * src/utils/alertEmailTemplate.ts — the default alert email, as a TEMPLATE.
 *
 * The old default was two lines: the message, and a "View:" link to
 * /automations.html — a page that lists automations rather than the endpoint
 * the alert is about. This is the replacement, and it is deliberately expressed
 * in the same `{token}` vocabulary an operator types into a Notify action's
 * "Customize the email" fields rather than as server-side string building.
 *
 * Ported from polaris (Charon business rule 22); polaris's chart, interface,
 * process, dependency-path and path-graph sections are not part of Charon.
 *
 * That matters for one reason: what Charon sends and what the operator can
 * edit are the same text. The automation wizard prefills a new Notify action
 * with exactly these strings (schema.defaultEmailTemplate), so the email in
 * the inbox is always the template on the screen — edit it, reorder it, and
 * the result is what ships. A stored automation that carries
 * no composition still renders through here, so existing rules get the new
 * body without a migration.
 *
 * HTML rules, learned the hard way by everyone who has done this:
 *   - tables, not flexbox or grid (Outlook renders through Word)
 *   - inline styles only; no <style> block, no classes
 *   - no remote images — the letterhead logo rides as an inline CID attachment
 *   - a real plain-text alternative, since some clients show only that
 *
 * Rows whose token renders empty are dropped by `pruneEmptyRows` before send,
 * so an endpoint with no bound user and no domain doesn't email a column of
 * blank cells.
 */

/**
 * `{dimension.suffix}` is the grouped alert's members with their own
 * separator, or nothing — so the subject names them on a grouped alert and is
 * unchanged on every single-endpoint one. `{condition.suffix}` is the same
 * shape: blank unless a caller sets it.
 */
export const DEFAULT_ALERT_SUBJECT = "[{severity.upper}] {asset}{condition.suffix}{dimension.suffix} — {rule}";

/**
 * Every earlier DEFAULT_ALERT_SUBJECT, oldest first. The wizard used to store
 * a snapshot of the default on every new Notify action whether or not the
 * operator touched it, so a stored subject equal to one of these is the
 * default nobody chose to own — and it renders as the CURRENT default
 * (`isRetiredDefaultSubject`), or those automations never get a fix made to
 * it. Append the outgoing string here whenever the default changes.
 */
export const RETIRED_DEFAULT_ALERT_SUBJECTS: readonly string[] = [
  "[{severity.upper}] {asset} — {rule}",
  "[{severity.upper}] {asset}{dimension.suffix} — {rule}",
  "[{severity.upper}] {asset}{dimension.suffix} — {rule}{dependency.tag}",
  // Polaris's last default, which a portability import may carry in.
  "[{severity.upper}] {asset}{condition.suffix}{dimension.suffix} — {rule}{dependency.tag}",
];

/** Is this stored subject one of the retired defaults (whitespace-trimmed)? Pure. */
export function isRetiredDefaultSubject(subject: string | null | undefined): boolean {
  const s = subject?.trim();
  return !!s && RETIRED_DEFAULT_ALERT_SUBJECTS.includes(s);
}

/** Did an operator write this subject? Not when it is blank, and not when it
 *  is a stored copy of a retired default. The one test behind every "only when
 *  nobody set a subject" decision — the default fallback and the [REMINDER n] /
 *  [UPDATED · n] / [ESCALATION n] prefixes — so they never disagree. Pure. */
export function isOperatorSubject(subject: string | null | undefined): boolean {
  return !!subject?.trim() && !isRetiredDefaultSubject(subject);
}

/**
 * Plain-text alternative. Not a stripped copy of the HTML: it is the version
 * a pager gateway or a text-only client shows, so the links are spelled out
 * rather than hidden behind anchors.
 */
export const DEFAULT_ALERT_TEXT = [
  // The letterhead's text form: "Charon — Zero Trust Network Access". No image
  // here, so this is the only thing naming the sender. Renders away (and its
  // blank line collapses) on an install that blanked both fields.
  "{brand.header}",
  "",
  "{severity.upper}: {trigger.summary}",
  "",
  // The reminder that ends a quiet period leads with the fact that it does,
  // and with the alert's age (rule 22(j), polaris 44). Above the facts because
  // after a silent night "how long has this been going on" is the question,
  // and it renders away — collapsing its blank line with it — on every other
  // send, including every ordinary reminder.
  "{repeat.quiet}",
  // What an [UPDATED] send of a grouped alert is about (polaris rule 75): the
  // member that joined, or came back after recovering. Renders away on every
  // other send.
  "{alert.change}",
  "",
  // No {message} line — it restates the trigger sentence above. The two
  // bodies must stay in step or an operator editing one wonders why the other
  // differs. "Subject", not "Endpoint": an event automation can be about
  // Charon itself or an integration rather than an endpoint.
  "Subject:    {asset}",
  // The members of a grouped alert. `{dimension.label}` renders blank on a
  // single-endpoint alert, leaving a bare ": " that `pruneEmptyTextLines`
  // drops (its label is optional for exactly this line).
  "{dimension.label}: {dimension}",
  "IP:         {asset.ip}",
  "User:       {asset.user}",
  "OS:         {asset.os} {asset.osVersion}",
  "Posture:    {asset.posture}",
  "Tags:       {asset.tags}",
  "Managed by: {asset.managedBy}",
  "Event:      {event.action}",
  "Resource:   {event.resource}",
  "Triggered by: {event.actor}",
  "Detail:     {event.message}",
  "Severity:   {severity}",
  // What happens if they do nothing. Both prune away (pruneEmptyTextLines)
  // on an automation that neither repeats nor escalates, so a one-shot alert
  // is unchanged.
  "Reminders:  {repeat.policy}",
  "Escalation: {escalation.policy}",
  // {time.local} rather than {time}: the ISO-8601 form is what a machine wants,
  // and it is a 24-character unbreakable string that wraps mid-token in the
  // HTML table. {time} stays catalogued for operator templates.
  "Raised:     {time.local}",
  // How long it has been going on. Blank (and pruned) on the initial alert,
  // filled on every reminder.
  "Active for: {repeat.elapsed}",
  "",
  "Open endpoint:    {asset.link}",
  "Acknowledge:      {ack}",
  "",
  // The HTML footer's other half: who else this alert reached. Renders away,
  // collapsing its blank line with it, when there is nobody to name. No colon
  // in the rendered line: `pruneEmptyTextLines` deletes any "Label:" line with
  // nothing after it.
  "{push.recipients}",
  "{email.recipients}",
  // Which clock every time in this email is on: the email is ONE message to
  // everyone the automation names (polaris rule 25), so the times are the
  // install's, not the reader's.
  "Times shown in {time.zone}",
].join("\n");

/**
 * One label/value row of the facts table.
 *
 * The label column is a FIXED width rather than shrink-to-fit. With auto
 * layout the two columns are sized from their content, so a body whose facts
 * are down to "Automation" and "Raised" — an alert about no endpoint, where
 * the endpoint rows prune away — gave the labels most of the 600px and
 * wrapped the values into a two-word-wide gutter. A fixed label column means
 * the value always gets the rest of the card, and `word-break` keeps a long
 * unbroken value (a URL, an ISO timestamp) inside it instead of widening the
 * table past the card. `vertical-align:top` keeps a wrapped value's first line
 * level with its label.
 */
export const factRow = (label: string, value: string): string =>
  `<tr><td width="140" style="width:140px;padding:3px 12px 3px 0;color:#6b7280;vertical-align:top;white-space:nowrap">${label}</td>` +
  `<td style="padding:3px 0;vertical-align:top;word-break:break-word">${value}</td></tr>`;

/**
 * HTML body. The two buttons are bulletproof-ish table buttons rather than
 * styled anchors so Outlook renders them as buttons and not as underlined
 * text; both degrade to plain links everywhere else.
 */
export const DEFAULT_ALERT_HTML = [
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;padding:16px 0;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif">',
  '<tr><td align="center">',
  '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden">',
  // Severity bar + headline
  '<tr><td style="background:{severity.color};height:5px;line-height:5px;font-size:0">&nbsp;</td></tr>',
  '<tr><td style="padding:18px 22px 6px">',
  // Two columns: the alert on the left, the install's letterhead on the right.
  // A table rather than two floated divs — Outlook renders through Word, which
  // has no float. (What keeps `pruneEmptyRows` off the two-cell row this opens
  // is the one-cell table INSIDE the letterhead cell; see the note there.)
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>',
  '<td style="vertical-align:top">',
  '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:{severity.color};font-weight:700">{severity} alert</div>',
  '<div style="font-size:19px;font-weight:600;color:#1f2430;margin-top:4px">{asset}</div>',
  // What fired, in the builder's own words, with the reading in it. This leads
  // because "Minutes since last seen is 42 min" is the sentence the operator
  // wrote the automation in — the raw message reads like a log line.
  '<div style="font-size:16px;font-weight:600;color:{severity.color};margin-top:8px">{trigger.summary}</div>',
  // The quiet-period notice (rule 22(j), polaris 44). A DIV, not a facts row, for
  // two reasons: it belongs above the facts on the one send it appears on, and
  // `pruneEmptyDivs` deletes an exactly-empty div — so on every other send it
  // and its whole band of padding disappear rather than leaving a grey stripe.
  // No token but this one inside it, or the div is never exactly empty.
  '<div style="font-size:13px;font-weight:600;color:#374151;background:#f3f4f6;border-left:3px solid {severity.color};padding:8px 10px;margin-top:10px">{repeat.quiet}</div>',
  // The [UPDATED] notice of a grouped alert (rule 22(e) (polaris 75)) — what changed
  // since the last email. A DIV, not a facts row: it belongs above the facts on
  // the one send it appears on, and `pruneEmptyDivs` deletes an exactly-empty
  // div — so with this token alone inside it, it disappears, padding and all,
  // on every other send.
  '<div style="font-size:13px;font-weight:600;color:#374151;background:#f3f4f6;border-left:3px solid {severity.color};padding:8px 10px;margin-top:10px">{alert.change}</div>',
  // {message} is deliberately NOT printed under it. The two say the same thing:
  // the sentence above is generated from the automation's own trigger, and the
  // message — whether the generated default or a template like "{asset} is
  // offline" — restates it. The message keeps its real homes (the in-app
  // alert card, and every chat / push body, which have no trigger sentence),
  // and {message} stays catalogued for an operator who wants it back.
  "</td>",
  // The letterhead — logo, application name, subtitle — right-aligned opposite
  // the headline. `{brand.header}` is DEFERRED (alertBrandService, at delivery)
  // because the logo rides as an inline CID attachment, and it
  // expands to the cell's whole contents or to nothing at all, so an install
  // with no mark and no subtitle leaves an empty cell rather than a gap where
  // text used to be. The fixed width keeps the headline's column from
  // collapsing when a wide logo is in play.
  //
  // The inner one-cell table is not decoration: it is what makes this row
  // IMMUNE to `pruneEmptyRows`. The header is a two-cell row whose second cell
  // is empty on an install with no letterhead — precisely the label/value shape
  // that pass deletes, and deleting it would take the severity line, the
  // subject and the trigger sentence with it. A row containing a `<table>`
  // fails that pattern outright, and a one-cell row is never a candidate. It
  // also right-aligns in Outlook, which honours `align` on a table where it
  // ignores an auto margin.
  // 168 = alertBrandService's MAX_LOGO_WIDTH (150) + this cell's 14px gutter,
  // rounded up: a declared width narrower than the image it holds is a width
  // the mail client silently overrides, widening the cell into the headline.
  // The two numbers have to move together.
  '<td width="168" style="width:168px;padding-left:14px;vertical-align:top;text-align:right">',
  '<table role="presentation" cellpadding="0" cellspacing="0" align="right"><tr>',
  '<td style="text-align:right">{brand.header}</td>',
  "</tr></table>",
  "</td>",
  "</tr></table>",
  "</td></tr>",
  // Facts
  '<tr><td style="padding:10px 22px 0">',
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#374151;border-collapse:collapse">',
  // The members of a grouped alert — first, because on such an alert it is
  // the most specific fact there is. Both cells render blank on a
  // single-endpoint alert and `pruneEmptyRows` drops the row.
  factRow("{dimension.label}", "{dimension}"),
  factRow("IP address", "{asset.ip}"),
  factRow("Bound user", "{asset.user}"),
  factRow("OS", "{asset.os} {asset.osVersion}"),
  factRow("Posture", "{asset.posture}"),
  factRow("ZTNA tags", "{asset.tags}"),
  factRow("Managed by", "{asset.managedBy}"),
  // Event-path rows. An event automation usually fires on something that is
  // NOT an endpoint (an integration, a user, the server), so the endpoint rows above
  // prune away and these are the only facts the reader gets. They prune away
  // in turn on a metric alert, which has no event behind it.
  factRow("Event", "{event.action}"),
  factRow("{event.resourceType}", "{event.resource}"),
  factRow("Triggered by", "{event.actor}"),
  // The event's own text — the REASON. "integration.discovery.failed" names
  // what broke and this says why ("Discovery failed: LDAP bind refused"). It
  // rides its own row rather than {message} so it survives whatever the rule's
  // message template says; last of the event rows because it's the long one.
  factRow("Detail", "{event.message}"),
  factRow("Automation", "{rule}"),
  factRow("Raised", "{time.local}"),
  // How long it has been going on — beside the time it was raised, since the
  // two are read together. Empty (and pruned by pruneEmptyRows) on the initial
  // alert, filled on every reminder. Mirrors the text body's "Active for"
  // line; the two must stay in step.
  factRow("Active for", "{repeat.elapsed}"),
  // What happens if the reader does nothing. Last in the facts table, under
  // the automation that decided it — these describe the AUTOMATION's
  // behaviour, not the endpoint's, so they belong beside {rule} rather than up
  // among the endpoint facts. Both prune away (pruneEmptyRows) on an alert that
  // neither repeats nor escalates, which is most of them.
  factRow("Reminders", "{repeat.policy}"),
  factRow("Escalation", "{escalation.policy}"),
  "</table>",
  "</td></tr>",
  // Actions
  '<tr><td style="padding:16px 22px 22px">',
  '<table role="presentation" cellpadding="0" cellspacing="0"><tr>',
  '<td style="border-radius:6px;background:{severity.color}"><a href="{ack}" style="display:inline-block;padding:11px 18px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none">Acknowledge alert</a></td>',
  '<td style="width:10px">&nbsp;</td>',
  '<td style="border-radius:6px;border:1px solid #d1d5db"><a href="{asset.link}" style="display:inline-block;padding:10px 17px;font-size:14px;font-weight:600;color:#374151;text-decoration:none">Open endpoint</a></td>',
  "</tr></table>",
  "</td></tr>",
  "</table>",
  // The footer, as ONE block rather than stacked lines. The type is declared
  // once, on the container, so `{push.recipients}` and `{email.recipients}` —
  // who else this alert buzzed and who else it mailed, both filled at delivery
  // by alertPushRecipientsService — cannot drift away from the "Sent by
  // Charon" line they sit on top of, and so the three read as one footnote
  // rather than as paragraphs 10px apart.
  //
  // The token expands to a complete `<div>` of its own or to nothing at all,
  // which is what keeps an automation that pushes to nobody from mailing an
  // empty line: `pruneEmptyDivs` runs at COMPOSE time, before this token is
  // filled, so it would never see it. The container is never empty either way
  // — the sender line is inside it — so that pass can't take the footer with
  // it on an install that pushes to nobody at all.
  '<div style="font-size:11px;color:#9ca3af;margin-top:10px">',
  "{push.recipients}",
  "{email.recipients}",
  // See the text body. Above the sender line and inside the same footer block,
  // so the three read as one footnote.
  '<div>Times shown in {time.zone}</div>',
  '<div>Sent by Charon · automation "{rule}"</div>',
  "</div>",
  "</td></tr></table>",
].join("\n");

export interface AlertEmailTemplate {
  subjectTemplate: string;
  bodyTextTemplate: string;
  bodyHtmlTemplate: string;
}

export function defaultAlertEmailTemplate(): AlertEmailTemplate {
  return {
    subjectTemplate: DEFAULT_ALERT_SUBJECT,
    bodyTextTemplate: DEFAULT_ALERT_TEXT,
    bodyHtmlTemplate: DEFAULT_ALERT_HTML,
  };
}

/**
 * Drop rows / lines whose value came out empty.
 *
 * Every `{asset.*}` token renders "" when the field is unset, so an endpoint
 * with no bound user and no domain would otherwise mail a facts table of
 * blank cells — which reads as broken rather than as "not applicable".
 *
 * HTML: a `<tr>` whose SECOND cell has no text content is removed. Text: a
 * "Label: <nothing>" line is removed. Both operate on the RENDERED body, so
 * an operator's own rows get the same treatment as ours.
 */
export function pruneEmptyRows(html: string): string {
  // The match may NOT span a nested `<table>` or a second `<tr>`. Without those
  // two exclusions the pattern started at a layout row — `<tr><td>` wrapping the
  // facts table — and ran to the first `</tr>` inside it, which belongs to the
  // first FACT row. That span looks exactly like a two-cell label/value pair
  // (the container's own <td>, then the fact row's empty value cell), so
  // dropping it took the facts table's opening `<table>` tag with it: the
  // surviving rows reparented onto the 600px card and the now-unmatched
  // `</table>` closed the card early, putting the buttons OUTSIDE the box. It
  // fired whenever the first fact row was empty — e.g. on every alert about no
  // endpoint, which has no {asset.ip}.
  //
  // Failing the match at the container (rather than matching and skipping it)
  // is what lets the engine advance INTO the table and judge each fact row on
  // its own; a guard that returned the container unchanged consumed the first
  // fact row with it and left an empty "IP address" cell behind.
  return html.replace(/<tr\b[^>]*>(?:(?!<\/tr>|<tr\b|<table\b).)*<\/tr>/gs, (row) => {
    const cells = Array.from(row.matchAll(/<td[^>]*>(.*?)<\/td>/gs), (m) => m[1] ?? "");
    // Only touch two-cell label/value rows — never the layout scaffolding,
    // the severity bar, or the button row.
    if (cells.length !== 2) return row;
    const value = cells[1]!.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();
    return value.length === 0 ? "" : row;
  });
}

/**
 * Drop a button whose link came out empty.
 *
 * {ack} is blank on an all-clear, and on an install with no
 * CHARON_PUBLIC_URL for everyone —
 * and {asset.link} is blank without that public URL too.
 * Left alone, those render as `<a href="">` — a button that reloads whatever
 * page the reader is on, which is worse than no button. The spacer cell
 * between the two buttons goes with them when it ends up on an edge.
 */
export function pruneDeadLinks(html: string): string {
  return html
    .replace(/<td[^>]*>\s*<a\s+href=""[^>]*>.*?<\/a>\s*<\/td>/gs, "")
    // A spacer left at the start or end of its row after the drop.
    .replace(/(<tr>)\s*<td style="width:10px">&nbsp;<\/td>/g, "$1")
    .replace(/<td style="width:10px">&nbsp;<\/td>\s*(<\/tr>)/g, "$1")
    // An operator's own template needn't wrap its button in a cell. A bare
    // anchor with an empty href is dead wherever it sits, and since a
    // recipient who may not acknowledge is now mailed the blanked body on
    // purpose (polaris business rule 25), leaving one behind means a live-looking
    // "Acknowledge" that does nothing.
    .replace(/<a\s+href=""[^>]*>.*?<\/a>/gs, "");
}

/**
 * Drop a header line whose token rendered empty.
 *
 * The header's three lines are divs, not table rows, so `pruneEmptyRows` never
 * saw them: an alert with no subject line ({asset} empty) or no trigger
 * sentence (a context snapshotted before that token existed) mailed an empty
 * div and the vertical space that goes with it. Only exactly-empty divs match,
 * so nothing with content — or with a token still waiting for its
 * delivery-time fill — is touched.
 */
export function pruneEmptyDivs(html: string): string {
  return html.replace(/<div\b[^>]*>\s*<\/div>\n?/g, "");
}

/** Text-body counterpart: drop "Label:" lines with nothing after the colon. */
export function pruneEmptyTextLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => {
      // The label is OPTIONAL so a line whose label is itself a token — the
      // members row, whose "{dimension.label}" renders blank on a
      // single-endpoint alert — is dropped as the empty row it is rather than surviving as a
      // stray ": ". A line with no colon at all still never matches.
      const m = /^([A-Za-z][\w .]*)?:\s*(.*)$/.exec(line);
      if (!m) return true;
      return m[2]!.trim().length > 0;
    })
    .join("\n")
    // Collapse the runs of blank lines the drops leave behind.
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * How a TEST email says so, in the three places a reader looks (polaris rule 65).
 *
 * NOT a template token, deliberately. `{test.notice}` in the default body would
 * be marking an operator can delete — by customizing the body, or simply by
 * having customized it before this existed — and the one email that must never
 * be mistaken for an outage is the one whose marking cannot be edited away. So
 * it is stitched on at delivery, after every substitution and every pruning
 * pass, to whatever body the automation composed.
 *
 * Three surfaces, because a forwarded alert is read in three ways: the subject
 * (all a phone's lock screen shows), the top of the body (what the reader sees
 * before the severity bar), and the plain-text alternative (what a pager
 * gateway or a text-only client renders).
 */
export const TEST_SUBJECT_PREFIX = "[TEST] ";

const TEST_BANNER_HTML = [
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif">',
  '<tr><td align="center" style="padding:16px 0 0">',
  '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:100%;background:#fef3c7;border:1px solid #d97706;border-radius:10px">',
  '<tr><td style="padding:12px 16px;font-size:13px;color:#7c2d12;line-height:1.45">',
  '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;font-weight:700">Test message — not a real alert</div>',
  '<div style="margin-top:4px">Sent from the automation builder to check that delivery works. The endpoint, addresses and readings below are invented sample data — no endpoint is in this state, and nothing needs attention.</div>',
  "</td></tr></table>",
  "</td></tr></table>",
].join("");

const TEST_BANNER_TEXT = [
  "*** TEST MESSAGE — NOT A REAL ALERT ***",
  "Sent from the automation builder to check that delivery works. The endpoint,",
  "addresses and readings below are invented sample data — no endpoint is in",
  "this state, and nothing needs attention.",
  "",
].join("\n");

/**
 * Stamp a composed alert email as a test. Idempotent on the subject so a body
 * whose own template already says TEST doesn't end up saying it twice.
 */
export function markEmailAsTest<T extends { subject: string; text: string; html?: string }>(msg: T): T {
  return {
    ...msg,
    subject: msg.subject.startsWith(TEST_SUBJECT_PREFIX) ? msg.subject : `${TEST_SUBJECT_PREFIX}${msg.subject}`,
    text: `${TEST_BANNER_TEXT}\n${msg.text}`,
    ...(msg.html ? { html: `${TEST_BANNER_HTML}${msg.html}` } : {}),
  };
}
