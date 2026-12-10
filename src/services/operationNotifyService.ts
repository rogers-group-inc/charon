/**
 * src/services/operationNotifyService.ts — who hears about an operation, the
 * one email sender for operation emails, and the install's notification
 * policy (business rule 23). Ported from polaris
 * src/services/operationNotifyService.ts (polaris rules 93 / 115(e) / 217).
 *
 * Polaris's "operations" are reboots and firmware upgrades. Charon has
 * neither; its operations are ENFORCEMENT-MODE CHANGES — an integration's
 * `EnforcementMode` dry_run ⇄ enforce (rules 1, 2) and an endpoint's
 * `hostEnforcementMode` monitor ⇄ enforce (rule 17). Both are immediate (no
 * booking), so every one is polaris's "run started now".
 *
 *   NotifySpec  — the dialog's To / Cc / Bcc (accounts, roles, typed
 *                 addresses; Charon has no regions, tags, address book or
 *                 device contacts, so no dynamic kinds) and the EMAIL
 *                 channels it goes out on (empty = the oldest enabled one).
 *   deliverOperationEmail — the one sender: per chosen channel, one message
 *                 per To address in that reader's time zone, or ONE message
 *                 to the whole To line when there is a Cc / Bcc. Also the
 *                 transport of the browser-registration emails (rule 20,
 *                 services/deviceRegistrationMailer.ts).
 *
 * The POLICY (rule 23): one Setting row, `operationNotifyPolicy` =
 * { required, recipients }. While `required` is on, a mode change sent with
 * no recipients takes the policy's To (`enforceRunNotifyPolicy`) — or is
 * refused 400, BEFORE anything is written, when the policy names nobody —
 * and the policy's own To / Cc / Bcc are added to every send that has readers
 * of its own (`targetFor`). The policy never changes WHAT is written: the
 * mode, the Fortinet writes and the agent's ruleset are exactly as without
 * it, and a failed send never rolls a change back. A settings outage reads
 * as OFF.
 */

import { z } from "zod";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { emailRecipientsSchema } from "./notificationTypes/actions.js";
import { listRecipientUsers, resolveRecipientUsersByIds, resolveUsersByRoles } from "./notificationRecipientService.js";
import { listRecipientCatalog } from "./notificationRuleService.js";
import { applyBrandLetterhead, sendEmailThroughChannel } from "./notificationDeliveryService.js";
import { openChannelConfig } from "./notificationChannelService.js";
import { resolveTimeZone, serverTimeZone } from "./userTimezoneService.js";
import { createSettingStore } from "./settingsStore.js";
import { logEvent } from "./eventService.js";

/** The channel types an operation email may go out on. */
const EMAIL_CHANNEL_TYPES = ["smtp", "oauth_m365"] as const;
const MAX_NOTIFY_CHANNELS = 5;
/** A resolved list's cap — a role can be large, nobody typed it. */
const MAX_RESOLVED = 200;

export const notifySpecSchema = z.object({
  to: emailRecipientsSchema,
  cc: emailRecipientsSchema.optional().nullable(),
  bcc: emailRecipientsSchema.optional().nullable(),
  channelIds: z.array(z.string().max(100)).max(MAX_NOTIFY_CHANNELS).default([]),
}).strict();

export type NotifySpec = z.infer<typeof notifySpecSchema>;
/** The recipients half (channels live apart). */
export type NotifyRecipients = Omit<NotifySpec, "channelIds">;

export interface NotifyTarget {
  to: string[];
  cc: string[];
  bcc: string[];
  channelIds: string[];
}

/** What a mode change was asked to notify, after validation (polaris `prepareNotify`'s answer). */
export interface PreparedNotify {
  notifyEmails: string[];
  notifyRecipients: NotifyRecipients | null;
  notifyChannelIds: string[];
}

export const NO_NOTIFY: PreparedNotify = { notifyEmails: [], notifyRecipients: null, notifyChannelIds: [] };

// ─── Channels ─────────────────────────────────────────────────────────────────

