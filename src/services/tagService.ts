/**
 * src/services/tagService.ts — ZTNA tag model + effective-tag computation.
 *
 * A Tag's membership is the union of its TagSources combined with device
 * posture. computeEffectiveTags() resolves, for one endpoint, which tags it
 * currently holds and WHY (audit breadcrumb) — the heart of the reconciler.
 *
 * Matching by source kind:
 *   directory_group → the bound user is a member of the group: the source's
 *                     ref equals an entry of the user's attributes.memberOf —
 *                     a group DN for AD, a (transitive) group object id for
 *                     Entra (discovery/directoryDiscovery).
 *   directory_ou    → the bound user's DN sits under the OU's DN.
 *   custom_group    → the bound user is in the resolved custom-group member set.
 *   posture         → the endpoint's PostureState equals the source ref.
 *
 * The `charon-` Fortinet prefix is applied at the enforcement boundary, never
 * stored on the Tag name.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";
import { resolveGroupMembers } from "./customGroupService.js";
import { compileGlob } from "../utils/wildcard.js";

export interface EffectiveTag {
  tagId: string;
  tagName: string;
  reasons: string[];
}

/** What kind of machine the agent says it is. */
export type DeviceKind = "server" | "workstation";
/** Management systems an agent can report. `none` is a source ref only. */
export const MANAGED_BY_VALUES = ["intune", "ad", "satellite", "arc"] as const;
export type ManagedBy = (typeof MANAGED_BY_VALUES)[number];

/** `Endpoint.deviceFacts`, as the agent reports it on a heartbeat. */
export interface DeviceFacts {
  kind?: DeviceKind;
  /** The directory domain the device is joined to, if any. */
  domain?: string;
  managedBy?: ManagedBy[];
}

/** Everything about the DEVICE a device_* source can match on. */
export interface DeviceContext {
  endpointId: string;
  hostname: string | null;
  osPlatform: string | null;
  osVersion: string | null;
  facts: DeviceFacts;
  /** The device's computer object in the directory mirror, when one matches. */
  directory: { dn: string | null; memberOf: string[] } | null;
}

export const DEVICE_SOURCE_KINDS = [
  "device_hostname", "device_os", "device_kind", "device_managed_by",
  "device_directory_group", "device_directory_ou", "device_manual",
] as const;
export type DeviceSourceKind = (typeof DEVICE_SOURCE_KINDS)[number];
export const USER_SOURCE_KINDS = ["directory_group", "directory_ou", "custom_group", "posture"] as const;
export const TAG_SOURCE_KINDS = [...USER_SOURCE_KINDS, ...DEVICE_SOURCE_KINDS] as const;
export type TagSourceKindName = (typeof TAG_SOURCE_KINDS)[number];

const OS_PLATFORMS = ["linux", "windows", "darwin"];

export function isDeviceSourceKind(kind: string): kind is DeviceSourceKind {
  return (DEVICE_SOURCE_KINDS as readonly string[]).includes(kind);
}

/** Tolerant read of the stored JSON: anything unexpected is simply absent. */
export function parseDeviceFacts(raw: unknown): DeviceFacts {
  const v = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: DeviceFacts = {};
  if (v.kind === "server" || v.kind === "workstation") out.kind = v.kind;
  if (typeof v.domain === "string" && v.domain.trim()) out.domain = v.domain.trim().toLowerCase().slice(0, 255);
  if (Array.isArray(v.managedBy)) {
    const seen = v.managedBy.filter((m): m is ManagedBy => (MANAGED_BY_VALUES as readonly string[]).includes(m as string));
    if (seen.length) out.managedBy = [...new Set(seen)].sort();
  }
  return out;
}

/** "WEB01.corp.example" and "web01" are the same machine to a directory lookup. */
export function shortHostname(hostname: string | null | undefined): string {
  return (hostname ?? "").trim().toLowerCase().split(".")[0];
}

/**
 * Does one device_* source match this device? Returns the reason to record
 * (the audit breadcrumb on EndpointTag) or null. Pure.
 *
 * Every fact here except `device_manual` is ASSERTED by the agent — the
 * hostname, the OS, the kind, who manages it. Business rule 16.
 */
