/**
 * src/utils/cidr.ts — the four address helpers the ported
 * credential probe / HTTP-check code needs, copied verbatim from polaris
 * src/utils/cidr.ts (Charon has no subnet/IPAM module to host the rest).
 */

import { isIP } from "node:net";
import { isValidAllowlistEntry, ipMatchesAllowlist } from "./ipAllowlist.js";

/** Return true if the given IP address (without prefix) is a valid IPv4 or IPv6 address. */
/**
 * True for an IPv4 / IPv6 CIDR with an in-range prefix length ("10.0.0.0/8").
 * polaris accepts a dotted mask too (via netmask); Charon takes the prefix form only.
 */
export function isValidCidr(cidr: string): boolean {
  // The character class refuses an IPv6 zone index ("fe80::1%eth0/64"), which
  // Node's isIP accepts — these values are written into generated scripts.
  return typeof cidr === "string" && /^[0-9A-Fa-f:.]+\/\d{1,3}$/.test(cidr) && isValidAllowlistEntry(cidr);
}

/** True for a dotted-quad IPv4 address with every octet ≤ 255 (polaris cidr.ts). */
export function isValidIpv4(ip: string): boolean {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return false;
  return ip.split(".").every((octet) => parseInt(octet) <= 255);
}

export function isValidIpAddress(ip: string): boolean {
  const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
  const ipv6Regex = /^([0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}$/;
  if (ipv4Regex.test(ip)) {
    return ip.split(".").every((octet) => parseInt(octet) <= 255);
  }
  return ipv6Regex.test(ip);
}

export function isIpv6Address(ip: string | null | undefined): boolean {
  return typeof ip === "string" && isIP(ip) === 6;
}

/** A host as it must appear inside a URL: an IPv6 literal in brackets, anything else unchanged. */
export function urlHost(host: string): string {
  return isIpv6Address(host) ? `[${host}]` : host;
}

/** A URL hostname with IPv6 brackets removed — what `http.request` and pin keys take. */
export function bareHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

// ─── Containment + ranges (polaris cidr.ts, for the notification scope's
// `subnet` condition field and `subnetCidrs` — business rule 22) ────────────

function ipToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => ((acc << 8) + parseInt(o, 10)) >>> 0, 0);
}

/** Is `ip` inside `cidr` (either IP version)? False for anything unparseable. */
export function ipInCidr(ip: string, cidr: string): boolean {
  if (!ip || !isValidCidr(cidr)) return false;
  return ipMatchesAllowlist(ip, [cidr]);
}

/**
 * An operator-typed IPv4 range, first to last inclusive: "10.0.0.10-10.0.0.50",
 * spaces around the dash allowed, or the short form "10.0.0.10-50" (the end
 * replaces the last octet). A single address is a one-address range. Null when
 * either end is not a valid IPv4 address or the range runs backwards.
 */
export function parseIpv4Range(raw: string): { first: string; last: string } | null {
  if (typeof raw !== "string") return null;
  const parts = raw.trim().split("-").map((p) => p.trim());
  if (parts.length < 1 || parts.length > 2) return null;
  const first = parts[0] ?? "";
  let last = parts[1] ?? first;
  if (/^\d{1,3}$/.test(last)) last = first.split(".").slice(0, 3).concat(last).join(".");
  if (!isValidIpv4(first) || !isValidIpv4(last)) return null;
  if (ipToInt(first) > ipToInt(last)) return null;
  return { first, last };
}

/** Is `ip` inside the range `parseIpv4Range` reads from `range`? */
export function ipInIpv4Range(ip: string, range: string): boolean {
  const r = parseIpv4Range(range);
  if (!r || !isValidIpv4(ip)) return false;
  const n = ipToInt(ip);
  return n >= ipToInt(r.first) && n <= ipToInt(r.last);
}
