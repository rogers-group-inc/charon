/**
 * src/services/conflictService.ts
 *
 * The Conflicts panel — Charon's counterpart of Polaris's
 * conflictResolutionService. Polaris's conflicts are discovery disagreements
 * (reservations, assets, subnets) an operator accepts or rejects; Charon has no
 * such staging table. What an operator here must resolve is:
 *
 *   - enforcement drift / error — EnforcementState rows whose status is
 *     `drift` or `error` (a charon-* object on a FortiGate / FortiManager that
 *     diverged from, or failed to reach, its desired state);
 *   - duplicate endpoints — two or more non-revoked endpoints reporting the
 *     same hostname (case-insensitive), usually a reinstall that left the old
 *     enrollment behind.
 *
 * Nothing is stored: every conflict is DERIVED on read, so there is no
 * accept/reject lifecycle. A conflict goes away when its cause does (the
 * object re-syncs, the stale endpoint is revoked). The one action is a retry
 * of an enforcement row (`retryEnforcementConflict`), which re-queues the
 * endpoint's delta on the enforcement-sync queue.
 *
 * "MINE" (Polaris rule 141 (g), re-based): a conflict is the caller's when it
 * names an endpoint the caller brought in — enrolled with an invitation code
 * they created, or pushed by an agent deployment they created — or, for a
 * `policy` enforcement object, when the caller created the Policy it was
 * written from (object name `charon-<Policy.name>`). Ownership is by username,
 * the value `createdBy` columns carry.
 *
 * SCALE (2000 endpoints): enforcement conflicts are filtered and counted in
 * the database (one query each; the ownership test is a relation filter, not
 * a loaded id list). Duplicate detection is one GROUP BY over the endpoints
 * table returning only the duplicated keys, then one bounded read of their
 * members. Lists are capped (LIST_CAP).
 */

import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";
import { publish, QUEUES } from "../jobs.js";

/** The most conflicts a list returns per kind. */
export const LIST_CAP = 500;
const OBJECT_PREFIX = "charon-";
const DUPLICATE_ID_PREFIX = "dup:";

export type ConflictKind = "enforcement_drift" | "enforcement_error" | "duplicate_endpoint";

export interface ConflictEndpoint {
  id: string;
  hostname: string | null;
  status: string;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface Conflict {
  /** EnforcementState id, or `dup:<lower-case hostname>` for a duplicate group. */
  id: string;
  kind: ConflictKind;
  /** One line for the card title. */
  summary: string;
  integrationId: string | null;
  integrationName: string | null;
  objectType: string | null;
  objectName: string | null;
  lastError: string | null;
  /** The endpoint the enforcement object is about, or a duplicate group's members. */
  endpoints: ConflictEndpoint[];
  updatedAt: string;
  /** Whether POST /conflicts/:id/retry can act on it. */
  retryable: boolean;
}

// ─── Scope (the account's My / All choice) ──────────────────────────────────

export const CONFLICT_SCOPES = ["all", "mine"] as const;
export type ConflictScope = (typeof CONFLICT_SCOPES)[number];

/** Anything that is not "mine" reads as "all" — the default, and the safe side. */
export function normalizeConflictScope(v: unknown): ConflictScope {
  return v === "mine" ? "mine" : "all";
}

/** The account's stored choice (`User.conflictScope`). An unknown user reads "all". */
export async function getConflictScope(userId: string): Promise<ConflictScope> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { conflictScope: true } });
  return normalizeConflictScope(row?.conflictScope);
}

/** Store the account's choice. A view preference: no Event (as in Polaris). */
export async function setConflictScope(userId: string, scope: ConflictScope): Promise<ConflictScope> {
  const row = await prisma.user.update({
    where: { id: userId },
    data: { conflictScope: normalizeConflictScope(scope) },
    select: { conflictScope: true },
  });
  return normalizeConflictScope(row.conflictScope);
}

// ─── Ownership ──────────────────────────────────────────────────────────────

/** Prisma filter: an endpoint the user brought in (invitation code or deployment). */
export function ownedEndpointWhere(username: string): Prisma.EndpointWhereInput {
  return {
    OR: [
      { invitationCode: { is: { createdBy: username } } },
      { deployment: { is: { createdBy: username } } },
    ],
  };
}

/** The charon-* object names of the policies the user created. Policies are few. */
async function ownedPolicyObjectNames(username: string): Promise<string[]> {
  const rows = await prisma.policy.findMany({ where: { createdBy: username }, select: { name: true } });
  return rows.map((r) => `${OBJECT_PREFIX}${r.name}`);
}

