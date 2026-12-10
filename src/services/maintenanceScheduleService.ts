/**
 * src/services/maintenanceScheduleService.ts
 *
 * Maintenance schedules (business rule 22(k)), ported from polaris: operator-
 * defined windows during which matched ENDPOINTS are in maintenance — which in
 * Charon means one thing only: the notification engine is silent about them.
 *
 * Divergence from polaris, on purpose: polaris flipped `Asset.status` to
 * "maintenance" and parked the prior status, because there maintenance also
 * stopped server-driven polling and fed dependency suppression. Charon has
 * neither, and an endpoint's status, tags, posture, reconcile, Fortinet writes
 * and host enforcement are ZTNA decisions a maintenance window must never move.
 * So there is no status parking, no self-heal, no `suppressChildren` and no
 * path-check target here: the open window rows ARE the in-maintenance state,
 * and the engine reads them (notifications/scope.ts → isSuppressedForNotifications).
 *
 * State model: one open `AssetMaintenanceWindow` row per (endpoint, holder)
 * while that holder keeps the endpoint in maintenance. A holder is a schedule
 * inside an occurrence or a live `MaintenanceHold`. An endpoint is in
 * maintenance iff it has ≥1 open row, it enters when it gains its first and
 * exits when it loses its last, and a restart recovers for free (the first
 * reconcile re-derives everything from the rows). Closed rows are history.
 * (`assetId` holds Endpoint.id — the engine's own naming, kept for diffability.)
 *
 * `reconcileMaintenance()` runs every 30 s from src/jobs/maintenanceScheduler.ts
 * (leader only) and inline after every mutation, so an ad-hoc "enter
 * maintenance now" takes effect before the request returns. Targets =
 * union(criteria matches, explicit endpoint ids) minus revoked endpoints.
 * Criteria are the endpoint vocabulary of the notification scope (hostname, OS,
 * kind, ZTNA tag, domain, manager, bound user, agent version, subnet over the
 * current IP); `status` is refused, as in polaris — membership must not depend
 * on a value that changes underneath the window it decides.
 *
 * HOLDS (polaris rule 80 → Charon 22(k)). `MaintenanceHold` rows say "Charon is
 * doing something to this endpoint right now" — an agent upgrade, reinstall or
 * uninstall pushed by agentDeployService, each of which stops the agent and
 * would otherwise alert on downtime the operator asked for. A hold is a holder
 * exactly like a schedule, opened and released by code rather than the clock,
 * and it carries `expiresAt` — a release that never runs must not strand an
 * endpoint out of alerting.
 *
 * Revocation outranks a window: a revoked endpoint is out of every scope
 * already, so its rows close with endReason "revoked" and its holds go.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { logEvent, logEventsBatch, type EventInput } from "./eventService.js";
import { compileWildcard } from "../utils/wildcard.js";
import { isValidCidr, ipInCidr } from "../utils/cidr.js";
import { ENDPOINT_SCOPE_SELECT, endpointScopeAsset } from "./notificationRuleService.js";
import { ownedEndpointWhere } from "./conflictService.js";
import {
  validateScheduleShape,
  resolveStartNow,
  isInWindow,
  currentWindow,
  nextWindow,
  expandOccurrences,
  formatLocalIsoMinute,
  parseLocalDay,
  type MaintenanceScheduleShape,
} from "../utils/maintenanceRecurrence.js";

const SYSTEM_ACTOR = "system:maintenance";
const PREVIEW_CAP = 50;
/** Closed window rows older than this are pruned by the reconcile tick. */
const HISTORY_RETENTION_DAYS = 400;

// ─── Holds ───────────────────────────────────────────────────────────────────

/**
 * What Charon can hold an endpoint in maintenance FOR — every push-deployment
 * operation that stops the agent service on the host (the telemetry socket
 * drops and the endpoint goes offline). polaris's firmware / workload / reboot
 * kinds have no Charon counterpart.
 *
 * A first install is deliberately absent: there is no agent yet to disconnect,
 * and a hold would only silence alerts that are still telling the truth.
 */
export const MAINTENANCE_HOLD_KINDS = {
  "agent-upgrade":   "Charon Agent upgrade",
  "agent-reinstall": "Charon Agent reinstall",
  "agent-uninstall": "Charon Agent uninstall",
} as const;

export type MaintenanceHoldKind = keyof typeof MAINTENANCE_HOLD_KINDS;

/**
 * How long a hold may keep an endpoint out of alerting before the reconcile
 * closes it on its own. Sized against the operation (a WinRM upgrade on a slow
 * link is minutes; a reinstall re-pushes the binary and re-enrolls); the cap is
 * for the paths where nothing releases the hold.
 */
const HOLD_TTL_MINUTES: Record<MaintenanceHoldKind, number> = {
  "agent-upgrade":   20,
  "agent-reinstall": 30,
  "agent-uninstall": 20,
};

/** Exposed for the tests that pin each kind's cap. */
export function holdTtlMinutes(kind: MaintenanceHoldKind): number {
  return HOLD_TTL_MINUTES[kind];
}

// ─── Criteria (endpoint vocabulary) ──────────────────────────────────────────

/** String fields a rule can test, read off `endpointScopeAsset` (multi-valued ones match when any value does). */
export const MAINTENANCE_CRITERIA_FIELDS = [
  "hostname", "os", "osVersion", "assetType", "tag", "domain", "managedBy", "boundUser", "agentVersion",
] as const;
type StringField = (typeof MAINTENANCE_CRITERIA_FIELDS)[number];
const STRING_OPS = ["contains", "exact", "pattern"] as const;
type StringOp = (typeof STRING_OPS)[number];

interface StringRule { field: StringField; op: StringOp; values: string[] }
interface SubnetRule { field: "subnet"; op: "inCidr"; cidrs: string[] }
type CriteriaRule = StringRule | SubnetRule;