/** Enabled email channels, oldest first — the first is the default. */
export async function listNotifyChannels(): Promise<Array<{ id: string; name: string; type: string }>> {
  return prisma.notificationChannel.findMany({
    where: { enabled: true, type: { in: [...EMAIL_CHANNEL_TYPES] } },
    select: { id: true, name: true, type: true },
    orderBy: { createdAt: "asc" },
  });
}

/** Is any email channel (SMTP / Microsoft 365) enabled? Never throws: a failed read is "no". */
export async function emailDeliveryAvailable(): Promise<boolean> {
  try {
    const n = await prisma.notificationChannel.count({ where: { enabled: true, type: { in: [...EMAIL_CHANNEL_TYPES] } } });
    return n > 0;
  } catch (err) {
    logger.warn({ err }, "operation notify: could not read the email channels — treating email as unavailable");
    return false;
  }
}

/** Every chosen id must be an enabled email channel. 400 naming the first that is not. */
export async function assertNotifyChannels(ids: readonly string[]): Promise<string[]> {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return [];
  const rows = await prisma.notificationChannel.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, type: true, enabled: true } });
  for (const id of unique) {
    const ch = rows.find((r) => r.id === id);
    if (!ch) throw new AppError(400, "A chosen delivery channel no longer exists");
    if (!(EMAIL_CHANNEL_TYPES as readonly string[]).includes(ch.type)) throw new AppError(400, `"${ch.name}" is not an email channel — enforcement-change notifications go out by email only`);
    if (!ch.enabled) throw new AppError(400, `"${ch.name}" is disabled`);
  }
  return unique;
}

// ─── Recipients ───────────────────────────────────────────────────────────────

type EmailRecipients = z.infer<typeof emailRecipientsSchema>;

/** One EmailRecipients list → lower-cased, de-duplicated addresses, now. */
async function resolveList(r: EmailRecipients | null | undefined): Promise<string[]> {
  if (!r) return [];
  const out = new Set<string>();
  for (const a of r.addresses ?? []) if (a.trim()) out.add(a.trim().toLowerCase());
  const [users, byRole] = await Promise.all([resolveRecipientUsersByIds(r.recipientUserIds), resolveUsersByRoles(r.recipientRoles)]);
  for (const u of [...users, ...byRole]) if (u.email?.trim()) out.add(u.email.trim().toLowerCase());
  return Array.from(out).slice(0, MAX_RESOLVED);
}

/** Resolve a spec's To / Cc / Bcc, now — a role reaches whoever holds it when the email goes. */
export async function resolveNotifyRecipients(spec: NotifyRecipients): Promise<{ to: string[]; cc: string[]; bcc: string[] }> {
  const [to, cc, bcc] = await Promise.all([resolveList(spec.to), resolveList(spec.cc), resolveList(spec.bcc)]);
  return { to, cc, bcc };
}

/** Typed addresses lower-cased and de-duplicated, as every other recipient list stores them. Pure. */
function lowerAddresses<T extends { addresses?: string[] }>(r: T): T {
  if (!r.addresses) return r;
  return { ...r, addresses: Array.from(new Set(r.addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))) };
}

function lowerRecipients(r: NotifyRecipients): NotifyRecipients {
  return { to: lowerAddresses(r.to), cc: r.cc ? lowerAddresses(r.cc) : null, bcc: r.bcc ? lowerAddresses(r.bcc) : null };
}

/**
 * Validate a spec from a dialog: its channels, and that its To reaches at
 * least one address right now. 400 when the To resolves to nobody — a
 * notification nobody receives is the thing the box exists to prevent.
 */
export async function prepareNotify(spec: NotifySpec): Promise<PreparedNotify> {
  const notifyChannelIds = await assertNotifyChannels(spec.channelIds);
  const recipients = lowerRecipients(spec);
  const resolved = await resolveNotifyRecipients(recipients);
  if (resolved.to.length === 0) {
    throw new AppError(400, "The To recipients reach nobody with an email address — add a person or an address");
  }
  return { notifyEmails: resolved.to, notifyRecipients: recipients, notifyChannelIds };
}

/**
 * Who a prepared notification emails NOW, with the policy's recipients merged
 * in (rule 23). A spec is resolved afresh; if it reaches nobody by then the
 * To saved with it is used. Never throws.
 */
export async function targetFor(p: PreparedNotify): Promise<NotifyTarget> {
  return withPolicyRecipients(await ownTargetFor(p));
}

