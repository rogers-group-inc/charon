/**
 * tests/unit/addressMatcher.test.ts — rule 20(d), Auto-Registration's sign-in
 * matcher over CIDRs, single addresses and IPv4 ranges. Ported from the
 * matcher half of polaris tests/unit/networkFilter.test.ts (Charon has no
 * "Discovered networks" filter).
 */

import { describe, it, expect } from "vitest";
import { buildAddressMatcher, entrySpan } from "../../src/utils/addressMatcher.js";

describe("entrySpan", () => {
  it("CIDRs, single addresses and ranges as inclusive spans; IPv6 and junk are null", () => {
    expect(entrySpan("10.0.0.0/8")).toEqual({ lo: 0x0a000000, hi: 0x0affffff });
    expect(entrySpan("10.1.2.3")).toEqual({ lo: 0x0a010203, hi: 0x0a010203 });
    expect(entrySpan("10.1.2.10-50")).toEqual({ lo: 0x0a01020a, hi: 0x0a010232 });
    expect(entrySpan("0.0.0.0/0")).toEqual({ lo: 0, hi: 0xffffffff });
    expect(entrySpan("2001:db8::/48")).toBeNull();
    expect(entrySpan("junk")).toBeNull();
    expect(entrySpan("10.0.0.0/33")).toBeNull();
  });
});

describe("buildAddressMatcher", () => {
  const match = buildAddressMatcher(["10.20.0.0/16", "10.60.4.25", "10.41.0.10-10.41.0.60", "10.20.255.0/24", "2001:db8::/48"]);

  it("CIDRs, single addresses and ranges, inclusive at both ends", () => {
    expect(match("10.20.4.17")).toBe(true);
    expect(match("10.60.4.25")).toBe(true);
    expect(match("10.60.4.26")).toBe(false);
    expect(match("10.41.0.10")).toBe(true);
    expect(match("10.41.0.60")).toBe(true);
    expect(match("10.41.0.61")).toBe(false);
    expect(match("192.168.1.1")).toBe(false);
  });

  it("an IPv4-mapped address, IPv6, and junk", () => {
    expect(match("::ffff:10.20.0.1")).toBe(true);
    expect(match("2001:db8:0:1::5")).toBe(true);
    expect(match("2001:db9::1")).toBe(false);
    expect(match(undefined)).toBe(false);
    expect(match("not an ip")).toBe(false);
    expect(buildAddressMatcher([])("10.0.0.1")).toBe(false);
  });

  it("stays fast over thousands of networks", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `10.${(i >> 8) & 255}.${i & 255}.0/24`);
    const t0 = performance.now();
    const m = buildAddressMatcher(many);
    for (let i = 0; i < 10_000; i++) m(`10.${i & 255}.${(i * 7) & 255}.9`);
    expect(m("10.3.4.5")).toBe(true);
    expect(m("11.0.0.1")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
