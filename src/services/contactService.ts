/**
 * src/services/contactService.ts
 *
 * The address book (ported from polaris; Charon rule 22(l)): named email
 * addresses alerts can route to, each optionally responsible for a set of
 * endpoints.
 *
 * Two distinct jobs, which is why this is a table rather than a free-text field:
 *
 *   1. A durable label for an address that has no Charon account behind it —
 *      a distribution list, an on-call rotation, a vendor NOC. Before this,
 *      such an address could only be retyped into every automation.
 *   2. Endpoint ownership. `assetCondition` — the SAME nested AND/OR condition
 *      tree the automations device filter uses — unioned with explicit
 *      `assetIds` pins says which endpoints a contact is responsible for. A
 *      notify action carrying `recipientAssetContacts` resolves that at fire
 *      time, so "email whoever owns this box" needs no per-rule recipient list.
 *
 * Charon divergence from polaris:
 *   - The filter is the condition tree only. Polaris also reads a legacy flat
 *     `assetCriteria` blob (folded forward by its migrateContactFilterShape
 *     one-shot); Charon never had one, so neither the column nor the fold exist.
 *   - No directory (GAL) sync and no live directory search. Polaris projects AD
 *     / Entra people into this table (DirectoryContactSource, adoption) and fans
 *     /contacts/search out to the directory; Charon's directory discovery mirrors
 *     users and groups for TAGGING, not a mail directory, and carrying employee
 *     rosters into the address book is a separate change with its own PII
 *     review. The `origin` column and its "manual" | "entra" | "ad" vocabulary
 *     are kept, and every read still honours the directory-visibility gate, so a
 *     sync can slot in without reshaping the table or the API.
 *   - "Monitored" is Charon's trigger gate: a revoked endpoint can no longer
 *     raise an alert (rule 22(a)), so the preview counts it apart.
 *
 * Fire-time matching (`resolveContactsForAsset`) evaluates each contact's filter
 * against the ONE triggering endpoint — the pure `evaluateScopeCondition` —
 * never a fleet scan. Cost is bounded by contact count, not endpoint count, and
 * the contact list itself rides a short-TTL cache so a delivery expansion
 * doesn't re-read the table per alert.
 *
 * Ownership: `createdBy` backs the `contacts` function key's ownership
 * dimension (write = your own rows, fullwrite = anyone's; polaris rule 43(c)).
 * Routes check it; this service stays level-agnostic apart from stamping
 * createdBy on create.
 */

import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { createTtlCache } from "../utils/ttlCache.js";
import {
  scopeConditionSchema,
  evaluateScopeCondition,
  scopeConditionStats,
  SCOPE_CONDITION_MAX_DEPTH,
  SCOPE_CONDITION_MAX_RULES,
  type ScopeConditionAsset,
  type ScopeConditionGroup,
} from "./notificationTypes.js";
import { ENDPOINT_SCOPE_SELECT, endpointScopeAsset } from "./notificationRuleService.js";
import { listRecipientUsers } from "./notificationRecipientService.js";
import { isSuppressedForNotifications } from "./notifications/scope.js";
import { logEvent } from "./eventService.js";
import { logger } from "../utils/logger.js";

// ─── Types ──────────────────────────────────────────────────────────────────

/** A synced row is one a directory sync created and still claims. */
function isDirectoryOrigin(origin: string): boolean {
  return origin !== "manual";
}

