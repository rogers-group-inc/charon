/**
 * src/services/agentStateService.ts — What an endpoint is told about itself.
 *
 * GET /agents/state hands an agent its own slice of Charon: the ZTNA tags it
 * holds (and why), the segmentation policies those tags pull in, its host
 * enforcement mode and the user bound to it. `charon-agent tags` / `policies`
 * / `status` print it; the host-enforcement phase will compile firewall rules
 * from the same payload.
 *
 * Invariants:
 *   - Server-authoritative and bearer-scoped: the state is computed for the
 *     endpoint the bearer belongs to, from rows the reconciler wrote. An agent
 *     cannot ask for another endpoint's state, and nothing an agent sends
 *     feeds back into it here.
 *   - `revision` is a hash of the content, not a counter. It doubles as the
 *     HTTP ETag, so an unchanged state costs a 304 and no body, and two
 *     processes always agree on it without sharing anything.
 *   - Tag and policy NAMES only — never the `charon-` Fortinet spelling, never
 *     ids.
 *   - Peer ADDRESSES are included only where this endpoint must enforce: for
 *     the source tags of host-targeted policies it is the destination of. A
 *     host that enforces nothing learns no other endpoint's address.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { sha256hex } from "../utils/crypto.js";
import { resolvePoliciesForTags, type ResolvedPolicy } from "./policyService.js";
import { getAlwaysAllow, peerTagsOf, resolvePeerAddresses } from "./hostEnforcementService.js";

export interface EndpointStateTag {
  name: string;
  reasons: string[];
}

export interface EndpointState {
  revision: string;
  tags: EndpointStateTag[];
  policies: ResolvedPolicy[];
  hostEnforcementMode: "monitor" | "enforce";
  /** Display name of the bound user; absent when nobody is bound. */
  boundUser?: string;
  /**
   * `{ tagName: [address…] }` for every source tag of a policy this endpoint
   * enforces as the destination. Every such tag is present; an empty list is
   * an empty set on the host.
   */
  peers: Record<string, string[]>;
  /** CIDRs an enforcing agent accepts ahead of any policy (management networks). */
  alwaysAllow: string[];
}

/** Hash of everything but the revision itself, over a key-stable encoding. */
export function computeRevision(state: Omit<EndpointState, "revision">): string {
  const canonical = JSON.stringify({
    tags: state.tags.map((t) => ({ name: t.name, reasons: t.reasons })),
    policies: state.policies.map((p) => ({
      name: p.name,
      action: p.action,
      srcTag: p.srcTag ?? null,
      dstTag: p.dstTag ?? null,
      services: p.services.map((s) => ({ name: s.name, protocol: s.protocol, ports: s.ports ?? null })),
      targets: p.targets,
      priority: p.priority,
      role: p.role,
    })),
    hostEnforcementMode: state.hostEnforcementMode,
    boundUser: state.boundUser ?? null,
    // Key order is fixed (sorted) so two processes hash the same bytes.
    peers: Object.keys(state.peers).sort().map((k) => [k, state.peers[k]]),
    alwaysAllow: state.alwaysAllow,
  });
  // 128 bits of SHA-256 is plenty for a change detector and keeps the header short.
  return sha256hex(canonical).slice(0, 32);
}

function reasonsOf(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((r): r is string => typeof r === "string") : [];
}

/**
 * Build one endpoint's state. Indexed queries only, whatever the fleet size:
 * the endpoint + its tags, the policies for those tags, and — only for a host
 * that is the destination of a host-targeted policy — one query for the peer
 * addresses.
 */
export async function getEndpointState(endpointId: string): Promise<EndpointState> {
  const endpoint = await prisma.endpoint.findUnique({
    where: { id: endpointId },
    select: {
      hostEnforcementMode: true,
      boundUserKey: true,
      boundUserName: true,
      tags: { select: { tagId: true, reasons: true, tag: { select: { name: true, enabled: true } } } },
    },
  });
  if (!endpoint) throw new AppError(404, "Endpoint not found");

  // A tag disabled since the last reconcile is not in force: it must neither
  // be shown nor pull its policies in.
  const live = endpoint.tags.filter((t) => t.tag.enabled);
  const tags = live
    .map((t) => ({ name: t.tag.name, reasons: reasonsOf(t.reasons) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const policies = await resolvePoliciesForTags(live.map((t) => t.tagId));
  const peerTags = peerTagsOf(policies);
  const [peers, alwaysAllow] = await Promise.all([
    peerTags.length ? resolvePeerAddresses(peerTags) : Promise.resolve({} as Record<string, string[]>),
    getAlwaysAllow(),
  ]);

  const body: Omit<EndpointState, "revision"> = {
    tags,
    policies,
    hostEnforcementMode: endpoint.hostEnforcementMode,
    ...(endpoint.boundUserKey ? { boundUser: endpoint.boundUserName || endpoint.boundUserKey } : {}),
    peers,
    alwaysAllow,
  };
  return { revision: computeRevision(body), ...body };
}

/**
 * Does an If-None-Match header name this revision? Accepts the quoted form
 * the agent sends, a weak validator, a list, and "*".
 */
export function revisionMatches(ifNoneMatch: string | undefined, revision: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.split(",").some((part) => {
    const tag = part.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
    return tag === "*" || tag === revision;
  });
}
