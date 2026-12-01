/**
 * src/services/hostEnforcementService.ts — Host-firewall enforcement, server side.
 *
 * The agent enforces segmentation policies on its own host's firewall. This
 * service owns the three things the server contributes:
 *
 *   1. The per-endpoint switch, `Endpoint.hostEnforcementMode`: `monitor`
 *      (default — the agent computes what it WOULD do and writes nothing) or
 *      `enforce`. Flipping it needs the `enforcement` fullwrite permission,
 *      the same bar as putting a Fortinet integration into enforce.
 *   2. The peer addresses a destination host needs to build its rules: for
 *      each source tag of a host-targeted policy, the current addresses of
 *      that tag's members.
 *   3. Setting `hostEnforcement.alwaysAllow` — CIDRs every enforcing agent
 *      accepts ahead of any policy (management networks), and the record of
 *      what each agent reported doing.
 *
 * Invariants (business rule 17):
 *   - Monitor is the default and writes nothing. Nothing here turns enforce
 *     on by itself — not a policy edit, not a tag change, not a deploy.
 *   - The agent only ever RESTRICTS, in its own `inet charon` table; this
 *     service never tells it to touch anything else.
 *   - A peer address is the address an endpoint reports (rule 16): the peer
 *     sets are exactly as trustworthy as the tags they come from.
 *   - A report is the agent's own account. It is stored and audited on a
 *     status change; it never feeds back into policy.
 */

import { isIP } from "node:net";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";
import { createSettingStore } from "./settingsStore.js";
import { publishStateRefresh } from "./agentChannelService.js";

export type HostEnforcementMode = "monitor" | "enforce";
export const ENFORCEMENT_STATUSES = ["monitoring", "applied", "rolled_back", "error", "unsupported", "held"] as const;
export type EnforcementStatus = (typeof ENFORCEMENT_STATUSES)[number];

export interface EnforcementReport {
  revision: string;
  mode: HostEnforcementMode;
  status: EnforcementStatus;
  backend?: string;
  rules?: number;
  sets?: number;
  elements?: number;
  detail?: string;
}

// ─── Always-allow networks ───────────────────────────────────────────────────

export const ALWAYS_ALLOW_SETTING_KEY = "hostEnforcement.alwaysAllow";
/** A handful of management networks, not an allow-list of the estate. */
export const MAX_ALWAYS_ALLOW = 64;

/**
 * Validate and canonicalize one CIDR ("10.0.0.0/24", "fd00::/64") or bare
 * address. Throws AppError(400). `0.0.0.0/0` and `::/0` are refused: an
 * always-allow of everything would silently switch enforcement off fleet-wide.
 */
export function normalizeCidr(raw: string): string {
  const s = raw.trim();
  const [addr, prefix, extra] = s.split("/");
  const family = isIP(addr ?? "");
  if (!family || extra !== undefined) throw new AppError(400, `"${raw}" is not an IP address or CIDR`);
  const max = family === 4 ? 32 : 128;
  let bits = max;
  if (prefix !== undefined) {
    if (!/^\d{1,3}$/.test(prefix)) throw new AppError(400, `"${raw}" has an invalid prefix length`);
    bits = Number(prefix);
    if (bits > max) throw new AppError(400, `"${raw}" has an invalid prefix length`);
  }
  if (bits === 0) throw new AppError(400, `"${raw}" would allow every address — that turns enforcement off; put the endpoints back to monitor instead`);
  return `${addr.toLowerCase()}/${bits}`;
}

export function parseAlwaysAllow(raw: unknown): string[] {
  const list = (raw as { cidrs?: unknown } | null | undefined)?.cidrs;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    try {
      const c = normalizeCidr(item);
      if (!out.includes(c)) out.push(c);
    } catch { /* a bad stored entry is dropped, never sent to an agent */ }
  }
  return out.slice(0, MAX_ALWAYS_ALLOW).sort();
}

const alwaysAllowStore = createSettingStore<string[]>({ key: ALWAYS_ALLOW_SETTING_KEY, ttlMs: 30_000, parse: parseAlwaysAllow });

/** A read failure answers "none" — an outage must not invent an exemption. */
export async function getAlwaysAllow(): Promise<string[]> {
  try {
    return await alwaysAllowStore.get();
  } catch {
    return [];
  }
}

export function invalidateAlwaysAllow(): void {
  alwaysAllowStore.invalidate();
}