export interface ContactRow {
  id: string;
  email: string;
  name: string | null;
  description: string | null;
  /**
   * "manual" for anything an operator created, otherwise the directory that
   * did (none in Charon today — see the file header). Drives the visibility
   * gate and what the picker badges.
   */
  origin: string;
  kind: string;
  jobTitle: string | null;
  department: string | null;
  phone: string | null;
  /** The live filter shape. */
  assetCondition: ScopeConditionGroup | null;
  /**
   * The filter as the editor renders it. Polaris derives this from a legacy
   * flat blob too; in Charon it is always `assetCondition`, kept under polaris's
   * name so the ported address-book UI reads one field.
   */
  assetConditionEffective: ScopeConditionGroup | null;
  /** Polaris's "legacy filter the tree can't show" list — always empty here. */
  assetFilterUnconvertible: string[];
  assetIds: string[];
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContactInput {
  email: string;
  name?: string | null;
  description?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  phone?: string | null;
  assetCondition?: unknown;
  /**
   * "Responsible for EVERY endpoint." Its own boolean rather than an empty
   * condition group: `and([])` is true by boolean identity, so a malformed or
   * half-built tree arriving empty would quietly make a contact own the whole
   * fleet and take every alert. An explicit flag is the only way in; anything
   * empty normalizes to "owns nothing", which is the safe reading and the state
   * every address-only contact is in.
   */
  assetAllDevices?: boolean;
  assetIds?: string[];
}

/** Just the endpoint-ownership half — what the preview dry-run posts. */
export type ContactFilterInput = Pick<ContactInput, "assetCondition" | "assetAllDevices" | "assetIds">;

/**
 * One row in the unified address-book search. `source` says where the entry
 * came from so the picker can badge it. Polaris also returns live directory
 * hits ("entra" / "ad"); Charon never does (see the file header), but keeps the
 * vocabulary.
 */
export interface AddressBookEntry {
  source: "user" | "contact" | "entra" | "ad";
  id: string;
  email: string;
  name: string | null;
  description: string | null;
  kind: "person" | "group";
  /** True when the caller may edit/delete this entry (contacts only). */
  owned?: boolean;
  jobTitle?: string | null;
  department?: string | null;
  phone?: string | null;
  /** Provenance of a stored contact -- "manual" unless a sync owns it. */
  origin?: string;
  /**
   * How many browsers this ACCOUNT has enrolled for Web Push. Present on
   * `source: "user"` entries only — a contact is an address, and an address is
   * not a push endpoint. Zero is the single most common reason a push
   * automation is configured correctly and delivers nothing.
   */
  pushDevices?: number;
}

const MAX_ASSET_PINS = 500;

// ─── Normalization ──────────────────────────────────────────────────────────

/**
 * Addresses are compared case-insensitively everywhere downstream
 * (resolveEmailRecipients lower-cases before deduping), so the table stores the
 * lower-cased form and the unique index enforces case-insensitive uniqueness
 * for free.
 */
export function normalizeContactEmail(raw: unknown): string {
  const email = String(raw ?? "").trim().toLowerCase();
  if (!email) throw new AppError(400, "Email address is required");
  if (email.length > 320) throw new AppError(400, "Email address is too long (max 320 characters)");
  // Deliberately permissive — the same shape Zod's .email() accepts, without
  // pulling Zod into a service.
  if (!/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email)) {
    throw new AppError(400, `"${email}" is not a valid email address`);
  }
  return email;
}

function trimOrNull(raw: unknown): string | null {
  const v = String(raw ?? "").trim();
  return v ? v : null;
}

/**
 * "Owns every endpoint" — the stored form of the editor's All-devices checkbox.
 * `and([])` is true for any endpoint by boolean identity, which is exactly the
 * semantics wanted; see ContactInput.assetAllDevices for why nothing else may
 * produce it.
 */
const ALL_DEVICES_CONDITION: ScopeConditionGroup = { op: "and", children: [] };

/** Does this stored condition mean "every endpoint"? */
export function conditionMeansAllDevices(cond: ScopeConditionGroup | null): boolean {
  return !!cond && cond.op === "and" && cond.children.length === 0;
}

/**
 * Validate a posted condition tree against the automations scope vocabulary
 * (the endpoint fields the Devices step offers). An empty tree is "no filter",
 * never "all endpoints".
 */
export function normalizeContactCondition(raw: unknown): ScopeConditionGroup | null {
  if (raw == null) return null;
  const parsed = scopeConditionSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new AppError(400, `Device filter is invalid${first ? `: ${first.message}` : ""}`);
  }
  const cond = parsed.data;
  const { depth, rules } = scopeConditionStats(cond);
  if (depth > SCOPE_CONDITION_MAX_DEPTH) {
    throw new AppError(400, `Device filter groups nest at most ${SCOPE_CONDITION_MAX_DEPTH} deep`);
  }
  if (rules > SCOPE_CONDITION_MAX_RULES) {
    throw new AppError(400, `At most ${SCOPE_CONDITION_MAX_RULES} conditions per device filter`);
  }
  return rules === 0 ? null : cond;
}

function normalizeAssetIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = Array.from(
    new Set(raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim())),
  );
  if (out.length > MAX_ASSET_PINS) {
    throw new AppError(400, `Too many pinned devices (max ${MAX_ASSET_PINS})`);
  }
  return out;
}

type StoredContact = Prisma.ContactGetPayload<object>;

function rowToContact(row: StoredContact): ContactRow {
  // Stored blobs are re-normalized on read rather than trusted: a shape
  // written before a vocabulary change would otherwise reach the matcher
  // unvalidated. A stored condition that no longer validates is dropped to
  // null rather than throwing — one bad row must not 500 the whole list.
  const assetCondition = safeStoredCondition(row.assetCondition, row.id);
  return {
    ...row,
    assetCondition,
    assetConditionEffective: assetCondition,
    assetFilterUnconvertible: [],
  };
}

function safeStoredCondition(raw: unknown, contactId: string): ScopeConditionGroup | null {
  if (raw == null) return null;
  // The all-devices marker has zero rules, so normalizeContactCondition would
  // read it as "no filter" — it's the one empty tree that means something.
  if (conditionMeansAllDevices(raw as ScopeConditionGroup)) return ALL_DEVICES_CONDITION;
  try {
    return normalizeContactCondition(raw);
  } catch (err) {
    logger.warn({ err, contactId }, "Stored contact device filter is invalid; treating as no filter");
    return null;
  }
}

/** What a write should store for the filter column. */
function resolveWrittenFilter(input: ContactFilterInput): ScopeConditionGroup | null {
  if (input.assetAllDevices) return ALL_DEVICES_CONDITION;
  return normalizeContactCondition(input.assetCondition ?? null);
}

// ─── Cache ──────────────────────────────────────────────────────────────────

// Fire-time resolution reads the contact table on each alert; without this the
// delivery expansion would re-read it per notification. 30s mirrors the
// recipient user index next door.
const CONTACT_CACHE_TTL_MS = 30_000;
const _contactCache = createTtlCache<ContactRow[]>({ ttlMs: CONTACT_CACHE_TTL_MS, maxEntries: 1 });

/** Drop the cached contact list (called after every contact write). */
export function bumpContactCache(): void {
  _contactCache.invalidate();
}

/**
 * The only contacts `resolveContactsForAsset` can possibly return: those
 * carrying a device filter or at least one explicit pin. A contact with no
 * filter and no pins owns nothing, so loading it on the alert fire path would
 * make that path scale with the size of the address book rather than with the
 * number of people who actually own equipment.
 *
 * `assetIds: { isEmpty: false }` covers the pin case; the JSON column is
 * DB-NULL (not JSON-null) on an unfiltered row, because the writers pass
 * `Prisma.DbNull` rather than a null literal.
 */
