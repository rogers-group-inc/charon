/**
 * src/services/notificationDeliveryService.ts
 *
 * Drains pending NotificationDelivery rows and dispatches each through its
 * configured NotificationChannel (email SMTP/M365 / webhook slack-teams /
 * pushbullet / web_push) — or, for transport "api_call", straight from the
 * row's meta (channelId is NULL by design there; the request spec was
 * rendered at fire time by automationActionService). Driven by the
 * deliverNotifications job (~15s).
 *   - pull a bounded batch of pending rows (attempts < MAX_ATTEMPTS),
 *   - resolve each row's channel + config (secrets live on the channel),
 *   - dispatch with bounded concurrency,
 *   - mark sent / failed (failed rows retry until MAX_ATTEMPTS),
 *   - a NULL (deleted) channel → permanent fail, EXCEPT api_call rows whose
 *     NULL channel is legitimate (normal retry path); a DISABLED channel is
 *     an ordinary failure that retries until MAX_ATTEMPTS, so re-enabling it
 *     within those ticks still delivers (pinned in
 *     notificationDeliveryService.test.ts),
 *   - prune dead push subscriptions (HTTP 410/404),
 *   - write ONE summary audit Event per non-empty drain.
 */

import { chunkArray } from "../utils/chunk.js";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { logger } from "../utils/logger.js";
import { notificationsPageUrl, pushDeepLinkUrl, ackUrlForEmail, ackUrlForPush, assetUrlForPush } from "../utils/notificationTemplate.js";
import type { InlineAttachment } from "./notificationChannels/emailChannel.js";
import { buildAlertBrandBlock, brandTokensIn, substituteBrandTokens, BRAND_LOGO_CID } from "./alertBrandService.js";
import {
  buildRecipientBlocks,
  pushRecipientTokensIn,
  substitutePushRecipientTokens,
  emailRecipientTokensIn,
  substituteEmailRecipientTokens,
  type PushRecipientBlock,
} from "./alertPushRecipientsService.js";
import { markEmailAsTest, pruneEmptyTextLines } from "../utils/alertEmailTemplate.js";
import { logEvent, logEventsBatch, type LogEventInput } from "./eventService.js";
import { type ChannelType, ALERT_EMAIL_SENT_ACTION } from "./notificationTypes.js";
import { openChannelConfig } from "./notificationChannelService.js";
import { openActionHeaders } from "../utils/actionHeaderMask.js";
import { sendSmtpEmail, sendM365Email, type EmailMessage } from "./notificationChannels/emailChannel.js";
import { sendWebhook } from "./notificationChannels/webhookChannel.js";
import { sendPushbullet } from "./notificationChannels/pushbulletChannel.js";
import { sendWebPush, type WebPushError } from "./notificationChannels/webPushChannel.js";
import { sendApiCall } from "./notificationChannels/apiCallChannel.js";
import { AppError } from "../utils/errors.js";

const MAX_ATTEMPTS = 3;
const BATCH_SIZE = 200;
const CONCURRENCY = 8;

interface ChannelInfo {
  id: string;
  type: string;
  enabled: boolean;
  config: Record<string, unknown>;
}

export interface DeliveryRow {
  id: string;
  channelId: string | null;
  transport: string;
  target: string;
  meta: unknown;
  attempts: number;
  notification: {
    id: string;
    message: string;
    severity: string;
    assetId: string | null;
    assetHostname: string | null;
    /** The automation, for the "email sent" Event's details. */
    ruleId: string | null;
    triggeredAt: Date;
    /** A wizard "Send Test Email" fire: the body is banner-marked and
     *  subject-prefixed TEST (see `utils/sampleAlertDevice`). */
    testRun: boolean;
    /** The automation that raised it — named on the endpoint's "email sent"
     *  Event. Null for a rule-less alert or a deleted rule. */
    rule?: { name: string } | null;
  };
}

/**
 * Per-drain-pass render memo.
 *
 * One alert can produce several delivery rows rendering the SAME body — a rule
 * routed to two email channels, an escalation tier re-sending it, a retry of a
 * row that failed earlier in the pass. Scoped to ONE drain pass and never
 * module-level. PROMISES are cached, not results, so rows dispatched
 * concurrently in the same chunk share a single build.
 *
 * Charon divergence (business rule 22): polaris also memoizes its last-hour
 * charts, the interface / LLDP block, the top-process table, the dependency
 * path diagram and the Path Monitor graphs here. Charon has no telemetry
 * series, no interfaces, no processes, no dependency tree and no path checks,
 * so those deferred blocks are not carried; the recipient footer is.
 */