export async function setAlwaysAllow(cidrs: string[], actor?: string): Promise<string[]> {
  if (cidrs.length > MAX_ALWAYS_ALLOW) throw new AppError(400, `At most ${MAX_ALWAYS_ALLOW} always-allow networks`);
  const next = [...new Set(cidrs.map(normalizeCidr))].sort();
  const prev = await getAlwaysAllow();
  await prisma.setting.upsert({
    where: { key: ALWAYS_ALLOW_SETTING_KEY },
    create: { key: ALWAYS_ALLOW_SETTING_KEY, value: { cidrs: next } },
    update: { value: { cidrs: next } },
  });
  alwaysAllowStore.invalidate();
  await logEvent({
    action: "host_enforcement.always_allow.changed",
    level: "warning",
    resourceType: "setting",
    resourceName: ALWAYS_ALLOW_SETTING_KEY,
    actor,
    message: `Host enforcement always-allow networks changed (${next.length})`,
    details: { before: prev, after: next },
  });
  // Every ENFORCING agent's ruleset just changed.
  const enforcing = await prisma.endpoint.findMany({ where: { hostEnforcementMode: "enforce", status: { not: "revoked" } }, select: { id: true } });
  await publishStateRefresh(enforcing.map((e) => e.id));
  return next;
}

// ─── The per-endpoint switch ─────────────────────────────────────────────────

export async function setHostEnforcementMode(endpointId: string, mode: HostEnforcementMode, actor?: string) {
  const ep = await prisma.endpoint.findUnique({ where: { id: endpointId }, select: { id: true, hostname: true, status: true, hostEnforcementMode: true } });
  if (!ep) throw new AppError(404, "Endpoint not found");
  if (ep.status === "revoked") throw new AppError(409, "This endpoint is revoked");
  if (ep.hostEnforcementMode === mode) return { id: ep.id, hostEnforcementMode: mode, changed: false };
  await prisma.endpoint.update({ where: { id: endpointId }, data: { hostEnforcementMode: mode } });
  await logEvent({
    action: "host_enforcement.mode.changed",
    level: mode === "enforce" ? "warning" : "info",
    resourceType: "endpoint",
    resourceId: endpointId,
    resourceName: ep.hostname ?? endpointId,
    actor,
    message: mode === "enforce"
      ? `Host firewall enforcement turned ON for "${ep.hostname ?? endpointId}" — its agent will apply the policies that target it`
      : `Host firewall enforcement turned off for "${ep.hostname ?? endpointId}" — its agent removes its rules and returns to monitoring`,
  });
  await publishStateRefresh([endpointId]);
  return { id: ep.id, hostEnforcementMode: mode, changed: true };
}

// ─── Peer addresses ──────────────────────────────────────────────────────────

/** A tag held by more endpoints than this is not sent as a peer set; the agent fails closed on a missing set. */
export const MAX_PEERS_PER_TAG = 20_000;

/**
 * The current addresses of the members of each named tag: `{ tag: [ip…] }`,
 * sorted and de-duplicated. Every requested tag is present in the answer (an
 * empty list means "nobody holds it" — on the host that is an empty set, and
 * an allow from an empty set allows nobody).
 *
 * One query however many tags or members: this runs on each state fetch of a
 * destination host. Revoked endpoints and endpoints with no address are left
 * out; a disabled tag has no members.
 */
export async function resolvePeerAddresses(tagNames: readonly string[]): Promise<Record<string, string[]>> {
  const names = [...new Set(tagNames)].sort();
  const out: Record<string, string[]> = {};
  for (const n of names) out[n] = [];
  if (!names.length) return out;
  const rows = await prisma.endpointTag.findMany({
    where: { tag: { name: { in: names }, enabled: true }, endpoint: { status: { not: "revoked" }, currentIp: { not: null } } },
    select: { tag: { select: { name: true } }, endpoint: { select: { currentIp: true } } },
  });
  const sets = new Map<string, Set<string>>();
  for (const r of rows) {
    const ip = r.endpoint.currentIp;
    if (!ip || !isIP(ip)) continue; // only a literal address ever becomes a firewall element
    let set = sets.get(r.tag.name);
    if (!set) sets.set(r.tag.name, (set = new Set()));
    set.add(ip.toLowerCase());
  }
  for (const [name, set] of sets) out[name] = [...set].sort().slice(0, MAX_PEERS_PER_TAG);
  return out;
}

/**
 * The source tags whose members a DESTINATION host needs as peer sets: the
 * `srcTag` of every policy this endpoint enforces on its own firewall.
 */
export function peerTagsOf(policies: ReadonlyArray<{ srcTag?: string; targets: string; role: string }>): string[] {
  const out = new Set<string>();
  for (const p of policies) {
    if (!p.srcTag) continue;
    if (p.targets !== "host" && p.targets !== "both") continue;
    if (p.role !== "destination" && p.role !== "both") continue;
    out.add(p.srcTag);
  }
  return [...out].sort();
}

/**
 * The endpoints whose peer sets depend on the membership of `tagIds`: the
 * holders of the DESTINATION tag of every enabled host-targeted policy whose
 * source is one of them. Two queries with tight selects.
 */
