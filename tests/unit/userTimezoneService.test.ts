/**
 * Display timezone (ported from polaris tests/unit/userTimezone.test.ts — the
 * service half; polaris's email-template and lockout groups cover code Charon
 * does not carry). Each pure half fails SILENTLY in the direction that
 * matters: a wrong resolution shows an operator the wrong wall clock.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({ user: { findUnique: vi.fn(), update: vi.fn() } }));
const logEventMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/db.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: logEventMock }));

import {
  AUTO_TIMEZONE,
  isValidTimeZone,
  listTimeZones,
  normalizeUserTimezone,
  recordDetectedTimezone,
  resolveTimeZone,
  serverTimeZone,
  setUserTimezone,
} from "../../src/services/userTimezoneService.js";

beforeEach(() => {
  prismaMock.user.findUnique.mockReset();
  prismaMock.user.update.mockReset();
  logEventMock.mockReset();
});

describe("normalizeUserTimezone", () => {
  it("passes a real IANA zone through", () => {
    expect(normalizeUserTimezone("America/Chicago")).toBe("America/Chicago");
    expect(normalizeUserTimezone("UTC")).toBe("UTC");
  });

  it("degrades anything unusable to auto rather than throwing", () => {
    for (const junk of [null, undefined, "", "  ", "Mars/Olympus", 3, {}, []]) {
      expect(normalizeUserTimezone(junk)).toBe(AUTO_TIMEZONE);
    }
  });

  it("treats the literal auto as auto", () => {
    expect(normalizeUserTimezone("auto")).toBe(AUTO_TIMEZONE);
  });
});

describe("isValidTimeZone", () => {
  it("accepts zones this build can format in and rejects the rest", () => {
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("Nowhere/Nothing")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

describe("resolveTimeZone", () => {
  it("prefers the explicit choice over everything", () => {
    expect(resolveTimeZone("America/Denver", "America/Chicago")).toBe("America/Denver");
  });

  it("falls to the browser-detected zone when the account is on auto", () => {
    expect(resolveTimeZone("auto", "America/Chicago")).toBe("America/Chicago");
    expect(resolveTimeZone(null, "America/Chicago")).toBe("America/Chicago");
  });

  it("falls to the server zone only when there is nothing else", () => {
    expect(resolveTimeZone("auto", null)).toBe(serverTimeZone());
    expect(resolveTimeZone("auto", "Mars/Olympus")).toBe(serverTimeZone());
    expect(resolveTimeZone(undefined, undefined)).toBe(serverTimeZone());
  });
});

describe("listTimeZones", () => {
  it("offers a non-empty list that normalizes back to itself", () => {
    const zones = listTimeZones();
    expect(zones.length).toBeGreaterThan(0);
    // Whatever the picker offers must survive the read-side normalizer, or
    // choosing it would silently store "auto".
    for (const z of zones.slice(0, 25)) expect(normalizeUserTimezone(z)).toBe(z);
  });
});

describe("recordDetectedTimezone", () => {
  it("writes only when the zone changed", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ detectedTimezone: "America/Chicago" });
    expect(await recordDetectedTimezone("u1", "America/Chicago")).toBe(false);
    expect(prismaMock.user.update).not.toHaveBeenCalled();

    expect(await recordDetectedTimezone("u1", "America/Denver")).toBe(true);
    expect(prismaMock.user.update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { detectedTimezone: "America/Denver" } });
  });

  it("drops a zone it cannot use, and never throws", async () => {
    expect(await recordDetectedTimezone("u1", "Mars/Olympus")).toBe(false);
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    prismaMock.user.findUnique.mockRejectedValue(new Error("db down"));
    expect(await recordDetectedTimezone("u1", "UTC")).toBe(false);
  });
});

describe("setUserTimezone", () => {
  it("stores and audits a change", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ timezone: "auto" });
    expect(await setUserTimezone("u1", "alice", "America/Chicago")).toBe("America/Chicago");
    expect(prismaMock.user.update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { timezone: "America/Chicago" } });
    expect(logEventMock).toHaveBeenCalledWith(expect.objectContaining({ action: "user.timezone.changed", actor: "alice" }));
  });

  it("is a no-op (no write, no event) when nothing changes", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ timezone: "UTC" });
    expect(await setUserTimezone("u1", "alice", "UTC")).toBe("UTC");
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(logEventMock).not.toHaveBeenCalled();
  });

  it("404s for an unknown user", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    await expect(setUserTimezone("nope", "x", "UTC")).rejects.toMatchObject({ httpStatus: 404 });
  });
});
