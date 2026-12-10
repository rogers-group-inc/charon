/**
 * src/utils/addressMatcher.ts — Auto-Registration's address matching (business
 * rule 20(d)). Pure. Ported from the matcher half of polaris
 * utils/networkFilter.ts; the "Which networks?" filter half is not ported —
 * Charon has no IP-management network registry, so its Auto-Registration
 * scopes are Private ranges and Custom only.
 *
 * `buildAddressMatcher` answers the sign-in test: is this browser's address
 * inside any of a list of CIDRs, single addresses or IPv4 ranges? Built once
 * per list (the caller caches it), then a binary search per address.
 */

import { isValidIpAddress, isValidIpv4 } from "./cidr.js";
import { ipMatchesAllowlist, unwrapMappedIpv4 } from "./ipAllowlist.js";
import { parseIpv4Range } from "./deviceFilterCondition.js";

export interface Span {
  lo: number;
  hi: number;
}

function ipv4ToInt(ip: string): number | null {
  if (!isValidIpv4(ip)) return null;
  const o = ip.split(".").map(Number);
  return ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
}

/** An IPv4 CIDR (or a bare IPv4 address, read as /32) as an inclusive span. */
function ipv4CidrSpan(raw: string): Span | null {
  const [addr, lenStr] = raw.trim().split("/");
  const base = ipv4ToInt(addr ?? "");
  if (base === null) return null;
  const len = lenStr === undefined ? 32 : Number(lenStr);
  if (!Number.isInteger(len) || len < 0 || len > 32) return null;
  const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
  const lo = (base & mask) >>> 0;
  return { lo, hi: (lo | (~mask >>> 0)) >>> 0 };
}

/** An IPv4 range "a-b" (or "a-50", last octet) as an inclusive span. */
function ipv4RangeSpan(raw: string): Span | null {
  const r = parseIpv4Range(raw);
  if (!r) return null;
  const lo = ipv4ToInt(r.first);
  const hi = ipv4ToInt(r.last);
  return lo === null || hi === null ? null : { lo, hi };
}

/** A typed entry — CIDR, single address or range — as a span (IPv4 only). */
export function entrySpan(raw: string): Span | null {
  const e = raw.trim();
  if (e.includes("-")) return ipv4RangeSpan(e);
  return ipv4CidrSpan(e);
}

/**
 * A matcher over CIDRs, single addresses and IPv4 ranges. IPv4 entries are
 * merged into sorted spans and searched in O(log n); IPv6 entries fall back
 * to the allowlist matcher.
 */
export function buildAddressMatcher(entries: readonly string[]): (ip: string | undefined) => boolean {
  const spans: Span[] = [];
  const v6: string[] = [];
  for (const raw of entries) {
    const e = String(raw ?? "").trim();
    if (!e) continue;
    const s = entrySpan(e);
    if (s) spans.push(s);
    else if (e.includes(":")) v6.push(e);
  }
  spans.sort((a, b) => a.lo - b.lo);
  const merged: Span[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.lo <= last.hi + 1) last.hi = Math.max(last.hi, s.hi);
    else merged.push({ ...s });
  }
  return (ip) => {
    if (!ip) return false;
    const addr = unwrapMappedIpv4(ip.trim());
    if (!isValidIpAddress(addr)) return false;
    const n = ipv4ToInt(addr);
    if (n === null) return v6.length > 0 && ipMatchesAllowlist(addr, v6);
    let lo = 0;
    let hi = merged.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = merged[mid]!;
      if (n < s.lo) hi = mid - 1;
      else if (n > s.hi) lo = mid + 1;
      else return true;
    }
    return false;
  };
}