async function ownTargetFor(p: PreparedNotify): Promise<NotifyTarget> {
  const fallback: NotifyTarget = { to: p.notifyEmails, cc: [], bcc: [], channelIds: p.notifyChannelIds };
  if (!p.notifyRecipients) return fallback;
  try {
    const r = await resolveNotifyRecipients(p.notifyRecipients);
    return { to: r.to.length > 0 ? r.to : p.notifyEmails, cc: r.cc, bcc: r.bcc, channelIds: p.notifyChannelIds };
  } catch (err) {
    logger.warn({ err }, "operation notify: recipients could not be resolved — using the addresses resolved when the change was made");
    return fallback;
  }
}

// ─── The install's policy (business rule 23) ──────────────────────────────────

export const OPERATION_NOTIFY_POLICY_KEY = "operationNotifyPolicy";

export interface OperationNotifyPolicy {
  /** true = every enforcement-mode change emails someone. */
  required: boolean;
  /** Who always hears while `required` is on (null = nobody added). Rides each change's own channels. */
  recipients: NotifyRecipients | null;
}

const policyRecipientsSchema = notifySpecSchema.omit({ channelIds: true });

/** Does a recipients spec name anyone at all? Pure. */
export function recipientsNameAnyone(r: NotifyRecipients | null | undefined): boolean {
  if (!r) return false;
  const any = (x: Record<string, unknown> | null | undefined): boolean =>
    !!x && Object.values(x).some((v) => (Array.isArray(v) ? v.length > 0 : v === true));
  return any(r.to as Record<string, unknown>) || any(r.cc as Record<string, unknown> | null) || any(r.bcc as Record<string, unknown> | null);
}

/** Pure — exported for tests. Anything but a literal `true` is off; unusable recipients read as none. */
export function parseOperationNotifyPolicy(raw: unknown): OperationNotifyPolicy {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const parsed = r.recipients ? policyRecipientsSchema.safeParse(r.recipients) : null;
  const recipients = parsed?.success && recipientsNameAnyone(parsed.data) ? parsed.data : null;
  return { required: r.required === true, recipients };
}

const policyStore = createSettingStore<OperationNotifyPolicy>({
  key: OPERATION_NOTIFY_POLICY_KEY,
  ttlMs: 10_000,
  parse: parseOperationNotifyPolicy,
});

export function invalidateOperationNotifyPolicyCache(): void {
  policyStore.invalidate();
}

/**
 * The policy as it stands. A settings outage reads as OFF — a failed settings
 * read must never be the reason an enforcement mode cannot be changed (least
 * of all switched back to dry-run / monitor).
 */
export async function getOperationNotifyPolicy(): Promise<OperationNotifyPolicy> {
  try {
    return await policyStore.get();
  } catch (err) {
    logger.warn({ err }, "operation notify policy: read failed — treating it as off");
    return { required: false, recipients: null };
  }
}

export const operationNotifyPolicyInputSchema = z.object({
  required: z.boolean(),
  recipients: policyRecipientsSchema.nullable().optional(),
}).strict();

export async function saveOperationNotifyPolicy(input: z.infer<typeof operationNotifyPolicyInputSchema>, actor: string): Promise<OperationNotifyPolicy> {
  const recipients = input.recipients && recipientsNameAnyone(input.recipients) ? lowerRecipients(input.recipients) : null;
  const before = await getOperationNotifyPolicy();
  const saved = await policyStore.save({ required: input.required, recipients });
  if (JSON.stringify(before) !== JSON.stringify(saved)) {
    await logEvent({
      action: "setting.operation_notify_policy_updated", resourceType: "setting", resourceName: OPERATION_NOTIFY_POLICY_KEY, actor, level: "info",
      message: saved.required
        ? `Enforcement-mode changes now always email someone${saved.recipients ? ", and the install's always-notify list" : ""}`
        : "Enforcement-mode change emails are optional again",
      details: { before, after: saved } as never,
    });
  }
  return saved;
}

/**
 * Merge one target into another: addresses compared case-blind, each address
 * on one line only (To beats Cc beats Bcc — a Bcc that is also on To would be
 * visible otherwise). Channels are the base's. Pure.
 */