export interface MaintenanceCriteria {
  version: 1;
  /** Rules are ANDed. */
  match: "all";
  rules: CriteriaRule[];
}

const MAX_RULES = 25;
const MAX_VALUES_PER_RULE = 50;

/**
 * Validate + normalize an operator-supplied criteria blob (polaris
 * tagAssignmentService.normalizeCriteria's shape). Null when there are no
 * usable rules. Throws AppError(400) on malformed input, on `status` (see the
 * header) and on any field the endpoint vocabulary does not have.
 */
export function normalizeMaintenanceCriteria(raw: unknown): MaintenanceCriteria | null {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new AppError(400, "criteria must be an object");
  const rulesIn = Array.isArray((raw as Record<string, unknown>).rules) ? (raw as { rules: unknown[] }).rules : [];
  if (rulesIn.length > MAX_RULES) throw new AppError(400, `criteria cannot have more than ${MAX_RULES} rules`);

  const rules: CriteriaRule[] = [];
  for (const r of rulesIn) {
    if (!r || typeof r !== "object") throw new AppError(400, "Each rule must be an object");
    const rule = r as Record<string, unknown>;
    const field = String(rule.field ?? "").trim();

    if (field === "status") throw new AppError(400, "Maintenance criteria cannot filter on status");

    if (field === "subnet") {
      const cidrsIn = Array.isArray(rule.cidrs) ? rule.cidrs : [];
      const cidrs = Array.from(new Set(cidrsIn.map((c) => String(c).trim()).filter((c) => c.length > 0)));
      if (cidrs.length === 0) continue;
      if (cidrs.length > MAX_VALUES_PER_RULE) {
        throw new AppError(400, `A subnet rule cannot have more than ${MAX_VALUES_PER_RULE} CIDRs`);
      }
      for (const c of cidrs) if (!isValidCidr(c)) throw new AppError(400, `Invalid CIDR "${c}"`);
      rules.push({ field: "subnet", op: "inCidr", cidrs });
      continue;
    }

    if (!(MAINTENANCE_CRITERIA_FIELDS as readonly string[]).includes(field)) {
      throw new AppError(400, `Unknown criteria field "${field}"`);
    }
    const op = String(rule.op ?? "exact").trim();
    if (!(STRING_OPS as readonly string[]).includes(op)) {
      throw new AppError(400, `Unknown operator "${op}" for field "${field}"`);
    }
    const valuesIn = Array.isArray(rule.values) ? rule.values : [];
    const values = Array.from(new Set(valuesIn.map((v) => String(v).trim()).filter((v) => v.length > 0)));
    if (values.length === 0) continue;
    if (values.length > MAX_VALUES_PER_RULE) {
      throw new AppError(400, `A rule cannot have more than ${MAX_VALUES_PER_RULE} values`);
    }
    if (op === "pattern") for (const v of values) compileWildcard(v);
    rules.push({ field: field as StringField, op: op as StringOp, values });
  }
  if (rules.length === 0) return null;
  return { version: 1, match: "all", rules };
}

type MatchAsset = ReturnType<typeof endpointScopeAsset>;

function fieldValues(a: MatchAsset, field: StringField): string[] {
  switch (field) {
    case "tag": return a.tags ?? [];
    case "managedBy": return a.managedBy ?? [];
    default: {
      const v = (a as unknown as Record<string, unknown>)[field];
      return v == null ? [] : [String(v)];
    }
  }
}

/** Build the ANDed predicate for normalized criteria. Pure. */
export function buildCriteriaMatcher(criteria: MaintenanceCriteria): (a: MatchAsset) => boolean {
  const checks = criteria.rules.map((rule): ((a: MatchAsset) => boolean) => {
    if (rule.field === "subnet") {
      const cidrs = rule.cidrs;
      return (a) => !!a.ipAddress && cidrs.some((c) => ipInCidr(a.ipAddress!, c));
    }
    const field = rule.field;
    if (rule.op === "pattern") {
      const rx = rule.values.map((v) => compileWildcard(v.toLowerCase()));
      return (a) => fieldValues(a, field).some((v) => rx.some((m) => m.test(v.toLowerCase())));
    }
    const needles = rule.values.map((v) => v.toLowerCase());
    if (rule.op === "contains") {
      return (a) => fieldValues(a, field).some((v) => needles.some((n) => v.toLowerCase().includes(n)));
    }
    return (a) => fieldValues(a, field).some((v) => needles.some((n) => v.toLowerCase() === n));
  });
  return (a) => checks.every((fn) => fn(a));
}

// ─── Input validation ────────────────────────────────────────────────────────

export interface MaintenanceScheduleInput {
  name: string;
  enabled?: boolean;
  criteria?: unknown;
  assetIds?: string[];
  // Optional at the type level (z.unknown() infers optional); normalizeInput
  // rejects a missing/invalid shape with a 400.
  schedule?: unknown;
}

interface NormalizedInput {
  name: string;
  enabled: boolean;
  criteria: MaintenanceCriteria | null;
  assetIds: string[];
  schedule: MaintenanceScheduleShape;
}

function normalizeInput(input: MaintenanceScheduleInput): NormalizedInput {
  const name = String(input.name ?? "").trim();
  if (!name) throw new AppError(400, "Schedule name is required");
  if (name.length > 200) throw new AppError(400, "Schedule name must be 200 characters or fewer");

  let schedule: MaintenanceScheduleShape;
  try {
    // startNow (the ad-hoc "enter maintenance now" path) resolves to a
    // SERVER-stamped startAt before validation — see resolveStartNow.
    schedule = validateScheduleShape(resolveStartNow(input.schedule));
  } catch (err: any) {
    const first = err?.issues?.[0];
    throw new AppError(400, `Invalid schedule: ${first?.message ?? "malformed recurrence shape"}`);
  }

  const criteria = normalizeMaintenanceCriteria(input.criteria ?? null);
  const assetIds = Array.from(
    new Set((input.assetIds ?? []).map((id) => String(id).trim()).filter((id) => id.length > 0)),
  );
  if (!criteria && assetIds.length === 0) {
    throw new AppError(400, "Schedule must target at least one endpoint (criteria or explicit endpoints)");
  }
  return { name, enabled: input.enabled !== false, criteria, assetIds, schedule };
}