function loadFilterCarryingContacts(): Promise<ContactRow[]> {
  return _contactCache.getOrCompute("", async () => {
    const rows = await prisma.contact.findMany({
      where: {
        OR: [
          { assetCondition: { not: Prisma.DbNull } },
          { assetIds: { isEmpty: false } },
        ],
      },
      orderBy: { email: "asc" },
    });
    return rows.map(rowToContact);
  });
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

/** One page of the address book, plus the unpaged total the pager needs. */
export interface ContactPage {
  contacts: ContactRow[];
  /** Rows matching the query across ALL pages -- not `contacts.length`. */
  total: number;
}

export interface ListContactsOptions {
  /** Substring match on email or name, case-insensitive. Blank = everything. */
  q?: string | null;
  limit?: number;
  offset?: number;
  /**
   * "manual" = curated only, "directory" = synced only, "all" = both, or a
   * single backend ("entra" / "ad").
   */
  origin?: "manual" | "directory" | "all" | "entra" | "ad";
  /**
   * FALSE hides every directory-synced row, whatever `origin` asks for — the
   * visibility gate, a separate parameter from `origin` so a caller cannot
   * widen its own access by passing a filter.
   */
  includeDirectorySynced?: boolean;
}

export const CONTACT_PAGE_DEFAULT = 50;
export const CONTACT_PAGE_MAX = 200;

/**
 * The origin half of the predicate: what the caller ASKED for, intersected
 * with what they are ALLOWED to see. The gate always wins, and the result is
 * an empty page rather than a 403 -- the filter-don't-403 posture.
 */
function contactOriginWhere(opts: ListContactsOptions): Prisma.ContactWhereInput {
  const maySeeSynced = opts.includeDirectorySynced === true;
  const wants = opts.origin ?? "all";

  if (wants === "manual") return { origin: "manual" };
  if (wants === "directory") {
    return maySeeSynced ? { origin: { not: "manual" } } : { origin: { in: [] as string[] } };
  }
  if (wants !== "all") {
    return maySeeSynced ? { origin: wants } : { origin: { in: [] as string[] } };
  }
  return maySeeSynced ? {} : { origin: "manual" };
}

/**
 * The words of a search, lower-cased: "Smith, John" and "john  smith" are both
 * ["smith","john"] / ["john","smith"]. Pure.
 */
function searchTerms(q: string): string[] {
  return String(q ?? "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
}

/**
 * Does an entry match a search? EVERY word must appear in its address or its
 * name, in any order — so "John Smith" finds "Smith, John" and
 * john.smith@…, which a whole-string `contains` never did. Pure.
 */
export function entryMatchesTerms(terms: readonly string[], email: string, name: string | null | undefined): boolean {
  if (terms.length === 0) return true;
  const e = email.toLowerCase();
  const n = (name ?? "").toLowerCase();
  return terms.every((t) => e.includes(t) || n.includes(t));
}

function contactSearchWhere(q: string): Prisma.ContactWhereInput {
  const terms = searchTerms(q);
  if (terms.length === 0) return {};
  const one = (t: string): Prisma.ContactWhereInput => ({
    OR: [
      { email: { contains: t, mode: "insensitive" as const } },
      { name: { contains: t, mode: "insensitive" as const } },
    ],
  });
  // Every word somewhere in the address or the name, the same rule entryMatchesTerms applies.
  return terms.length === 1 ? one(terms[0]) : { AND: terms.map(one) };
}

/** One page of the address book, filtered SERVER-side. */
export async function listContacts(opts: ListContactsOptions = {}): Promise<ContactPage> {
  const q = String(opts.q ?? "").trim();
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? CONTACT_PAGE_DEFAULT), 1), CONTACT_PAGE_MAX);
  const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
  const where = { ...contactSearchWhere(q), ...contactOriginWhere(opts) };

  const [rows, total] = await Promise.all([
    prisma.contact.findMany({
      where,
      orderBy: [{ name: "asc" }, { email: "asc" }],
      take: limit,
      skip: offset,
    }),
    prisma.contact.count({ where }),
  ]);
  return { contacts: rows.map(rowToContact), total };
}

export async function getContact(id: string): Promise<ContactRow | null> {
  const row = await prisma.contact.findUnique({ where: { id } });
  return row ? rowToContact(row) : null;
}

