/**
 * src/services/policyService.ts — Segmentation policies.
 *
 * A Policy says who may talk to whom, by ZTNA tag: source tag → destination
 * tag, over a set of ServiceObjects, allow or deny. A null tag is "any" on
 * that side; at least one side must name a tag. The same row drives both
 * enforcement surfaces (`targets`):
 *
 *   host      the endpoints' own firewalls, programmed by the agent
 *   fortinet  a `charon-<name>` policy on FortiGate / FortiManager
 *   both
 *
 * This is INTENT. Nothing here writes a firewall: the agent only receives and
 * reports policies until host enforcement ships (Endpoint.hostEnforcementMode
 * stays `monitor`), and the Fortinet side renders policies in a later phase,
 * dry-run by default (business rule 2). Policies are namespaced `charon-*` at
 * the Fortinet boundary only — the prefix is never stored — so Charon never
 * edits an operator-authored policy (business rule 1).
 *
 * Every create / update / delete pushes a refresh-state to the endpoints the
 * policy involves, so `charon-agent policies` is current within seconds.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";
import { publishStateRefreshForTags as notifyTagsChanged } from "./agentChannelService.js";

export type PolicyAction = "allow" | "deny";
export type PolicyTargets = "host" | "fortinet" | "both";

export interface PolicyInput {
  name: string;
  description?: string | null;
  srcTagId?: string | null;
  dstTagId?: string | null;
  serviceIds?: string[];
  action?: PolicyAction;
  targets?: PolicyTargets;
  priority?: number;
  enabled?: boolean;
}

export type PolicyUpdate = Partial<Omit<PolicyInput, "name">>;

/** How an endpoint takes part in a policy. */
export type PolicyRole = "source" | "destination" | "both";

export interface ResolvedPolicy {
  name: string;
  action: PolicyAction;
  /** Tag NAMES; undefined = any. */
  srcTag?: string;
  dstTag?: string;
  services: Array<{ name: string; protocol: string; ports?: string }>;
  targets: PolicyTargets;
  priority: number;
  role: PolicyRole;
}

const NAME_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_SERVICES = 64;

const POLICY_INCLUDE = {
  srcTag: { select: { id: true, name: true } },
  dstTag: { select: { id: true, name: true } },
  services: { select: { id: true, name: true, protocol: true, ports: true }, orderBy: { name: "asc" as const } },
};

export async function listPolicies() {
  return prisma.policy.findMany({ orderBy: [{ priority: "asc" }, { name: "asc" }], include: POLICY_INCLUDE });
}

function assertPriority(priority: number): number {
  if (!Number.isInteger(priority) || priority < 1 || priority > 65535) throw new AppError(400, "Priority must be a whole number from 1 to 65535");
  return priority;
}

/** Both tags null would be "any → any": never a segmentation policy. */
function assertHasTag(srcTagId: string | null, dstTagId: string | null): void {
  if (!srcTagId && !dstTagId) throw new AppError(400, "A policy needs a source tag, a destination tag, or both");
}

async function assertTagsExist(ids: Array<string | null>): Promise<void> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!wanted.length) return;
  const found = await prisma.tag.findMany({ where: { id: { in: wanted } }, select: { id: true } });
  if (found.length !== wanted.length) throw new AppError(400, "Referenced tag not found");
}

async function assertServicesExist(ids: string[]): Promise<string[]> {
  const wanted = [...new Set(ids)];
  if (wanted.length > MAX_SERVICES) throw new AppError(400, `A policy may reference at most ${MAX_SERVICES} services`);
  if (!wanted.length) return wanted;
  const found = await prisma.serviceObject.findMany({ where: { id: { in: wanted } }, select: { id: true } });
  if (found.length !== wanted.length) throw new AppError(400, "Referenced service not found");
  return wanted;
}

export async function createPolicy(input: PolicyInput, actor?: string) {
  const name = input.name.trim();
  if (!NAME_RE.test(name)) throw new AppError(400, "Policy name may contain only letters, digits, hyphen, underscore");
  const srcTagId = input.srcTagId || null;
  const dstTagId = input.dstTagId || null;
  assertHasTag(srcTagId, dstTagId);
  await assertTagsExist([srcTagId, dstTagId]);
  const serviceIds = await assertServicesExist(input.serviceIds ?? []);
  if (await prisma.policy.findUnique({ where: { name } })) throw new AppError(409, `A policy named "${name}" already exists`);

  const row = await prisma.policy.create({
    data: {
      name,
      description: input.description?.trim() || null,
      srcTagId,
      dstTagId,
      action: input.action ?? "allow",
      targets: input.targets ?? "both",
      priority: assertPriority(input.priority ?? 100),
      enabled: input.enabled ?? true,
      createdBy: actor ?? "system",
      services: { connect: serviceIds.map((id) => ({ id })) },
    },
    include: POLICY_INCLUDE,
  });
  await logEvent({
    action: "policy.created",
    resourceType: "policy",
    resourceId: row.id,
    resourceName: name,
    actor,
    message: `Created policy "${name}": ${summarize(row)}`,
  });
  await notifyTagsChanged([row.srcTagId, row.dstTagId]);
  return row;
}