/**
 * The ad-hoc shape: a one-shot targeting exactly one explicit endpoint with no
 * criteria — what the Endpoints row menu's "enter maintenance until…" creates.
 * Once its window is over it can never fire again, so it self-deletes instead
 * of accumulating in the Schedules list.
 */
function isAdhocShape(
  row: { criteria: unknown; assetIds: string[] },
  shape: MaintenanceScheduleShape | null,
): boolean {
  if (!shape || shape.kind !== "oneshot" || row.criteria != null) return false;
  return row.assetIds.length === 1;
}

/** Parse a stored schedule blob defensively; null (+ warn) on mismatch. */
function parseStoredShape(row: { id: string; name: string; schedule: unknown }): MaintenanceScheduleShape | null {
  try {
    return validateScheduleShape(row.schedule);
  } catch {
    logger.warn({ scheduleId: row.id, name: row.name }, "maintenance schedule has invalid recurrence shape; skipping");
    return null;
  }
}

// ─── Target resolution ───────────────────────────────────────────────────────

/**
 * Every non-revoked endpoint as the criteria see it — ONE findMany with the
 * shared scope select, reused for every schedule in a reconcile tick so the
 * cost is flat in schedule count (one query at 100 or 2000 endpoints).
 */
async function loadMatchUniverse(): Promise<MatchAsset[]> {
  const rows = await prisma.endpoint.findMany({
    where: { status: { not: "revoked" } },
    select: ENDPOINT_SCOPE_SELECT,
  });
  return rows.map(endpointScopeAsset);
}

/** union(criteria matches, explicit ids) over a loaded universe (revoked excluded by the universe). */
function resolveTargets(
  universe: MatchAsset[],
  criteria: MaintenanceCriteria | null,
  assetIds: string[],
): MatchAsset[] {
  const explicit = new Set(assetIds);
  const match = criteria ? buildCriteriaMatcher(criteria) : null;
  return universe.filter((a) => explicit.has(a.id) || (match !== null && match(a)));
}

export interface MaintenancePreview {
  total: number;
  assets: Array<{
    id: string;
    hostname: string | null;
    ipAddress: string | null;
    os: string | null;
    assetType: string | null;
  }>;
}

/** Dry-run the target filter for the builder's live device-list preview. */
export async function previewTargets(input: {
  criteria?: unknown;
  assetIds?: string[];
}): Promise<MaintenancePreview> {
  const criteria = normalizeMaintenanceCriteria(input.criteria ?? null);
  const assetIds = (input.assetIds ?? []).map((id) => String(id)).filter(Boolean);
  if (!criteria && assetIds.length === 0) return { total: 0, assets: [] };
  const targets = resolveTargets(await loadMatchUniverse(), criteria, assetIds);
  targets.sort((a, b) => (a.hostname ?? "").localeCompare(b.hostname ?? ""));
  return {
    total: targets.length,
    assets: targets.slice(0, PREVIEW_CAP).map((a) => ({
      id: a.id, hostname: a.hostname ?? null, ipAddress: a.ipAddress ?? null, os: a.os ?? null, assetType: a.assetType ?? null,
    })),
  };
}

// ─── Calendar occurrences ────────────────────────────────────────────────────

/** Widest range one call may ask for (a year plus slack). */
const MAX_OCCURRENCE_RANGE_DAYS = 400;
/** Per-response occurrence cap — a daily all-day schedule over a year is 366. */
const MAX_OCCURRENCES = 2000;

export interface MaintenanceOccurrenceRow {
  scheduleId: string;
  name: string;
  enabled: boolean;
  kind: "oneshot" | "recurring";
  adhoc: boolean;
  /** SERVER-LOCAL wall clock "YYYY-MM-DDTHH:MM" — never a UTC instant. */
  start: string;
  end: string;
}

/**
 * Expand every schedule's occurrences across [from, to] (local day strings,
 * `to` inclusive). Times come back as local-ISO minute strings: the recurrence
 * engine is server-local wall clock, so a UTC instant would paint windows on
 * the wrong day for an operator outside the server's zone.
 */
export async function listOccurrences(input: {
  from: string;
  to: string;
}): Promise<{ from: string; to: string; occurrences: MaintenanceOccurrenceRow[]; truncated: boolean }> {
  const rangeStart = parseLocalDay(input.from);
  const rangeEndDay = parseLocalDay(input.to);
  if (!Number.isFinite(rangeStart.getTime()) || !Number.isFinite(rangeEndDay.getTime())) {
    throw new AppError(400, "from and to must be local dates (YYYY-MM-DD)");
  }
  if (rangeEndDay.getTime() < rangeStart.getTime()) throw new AppError(400, "to must not be before from");
  const spanDays = Math.round((rangeEndDay.getTime() - rangeStart.getTime()) / 86_400_000);
  if (spanDays > MAX_OCCURRENCE_RANGE_DAYS) {
    throw new AppError(400, `Range too wide (max ${MAX_OCCURRENCE_RANGE_DAYS} days)`);
  }
  // Exclusive end = midnight after the last requested day (calendar step, DST-safe).
  const rangeEnd = new Date(rangeEndDay.getFullYear(), rangeEndDay.getMonth(), rangeEndDay.getDate() + 1, 0, 0, 0, 0);

  const schedules = await prisma.maintenanceSchedule.findMany({ orderBy: { name: "asc" } });
  const occurrences: MaintenanceOccurrenceRow[] = [];
  let truncated = false;
  for (const s of schedules) {
    const shape = parseStoredShape(s);
    if (!shape) continue;
    const remaining = MAX_OCCURRENCES - occurrences.length;
    if (remaining <= 0) { truncated = true; break; }
    for (const occ of expandOccurrences(shape, rangeStart, rangeEnd, remaining)) {
      occurrences.push({
        scheduleId: s.id,
        name: s.name,
        enabled: s.enabled,
        kind: shape.kind,
        adhoc: isAdhocShape(s, shape),
        start: formatLocalIsoMinute(occ.start),
        end: formatLocalIsoMinute(occ.end),
      });
    }
  }
  occurrences.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.name.localeCompare(b.name)));
  return { from: input.from, to: input.to, occurrences, truncated };
}