export function matchDeviceSource(kind: DeviceSourceKind, ref: string, d: DeviceContext): string | null {
  switch (kind) {
    case "device_hostname": {
      if (!d.hostname) return null;
      const host = d.hostname.toLowerCase();
      // Match the name as reported AND its first label, so "web*" works
      // whether the host reports "web01" or "web01.corp.example".
      const m = compileGlob(ref, { ignoreCase: true });
      return m.test(host) || m.test(shortHostname(host)) ? `hostname ${ref}` : null;
    }
    case "device_os": {
      const want = ref.trim().toLowerCase();
      if (OS_PLATFORMS.includes(want)) return (d.osPlatform ?? "").toLowerCase() === want ? `os ${want}` : null;
      return d.osVersion && compileGlob(ref.trim(), { ignoreCase: true }).test(d.osVersion.toLowerCase()) ? `os ${ref.trim()}` : null;
    }
    case "device_kind":
      return d.facts.kind && d.facts.kind === ref ? `kind=${ref}` : null;
    case "device_managed_by": {
      const by = d.facts.managedBy ?? [];
      if (ref === "none") return by.length === 0 ? "managed by nothing" : null;
      return by.includes(ref as ManagedBy) ? `managed by ${ref}` : null;
    }
    case "device_directory_group":
      return d.directory?.memberOf.some((dn) => dn.toLowerCase() === ref.toLowerCase()) ? `device group ${ref}` : null;
    case "device_directory_ou":
      return d.directory?.dn && d.directory.dn.toLowerCase().endsWith(ref.toLowerCase()) ? `device OU ${ref}` : null;
    case "device_manual":
      return d.endpointId === ref ? "assigned manually" : null;
  }
}

/**
 * Check a source's ref when it is added and return the form to store. Throws
 * AppError(400). A glob is length-capped and matched without a regex
 * (utils/wildcard), so a pattern can be neither a ReDoS nor an injection.
 */
export function normalizeSourceRef(kind: string, ref: string): string {
  const r = ref.trim();
  if (!r) throw new AppError(400, "ref is required for this source kind");
  switch (kind) {
    case "device_hostname":
      if (r.length > 253 || !/^[A-Za-z0-9*?._-]+$/.test(r)) throw new AppError(400, "A hostname pattern may contain letters, digits, dot, hyphen, underscore, * and ?");
      if (/^[*?.]+$/.test(r)) throw new AppError(400, "A hostname pattern that matches every host is not a tag source — use an OS or kind source instead");
      return r.toLowerCase();
    case "device_os":
      if (r.length > 128 || /[\u0000-\u001f]/.test(r)) throw new AppError(400, "An OS pattern is at most 128 printable characters");
      return OS_PLATFORMS.includes(r.toLowerCase()) ? r.toLowerCase() : r;
    case "device_kind":
      if (r !== "server" && r !== "workstation") throw new AppError(400, "Device kind is server or workstation");
      return r;
    case "device_managed_by":
      if (r !== "none" && !(MANAGED_BY_VALUES as readonly string[]).includes(r)) throw new AppError(400, `Managed-by is one of ${[...MANAGED_BY_VALUES, "none"].join(", ")}`);
      return r;
    case "posture":
      if (!["compliant", "noncompliant", "unknown"].includes(r)) throw new AppError(400, "Posture state is compliant, noncompliant or unknown");
      return r;
    default:
      if (r.length > 1024) throw new AppError(400, "ref is too long");
      return r;
  }
}

interface EndpointFacts {
  userKey: string | null; // bound user identifier (UPN/sam)
  userDn: string | null; // user's distinguishedName (for OU matching)
  memberOf: string[]; // group DNs the user belongs to (AD)
  postureState: string;
}

async function gatherFacts(endpoint: { boundUserKey: string | null; postureState: string }): Promise<EndpointFacts> {
  const facts: EndpointFacts = { userKey: endpoint.boundUserKey, userDn: null, memberOf: [], postureState: endpoint.postureState };
  if (endpoint.boundUserKey) {
    const user = await prisma.directoryObject.findFirst({ where: { kind: "user", identifier: endpoint.boundUserKey } });
    if (user) {
      facts.userDn = (user.identifier && user.identifier.includes("=")) ? user.identifier : null;
      const attrs = (user.attributes ?? {}) as Record<string, unknown>;
      const mo = attrs.memberOf;
      if (Array.isArray(mo)) facts.memberOf = mo.map(String);
      // The user's DN may live in identifier or be reconstructible; parentOu
      // holds the containing OU DN for OU matching.
      if (user.parentOu) facts.userDn = facts.userDn ?? `cn=${user.name},${user.parentOu}`;
    }
  }
  return facts;
}