export async function updatePolicy(id: string, input: PolicyUpdate, actor?: string) {
  const existing = await prisma.policy.findUnique({ where: { id }, include: POLICY_INCLUDE });
  if (!existing) throw new AppError(404, "Policy not found");

  // `undefined` leaves a field alone; an explicit null clears a tag to "any".
  const srcTagId = input.srcTagId === undefined ? existing.srcTagId : input.srcTagId || null;
  const dstTagId = input.dstTagId === undefined ? existing.dstTagId : input.dstTagId || null;
  assertHasTag(srcTagId, dstTagId);
  await assertTagsExist([srcTagId, dstTagId]);
  const serviceIds = input.serviceIds === undefined ? undefined : await assertServicesExist(input.serviceIds);

  const row = await prisma.policy.update({
    where: { id },
    data: {
      description: input.description === undefined ? existing.description : input.description?.trim() || null,
      srcTagId,
      dstTagId,
      action: input.action ?? existing.action,
      targets: input.targets ?? existing.targets,
      priority: input.priority === undefined ? existing.priority : assertPriority(input.priority),
      enabled: input.enabled ?? existing.enabled,
      ...(serviceIds ? { services: { set: serviceIds.map((sid) => ({ id: sid })) } } : {}),
    },
    include: POLICY_INCLUDE,
  });
  await logEvent({
    action: "policy.updated",
    resourceType: "policy",
    resourceId: id,
    resourceName: row.name,
    actor,
    message: `Updated policy "${row.name}": ${summarize(row)}`,
    details: { before: summarize(existing), after: summarize(row) },
  });
  // Endpoints of the OLD tags must hear about it too — they just lost a policy.
  await notifyTagsChanged([existing.srcTagId, existing.dstTagId, row.srcTagId, row.dstTagId]);
  return row;
}

export async function deletePolicy(id: string, actor?: string) {
  const existing = await prisma.policy.findUnique({ where: { id } });
  if (!existing) throw new AppError(404, "Policy not found");
  await prisma.policy.delete({ where: { id } });
  await logEvent({ action: "policy.deleted", resourceType: "policy", resourceId: id, resourceName: existing.name, actor, message: `Deleted policy "${existing.name}"` });
  await notifyTagsChanged([existing.srcTagId, existing.dstTagId]);
}

type PolicyRow = Awaited<ReturnType<typeof listPolicies>>[number];

function summarize(p: Pick<PolicyRow, "srcTag" | "dstTag" | "services" | "action" | "targets" | "priority" | "enabled">): string {
  const svc = p.services.length ? p.services.map((s) => s.name).join(", ") : "any service";
  return `${p.action} ${p.srcTag?.name ?? "any"} → ${p.dstTag?.name ?? "any"} over ${svc} (targets ${p.targets}, priority ${p.priority}${p.enabled ? "" : ", disabled"})`;
}

/**
 * The role an endpoint holding `tagIds` plays in a policy, or null when the
 * policy does not involve it.
 *
 * Only a NAMED tag involves an endpoint. An "any" side means "whoever is on
 * the other end" — it is matched at the enforcement point of the named side,
 * so a policy `any → db` concerns the db hosts (as destination) and does not
 * fan out to every endpoint in the fleet as a source.
 */
export function policyRole(p: { srcTagId: string | null; dstTagId: string | null }, tagIds: ReadonlySet<string>): PolicyRole | null {
  const isSrc = p.srcTagId !== null && tagIds.has(p.srcTagId);
  const isDst = p.dstTagId !== null && tagIds.has(p.dstTagId);
  if (isSrc && isDst) return "both";
  if (isSrc) return "source";
  if (isDst) return "destination";
  return null;
}

/**
 * Every enabled policy that involves an endpoint holding `tagIds`, in
 * evaluation order (priority, then name). Two indexed queries regardless of
 * how many policies exist — this runs on each agent state fetch.
 */
export async function resolvePoliciesForTags(tagIds: readonly string[]): Promise<ResolvedPolicy[]> {
  if (!tagIds.length) return [];
  const held = new Set(tagIds);
  const rows = await prisma.policy.findMany({
    where: { enabled: true, OR: [{ srcTagId: { in: [...held] } }, { dstTagId: { in: [...held] } }] },
    orderBy: [{ priority: "asc" }, { name: "asc" }],
    include: POLICY_INCLUDE,
  });
  const out: ResolvedPolicy[] = [];
  for (const p of rows) {
    const role = policyRole(p, held);
    if (!role) continue;
    out.push({
      name: p.name,
      action: p.action,
      ...(p.srcTag ? { srcTag: p.srcTag.name } : {}),
      ...(p.dstTag ? { dstTag: p.dstTag.name } : {}),
      services: p.services.map((s) => ({ name: s.name, protocol: s.protocol, ...(s.ports ? { ports: s.ports } : {}) })),
      targets: p.targets,
      priority: p.priority,
      role,
    });
  }
  return out;
}

/** The policies that involve one endpoint, from the tags it currently holds. */
export async function resolveEndpointPolicies(endpointId: string): Promise<ResolvedPolicy[]> {
  const held = await prisma.endpointTag.findMany({ where: { endpointId }, select: { tagId: true } });
  return resolvePoliciesForTags(held.map((h) => h.tagId));
}