interface RenderMemo {
  /** Keyed by notification AND dispatch: the recipient lines describe one
   *  fan-out, so the two email rows of a single fire share an entry while a
   *  reminder drained in the same pass gets its own. */
  recipients: Map<string, Promise<{ push: PushRecipientBlock; email: PushRecipientBlock }>>;
}

function newRenderMemo(): RenderMemo {
  return { recipients: new Map() };
}

/** Memoized read-through: one build per key per drain. */
function memoize<T>(cache: Map<string, Promise<T>>, key: string, build: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  const p = build();
  cache.set(key, p);
  return p;
}

function titleFor(n: DeliveryRow["notification"], meta?: Record<string, unknown>): string {
  const sev = severityFor(n, meta).toUpperCase();
  return n.assetHostname ? `[${sev}] ${n.assetHostname}` : `[${sev}] Charon notification`;
}

/**
 * The severity / text a body-less transport (push, Slack, Teams, Pushbullet)
 * states for this row. An all-clear row (`meta.allClear`, stamped at fan-out
 * with the recovery sentence) says "resolved" — the notification row still
 * holds the FIRE's severity and message, which is what these transports used
 * to repeat verbatim on the send meant to close the alert.
 */
function severityFor(n: DeliveryRow["notification"], meta?: Record<string, unknown>): string {
  return meta?.allClear === true ? "resolved" : n.severity;
}

function messageFor(n: DeliveryRow["notification"], meta?: Record<string, unknown>): string {
  return meta?.allClear === true && typeof meta.message === "string" && meta.message ? meta.message : n.message;
}