/** The JSON-column write value: DB NULL for "no filter". */
function conditionColumn(cond: ScopeConditionGroup | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return cond ? (cond as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
}

export async function createContact(input: ContactInput, createdBy: string | null): Promise<ContactRow> {
  const email = normalizeContactEmail(input.email);
  const assetCondition = resolveWrittenFilter(input);
  const assetIds = normalizeAssetIds(input.assetIds);

  const existing = await prisma.contact.findUnique({
    where: { email },
    select: { id: true, name: true, origin: true },
  });
  if (existing) {
    throw new AppError(409, `"${email}" is already in the address book${existing.name ? ` as "${existing.name}"` : ""}`);
  }

  const row = await prisma.contact.create({
    data: {
      email,
      name: trimOrNull(input.name),
      description: trimOrNull(input.description),
      jobTitle: trimOrNull(input.jobTitle),
      department: trimOrNull(input.department),
      phone: trimOrNull(input.phone),
      assetCondition: conditionColumn(assetCondition),
      assetIds,
      createdBy,
    },
  });
  bumpContactCache();
  await logEvent({
    action: "contact.created",
    resourceType: "contact",
    resourceId: row.id,
    resourceName: row.email,
    actor: createdBy ?? undefined,
    message: `Added ${row.name ? `"${row.name}" <${row.email}>` : row.email} to the address book${describeTargets(assetCondition, assetIds)}`,
  });
  return rowToContact(row);
}

/** " (device ownership: 3 conditions + 2 pinned devices)" — "" when untargeted. */
export function describeTargets(condition: ScopeConditionGroup | null, assetIds: string[]): string {
  const parts: string[] = [];
  if (conditionMeansAllDevices(condition)) parts.push("all devices");
  else if (condition) {
    const { rules } = scopeConditionStats(condition);
    parts.push(`${rules} condition${rules === 1 ? "" : "s"}`);
  }
  if (assetIds.length) parts.push(`${assetIds.length} pinned device${assetIds.length === 1 ? "" : "s"}`);
  return parts.length ? ` (device ownership: ${parts.join(" + ")})` : "";
}

export async function updateContact(id: string, input: ContactInput, actor?: string): Promise<ContactRow> {
  const email = normalizeContactEmail(input.email);
  const assetCondition = resolveWrittenFilter(input);
  const assetIds = normalizeAssetIds(input.assetIds);

  const clash = await prisma.contact.findUnique({ where: { email }, select: { id: true } });
  if (clash && clash.id !== id) {
    throw new AppError(409, `"${email}" is already in the address book`);
  }

  const current = await prisma.contact.findUnique({ where: { id }, select: { origin: true } });
  if (!current) throw new AppError(404, "Contact not found");
  // Polaris adopts a directory-synced row on edit (its sync would overwrite the
  // operator's values on the next run). Charon has no sync and so no adoption:
  // a synced row, should one ever exist, is refused rather than half-edited.
  if (isDirectoryOrigin(current.origin)) {
    throw new AppError(409, "This entry is managed by a directory sync and cannot be edited here");
  }

  const row = await prisma.contact.update({
    where: { id },
    data: {
      email,
      name: trimOrNull(input.name),
      description: trimOrNull(input.description),
      jobTitle: trimOrNull(input.jobTitle),
      department: trimOrNull(input.department),
      phone: trimOrNull(input.phone),
      // Written explicitly — leaving the column out would keep a stale filter
      // in place when the operator clears it.
      assetCondition: conditionColumn(assetCondition),
      assetIds,
    },
  });
  bumpContactCache();
  await logEvent({
    action: "contact.updated",
    resourceType: "contact",
    resourceId: row.id,
    resourceName: row.email,
    actor,
    message: `Updated address-book entry ${row.name ? `"${row.name}" <${row.email}>` : row.email}${describeTargets(assetCondition, assetIds)}`,
  });
  return rowToContact(row);
}

export async function deleteContact(id: string, actor?: string): Promise<void> {
  // Read first so the audit event can name what was removed — a bare id in the
  // log is useless once the row is gone.
  const existing = await prisma.contact.findUnique({
    where: { id },
    select: { email: true, name: true, origin: true },
  });
  if (!existing) throw new AppError(404, "Contact not found");
  if (isDirectoryOrigin(existing.origin)) {
    // Deleting would be undone by the sync's next run, which is worse than
    // refusing: the operator would believe the address was gone.
    throw new AppError(409, `"${existing.email}" is managed by a directory sync and would return on its next run`);
  }
  await prisma.contact.delete({ where: { id } });
  bumpContactCache();
  await logEvent({
    action: "contact.deleted",
    resourceType: "contact",
    resourceId: id,
    resourceName: existing.email,
    actor,
    message: `Removed ${existing.name ? `"${existing.name}" <${existing.email}>` : existing.email} from the address book`,
  });
}

// ─── Endpoint targeting ─────────────────────────────────────────────────────

export interface ContactAssetPreview {
  /** Endpoints the filter covers that can still raise an alert — what the
   *  editor lists and counts. */
  matchCount: number;
  /**
   * Covered endpoints that can NOT raise an alert (revoked — rule 22(a)).
   * Counted, never listed: the filter genuinely selects them, so hiding them
   * would understate what the contact is on the hook for, but no automation
   * fires about them. Polaris's name ("unmonitored") is kept for the UI.
   */
  unmonitoredCount: number;
  sample: Array<{ id: string; hostname: string | null; ipAddress: string | null; assetType: string | null }>;
}

/**
 * Dry-run for the editor: which endpoints a (condition, pins) pair covers right
 * now. One endpoint read with the scope select; the tree is evaluated in memory
 * by the same evaluator the engine uses, so the two cannot disagree.
 * Operator-triggered (debounced in the editor), so a fleet read is acceptable:
 * at 2000 endpoints it is one indexed scan of narrow rows.
 */
export async function previewContactAssets(input: ContactFilterInput): Promise<ContactAssetPreview> {
  const condition = resolveWrittenFilter(input);
  const assetIds = normalizeAssetIds(input.assetIds);
  if (!condition && assetIds.length === 0) return { matchCount: 0, unmonitoredCount: 0, sample: [] };

  const rows = await prisma.endpoint.findMany({
    // Pins only: read just those rows. A filter: every endpoint, tested below.
    where: condition ? {} : { id: { in: assetIds } },
    select: ENDPOINT_SCOPE_SELECT,
    orderBy: { hostname: "asc" },
  });
  const pinned = new Set(assetIds);
  const covered = rows
    .map((r) => endpointScopeAsset(r))
    .filter((a) => pinned.has(a.id) || (condition !== null && evaluateScopeCondition(condition, a as ScopeConditionAsset)));
  const live = covered.filter((a) => !isSuppressedForNotifications({ status: String(a.status ?? "") }));
  return {
    matchCount: live.length,
    unmonitoredCount: covered.length - live.length,
    sample: live.slice(0, 100).map((a) => ({
      id: a.id,
      hostname: a.hostname ?? null,
      ipAddress: a.ipAddress ?? null,
      assetType: a.assetType ?? null,
    })),
  };
}

/**
 * The contacts responsible for ONE endpoint — the fire-time path.
 *
 * Deliberately shaped to avoid a fleet scan: the endpoint is loaded once (and
 * only when some contact carries a filter), and each contact's condition is
 * tested against it in memory. Cost therefore scales with the number of
 * CONTACTS, not with fleet size — the same at 100 endpoints as at 2000.
 */
export async function resolveContactsForAsset(assetId: string): Promise<ContactRow[]> {
  const contacts = await loadFilterCarryingContacts();
  if (contacts.length === 0) return [];

  // Pinned-only contacts need no endpoint load at all.
  const byPin = contacts.filter((c) => c.assetIds.includes(assetId));
  const filtered = contacts.filter((c) => c.assetCondition != null);
  if (filtered.length === 0) return byPin;

  const row = await prisma.endpoint.findUnique({ where: { id: assetId }, select: ENDPOINT_SCOPE_SELECT });
  if (!row) return byPin;
  const asset = endpointScopeAsset(row) as ScopeConditionAsset;

  const out = new Map<string, ContactRow>();
  for (const c of byPin) out.set(c.id, c);
  for (const c of filtered) {
    if (out.has(c.id)) continue; // already covered by a pin
    if (evaluateScopeCondition(c.assetCondition as ScopeConditionGroup, asset)) out.set(c.id, c);
  }
  return Array.from(out.values());
}

/** Just the addresses — what the delivery expansion actually needs. */
export async function resolveContactEmailsForAsset(assetId: string): Promise<string[]> {
  const contacts = await resolveContactsForAsset(assetId);
  return contacts.map((c) => c.email);
}

/**
 * Endpoints matching a hostname / IP fragment, for the editor's "pin a device"
 * search. Bounded (`take`), so a keystroke never reads the fleet.
 */
export async function searchEndpointsForPin(q: string, limit = 8): Promise<Array<{ id: string; hostname: string | null; ipAddress: string | null }>> {
  const term = String(q ?? "").trim();
  if (term.length < 2) return [];
  const rows = await prisma.endpoint.findMany({
    where: {
      status: { not: "revoked" },
      OR: [
        { hostname: { contains: term, mode: "insensitive" } },
        { currentIp: { contains: term } },
      ],
    },
    select: { id: true, hostname: true, currentIp: true },
    orderBy: { hostname: "asc" },
    take: Math.min(Math.max(limit, 1), 25),
  });
  return rows.map((r) => ({ id: r.id, hostname: r.hostname, ipAddress: r.currentIp }));
}

// ─── Unified address-book search ────────────────────────────────────────────

/**
 * Search everything Charon knows how to address: its own user accounts and the
 * contacts table. (Polaris also fans out live to the organization's directory;
 * not ported — see the file header.)
 *
 * Deduped by lower-cased email with **user winning over contact**: a Charon
 * user id is the more durable token because it survives the person changing
 * address, whereas a stored contact address does not.
 */
export interface AddressBookSearchOptions {
  limit?: number;
  callerUsername?: string | null;
  /**
   * Include directory-SYNCED contact rows. The visibility gate; the route
   * derives it from the caller's permissions, never from their query string.
   */
  includeDirectorySynced?: boolean;
}

export async function searchAddressBook(
  query: string,
  opts: AddressBookSearchOptions = {},
): Promise<AddressBookEntry[]> {
  const limit = opts.limit ?? 50;
  const q = String(query ?? "").trim().toLowerCase();

  // The contacts half is resolved in SQL and reads only the scalar columns a
  // typeahead entry needs. `limit * 2 + 1`: users and contacts are merged and
  // then deduped by address, so fetching exactly `limit` contacts could leave
  // the page short after a dedupe drops the ones that are also accounts.
  const [users, contactRows] = await Promise.all([
    listRecipientUsers(),
    prisma.contact.findMany({
      where: {
        ...contactSearchWhere(q),
        ...(opts.includeDirectorySynced === true ? {} : { origin: "manual" }),
      },
      select: {
        id: true, email: true, name: true, description: true, createdBy: true,
        origin: true, kind: true, jobTitle: true, department: true, phone: true,
      },
      orderBy: [{ name: "asc" }, { email: "asc" }],
      take: limit * 2 + 1,
    }),
  ]);

  const entries: AddressBookEntry[] = [];
  for (const u of users) {
    if (!u.email) continue; // an account with no address can't be an email recipient
    entries.push({
      source: "user",
      id: u.id,
      email: u.email,
      name: u.displayName || u.username,
      description: "Charon user account",
      kind: "person",
      pushDevices: u.pushDevices,
    });
  }
  for (const c of contactRows) {
    entries.push({
      source: (isDirectoryOrigin(c.origin) ? c.origin : "contact") as AddressBookEntry["source"],
      id: c.id,
      email: c.email,
      name: c.name,
      description: c.description,
      kind: (c.kind === "group" ? "group" : "person"),
      owned: !!opts.callerUsername && c.createdBy === opts.callerUsername,
      jobTitle: c.jobTitle,
      department: c.department,
      phone: c.phone,
      origin: c.origin,
    });
  }

  // MATCH FIRST, THEN DEDUPE. The other order lost people: an SSO account
  // (name = its username, or "Smith, John") wins the dedupe over the contact
  // row carrying "John Smith" for the same address, and then fails the filter
  // itself. An address is offered when ANY of its sources matches; the user
  // still wins (its id survives an address change), labelled with the name
  // that matched when its own did not.
  const terms = searchTerms(q);
  const matchedName = new Map<string, string | null>();
  for (const e of entries) {
    const key = e.email.toLowerCase();
    if (!matchedName.has(key) && entryMatchesTerms(terms, e.email, e.name)) matchedName.set(key, e.name);
  }
  const seen = new Set<string>();
  const filtered: AddressBookEntry[] = [];
  for (const e of entries) {
    const key = e.email.toLowerCase();
    if (seen.has(key) || !matchedName.has(key)) continue;
    seen.add(key);
    filtered.push(entryMatchesTerms(terms, e.email, e.name) ? e : { ...e, name: matchedName.get(key) ?? e.name });
  }

  // Prefix matches first, so typing "no" surfaces "noc@…" above
  // "jane.donovan@…".
  const lead = terms[0] ?? "";
  const ranked = q
    ? filtered.sort((a, b) => {
        const aPre = a.email.toLowerCase().startsWith(lead) || (a.name ?? "").toLowerCase().startsWith(q);
        const bPre = b.email.toLowerCase().startsWith(lead) || (b.name ?? "").toLowerCase().startsWith(q);
        if (aPre !== bPre) return aPre ? -1 : 1;
        return (a.name ?? a.email).localeCompare(b.name ?? b.email);
      })
    : filtered;

  return ranked.slice(0, limit);
}