// ─── Ownership (write vs fullwrite) ──────────────────────────────────────────

/**
 * Who may change a schedule (polaris rule 141(e), cut to Charon's ownership
 * notion — the owner half of rule 22(m)). `fullwrite` is unrestricted. A
 * `write` caller reaches a schedule they created, or one whose every explicit
 * endpoint is theirs (brought in by their invitation code or push deployment —
 * conflictService.ownedEndpointWhere). A schedule with a criteria FILTER
 * re-resolves forever against endpoints nobody has yet, so it is fullwrite
 * only. The route resolves the level; this enforces it.
 */
export interface MaintenanceCaller {
  username: string | null;
  fullwrite: boolean;
}

/** The subset of `ids` that are endpoints `username` owns. One query. */
async function ownedIds(ids: string[], username: string): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.endpoint.findMany({
    where: { id: { in: ids }, ...ownedEndpointWhere(username) },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

function hasCriteria(criteria: unknown): boolean {
  return criteria != null && !(typeof criteria === "object" && Object.keys(criteria as object).length === 0);
}

/** 403 unless every id is an endpoint the (write-level) caller owns. */
export async function assertEndpointsOwned(ids: string[], caller: MaintenanceCaller): Promise<void> {
  if (caller.fullwrite || ids.length === 0) return;
  const owned = caller.username ? await ownedIds(ids, caller.username) : new Set<string>();
  if (ids.some((id) => !owned.has(id))) {
    throw new AppError(403, "At Read-Write you can manage maintenance only on endpoints you enrolled");
  }
}

/**
 * Throw 403 unless `caller` may write a schedule with these targets.
 * `existing` is the stored row on update / delete — its own targets are judged
 * too, so a scoped caller cannot shrink someone else's window into their scope.
 */
export async function assertScheduleInScope(
  caller: MaintenanceCaller,
  posted: { criteria?: unknown; assetIds?: string[] } | null,
  existing: { createdBy: string | null; criteria: unknown; assetIds: string[] } | null,
): Promise<void> {
  if (caller.fullwrite) return;
  if (existing && existing.createdBy != null && existing.createdBy === caller.username) return;
  const ids = new Set<string>([...(posted?.assetIds ?? []), ...(existing?.assetIds ?? [])]);
  const criteria = posted?.criteria ?? existing?.criteria ?? null;
  if (hasCriteria(criteria)) {
    throw new AppError(403, "A maintenance schedule with an endpoint filter needs Full Read-Write");
  }
  if (ids.size === 0) throw new AppError(403, "A maintenance schedule with no explicit endpoints needs Full Read-Write");
  await assertEndpointsOwned([...ids], caller);
}

/** `canEdit` per schedule for the list (same rule as assertScheduleInScope). One query. */
export async function scheduleCanEditMap(
  caller: MaintenanceCaller,
  rows: Array<{ id: string; createdBy: string | null; criteria: unknown; assetIds: string[] }>,
): Promise<Map<string, boolean>> {
  if (caller.fullwrite) return new Map(rows.map((r) => [r.id, true]));
  const out = new Map<string, boolean>();
  if (!caller.username) return new Map(rows.map((r) => [r.id, false]));
  const owned = await ownedIds([...new Set(rows.flatMap((r) => r.assetIds))], caller.username);
  for (const r of rows) {
    if (r.createdBy != null && r.createdBy === caller.username) out.set(r.id, true);
    else if (hasCriteria(r.criteria) || r.assetIds.length === 0) out.set(r.id, false);
    else out.set(r.id, r.assetIds.every((id) => owned.has(id)));
  }
  return out;
}

// ─── Schedule CRUD ───────────────────────────────────────────────────────────

export async function listSchedules() {
  return prisma.maintenanceSchedule.findMany({ orderBy: { createdAt: "desc" } });
}

/** One schedule, 404 when missing. */
export async function getSchedule(id: string) {
  const row = await prisma.maintenanceSchedule.findUnique({ where: { id } });
  if (!row) throw new AppError(404, "Maintenance schedule not found");
  return row;
}

export async function createSchedule(input: MaintenanceScheduleInput, actor?: string) {
  const n = normalizeInput(input);
  const row = await prisma.maintenanceSchedule.create({
    data: {
      name: n.name,
      enabled: n.enabled,
      criteria: (n.criteria ?? undefined) as any,
      assetIds: n.assetIds,
      schedule: n.schedule as any,
      createdBy: actor ?? null,
    },
  });
  await logEvent({
    action: "maintenance_schedule.created",
    resourceType: "maintenance-schedule",
    resourceId: row.id,
    resourceName: row.name,
    actor,
    message: `Maintenance schedule "${row.name}" created (${n.schedule.kind})`,
    details: { kind: n.schedule.kind, enabled: n.enabled },
  });
  await reconcileMaintenance();
  return row;
}

export async function updateSchedule(id: string, input: MaintenanceScheduleInput, actor?: string) {
  await getSchedule(id); // 404 if missing
  const n = normalizeInput(input);
  const row = await prisma.maintenanceSchedule.update({
    where: { id },
    data: {
      name: n.name,
      enabled: n.enabled,
      criteria: (n.criteria ?? null) as any,
      assetIds: n.assetIds,
      schedule: n.schedule as any,
    },
  });
  await logEvent({
    action: "maintenance_schedule.updated",
    resourceType: "maintenance-schedule",
    resourceId: row.id,
    resourceName: row.name,
    actor,
    message: `Maintenance schedule "${row.name}" updated`,
    details: { kind: n.schedule.kind, enabled: n.enabled },
  });
  await reconcileMaintenance();
  return row;
}

export async function deleteSchedule(id: string, actor?: string) {
  const row = await getSchedule(id);
  await prisma.maintenanceSchedule.delete({ where: { id } });
  await logEvent({
    action: "maintenance_schedule.deleted",
    resourceType: "maintenance-schedule",
    resourceId: id,
    resourceName: row.name,
    actor,
    message: `Maintenance schedule "${row.name}" deleted`,
  });
  // Open rows now have scheduleId=null (SetNull) — the reconcile closes them ("deleted").
  await reconcileMaintenance();
}

// ─── Per-endpoint reads ──────────────────────────────────────────────────────

/**
 * Which of `ids` are in maintenance right now — one grouped query over open
 * window rows, for the Endpoints list badge. Returns endpointId → earliest
 * open window start.
 */
export async function maintenanceStateFor(ids: string[]): Promise<Map<string, Date>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.assetMaintenanceWindow.groupBy({
    by: ["assetId"],
    where: { assetId: { in: ids }, endedAt: null },
    _min: { startedAt: true },
  });
  return new Map(rows.map((r) => [r.assetId, r._min.startedAt as Date]));
}

export interface AssetMaintenanceInfo {
  inMaintenance: boolean;
  openWindows: Array<{
    id: string;
    scheduleId: string | null;
    scheduleName: string;
    startedAt: Date;
    /** Predicted end of the current occurrence, or a hold's expiry (null when not derivable). */
    until: Date | null;
  }>;
}

/** The open windows on one endpoint, with when each is due to end. */
export async function getAssetMaintenanceInfo(assetId: string): Promise<AssetMaintenanceInfo> {
  const [endpoint, open, holds] = await Promise.all([
    prisma.endpoint.findUnique({ where: { id: assetId }, select: { id: true } }),
    prisma.assetMaintenanceWindow.findMany({
      where: { assetId, endedAt: null },
      orderBy: { startedAt: "asc" },
      select: { id: true, scheduleId: true, holdKind: true, scheduleName: true, startedAt: true },
    }),
    prisma.maintenanceHold.findMany({ where: { assetId }, select: { kind: true, expiresAt: true } }),
  ]);
  if (!endpoint) throw new AppError(404, "Endpoint not found");
  const holdExpiryByKind = new Map(holds.map((h) => [h.kind, h.expiresAt]));
  const scheduleIds = open.map((w) => w.scheduleId).filter((x): x is string => !!x);
  const schedules = scheduleIds.length
    ? await prisma.maintenanceSchedule.findMany({ where: { id: { in: scheduleIds } } })
    : [];
  const shapeById = new Map<string, MaintenanceScheduleShape>();
  for (const s of schedules) {
    const shape = parseStoredShape(s);
    if (shape) shapeById.set(s.id, shape);
  }
  const now = new Date();
  return {
    inMaintenance: open.length > 0,
    openWindows: open.map((w) => {
      const shape = w.scheduleId ? shapeById.get(w.scheduleId) : undefined;
      const occ = shape ? currentWindow(shape, now) : null;
      return {
        id: w.id,
        scheduleId: w.scheduleId,
        scheduleName: w.scheduleName,
        startedAt: w.startedAt,
        until: (w.holdKind ? holdExpiryByKind.get(w.holdKind) : occ?.end) ?? null,
      };
    }),
  };
}

/**
 * Operator ends maintenance on one endpoint. Closes every open window
 * (endReason "operator" — suppresses scheduler re-entry for each schedule's
 * current occurrence) and releases every hold (a live hold would re-open the
 * window on the next tick, so the release would visibly undo itself).
 */
export async function operatorReleaseAsset(assetId: string, actor?: string): Promise<boolean> {
  const open = await prisma.assetMaintenanceWindow.findMany({
    where: { assetId, endedAt: null },
    select: { id: true, scheduleId: true, scheduleName: true },
  });
  if (open.length === 0) return false;
  const now = new Date();
  const releasedKinds = await releaseAllHolds([assetId]);
  await prisma.assetMaintenanceWindow.updateMany({
    where: { id: { in: open.map((w) => w.id) } },
    data: { endedAt: now, endReason: "operator" },
  });
  const endpoint = await prisma.endpoint.findUnique({ where: { id: assetId }, select: { hostname: true } });
  await logEvent({
    action: "maintenance.exited",
    resourceType: "endpoint",
    resourceId: assetId,
    resourceName: endpoint?.hostname ?? assetId,
    actor,
    message: `Maintenance ended by operator (${open.map((w) => w.scheduleName).join(", ")})`,
    details: {
      reason: "operator",
      schedules: open.map((w) => w.scheduleName),
      ...(releasedKinds.length > 0 ? { releasedHolds: releasedKinds } : {}),
    },
  });
  await deleteSpentAdhocSchedules(
    open.map((w) => w.scheduleId),
    actor,
    "maintenance ended by operator",
    "adhoc-spent-operator",
  );
  return true;
}

/**
 * Delete the single-endpoint ad-hoc one-shots among `scheduleIds` — they can
 * never usefully fire again once their window has been ended early.
 */
async function deleteSpentAdhocSchedules(
  scheduleIds: Array<string | null>,
  actor: string | undefined,
  note: string,
  reasonCode: string,
): Promise<void> {
  const ids = Array.from(new Set(scheduleIds.filter((id): id is string => !!id)));
  if (ids.length === 0) return;
  const rows = await prisma.maintenanceSchedule.findMany({ where: { id: { in: ids } } });
  const spent = rows.filter((s) => isAdhocShape(s, parseStoredShape(s)));
  if (spent.length === 0) return;
  await prisma.maintenanceSchedule.deleteMany({ where: { id: { in: spent.map((s) => s.id) } } });
  await logEventsBatch(
    spent.map((s) => ({
      action: "maintenance_schedule.deleted",
      resourceType: "maintenance-schedule",
      resourceId: s.id,
      resourceName: s.name,
      actor: actor ?? SYSTEM_ACTOR,
      message: `Ad-hoc maintenance schedule "${s.name}" removed (${note})`,
      details: { reason: reasonCode },
    })),
  );
}

// ─── Hold open / release ─────────────────────────────────────────────────────

/**
 * Hold endpoints in maintenance while Charon does something to them (rule
 * 22(k)). Idempotent per (endpoint, kind): a retried upgrade EXTENDS the hold
 * rather than stacking a second one. Revoked / unknown endpoints are skipped —
 * there is nothing to silence. Batched (one upsert per id inside one
 * transaction, one reconcile) so upgrade-all over 2000 endpoints does not
 * reconcile per row.
 *
 * Reconciles inline, so the window is open BEFORE this resolves — the caller's
 * next step stops the agent service, and a hold that landed 30 s later would
 * have let the offline alert through. The caller carries on whatever this
 * returns: a hold that could not be taken is never a reason not to upgrade.
 */
export async function openMaintenanceHolds(input: {
  assetIds: string[];
  kind: MaintenanceHoldKind;
  actor?: string;
}): Promise<string[]> {
  const label = MAINTENANCE_HOLD_KINDS[input.kind];
  if (!label) throw new AppError(400, `Unknown maintenance hold kind "${input.kind}"`);
  const ids = Array.from(new Set(input.assetIds.filter(Boolean)));
  if (ids.length === 0) return [];
  const live = await prisma.endpoint.findMany({
    where: { id: { in: ids }, status: { not: "revoked" } },
    select: { id: true },
  });
  if (live.length === 0) return [];
  const expiresAt = new Date(Date.now() + HOLD_TTL_MINUTES[input.kind] * 60_000);
  await prisma.$transaction(
    live.map((e) =>
      prisma.maintenanceHold.upsert({
        where: { assetId_kind: { assetId: e.id, kind: input.kind } },
        create: { assetId: e.id, kind: input.kind, label, expiresAt, createdBy: input.actor ?? null },
        // startedAt is NOT refreshed — the window it opened is still the same one.
        update: { expiresAt, label },
      }),
    ),
  );
  await reconcileMaintenance();
  return live.map((e) => e.id);
}

/** Single-endpoint form of openMaintenanceHolds; false when the endpoint is revoked or gone. */
export async function openMaintenanceHold(input: {
  assetId: string;
  kind: MaintenanceHoldKind;
  actor?: string;
}): Promise<boolean> {
  return (await openMaintenanceHolds({ assetIds: [input.assetId], kind: input.kind, actor: input.actor })).length > 0;
}

/**
 * End a hold (or several kinds of one). Safe when none is held — a failure path
 * that runs before the hold was taken, or after the expiry closed it, must not
 * throw on top of what it was reporting. The window closes on the reconcile
 * this triggers, with endReason "released".
 */
export async function releaseMaintenanceHold(input: {
  assetId: string;
  kind: MaintenanceHoldKind | MaintenanceHoldKind[];
}): Promise<boolean> {
  const kinds = Array.isArray(input.kind) ? input.kind : [input.kind];
  const { count } = await prisma.maintenanceHold.deleteMany({
    where: { assetId: input.assetId, kind: { in: kinds } },
  });
  if (count === 0) return false;
  await reconcileMaintenance();
  return true;
}

/**
 * The agent came back: an upgrade or reinstall is over the moment the new agent
 * reattaches its telemetry socket (polaris released these in its channel attach
 * too). Called from the agent WebSocket connect path; a cheap no-op when the
 * endpoint holds nothing.
 */
export async function releaseAgentHoldsOnReattach(assetId: string): Promise<boolean> {
  return releaseMaintenanceHold({ assetId, kind: ["agent-upgrade", "agent-reinstall"] });
}

/** Release every hold on these endpoints; returns the kinds actually released. */
async function releaseAllHolds(assetIds: string[]): Promise<string[]> {
  if (assetIds.length === 0) return [];
  const held = await prisma.maintenanceHold.findMany({
    where: { assetId: { in: assetIds } },
    select: { kind: true },
  });
  if (held.length === 0) return [];
  await prisma.maintenanceHold.deleteMany({ where: { assetId: { in: assetIds } } });
  return Array.from(new Set(held.map((h) => h.kind)));
}

// ─── Reconcile ───────────────────────────────────────────────────────────────

// Serialized + coalesced: at most one reconcile runs, and at most one more is
// queued behind it — every caller's change is seen by a run STARTED after it.
let inFlight: Promise<void> | null = null;
let followUp: Promise<void> | null = null;

export function reconcileMaintenance(): Promise<void> {
  if (inFlight) {
    if (!followUp) {
      followUp = inFlight
        .catch(() => {})
        .then(() => {
          followUp = null;
          return reconcileMaintenance();
        });
    }
    return followUp;
  }
  inFlight = runReconcile()
    .catch((err: any) => {
      logger.warn({ err: err?.message ?? String(err) }, "maintenance reconcile failed (non-fatal)");
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

async function runReconcile(): Promise<void> {
  const now = new Date();
  const schedules = await prisma.maintenanceSchedule.findMany();
  const scheduleById = new Map(schedules.map((s) => [s.id, s]));

  // Desired (endpoint, schedule) pairs for every schedule active RIGHT NOW.
  // The endpoint universe is loaded once, and only when a schedule is in window.
  const desired = new Map<string, Set<string>>(); // scheduleId → endpointIds
  const shapeById = new Map<string, MaintenanceScheduleShape>();
  let universe: MatchAsset[] | null = null;
  for (const s of schedules) {
    const shape = parseStoredShape(s);
    if (!shape) continue;
    shapeById.set(s.id, shape);
    if (!s.enabled || !isInWindow(shape, now)) continue;
    universe ??= await loadMatchUniverse();
    const targets = resolveTargets(universe, (s.criteria ?? null) as MaintenanceCriteria | null, s.assetIds);
    desired.set(s.id, new Set(targets.map((t) => t.id)));
  }

  // Live holds. An expired one is deleted HERE rather than by whoever forgot to
  // release it: the point of the cap is that it survives the release not running.
  const expiredHolds = await prisma.maintenanceHold.findMany({
    where: { expiresAt: { lte: now } },
    select: { id: true, assetId: true, kind: true },
  });
  if (expiredHolds.length > 0) {
    await prisma.maintenanceHold.deleteMany({ where: { id: { in: expiredHolds.map((x) => x.id) } } });
    logger.warn(
      { count: expiredHolds.length, kinds: Array.from(new Set(expiredHolds.map((x) => x.kind))) },
      "maintenance holds expired before anything released them — the endpoints resume alerting",
    );
  }
  const liveHolds = await prisma.maintenanceHold.findMany({
    where: { expiresAt: { gt: now }, asset: { status: { not: "revoked" } } },
    select: { assetId: true, kind: true, label: true },
  });
  const heldByKind = new Map<string, Set<string>>();
  const holdLabelByKind = new Map<string, string>();
  for (const hold of liveHolds) {
    holdLabelByKind.set(hold.kind, hold.label);
    const set = heldByKind.get(hold.kind) ?? new Set<string>();
    set.add(hold.assetId);
    heldByKind.set(hold.kind, set);
  }

  const openRows = await prisma.assetMaintenanceWindow.findMany({
    where: { endedAt: null },
    select: { id: true, assetId: true, scheduleId: true, holdKind: true, scheduleName: true, asset: { select: { status: true } } },
  });

  // ── Diff ──────────────────────────────────────────────────────────────────
  const toClose: Array<{ id: string; assetId: string; scheduleId: string | null; reason: string }> = [];
  const openPairs = new Set<string>();
  const openHoldPairs = new Set<string>();
  for (const row of openRows) {
    // Revocation outranks every holder (the endpoint is out of every scope).
    if (row.asset.status === "revoked") {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "revoked" });
      continue;
    }
    if (row.holdKind) {
      if (heldByKind.get(row.holdKind)?.has(row.assetId)) {
        openHoldPairs.add(`${row.assetId}|${row.holdKind}`);
      } else {
        const expired = expiredHolds.some((x) => x.assetId === row.assetId && x.kind === row.holdKind);
        toClose.push({ id: row.id, assetId: row.assetId, scheduleId: null, reason: expired ? "expired" : "released" });
      }
      continue;
    }
    const sched = row.scheduleId ? scheduleById.get(row.scheduleId) : undefined;
    if (!sched) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "deleted" });
    } else if (!sched.enabled) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "disabled" });
    } else if (!desired.has(sched.id)) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "schedule" });
    } else if (!desired.get(sched.id)!.has(row.assetId)) {
      toClose.push({ id: row.id, assetId: row.assetId, scheduleId: row.scheduleId, reason: "criteria" });
    } else {
      openPairs.add(`${row.assetId}|${row.scheduleId}`);
    }
  }

  const candidateOpens: Array<{ assetId: string; scheduleId: string }> = [];
  for (const [scheduleId, assetIds] of desired) {
    for (const assetId of assetIds) {
      if (!openPairs.has(`${assetId}|${scheduleId}`)) candidateOpens.push({ assetId, scheduleId });
    }
  }

  // Operator-release suppression: skip a candidate pair when the operator
  // ended maintenance during THIS occurrence of that schedule.
  let toOpen = candidateOpens;
  if (candidateOpens.length > 0) {
    const released = await prisma.assetMaintenanceWindow.findMany({
      where: {
        endReason: "operator",
        assetId: { in: Array.from(new Set(candidateOpens.map((c) => c.assetId))) },
        scheduleId: { in: Array.from(new Set(candidateOpens.map((c) => c.scheduleId))) },
        endedAt: { not: null },
      },
      select: { assetId: true, scheduleId: true, endedAt: true },
    });
    const latestRelease = new Map<string, number>();
    for (const r of released) {
      const key = `${r.assetId}|${r.scheduleId}`;
      const t = r.endedAt!.getTime();
      if ((latestRelease.get(key) ?? 0) < t) latestRelease.set(key, t);
    }
    toOpen = candidateOpens.filter((c) => {
      const releasedAt = latestRelease.get(`${c.assetId}|${c.scheduleId}`);
      if (releasedAt == null) return true;
      const occ = currentWindow(shapeById.get(c.scheduleId)!, now);
      return occ ? releasedAt < occ.start.getTime() : true;
    });
  }

  // Hold opens — no operator-release suppression arm: a hold has no recurrence.
  const holdOpens: Array<{ assetId: string; holdKind: string; label: string }> = [];
  for (const [kind, assetIds] of heldByKind) {
    for (const assetId of assetIds) {
      if (openHoldPairs.has(`${assetId}|${kind}`)) continue;
      holdOpens.push({ assetId, holdKind: kind, label: holdLabelByKind.get(kind) ?? kind });
    }
  }

  // Revoked endpoints' holds go with their windows (nothing left to hold).
  const revokedIds = Array.from(new Set(toClose.filter((c) => c.reason === "revoked").map((c) => c.assetId)));
  if (revokedIds.length > 0) await releaseAllHolds(revokedIds);

  if (toClose.length === 0 && toOpen.length === 0 && holdOpens.length === 0) {
    await pruneOldWindows(now);
    return;
  }

  // Per-endpoint open-row accounting → who ENTERS (0 → >0) and EXITS (>0 → 0).
  const beforeCount = new Map<string, number>();
  for (const row of openRows) beforeCount.set(row.assetId, (beforeCount.get(row.assetId) ?? 0) + 1);
  const afterCount = new Map<string, number>(beforeCount);
  for (const c of toClose) afterCount.set(c.assetId, (afterCount.get(c.assetId) ?? 0) - 1);
  for (const o of toOpen) afterCount.set(o.assetId, (afterCount.get(o.assetId) ?? 0) + 1);
  for (const o of holdOpens) afterCount.set(o.assetId, (afterCount.get(o.assetId) ?? 0) + 1);
  const entering = Array.from(afterCount.entries())
    .filter(([assetId, n]) => n > 0 && (beforeCount.get(assetId) ?? 0) === 0)
    .map(([assetId]) => assetId);
  const exiting = Array.from(afterCount.entries())
    .filter(([assetId, n]) => n <= 0 && (beforeCount.get(assetId) ?? 0) > 0)
    .map(([assetId]) => assetId);

  // ── Window-row writes (grouped, one transaction) ──────────────────────────
  const closesByReason = new Map<string, string[]>();
  for (const c of toClose) {
    const list = closesByReason.get(c.reason) ?? [];
    list.push(c.id);
    closesByReason.set(c.reason, list);
  }
  const writes: any[] = [];
  for (const [reason, ids] of closesByReason) {
    writes.push(prisma.assetMaintenanceWindow.updateMany({
      where: { id: { in: ids } },
      data: { endedAt: now, endReason: reason },
    }));
  }
  if (toOpen.length > 0) {
    writes.push(prisma.assetMaintenanceWindow.createMany({
      data: toOpen.map((o) => ({
        assetId: o.assetId,
        scheduleId: o.scheduleId,
        scheduleName: scheduleById.get(o.scheduleId)?.name ?? "(unknown)",
        startedAt: now,
      })),
    }));
  }
  if (holdOpens.length > 0) {
    writes.push(prisma.assetMaintenanceWindow.createMany({
      // scheduleId stays null and the label lands in scheduleName.
      data: holdOpens.map((o) => ({
        assetId: o.assetId,
        scheduleId: null,
        holdKind: o.holdKind,
        scheduleName: o.label,
        startedAt: now,
      })),
    }));
  }
  await prisma.$transaction(writes);

  // ── Events (no status writes — rule 22(k)) ────────────────────────────────
  const touched = Array.from(new Set([...entering, ...exiting]));
  if (touched.length > 0) {
    const rows = await prisma.endpoint.findMany({ where: { id: { in: touched } }, select: { id: true, hostname: true } });
    const nameById = new Map(rows.map((r) => [r.id, r.hostname ?? r.id]));
    const openNamesByAsset = new Map<string, string[]>();
    for (const o of toOpen) {
      const list = openNamesByAsset.get(o.assetId) ?? [];
      list.push(scheduleById.get(o.scheduleId)?.name ?? "(unknown)");
      openNamesByAsset.set(o.assetId, list);
    }
    for (const o of holdOpens) {
      const list = openNamesByAsset.get(o.assetId) ?? [];
      list.push(o.label);
      openNamesByAsset.set(o.assetId, list);
    }
    const reasonsByAsset = new Map<string, string[]>();
    for (const c of toClose) {
      const list = reasonsByAsset.get(c.assetId) ?? [];
      if (!list.includes(c.reason)) list.push(c.reason);
      reasonsByAsset.set(c.assetId, list);
    }
    const events: EventInput[] = [
      ...entering.map((assetId) => {
        const names = openNamesByAsset.get(assetId) ?? [];
        return {
          action: "maintenance.entered",
          resourceType: "endpoint",
          resourceId: assetId,
          resourceName: nameById.get(assetId) ?? assetId,
          actor: SYSTEM_ACTOR,
          message: `Entered maintenance (${names.join(", ") || "schedule"}) — alerting paused`,
          details: { schedules: names },
        };
      }),
      ...exiting.map((assetId) => ({
        action: "maintenance.exited",
        resourceType: "endpoint",
        resourceId: assetId,
        resourceName: nameById.get(assetId) ?? assetId,
        actor: SYSTEM_ACTOR,
        message: `Exited maintenance (${(reasonsByAsset.get(assetId) ?? []).join(", ")}) — alerting resumed`,
        details: { reasons: reasonsByAsset.get(assetId) ?? [] },
      })),
    ];
    await logEventsBatch(events);
    // Deliberately NO alert sweep on entry: entering a window never retires a
    // live alert except a down alert (notificationService.clearSuppressedAlerts).
  }

  // ── Spent ad-hoc cleanup ──────────────────────────────────────────────────
  const endedScheduleIds = Array.from(new Set(
    toClose.filter((c) => c.reason === "schedule" && c.scheduleId).map((c) => c.scheduleId as string),
  ));
  const spentAdhoc = endedScheduleIds
    .map((id) => scheduleById.get(id))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .filter((s) => {
      const shape = shapeById.get(s.id) ?? null;
      return isAdhocShape(s, shape) && shape != null && nextWindow(shape, now) == null;
    });
  if (spentAdhoc.length > 0) {
    await prisma.maintenanceSchedule.deleteMany({ where: { id: { in: spentAdhoc.map((s) => s.id) } } });
    await logEventsBatch(
      spentAdhoc.map((s) => ({
        action: "maintenance_schedule.deleted",
        resourceType: "maintenance-schedule",
        resourceId: s.id,
        resourceName: s.name,
        actor: SYSTEM_ACTOR,
        message: `Ad-hoc maintenance schedule "${s.name}" removed (window ended)`,
        details: { reason: "adhoc-spent" },
      })),
    );
  }

  await pruneOldWindows(now);
}

async function pruneOldWindows(now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  await prisma.assetMaintenanceWindow.deleteMany({ where: { endedAt: { lt: cutoff } } });
}
