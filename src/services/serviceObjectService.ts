/**
 * src/services/serviceObjectService.ts — Named protocol/port sets.
 *
 * A ServiceObject ("https" = tcp/443) is what a segmentation Policy points at
 * instead of carrying raw port numbers. One definition feeds both enforcement
 * surfaces: the agent's host-firewall rules and (in the Fortinet phase) a
 * `charon-<name>` custom service object — the `charon-` prefix is applied only
 * at the Fortinet boundary, never stored here (business rule 1).
 *
 * Editing or deleting an object changes every policy that references it, so
 * both push a refresh-state to the endpoints those policies involve.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";
import { publishStateRefreshForTags as notifyTagsChanged } from "./agentChannelService.js";

export type ServiceProtocol = "tcp" | "udp" | "icmp" | "any";

export interface ServiceObjectInput {
  name: string;
  protocol: ServiceProtocol;
  ports?: string | null;
  description?: string | null;
}

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
/** A port list is small by nature; the cap stops a pathological rule body. */
const MAX_PORT_ENTRIES = 32;

/**
 * Validate and canonicalize a destination-port list: "443", "80,443",
 * "8000-8100" or a mix. Returns the canonical string (entries trimmed, in the
 * order given, duplicates dropped). Throws AppError(400) on anything else.
 *
 * Canonical form matters: the string is rendered into firewall rules on two
 * platforms, so nothing but digits, commas and hyphens may survive.
 */
export function normalizePorts(raw: string): string {
  const entries = raw.split(",").map((e) => e.trim()).filter(Boolean);
  if (!entries.length) throw new AppError(400, "At least one port is required");
  if (entries.length > MAX_PORT_ENTRIES) throw new AppError(400, `A service may list at most ${MAX_PORT_ENTRIES} ports or ranges`);
  const out: string[] = [];
  for (const entry of entries) {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(entry);
    if (!m) throw new AppError(400, `"${entry}" is not a port or a port range`);
    const lo = Number(m[1]);
    const hi = m[2] === undefined ? lo : Number(m[2]);
    if (lo < 1 || hi > 65535) throw new AppError(400, `Port ${entry} is outside 1-65535`);
    if (hi < lo) throw new AppError(400, `Port range ${entry} is backwards`);
    const canon = hi === lo ? String(lo) : `${lo}-${hi}`;
    if (!out.includes(canon)) out.push(canon);
  }
  return out.join(",");
}

/** Check a protocol/ports pair and return the ports value to store. */
export function resolvePorts(protocol: ServiceProtocol, ports: string | null | undefined): string | null {
  const given = typeof ports === "string" && ports.trim() !== "";
  if (protocol === "tcp" || protocol === "udp") {
    if (!given) throw new AppError(400, `A ${protocol.toUpperCase()} service needs at least one port`);
    return normalizePorts(ports as string);
  }
  if (given) throw new AppError(400, `A service with protocol "${protocol}" has no ports`);
  return null;
}

function assertName(name: string): string {
  const n = name.trim();
  if (!NAME_RE.test(n)) throw new AppError(400, "Service name may contain only letters, digits, hyphen and underscore, and must start with a letter or digit");
  return n;
}

export async function listServiceObjects() {
  return prisma.serviceObject.findMany({ orderBy: { name: "asc" }, include: { _count: { select: { policies: true } } } });
}

export async function createServiceObject(input: ServiceObjectInput, actor?: string) {
  const name = assertName(input.name);
  const ports = resolvePorts(input.protocol, input.ports);
  if (await prisma.serviceObject.findUnique({ where: { name } })) throw new AppError(409, `A service named "${name}" already exists`);
  const row = await prisma.serviceObject.create({
    data: { name, protocol: input.protocol, ports, description: input.description?.trim() || null },
  });
  await logEvent({
    action: "service_object.created",
    resourceType: "service_object",
    resourceId: row.id,
    resourceName: name,
    actor,
    message: `Created service "${name}" (${describe(row.protocol, row.ports)})`,
  });
  return row;
}

export async function updateServiceObject(
  id: string,
  input: { protocol?: ServiceProtocol; ports?: string | null; description?: string | null },
  actor?: string,
) {
  const existing = await prisma.serviceObject.findUnique({ where: { id } });
  if (!existing) throw new AppError(404, "Service not found");
  const protocol = (input.protocol ?? existing.protocol) as ServiceProtocol;
  // A protocol change to icmp/any drops the ports unless the caller sent some
  // (which resolvePorts then refuses) — never carry stale ports across.
  const portsInput = input.ports !== undefined ? input.ports : (protocol === "tcp" || protocol === "udp") ? existing.ports : null;
  const ports = resolvePorts(protocol, portsInput);
  const row = await prisma.serviceObject.update({
    where: { id },
    data: {
      protocol,
      ports,
      description: input.description === undefined ? existing.description : input.description?.trim() || null,
    },
  });
  await logEvent({
    action: "service_object.updated",
    resourceType: "service_object",
    resourceId: id,
    resourceName: row.name,
    actor,
    message: `Updated service "${row.name}" (${describe(row.protocol, row.ports)})`,
    details: { before: { protocol: existing.protocol, ports: existing.ports }, after: { protocol: row.protocol, ports: row.ports } },
  });
  if (existing.protocol !== row.protocol || existing.ports !== row.ports) await notifyPoliciesOf(id);
  return row;
}

export async function deleteServiceObject(id: string, actor?: string) {
  const existing = await prisma.serviceObject.findUnique({ where: { id }, include: { policies: { select: { name: true } } } });
  if (!existing) throw new AppError(404, "Service not found");
  // Removing the last service from a policy would silently turn it into
  // "any service" — a widening nobody asked for. Refuse and name the policies.
  if (existing.policies.length) {
    const names = existing.policies.map((p) => p.name).sort();
    throw new AppError(409, `Service "${existing.name}" is used by ${names.length} polic${names.length === 1 ? "y" : "ies"} (${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}). Remove it from them first.`);
  }
  await prisma.serviceObject.delete({ where: { id } });
  await logEvent({
    action: "service_object.deleted",
    resourceType: "service_object",
    resourceId: id,
    resourceName: existing.name,
    actor,
    message: `Deleted service "${existing.name}"`,
  });
}

/** Push refresh-state to the endpoints of every policy using this service. */
async function notifyPoliciesOf(serviceObjectId: string): Promise<void> {
  const policies = await prisma.policy.findMany({
    where: { services: { some: { id: serviceObjectId } } },
    select: { srcTagId: true, dstTagId: true },
  });
  await notifyTagsChanged(policies.flatMap((p) => [p.srcTagId, p.dstTagId]));
}

function describe(protocol: string, ports: string | null): string {
  return ports ? `${protocol}/${ports}` : protocol;
}