export function mergeNotifyTargets(base: NotifyTarget, add: { to: string[]; cc: string[]; bcc: string[] }): NotifyTarget {
  const seen = new Set<string>();
  const take = (list: readonly string[]): string[] => {
    const out: string[] = [];
    for (const a of list) {
      const k = a.trim().toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(a);
    }
    return out;
  };
  const to = take([...base.to, ...add.to]).slice(0, MAX_RESOLVED);
  const cc = take([...base.cc, ...add.cc]).slice(0, MAX_RESOLVED);
  const bcc = take([...base.bcc, ...add.bcc]).slice(0, MAX_RESOLVED);
  return { to, cc, bcc, channelIds: base.channelIds };
}

/** The policy's recipients, now; null while the policy adds nobody. Never throws. */
export async function policyRecipients(): Promise<{ to: string[]; cc: string[]; bcc: string[] } | null> {
  const p = await getOperationNotifyPolicy();
  if (!p.required || !p.recipients) return null;
  try {
    return await resolveNotifyRecipients(p.recipients);
  } catch (err) {
    logger.warn({ err }, "operation notify policy: its recipients could not be resolved — the change's own recipients only");
    return null;
  }
}

/**
 * A target with the policy's recipients added — only to a send that is going
 * out anyway: an empty To stays empty, so nothing the operator turned off
 * starts emailing (a change made now is given recipients up front instead, by
 * `enforceRunNotifyPolicy`).
 */
async function withPolicyRecipients(target: NotifyTarget): Promise<NotifyTarget> {
  if (target.to.length === 0) return target;
  const add = await policyRecipients();
  return add ? mergeNotifyTargets(target, add) : target;
}

export const POLICY_REFUSAL = "This install requires an email notification for every enforcement-mode change — tick Email notifications and add a recipient";

/**
 * A mode change made NOW (rule 23): with recipients of its own it goes as
 * asked; with none, and the policy on, it takes the policy's — the To as
 * resolved now — or is refused with a 400 when the policy names nobody. Runs
 * BEFORE the change is written, so a refusal writes nothing. The policy's Cc
 * / Bcc are added at the send by `targetFor`.
 */
export async function enforceRunNotifyPolicy(prepared: PreparedNotify): Promise<PreparedNotify> {
  if (prepared.notifyEmails.length > 0) return prepared;
  const p = await getOperationNotifyPolicy();
  if (!p.required) return prepared;
  if (!p.recipients) throw new AppError(400, POLICY_REFUSAL);
  const resolved = await resolveNotifyRecipients(p.recipients);
  // A policy that only Cc's someone still has a reader: they go on the To.
  const to = resolved.to.length > 0 ? resolved.to : [...resolved.cc, ...resolved.bcc];
  if (to.length === 0) throw new AppError(400, `${POLICY_REFUSAL}. The install's always-notify list reaches nobody with an email address`);
  return { notifyEmails: to, notifyRecipients: p.recipients, notifyChannelIds: [] };
}

/**
 * Validate what a mode-change request asked to notify and apply the policy:
 * the one call a route makes BEFORE writing the change.
 */
export async function prepareModeChangeNotify(spec: NotifySpec | null | undefined): Promise<PreparedNotify> {
  return enforceRunNotifyPolicy(spec ? await prepareNotify(spec) : NO_NOTIFY);
}

// ─── Sending ──────────────────────────────────────────────────────────────────

export type OperationEmailRender = (zone: string) => { subject: string; text: string; html: string };

type SendChannel = { id: string; name: string; type: string; config: Record<string, unknown> };

/** The channels a target goes out on; a string says why there are none. */
async function channelsFor(target: NotifyTarget): Promise<SendChannel[] | string> {
  if (target.channelIds.length === 0) {
    const ch = await prisma.notificationChannel.findFirst({
      where: { enabled: true, type: { in: [...EMAIL_CHANNEL_TYPES] } },
      select: { id: true, type: true, config: true },
      orderBy: { createdAt: "asc" },
    });
    if (!ch) return "no enabled email channel (SMTP or Microsoft 365) is configured";
    return [{ id: ch.id, name: "email", type: ch.type, config: openChannelConfig(ch.config) }];
  }
  const rows = await prisma.notificationChannel.findMany({
    where: { id: { in: target.channelIds }, enabled: true, type: { in: [...EMAIL_CHANNEL_TYPES] } },
    select: { id: true, name: true, type: true, config: true },
  });
  if (rows.length === 0) return "none of the chosen email channels is enabled any more";
  return rows.map((r) => ({ id: r.id, name: r.name, type: r.type, config: openChannelConfig(r.config) }));
}