/**
 * The device's computer object in the directory mirror, matched by short
 * hostname (AD computer name / Entra device display name). Two integrations
 * mirroring the same machine both count: their group memberships are merged.
 */
async function gatherDeviceDirectory(hostname: string | null): Promise<DeviceContext["directory"]> {
  const short = shortHostname(hostname);
  if (!short) return null;
  const rows = await prisma.directoryObject.findMany({
    where: { kind: "device", name: { equals: short, mode: "insensitive" } },
    select: { name: true, identifier: true, attributes: true, parentOu: true },
    take: 5,
  });
  if (!rows.length) return null;
  const memberOf = new Set<string>();
  let dn: string | null = null;
  for (const r of rows) {
    const mo = ((r.attributes ?? {}) as Record<string, unknown>).memberOf;
    if (Array.isArray(mo)) for (const g of mo) memberOf.add(String(g));
    dn = dn ?? (r.identifier && r.identifier.includes("=") ? r.identifier : r.parentOu ? `cn=${r.name},${r.parentOu}` : null);
  }
  return { dn, memberOf: [...memberOf] };
}

/** Compute the set of tags an endpoint currently holds, with reasons. */
export async function computeEffectiveTags(endpointId: string): Promise<EffectiveTag[]> {
  const endpoint = await prisma.endpoint.findUnique({ where: { id: endpointId } });
  if (!endpoint) throw new AppError(404, "Endpoint not found");
  const facts = await gatherFacts(endpoint);

  const tags = await prisma.tag.findMany({ where: { enabled: true }, include: { sources: true } });

  // Pre-resolve custom-group membership only for the groups actually referenced.
  const customGroupIds = new Set<string>();
  let needsDeviceDirectory = false;
  for (const t of tags) {
    for (const s of t.sources) {
      if (s.kind === "custom_group" && s.customGroupId) customGroupIds.add(s.customGroupId);
      if (s.kind === "device_directory_group" || s.kind === "device_directory_ou") needsDeviceDirectory = true;
    }
  }
  const customGroupMembers = new Map<string, Set<string>>();
  for (const gid of customGroupIds) customGroupMembers.set(gid, await resolveGroupMembers(gid));

  const device: DeviceContext = {
    endpointId,
    hostname: endpoint.hostname,
    osPlatform: endpoint.osPlatform,
    osVersion: endpoint.osVersion,
    facts: parseDeviceFacts(endpoint.deviceFacts),
    // The lookup only runs when some tag actually has a directory device source.
    directory: needsDeviceDirectory ? await gatherDeviceDirectory(endpoint.hostname) : null,
  };

  const result: EffectiveTag[] = [];
  for (const tag of tags) {
    const reasons: string[] = [];
    for (const s of tag.sources) {
      if (isDeviceSourceKind(s.kind)) {
        const reason = matchDeviceSource(s.kind, s.ref, device);
        if (reason) reasons.push(reason);
      } else if (s.kind === "directory_group") {
        // ref is the group's externalId; match if the user's memberOf DNs
        // include the group's DN. Look up the group's identifier (DN).
        const matched = facts.memberOf.some((dn) => dn === s.ref) ||
          facts.memberOf.some((dn) => dn.toLowerCase() === s.ref.toLowerCase());
        if (matched) reasons.push(`group ${s.ref}`);
      } else if (s.kind === "directory_ou") {
        if (facts.userDn && facts.userDn.toLowerCase().endsWith(s.ref.toLowerCase())) reasons.push(`OU ${s.ref}`);
      } else if (s.kind === "custom_group") {
        const members = s.customGroupId ? customGroupMembers.get(s.customGroupId) : undefined;
        if (facts.userKey && members?.has(facts.userKey)) reasons.push(`custom group`);
      } else if (s.kind === "posture") {
        if (facts.postureState === s.ref) reasons.push(`posture=${s.ref}`);
      }
    }
    if (reasons.length) result.push({ tagId: tag.id, tagName: tag.name, reasons });
  }
  return result;
}