async function enforcementWhere(mine: string | null): Promise<Prisma.EnforcementStateWhereInput> {
  const base: Prisma.EnforcementStateWhereInput = { status: { in: ["drift", "error"] } };
  if (!mine) return base;
  const policyNames = await ownedPolicyObjectNames(mine);
  return {
    ...base,
    OR: [
      { endpoint: { is: ownedEndpointWhere(mine) } },
      ...(policyNames.length ? [{ objectType: "policy", objectName: { in: policyNames } }] : []),
    ],
  };
}

// ─── Duplicate endpoints ────────────────────────────────────────────────────

/** Lower-cased hostnames held by ≥2 non-revoked endpoints. One GROUP BY. */
async function duplicateHostnameKeys(limit: number): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ key: string }[]>`
    SELECT lower(hostname) AS key
      FROM endpoints
     WHERE status <> 'revoked' AND hostname IS NOT NULL AND hostname <> ''
     GROUP BY lower(hostname)
    HAVING count(*) > 1
     ORDER BY lower(hostname)
     LIMIT ${limit}`;
  return rows.map((r) => r.key);
}

interface DuplicateGroup {
  key: string;
  members: {
    id: string; hostname: string | null; status: string; lastSeenAt: Date | null; createdAt: Date; updatedAt: Date;
    invitationCode: { createdBy: string } | null; deployment: { createdBy: string } | null;
  }[];
}