/**
 * Send one email (rendered per reader zone) to a target through its channels.
 * Answers null when every message went, else why not. Never throws.
 */
export async function deliverOperationEmail(target: NotifyTarget, render: OperationEmailRender): Promise<string | null> {
  if (target.to.length === 0) return null;
  try {
    const channels = await channelsFor(target);
    if (typeof channels === "string") return channels;

    const zoneOf = new Map<string, string>();
    if (!(target.cc.length || target.bcc.length)) {
      const users = await prisma.user.findMany({ where: { email: { in: target.to, mode: "insensitive" } }, select: { email: true, timezone: true, detectedTimezone: true } });
      for (const u of users) if (u.email) zoneOf.set(u.email.toLowerCase(), resolveTimeZone(u.timezone, u.detectedTimezone));
    }

    const failures: string[] = [];
    const many = channels.length > 1;
    for (const ch of channels) {
      const via = many ? `${ch.name}: ` : "";
      const send = async (to: string[], cc: string[], bcc: string[], zone: string) => {
        const r = render(zone);
        const msg = await applyBrandLetterhead({ to, ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}), subject: r.subject, text: r.text, html: r.html });
        await sendEmailThroughChannel({ type: ch.type, config: ch.config }, msg);
      };
      if (target.cc.length || target.bcc.length) {
        try { await send(target.to, target.cc, target.bcc, serverTimeZone()); }
        catch (err) { failures.push(`${via}${String((err as Error)?.message ?? err).slice(0, 200)}`); }
      } else {
        for (const address of target.to) {
          try { await send([address], [], [], zoneOf.get(address.toLowerCase()) ?? serverTimeZone()); }
          catch (err) { failures.push(`${via}${address}: ${String((err as Error)?.message ?? err).slice(0, 200)}`); }
        }
      }
    }
    return failures.length > 0 ? failures.join("; ") : null;
  } catch (err) {
    return String((err as Error)?.message ?? err).slice(0, 200);
  }
}

// ─── What the dialog pre-fills ────────────────────────────────────────────────

/**
 * What the mode-change dialog's picker needs, at `enforcement:fullwrite`: the
 * role catalogue, the users (pill labels and the typeahead), and the email
 * channels. Names and addresses only, no secrets.
 */
export async function notifyPickerCatalog(): Promise<{
  catalog: Awaited<ReturnType<typeof listRecipientCatalog>>;
  users: Array<{ id: string; username: string; displayName: string | null; email: string | null }>;
  channels: Array<{ id: string; name: string; type: string }>;
}> {
  const [catalog, users, channels] = await Promise.all([listRecipientCatalog(), listRecipientUsers(), listNotifyChannels()]);
  return { catalog, users: users.map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, email: u.email })), channels };
}

/** Themselves (as a user pill, when they have an email address) on the default channel. */
export async function defaultNotifyFor(userId: string | null | undefined): Promise<NotifySpec | null> {
  if (!userId) return null;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!u?.email?.trim()) return null;
  return { to: { recipientUserIds: [userId] }, cc: null, bcc: null, channelIds: [] };
}

/**
 * Everything the mode-change dialog opens with: what to pre-fill, the picker's
 * catalogue, and `policy` (rule 23) — while `required`, the dialog locks
 * "Email notifications" on and names who the install always adds.
 */
export async function notifyDialogDefaults(userId: string | null | undefined): Promise<{ notify: NotifySpec | null; policy: OperationNotifyPolicy } & Awaited<ReturnType<typeof notifyPickerCatalog>>> {
  const [notify, catalog, policy] = await Promise.all([defaultNotifyFor(userId), notifyPickerCatalog(), getOperationNotifyPolicy()]);
  return { notify, ...catalog, policy };
}