function cfgStr(config: Record<string, unknown>, key: string): string {
  const v = config[key];
  return typeof v === "string" ? v : "";
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

/**
 * Build the EmailMessage for an email-transport delivery row. Composed rows
 * (meta.composed — rule emailComposition / escalation tiers) carry the full
 * pre-rendered snapshot; legacy rows (including pre-upgrade pending rows) get
 * the byte-identical default subject/body.
 */
async function emailMessageFor(d: DeliveryRow, meta: Record<string, unknown>, url: string | null, memo: RenderMemo): Promise<EmailMessage | { error: string }> {
  if (meta.composed === true) {
    const to = asStringArray(meta.to);
    if (to.length === 0) return { error: "composed email delivery has no To recipients" };
    let text = typeof meta.text === "string" ? meta.text : d.notification.message;
    let html = typeof meta.html === "string" && meta.html ? meta.html : undefined;

    // Who else THIS SEND reached — buzzed, and mailed. Built here because the
    // delivery rows
    // these lines count are created by `expandDeliveries` AFTER this body was
    // composed, so fire time is not merely the wrong place to read them — they
    // do not exist yet. The email half reads rows the drain is in the middle of
    // sending, this one included, which is the point: the footer names the
    // whole audience of the fan-out, not the subset that happens to have
    // drained.
    //
    // `meta.dispatch` is which fan-out that is — stamped by expandDeliveries,
    // shared by every row one executeActions call produced. Absent on a row
    // queued before this shipped, and buildRecipientBlocks then reads the whole
    // alert exactly as it used to. Memoized per (alert, dispatch), since a fire
    // with two notify actions drains two email rows that would otherwise ask
    // the identical question twice.
    const wantsPushLine = pushRecipientTokensIn(text, html).size > 0;
    const wantsEmailLine = emailRecipientTokensIn(text, html).size > 0;
    if (wantsPushLine || wantsEmailLine) {
      // ONE memoized build for both lines even when only one is referenced:
      // the read is the same indexed query either way, and a body carrying
      // just one of the tokens is the uncommon case (both live in the default
      // footer). Splitting the memo per token would double the queries on the
      // common one to save nothing on the rare one.
      const dispatchId = typeof meta.dispatch === "string" && meta.dispatch ? meta.dispatch : null;
      const blocks = await memoize(memo.recipients, `${d.notification.id}|${dispatchId ?? ""}`, () =>
        buildRecipientBlocks(d.notification.id, dispatchId),
      );
      if (wantsPushLine) {
        text = pruneEmptyTextLines(substitutePushRecipientTokens(text, blocks.push.text));
        if (html) html = substitutePushRecipientTokens(html, blocks.push.html);
      }
      if (wantsEmailLine) {
        text = pruneEmptyTextLines(substituteEmailRecipientTokens(text, blocks.email.text));
        if (html) html = substituteEmailRecipientTokens(html, blocks.email.html);
      }
    }

    // The letterhead, built at delivery so an escalation sent hours later
    // carries the install's CURRENT branding; the logo attachment rides along
    // only when the substituted HTML references it.
    const branded = await applyBrandLetterhead<{ text: string; html?: string; attachments?: InlineAttachment[] }>({ text, html });
    text = branded.text;
    html = branded.html;
    const attachments = branded.attachments;

    const composedMsg: EmailMessage = {
      to,
      cc: asStringArray(meta.cc),
      bcc: asStringArray(meta.bcc),
      subject: typeof meta.subject === "string" && meta.subject ? meta.subject : titleFor(d.notification),
      text,
      html,
      ...(attachments?.length ? { attachments } : {}),
    };
    // LAST, after every substitution and pruning pass: the TEST marking is
    // stitched onto whatever body the automation composed — including a fully
    // customized one — so it cannot be edited away by the operator whose
    // template it is. See markEmailAsTest.
    return d.notification.testRun ? markEmailAsTest(composedMsg) : composedMsg;
  }
  const legacyMsg: EmailMessage = {
    to: d.target,
    subject: titleFor(d.notification),
    // `noAck` is stamped at fan-out for an address whose Charon role can't
    // acknowledge (polaris business rule 25) — the link is left off rather than mailed
    // to someone the page can only refuse. An address with no account behind
    // it is never stamped, so contacts keep the link.
    text: appendAckLine(
      d.notification.message + (url ? `\n\nView: ${url}` : ""),
      meta.noAck === true ? null : ackUrlForEmail(d.notification.id),
    ),
  };
  // A test always composes, so this is belt-and-braces — but the marking rides
  // the notification, not the compose path, and must stay true of both.
  return d.notification.testRun ? markEmailAsTest(legacyMsg) : legacyMsg;
}

/**
 * Fill `{brand.header}` — the install's letterhead — in a rendered email and
 * attach the logo when the HTML references it. Shared by the alert email (via
 * emailMessageFor) and the quiet-time summary (quietTimeSummaryService), which
 * is why it is a function and not three lines in one place: two emails that
 * carry the same letterhead must get it from the same code. A body with no
 * brand token comes back untouched.
 */
export async function applyBrandLetterhead<T extends { text: string; html?: string; attachments?: InlineAttachment[] }>(msg: T): Promise<T> {
  if (brandTokensIn(msg.text, msg.html).size === 0) return msg;
  const brand = await buildAlertBrandBlock();
  const text = pruneEmptyTextLines(substituteBrandTokens(msg.text, brand.text));
  let html = msg.html;
  let attachments = msg.attachments;
  if (html) {
    html = substituteBrandTokens(html, brand.html);
    if (brand.attachment && html.includes(`cid:${BRAND_LOGO_CID}`)) {
      attachments = [...(attachments ?? []), brand.attachment];
    }
  }
  return { ...msg, text, html, attachments };
}

/**
 * Send one email through a configured email channel (smtp / oauth_m365),
 * reading the transport's secrets off the channel's config exactly as the
 * drain does. Throws on a transport failure or a non-email channel so the
 * caller records the failure its own way — the drain marks its row, the
 * quiet-time summary marks its recipient.
 */
export async function sendEmailThroughChannel(
  channel: { type: string; config: Record<string, unknown> | null | undefined },
  msg: EmailMessage,
): Promise<void> {
  const cfg = channel.config && typeof channel.config === "object" ? channel.config : {};
  if (channel.type === "smtp") {
    await sendSmtpEmail(
      { host: cfgStr(cfg, "host"), port: Number(cfg.port) || 587, security: (cfgStr(cfg, "security") as any) || "starttls", username: cfgStr(cfg, "username"), password: cfgStr(cfg, "password"), from: cfgStr(cfg, "from") },
      msg,
    );
  } else if (channel.type === "oauth_m365") {
    await sendM365Email(
      { tenantId: cfgStr(cfg, "tenantId"), clientId: cfgStr(cfg, "clientId"), clientSecret: cfgStr(cfg, "clientSecret"), fromUserId: cfgStr(cfg, "fromUserId") },
      msg,
    );
  } else {
    throw new AppError(400, `channel type "${channel.type}" cannot send email`);
  }
}

/** Append the acknowledge line to a plain-text body. Pure. */
function appendAckLine(text: string, ackUrl: string | null): string {
  if (!ackUrl) return text;
  return `${text}\n\nAcknowledge this alert: ${ackUrl}`;
}

async function dispatch(d: DeliveryRow, channel: ChannelInfo | undefined, memo: RenderMemo): Promise<{ ok: true } | { ok: false; error: string; gone?: boolean }> {
  // api_call rows carry NO channel by design (channelId NULL — the whole
  // request spec lives in meta, rendered at fire time). Dispatch before the
  // channel checks so the null channel isn't treated as deleted.
  if (d.transport === "api_call") {
    const m = (d.meta && typeof d.meta === "object" ? d.meta : {}) as Record<string, unknown>;
    try {
      await sendApiCall({
        method: typeof m.method === "string" ? m.method : "POST",
        url: typeof m.url === "string" && m.url ? m.url : d.target,
        // Sealed at rest on the delivery row (rule 22(g)); opened for the send.
        headers: m.headers && typeof m.headers === "object" ? openActionHeaders({ type: "api_call", headers: m.headers }).headers as Record<string, string> : undefined,
        body: typeof m.body === "string" ? m.body : undefined,
        timeoutSec: typeof m.timeoutSec === "number" ? m.timeoutSec : undefined,
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error)?.message ?? String(err) };
    }
  }
  if (!channel) return { ok: false, error: "delivery channel was deleted" };
  if (!channel.enabled) return { ok: false, error: "delivery channel is disabled" };
  const url = notificationsPageUrl();
  const cfg = channel.config || {};
  const meta = (d.meta && typeof d.meta === "object" ? d.meta : {}) as Record<string, unknown>;
  const type = channel.type as ChannelType;
  try {
    if (type === "smtp" || type === "oauth_m365") {
      const msg = await emailMessageFor(d, meta, url, memo);
      if ("error" in msg) return { ok: false, error: msg.error };
      await sendEmailThroughChannel({ type, config: cfg }, msg);
    } else if (type === "slack" || type === "teams") {
      const webhookUrl = cfgStr(cfg, "webhookUrl");
      if (!webhookUrl) return { ok: false, error: `${type} channel has no webhook URL` };
      await sendWebhook(webhookUrl, type, {
        title: titleFor(d.notification, meta),
        message: messageFor(d.notification, meta),
        severity: severityFor(d.notification, meta),
        assetHostname: d.notification.assetHostname,
        url,
        triggeredAt: d.notification.triggeredAt.toISOString(),
      });
    } else if (type === "pushbullet") {
      await sendPushbullet({ accessToken: cfgStr(cfg, "accessToken") }, { title: titleFor(d.notification, meta), body: messageFor(d.notification, meta) });
    } else if (type === "web_push") {
      // Web push gets its OWN url, not the shared `url` the email/chat
      // transports use: the deep link depends on which surface enrolled the
      // subscription (snapshotted into meta at fan-out). It also never comes
      // back null — pushDeepLinkUrl falls back to a relative path when
      // CHARON_PUBLIC_URL is unset, which the service worker resolves.
      await sendWebPush(
        { publicKey: cfgStr(cfg, "publicKey"), privateKey: cfgStr(cfg, "privateKey"), subject: cfgStr(cfg, "subject") },
        { endpoint: d.target, p256dh: String(meta.p256dh ?? ""), auth: String(meta.auth ?? "") },
        {
          // An all-clear reads "[RESOLVED]" with the recovery sentence (see
          // messageFor), and its "resolved" severity is not one sw.js keeps
          // on screen — it replaces the sticky fire in the tray (same tag).
          title: titleFor(d.notification, meta),
          // The follow-up policy rides IN the body: a push has no facts
          // table, and "will this keep bothering me / is my manager about
          // to get this" is exactly the question a tray notification is
          // read to answer. Absent (and the body unchanged) when the
          // automation neither repeats nor escalates.
          body: typeof meta.followUp === "string" && meta.followUp
            ? `${messageFor(d.notification, meta)}\n\n${meta.followUp}`
            : messageFor(d.notification, meta),
          severity: severityFor(d.notification, meta),
          url: pushDeepLinkUrl(meta.surface),
          notificationId: d.notification.id,
          // The DEVICE page, as its own tray action. The body tap goes where
          // the server chose (the Alerts list / the phone's alerts tab),
          // which is the right landing for triage across several alerts but
          // two taps from the one device this alert is about. Null — and no
          // button — for an alert with no asset behind it: a capacity
          // warning, a failed backup, a discovery error.
          ...(assetUrlForPush(d.notification.assetId) ? { assetUrl: assetUrlForPush(d.notification.assetId) } : {}),
          // The alert's acknowledge page — the same URL the email carries,
          // and the page itself decides whether the person who taps it may
          // acknowledge. sw.js renders the Acknowledge action button when it
          // arrives and opens this URL; it is omitted (no tray action at all)
          // when fan-out stamped `noAck` because the subscription's owner
          // holds a role that can't acknowledge. Unlike email, a push always
          // has a known account behind it, so there is no unknown case.
          ...(meta.noAck === true ? {} : { ackUrl: ackUrlForPush(d.notification.id) }),
        },
      );
    } else {
      return { ok: false, error: `unknown channel type "${channel.type}"` };
    }
    return { ok: true };
  } catch (err) {
    const e = err as WebPushError;
    return { ok: false, error: e?.message ?? String(err), gone: e?.gone };
  }
}

/** What expandDeliveries stamps on a web_push row so a dead endpoint can be
 *  re-routed. Absent when the action carries no email channel, or the
 *  recipient's account has no address. */
interface PushFallback {
  userId: string;
  channelId: string;
  address: string;
}

export function readPushFallback(meta: unknown): PushFallback | null {
  const f = (meta as { fallback?: unknown } | null | undefined)?.fallback as Partial<PushFallback> | undefined;
  return f && typeof f.userId === "string" && typeof f.channelId === "string" && typeof f.address === "string"
    ? { userId: f.userId, channelId: f.channelId, address: f.address }
    : null;
}

/** Which fan-out a delivery row belongs to — `expandDeliveries`' `dispatch`
 *  stamp, the key the email footer scopes itself by. Null on a row queued
 *  before the stamp existed, which widens the footer back to the whole alert
 *  rather than emptying it. */
function readDispatch(meta: unknown): string | null {
  const d = (meta as { dispatch?: unknown } | null | undefined)?.dispatch;
  return typeof d === "string" && d ? d : null;
}

/** One sibling delivery row of the same alert, as the fallback pass reads it. */
export interface FallbackSibling {
  transport: string;
  status: string;
  target: string;
  channelId: string | null;
  meta: unknown;
}

/**
 * Is ANY other push device of this recipient's still reached or still trying?
 *
 * The fallback is per RECIPIENT, not per row: one account with three enrolled
 * browsers has three delivery rows and two of them may have succeeded, so
 * emailing on the first dead endpoint is a duplicate — and duplicates are how
 * people learn to ignore alerts. `sent` counts as reached; `pending` means a
 * retry may still land it (a 5xx burns up to MAX_ATTEMPTS before it is
 * terminal). Only OTHER rows belonging to the SAME user count.
 *
 * Pure — exported for the tests, since both directions fail quietly: too eager
 * sends a second copy, too shy sends nothing at all.
 */
export function pushStillInPlay(siblings: FallbackSibling[], userId: string): boolean {
  return siblings.some(
    (s) => s.transport === "web_push" &&
      (s.status === "sent" || s.status === "pending") &&
      readPushFallback(s.meta)?.userId === userId,
  );
}

/** Delivery statuses that never reached anyone (rule 22(j) (polaris 92) + 120). */
const NEVER_SENT = new Set(["held", "deferred", "superseded"]);

/**
 * Has this address already been emailed on this channel for this alert — by
 * the automation's own email target, or by an earlier pass's fallback?
 *
 * Substring, not equality: a COMPOSED send is ONE row whose `target` is the
 * whole joined To list, so an equality test would miss a recipient who is
 * already on it and mail them a second copy.
 *
 * Pure — exported for the tests.
 */
export function alreadyEmailedOnChannel(
  siblings: FallbackSibling[],
  channelId: string,
  address: string,
): boolean {
  const needle = address.trim().toLowerCase();
  // A HELD row (rule 22(j) (polaris 92)) never reached anyone — it is the record of
  // who a quiet window kept the alert from — so it must not count as "already
  // emailed" against a later, real fallback for the same address. Nor do the
  // two states of a reminder held for one reader under recipient exceptions
  // (polaris business rule 120): `deferred` (owed at the window's end) and
  // `superseded` (replaced by a newer copy, or retired with the alert).
  return siblings.some(
    (s) => s.transport === "email" && s.channelId === channelId && !NEVER_SENT.has(s.status) &&
      s.target.toLowerCase().includes(needle),
  );
}

/**
 * Email the recipients whose web push just failed for good.
 *
 * The signal is the ONLY one Charon actually gets: a push service answering
 * 404/410 means that subscription is dead. It is not "the phone is off" — a
 * phone in a drawer returns 201 and the message quietly expires at its TTL,
 * and nothing ever reports that. So this catches an uninstalled browser,
 * cleared site data, or a rotated endpoint, and deliberately claims nothing
 * more.

 * Three rules keep it from emailing people who were reached perfectly well:
 *
 *   PER RECIPIENT, NOT PER ROW. One account with three enrolled browsers has
 *   three delivery rows; two may have succeeded. So a user is only emailed
 *   when EVERY push row of theirs on this alert has stopped being in play —
 *   `sent` counts as reached, and `pending` means a retry may still land it.
 *
 *   THE ACTION'S OWN EMAIL CHANNEL. `fallback.channelId` was chosen at
 *   expansion time from the same action's channels, so no alert is re-routed
 *   through an SMTP config nobody picked for it.
 *
 *   NEVER TWICE. An existing email row on the same (alert, channel, address)
 *   — the operator's own email target, or an earlier pass's fallback — wins,
 *   and the fallback is skipped.
 *
 * The body is CLONED from a sibling email row on the same channel when one
 * exists, so a custom composition reaches the fallback too; with no sibling it
 * is the plain per-address path, which renders the default alert email.
 */
async function enqueuePushFallbacks(terminal: DeliveryRow[]): Promise<number> {
  // The dead push row's own `meta.dispatch` rides along: this email exists
  // because THAT send could not reach the person, so it belongs to that send's
  // audience and not to whichever one happened to compose the body below.
  const wanted = terminal
    .map((r) => ({
      notificationId: r.notification.id,
      fallback: readPushFallback(r.meta),
      dispatch: readDispatch(r.meta),
    }))
    .filter((x): x is { notificationId: string; fallback: PushFallback; dispatch: string | null } => !!x.fallback);
  if (wanted.length === 0) return 0;

  const byNotification = new Map<string, (PushFallback & { dispatch: string | null })[]>();
  for (const w of wanted) {
    const list = byNotification.get(w.notificationId) ?? [];
    if (!list.some((f) => f.userId === w.fallback.userId)) list.push({ ...w.fallback, dispatch: w.dispatch });
    byNotification.set(w.notificationId, list);
  }

  const created: Prisma.NotificationDeliveryCreateManyInput[] = [];
  for (const [notificationId, fallbacks] of byNotification) {
    const siblings = await prisma.notificationDelivery.findMany({
      where: { notificationId },
      select: { transport: true, status: true, target: true, channelId: true, meta: true },
    });
    for (const f of fallbacks) {
      if (pushStillInPlay(siblings, f.userId)) continue;
      if (alreadyEmailedOnChannel(siblings, f.channelId, f.address)) continue;
      // Reuse the action's own composed body when it has one — THIS send's
      // first, so a dead all-clear push is emailed the green "resolved" body
      // rather than the fire's, which drained on the same channel earlier.
      const composedOnChannel = siblings.filter(
        (s) => s.transport === "email" && s.channelId === f.channelId &&
          !!(s.meta as { composed?: unknown } | null)?.composed,
      );
      const composedSibling =
        (f.dispatch ? composedOnChannel.find((s) => (s.meta as { dispatch?: unknown } | null)?.dispatch === f.dispatch) : undefined) ??
        composedOnChannel[0];
      const composed = composedSibling?.meta as Record<string, unknown> | undefined;
      created.push({
        notificationId,
        channelId: f.channelId,
        transport: "email",
        target: f.address,
        meta: {
          ...(composed ? { ...composed, to: [f.address], cc: [], bcc: [] } : {}),
          // AFTER the spread, deliberately: the cloned body may belong to an
          // earlier fan-out (the fire's email row, while the push that died was
          // a reminder's), and the footer has to follow the dead push, not the
          // borrowed template.
          ...(f.dispatch ? { dispatch: f.dispatch } : {}),
          // Audit provenance: this row exists because a push died, not because
          // the automation addressed this person by email.
          pushFallback: true,
        } as Prisma.InputJsonValue,
      });
    }
  }

  if (created.length === 0) return 0;
  await prisma.notificationDelivery.createMany({ data: created });
  logger.info({ count: created.length }, "web push failed permanently; queued email fallback");
  return created.length;
}

/**
 * The asset Events for alert emails that were just SENT — one per delivery
 * row, naming the automation and who the message went to.
 *
 * Only an alert about an asset gets one (there is no Events tab to put a
 * capacity warning's email on), and never a test fire: a test is about an
 * invented endpoint (polaris rule 65). Filed like every other alert Event —
 * resourceType=notification, resourceId=the alert, details.assetId=the
 * endpoint.
 *
 * Bcc addresses are COUNTED, never named: the Events tab is read by anyone who
 * can read the endpoint, and a blind recipient listed there is unblinded to all
 * of them — the same reason polaris rule 60 keeps Bcc out of the email's own footer.
 *
 * Pure — exported for the tests.
 */
export function emailSentEventsFor(sent: DeliveryRow[]): LogEventInput[] {
  const events: LogEventInput[] = [];
  for (const d of sent) {
    const n = d.notification;
    if (d.transport !== "email" || !n.assetId || n.testRun) continue;
    const meta = (d.meta && typeof d.meta === "object" ? d.meta : {}) as Record<string, unknown>;
    // A composed row carries its recipients in meta; a legacy row is one
    // address, in `target`.
    const to = meta.composed === true ? asStringArray(meta.to) : [d.target].filter(Boolean);
    const cc = meta.composed === true ? asStringArray(meta.cc) : [];
    const bccCount = meta.composed === true ? asStringArray(meta.bcc).length : 0;
    const allClear = meta.allClear === true;
    const pushFallback = meta.pushFallback === true;
    const ruleName = n.rule?.name ?? null;
    events.push({
      // Never a trigger or a reset (rule 22(d) (polaris 106)) — see ALERT_EMAIL_SENT_ACTION.
      action: ALERT_EMAIL_SENT_ACTION,
      resourceType: "notification",
      resourceId: n.id,
      resourceName: ruleName ?? n.assetHostname ?? undefined,
      actor: "system:notification-delivery",
      level: "info",
      message:
        `${allClear ? "All-clear email" : "Alert email"}` +
        // The endpoint is named in the message, not just details.assetId: on
        // the Events page nothing around it says which one.
        `${n.assetHostname ? ` for ${n.assetHostname}` : ""}` +
        `${ruleName ? ` from automation "${ruleName}"` : ""} sent to ${to.join(", ") || "(no To recipients)"}` +
        `${cc.length ? `; Cc ${cc.join(", ")}` : ""}` +
        `${bccCount ? ` (+${bccCount} Bcc)` : ""}` +
        `${pushFallback ? " — web push could not reach the recipient, so it was emailed instead" : ""}`,
      details: {
        assetId: n.assetId,
        ruleId: n.ruleId,
        deliveryId: d.id,
        channelId: d.channelId,
        to,
        cc,
        bccCount,
        subject: typeof meta.subject === "string" && meta.subject ? meta.subject : titleFor(n),
        ...(allClear ? { allClear: true } : {}),
        ...(pushFallback ? { pushFallback: true } : {}),
      },
    });
  }
  return events;
}

/** One drain pass. Returns counts. */
/**
 * @param opts.notificationId Drain only ONE alert's rows. The wizard's test
 * buttons use this to dispatch immediately instead of waiting up to 15s for
 * the tick — extending the drain rather than cloning it, because this function
 * owns retries, permanent-fail classification, dead-push pruning and the
 * summary Event. The job itself calls it with no arguments, unchanged.
 */
export async function drainPendingDeliveries(
  opts: { notificationId?: string } = {},
): Promise<{ processed: number; sent: number; failed: number }> {
  const rows = (await prisma.notificationDelivery.findMany({
    where: {
      status: "pending",
      attempts: { lt: MAX_ATTEMPTS },
      ...(opts.notificationId ? { notificationId: opts.notificationId } : {}),
    },
    orderBy: { createdAt: "asc" },
    take: BATCH_SIZE,
    select: {
      id: true,
      channelId: true,
      transport: true,
      target: true,
      meta: true,
      attempts: true,
      notification: { select: { id: true, message: true, severity: true, assetId: true, assetHostname: true, ruleId: true, triggeredAt: true, testRun: true, rule: { select: { name: true } } } },
    },
  })) as DeliveryRow[];

  if (rows.length === 0) return { processed: 0, sent: 0, failed: 0 };

  // Resolve the referenced channels once (config carries the secrets).
  const channelIds = Array.from(new Set(rows.map((r) => r.channelId).filter((x): x is string => !!x)));
  const channelList = channelIds.length
    ? await prisma.notificationChannel.findMany({ where: { id: { in: channelIds } }, select: { id: true, type: true, enabled: true, config: true } })
    : [];
  const channels = new Map<string, ChannelInfo>(
    // Channel secrets are crypto.ts envelopes at rest (rule 3); opened here,
    // for the send, and nowhere that reaches an API response.
    channelList.map((c) => [c.id, { id: c.id, type: c.type, enabled: c.enabled, config: openChannelConfig(c.config) }]),
  );

  const sentIds: string[] = [];
  const failed: { id: string; error: string }[] = [];
  const deadEndpoints: string[] = [];
  const now = new Date();
  const memo = newRenderMemo();

  for (const chunk of chunkArray(rows, CONCURRENCY)) {
    const results = await Promise.all(chunk.map(async (d) => ({ d, r: await dispatch(d, d.channelId ? channels.get(d.channelId) : undefined, memo) })));
    for (const { d, r } of results) {
      if (r.ok) sentIds.push(d.id);
      else {
        failed.push({ id: d.id, error: r.error.slice(0, 500) });
        if (r.gone && d.transport === "web_push") deadEndpoints.push(d.target);
      }
    }
  }

  const ops: Promise<unknown>[] = [];
  if (sentIds.length > 0) {
    ops.push(prisma.notificationDelivery.updateMany({ where: { id: { in: sentIds } }, data: { status: "sent", lastAttemptAt: now } }));
  }
  // Web push rows that just gave up for good, so the drain can email the
  // person instead (see enqueuePushFallbacks).
  const terminalPush: DeliveryRow[] = [];
  for (const f of failed) {
    const row = rows.find((r) => r.id === f.id)!;
    // A missing channel is permanent — fail immediately rather than burn
    // retries. api_call rows legitimately carry NO channel (spec in meta), so
    // their failures always take the normal retry path.
    const permanent = row.transport !== "api_call" && (!row.channelId || !channels.get(row.channelId));
    const nextAttempts = row.attempts + 1;
    const terminal = permanent || nextAttempts >= MAX_ATTEMPTS;
    if (terminal && row.transport === "web_push") terminalPush.push(row);
    ops.push(
      prisma.notificationDelivery.update({
        where: { id: f.id },
        data: { attempts: { increment: 1 }, lastAttemptAt: now, error: f.error, status: terminal ? "failed" : "pending" },
      }),
    );
  }
  if (deadEndpoints.length > 0) {
    ops.push(prisma.pushSubscription.deleteMany({ where: { endpoint: { in: deadEndpoints } } }));
  }
  await Promise.all(ops);

  // AFTER the status writes, never before: enqueuePushFallbacks asks whether
  // any of a recipient's OTHER devices are still in play, and the rows that
  // just failed have to already read `failed` for that question to be honest.
  const fellBack = await enqueuePushFallbacks(terminalPush).catch((err) => {
    // A fallback that throws must never cost the drain its status writes or
    // its summary Event — the alert has already been delivered to everyone
    // else by this point.
    logger.warn({ err }, "push-to-email fallback failed");
    return 0;
  });

  // One Event per email that actually left, filed against the asset the alert
  // is about, so the device's Events tab says who was told and when. AFTER
  // the status writes, like the fallback pass: a row only counts once it reads
  // `sent`. One batched insert per drain (≤ BATCH_SIZE rows); logEventsBatch
  // swallows its own failures, so this never costs the drain its summary Event.
  const sentSet = new Set(sentIds);
  await logEventsBatch(emailSentEventsFor(rows.filter((r) => sentSet.has(r.id))));

  if (failed.length > 0 || sentIds.length > 0) {
    await logEvent({
      action: "notification.delivered",
      resourceType: "notification",
      actor: "system:notification-delivery",
      level: failed.length > 0 ? "warning" : "info",
      message: `Notification delivery: ${sentIds.length} sent, ${failed.length} failed`,
      details: { sent: sentIds.length, failed: failed.length, prunedSubscriptions: deadEndpoints.length, emailedInsteadOfPush: fellBack },
    }).catch(() => {});
  }

  logger.debug({ processed: rows.length, sent: sentIds.length, failed: failed.length }, "notification delivery drain");
  return { processed: rows.length, sent: sentIds.length, failed: failed.length };
}