async function duplicateGroups(limit: number): Promise<DuplicateGroup[]> {
  const keys = await duplicateHostnameKeys(limit);
  if (!keys.length) return [];
  // Case-insensitive `in` is not expressible in Prisma, so match each key with
  // `equals … mode: insensitive`. Bounded by the duplicate set, not the fleet.
  const members = await prisma.endpoint.findMany({
    where: {
      status: { not: "revoked" },
      OR: keys.map((k) => ({ hostname: { equals: k, mode: "insensitive" as const } })),
    },
    select: {
      id: true, hostname: true, status: true, lastSeenAt: true, createdAt: true, updatedAt: true,
      invitationCode: { select: { createdBy: true } },
      deployment: { select: { createdBy: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const byKey = new Map<string, DuplicateGroup>();
  for (const k of keys) byKey.set(k, { key: k, members: [] });
  for (const m of members) {
    const g = byKey.get((m.hostname ?? "").toLowerCase());
    if (g) g.members.push({ ...m, status: String(m.status) });
  }
  return [...byKey.values()].filter((g) => g.members.length > 1);
}

/** Pure: does the user own any member of a duplicate group? */
export function duplicateGroupIsMine(
  members: { invitationCode: { createdBy: string } | null; deployment: { createdBy: string } | null }[],
  username: string,
): boolean {
  return members.some((m) => m.invitationCode?.createdBy === username || m.deployment?.createdBy === username);
}

function endpointOut(m: { id: string; hostname: string | null; status: string; lastSeenAt: Date | null; createdAt: Date }): ConflictEndpoint {
  return {
    id: m.id,
    hostname: m.hostname,
    status: m.status,
    lastSeenAt: m.lastSeenAt ? m.lastSeenAt.toISOString() : null,
    createdAt: m.createdAt.toISOString(),
  };
}

function duplicateToConflict(g: DuplicateGroup): Conflict {
  const name = g.members[0]?.hostname ?? g.key;
  const latest = g.members.reduce((t, m) => Math.max(t, m.updatedAt.getTime()), 0);
  return {
    id: `${DUPLICATE_ID_PREFIX}${g.key}`,
    kind: "duplicate_endpoint",
    summary: `${g.members.length} endpoints report the hostname ${name}`,
    integrationId: null,
    integrationName: null,
    objectType: null,
    objectName: null,
    lastError: null,
    endpoints: g.members.map(endpointOut),
    updatedAt: new Date(latest).toISOString(),
    retryable: false,
  };
}

// ─── Enforcement rows ───────────────────────────────────────────────────────

type EnforcementRow = {
  id: string; integrationId: string; objectType: string; objectName: string; endpointId: string | null;
  status: string; lastError: string | null; updatedAt: Date;
  integration: { name: string } | null;
  endpoint: { id: string; hostname: string | null; status: string; lastSeenAt: Date | null; createdAt: Date } | null;
};

function enforcementToConflict(r: EnforcementRow): Conflict {
  const kind: ConflictKind = r.status === "error" ? "enforcement_error" : "enforcement_drift";
  const where = r.integration?.name ? ` on ${r.integration.name}` : "";
  return {
    id: r.id,
    kind,
    summary: `${r.objectName} ${kind === "enforcement_error" ? "failed to apply" : "drifted"}${where}`,
    integrationId: r.integrationId,
    integrationName: r.integration?.name ?? null,
    objectType: r.objectType,
    objectName: r.objectName,
    lastError: r.lastError,
    endpoints: r.endpoint ? [endpointOut({ ...r.endpoint, status: String(r.endpoint.status) })] : [],
    updatedAt: r.updatedAt.toISOString(),
    retryable: isRetryable(r),
  };
}

/** Pure: can a retry re-queue this enforcement row? (Needs an endpoint delta to replay.) */
export function isRetryable(r: { endpointId: string | null; objectType: string }): boolean {
  return !!r.endpointId && (r.objectType === "address" || r.objectType === "addrgrp");
}

// ─── Read side ──────────────────────────────────────────────────────────────

export interface ListConflictsOptions {
  /** Username whose conflicts to keep, or null for all. */
  mine?: string | null;
  kind?: ConflictKind;
}

export async function listConflicts(opts: ListConflictsOptions = {}): Promise<{ conflicts: Conflict[]; total: number }> {
  const mine = opts.mine ?? null;
  const wantEnforcement = !opts.kind || opts.kind !== "duplicate_endpoint";
  const wantDuplicates = !opts.kind || opts.kind === "duplicate_endpoint";

  const [enforcementRows, groups] = await Promise.all([
    wantEnforcement
      ? enforcementWhere(mine).then((where) =>
          prisma.enforcementState.findMany({
            where: opts.kind === "enforcement_error"
              ? { AND: [where, { status: "error" }] }
              : opts.kind === "enforcement_drift" ? { AND: [where, { status: "drift" }] } : where,
            select: {
              id: true, integrationId: true, objectType: true, objectName: true, endpointId: true,
              status: true, lastError: true, updatedAt: true,
              integration: { select: { name: true } },
              endpoint: { select: { id: true, hostname: true, status: true, lastSeenAt: true, createdAt: true } },
            },
            orderBy: { updatedAt: "desc" },
            take: LIST_CAP,
          }))
      : Promise.resolve([]),
    wantDuplicates ? duplicateGroups(LIST_CAP) : Promise.resolve([]),
  ]);

  const dupes = mine ? groups.filter((g) => duplicateGroupIsMine(g.members, mine)) : groups;
  const conflicts = [
    ...(enforcementRows as unknown as EnforcementRow[]).map(enforcementToConflict),
    ...dupes.map(duplicateToConflict),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { conflicts, total: conflicts.length };
}

/** The badge count. `mine` = username to scope to, or null for all. */
export async function countConflicts(mine: string | null = null): Promise<number> {
  const [enforcement, groups] = await Promise.all([
    enforcementWhere(mine).then((where) => prisma.enforcementState.count({ where })),
    mine ? duplicateGroups(LIST_CAP) : null,
  ]);
  if (mine) return enforcement + (groups ?? []).filter((g) => duplicateGroupIsMine(g.members, mine)).length;
  // Unscoped: only the number of duplicated keys is needed, not their members.
  const keys = await duplicateHostnameKeys(LIST_CAP);
  return enforcement + keys.length;
}

// ─── Retry ──────────────────────────────────────────────────────────────────

/**
 * Re-queue the enforcement delta behind one drift/error row on the
 * enforcement-sync queue. The enforcer replays it against every
 * enforcement-capable integration, still honouring each one's dry-run toggle
 * (business rule 2) — a retry never turns enforcement on.
 */
export async function retryEnforcementConflict(id: string, actor: string): Promise<{ queued: boolean }> {
  const row = await prisma.enforcementState.findUnique({
    where: { id },
    select: { id: true, integrationId: true, objectType: true, objectName: true, endpointId: true, status: true, desired: true },
  });
  if (!row || (row.status !== "drift" && row.status !== "error")) {
    throw new AppError(404, "Conflict not found or already resolved");
  }
  if (!isRetryable(row)) {
    throw new AppError(409, "This enforcement object is not tied to an endpoint delta and cannot be retried here");
  }
  const op = (row.desired as { op?: unknown } | null)?.op;
  const tag = row.objectName.startsWith(OBJECT_PREFIX) ? row.objectName.slice(OBJECT_PREFIX.length) : row.objectName;
  const added = row.objectType === "addrgrp" && op !== "remove-member" ? [tag] : [];
  const removed = row.objectType === "addrgrp" && op === "remove-member" ? [tag] : [];
  const jobId = await publish(QUEUES.enforcementSync, { endpointId: row.endpointId, added, removed });
  if (!jobId) throw new AppError(503, "The job queue is unavailable; try again shortly");
  await logEvent({
    action: "conflict.retry",
    resourceType: "enforcement_state",
    resourceId: row.id,
    resourceName: row.objectName,
    actor,
    message: `Re-queued enforcement sync for ${row.objectName}`,
    details: { integrationId: row.integrationId, endpointId: row.endpointId, added, removed },
  });
  return { queued: true };
}