export async function endpointsDependingOnTags(tagIds: readonly string[]): Promise<string[]> {
  const ids = [...new Set(tagIds.filter(Boolean))];
  if (!ids.length) return [];
  const policies = await prisma.policy.findMany({
    where: { enabled: true, srcTagId: { in: ids }, dstTagId: { not: null }, targets: { in: ["host", "both"] } },
    select: { dstTagId: true },
  });
  const dst = [...new Set(policies.map((p) => p.dstTagId).filter((x): x is string => Boolean(x)))];
  if (!dst.length) return [];
  const rows = await prisma.endpointTag.findMany({ where: { tagId: { in: dst } }, select: { endpointId: true }, distinct: ["endpointId"] });
  return rows.map((r) => r.endpointId);
}

// Membership and address changes arrive in bursts (a directory sync
// reconciles the whole fleet; a subnet renumbering moves hundreds of
// addresses). Each would otherwise fan a refresh-state out to every
// destination host. Changed tag ids are collected and flushed once.
const PEER_REFRESH_DEBOUNCE_MS = 2_000;
let pendingPeerTags = new Set<string>();
let peerTimer: NodeJS.Timeout | null = null;

/** Note that the members (or their addresses) of these tags changed. Debounced; never throws. */
export function schedulePeerRefresh(tagIds: ReadonlyArray<string | null | undefined>): void {
  for (const id of tagIds) if (id) pendingPeerTags.add(id);
  if (!pendingPeerTags.size || peerTimer) return;
  peerTimer = setTimeout(() => { void flushPeerRefresh(); }, PEER_REFRESH_DEBOUNCE_MS);
  if (typeof peerTimer.unref === "function") peerTimer.unref();
}

/** Flush now (the timer calls this; tests call it directly). */
export async function flushPeerRefresh(): Promise<number> {
  if (peerTimer) { clearTimeout(peerTimer); peerTimer = null; }
  const tags = [...pendingPeerTags];
  pendingPeerTags = new Set();
  if (!tags.length) return 0;
  try {
    const endpoints = await endpointsDependingOnTags(tags);
    await publishStateRefresh(endpoints);
    return endpoints.length;
  } catch {
    return 0; // best-effort: every agent also polls its state
  }
}

/** An endpoint's address changed: every tag it holds now has a different member address. */
export async function schedulePeerRefreshForEndpoint(endpointId: string): Promise<void> {
  try {
    const held = await prisma.endpointTag.findMany({ where: { endpointId }, select: { tagId: true } });
    schedulePeerRefresh(held.map((h) => h.tagId));
  } catch { /* best-effort */ }
}

// ─── Agent reports ───────────────────────────────────────────────────────────

const AUDITED: Record<EnforcementStatus, { level: "info" | "warning" | "error"; what: string } | null> = {
  monitoring: null,
  unsupported: null,
  applied: { level: "info", what: "applied its host firewall policy" },
  held: { level: "warning", what: "has host enforcement held off locally (charon-agent firewall disable)" },
  rolled_back: { level: "error", what: "rolled its host firewall policy back" },
  error: { level: "error", what: "could not apply its host firewall policy" },
};

/**
 * Store what an agent says it did. Audited when the STATUS changes (or the
 * revision, for an apply) — not on every report — so a steady fleet writes no
 * Events. The detail is the agent's own text: stored, length-capped, shown as
 * text and never interpreted.
 */
export async function recordEnforcementReport(endpointId: string, report: EnforcementReport): Promise<void> {
  const ep = await prisma.endpoint.findUnique({ where: { id: endpointId }, select: { hostname: true, hostEnforcementReport: true } });
  if (!ep) throw new AppError(404, "Endpoint not found");
  const prev = (ep.hostEnforcementReport ?? {}) as Partial<EnforcementReport>;
  const clean: EnforcementReport = {
    revision: report.revision.slice(0, 64),
    mode: report.mode,
    status: report.status,
    ...(report.backend ? { backend: report.backend.slice(0, 32) } : {}),
    ...(Number.isFinite(report.rules) ? { rules: report.rules } : {}),
    ...(Number.isFinite(report.sets) ? { sets: report.sets } : {}),
    ...(Number.isFinite(report.elements) ? { elements: report.elements } : {}),
    ...(report.detail ? { detail: report.detail.slice(0, 500) } : {}),
  };
  await prisma.endpoint.update({ where: { id: endpointId }, data: { hostEnforcementReport: clean as object, hostEnforcementReportAt: new Date() } });

  const audit = AUDITED[clean.status];
  const changed = prev.status !== clean.status || (clean.status === "applied" && prev.revision !== clean.revision);
  if (audit && changed) {
    await logEvent({
      action: `host_enforcement.${clean.status}`,
      level: audit.level,
      resourceType: "endpoint",
      resourceId: endpointId,
      resourceName: ep.hostname ?? endpointId,
      message: `Endpoint "${ep.hostname ?? endpointId}" ${audit.what}${clean.detail ? `: ${clean.detail}` : ""}`,
      details: { revision: clean.revision, backend: clean.backend, rules: clean.rules, sets: clean.sets, elements: clean.elements },
    });
  }
}