// ─── Tag CRUD ────────────────────────────────────────────────────────────────
export async function listTags() {
  const rows = await prisma.tag.findMany({
    orderBy: { name: "asc" },
    include: { sources: true, _count: { select: { endpointTags: true, policiesAsSrc: true, policiesAsDst: true } }, policiesAsSrc: { select: { id: true, dstTagId: true } } },
  });
  // `_count.policies` is what the Tags page reads: the number of DISTINCT
  // policies naming this tag on either side. A policy from a tag to itself
  // sits in both relations and must count once.
  return rows.map(({ policiesAsSrc, ...tag }) => {
    const selfReferencing = policiesAsSrc.filter((p) => p.dstTagId === tag.id).length;
    return { ...tag, _count: { endpointTags: tag._count.endpointTags, policies: tag._count.policiesAsSrc + tag._count.policiesAsDst - selfReferencing } };
  });
}

export async function createTag(input: { name: string; description?: string; color?: string }, actor?: string) {
  const name = input.name.trim();
  if (!name) throw new AppError(400, "Tag name is required");
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new AppError(400, "Tag name may contain only letters, digits, hyphen, underscore");
  if (await prisma.tag.findUnique({ where: { name } })) throw new AppError(409, `A tag named "${name}" already exists`);
  const row = await prisma.tag.create({ data: { name, description: input.description ?? null, color: input.color ?? null } });
  await logEvent({ action: "tag.created", resourceType: "tag", resourceId: row.id, resourceName: name, actor, message: `Created tag "${name}"` });
  return row;
}

export async function updateTag(id: string, input: { name?: string; description?: string; color?: string; enabled?: boolean }, actor?: string) {
  const existing = await prisma.tag.findUnique({ where: { id } });
  if (!existing) throw new AppError(404, "Tag not found");
  const row = await prisma.tag.update({ where: { id }, data: { ...input, name: input.name?.trim() ?? existing.name } });
  await logEvent({ action: "tag.updated", resourceType: "tag", resourceId: id, resourceName: row.name, actor, message: `Updated tag "${row.name}"` });
  return row;
}

export async function deleteTag(id: string, actor?: string) {
  const existing = await prisma.tag.findUnique({ where: { id } });
  if (!existing) throw new AppError(404, "Tag not found");
  await prisma.tag.delete({ where: { id } });
  await logEvent({ action: "tag.deleted", resourceType: "tag", resourceId: id, resourceName: existing.name, actor, message: `Deleted tag "${existing.name}"` });
}

// ─── TagSource CRUD ──────────────────────────────────────────────────────────
export async function addSource(tagId: string, input: { kind: string; ref?: string; customGroupId?: string }, actor?: string) {
  const tag = await prisma.tag.findUnique({ where: { id: tagId } });
  if (!tag) throw new AppError(404, "Tag not found");
  const kind = input.kind;
  if (!(TAG_SOURCE_KINDS as readonly string[]).includes(kind)) throw new AppError(400, "Unknown source kind");
  let ref = input.ref ?? "";
  if (kind === "custom_group") {
    if (!input.customGroupId) throw new AppError(400, "customGroupId is required for a custom_group source");
    ref = input.customGroupId;
  } else {
    ref = normalizeSourceRef(kind, ref);
  }
  if (kind === "device_manual") {
    const ep = await prisma.endpoint.findUnique({ where: { id: ref }, select: { id: true } });
    if (!ep) throw new AppError(400, "Endpoint not found");
  }
  if (await prisma.tagSource.findFirst({ where: { tagId, kind: kind as any, ref }, select: { id: true } })) {
    throw new AppError(409, "This tag already has that source");
  }
  const row = await prisma.tagSource.create({
    data: { tagId, kind: kind as any, ref, customGroupId: kind === "custom_group" ? input.customGroupId : null },
  });
  await logEvent({ action: "tag.source.added", resourceType: "tag", resourceId: tagId, resourceName: tag.name, actor, message: `Added ${kind} source to tag "${tag.name}"` });
  return row;
}

export async function removeSource(sourceId: string, actor?: string) {
  const existing = await prisma.tagSource.findUnique({ where: { id: sourceId }, include: { tag: true } });
  if (!existing) throw new AppError(404, "Tag source not found");
  await prisma.tagSource.delete({ where: { id: sourceId } });
  await logEvent({ action: "tag.source.removed", resourceType: "tag", resourceId: existing.tagId, resourceName: existing.tag.name, actor, message: `Removed ${existing.kind} source from tag "${existing.tag.name}"` });
}
