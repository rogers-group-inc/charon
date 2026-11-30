/**
 * src/services/userTimezoneService.ts — ported from polaris.
 *
 * Per-user display timezone: the IANA zone an account wants its times
 * rendered in, or the literal "auto".
 *
 * The STORED value (User.timezone) is the account's answer, and it lives
 * server-side rather than per browser so that every browser this account signs
 * in from renders the same clock. public/js/display-time.js caches it per
 * browser as a render hint only.
 *
 * "auto" is not a zone and never resolves to one on the CLIENT: the browser
 * formats in its own zone, so an account that never touches the setting sees
 * the UI it always saw.
 *
 * SERVER-side there is no browser to ask, so "auto" falls to
 * User.detectedTimezone — the zone the account's browser reported on its last
 * boot — and only then to the install's zone (resolveTimeZone). No server
 * render consumes it yet; it is the answer for the first one that must show a
 * single account's own wall clock (a per-user notification, an export).
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";

/** The "let the render decide" marker. Not a zone — see the header. */
export const AUTO_TIMEZONE = "auto";

/**
 * The server's own zone, for resolving "auto" on a surface with no browser.
 * Computed per call rather than cached: a host whose TZ is changed under a
 * running process would otherwise serve the old zone until restart.
 */
export function serverTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    // A resolved zone is not guaranteed on a stripped image with no ICU data.
    return "UTC";
  }
}

/**
 * Can this build's ICU actually format in `tz`? The only honest test is to try
 * it: a small-ICU Node accepts the *name* of a zone it cannot apply.
 */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize a stored / submitted value to "auto" or a zone this build can
 * format in. The READ-side normalizer, and intentionally lenient: a TEXT column
 * holding something unexpected degrades to "auto" rather than throwing. The
 * route's Zod schema is the strict half — a bogus PUT gets a 400.
 */
export function normalizeUserTimezone(v: unknown): string {
  if (typeof v !== "string") return AUTO_TIMEZONE;
  const t = v.trim();
  if (!t || t === AUTO_TIMEZONE) return AUTO_TIMEZONE;
  return isValidTimeZone(t) ? t : AUTO_TIMEZONE;
}

/**
 * The concrete IANA zone for a SERVER-side render. Most specific first: the
 * account's explicit choice, then the zone its browser last reported, then the
 * server's own. Never use this to decide what the BROWSER renders in — there,
 * "auto" means "pass no timeZone option", which is not the same answer.
 */
export function resolveTimeZone(stored: unknown, detected?: unknown): string {
  const norm = normalizeUserTimezone(stored);
  if (norm !== AUTO_TIMEZONE) return norm;
  const det = normalizeUserTimezone(detected);
  return det === AUTO_TIMEZONE ? serverTimeZone() : det;
}

/**
 * The zone list the picker offers: the tz database as this build knows it, or
 * a short fallback so a small-ICU container still renders a usable picker.
 */
export function listTimeZones(): string[] {
  try {
    const anyIntl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
    const zones = anyIntl.supportedValuesOf?.("timeZone");
    if (Array.isArray(zones) && zones.length > 0) return zones;
  } catch {
    // fall through to the static list
  }
  return [
    "UTC",
    "America/New_York",
    "America/Chicago",
    "America/Denver",
    "America/Phoenix",
    "America/Los_Angeles",
    "America/Anchorage",
    "Pacific/Honolulu",
  ].filter(isValidTimeZone);
}

export async function getUserTimezone(userId: string): Promise<string> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  if (!row) throw new AppError(404, "User not found");
  return normalizeUserTimezone(row.timezone);
}

/**
 * Record the zone this account's browser just reported. Called on every boot,
 * so the only write is one that changes something. Not audited — a detected
 * fact, not a decision. Best-effort by contract: a failure never costs the
 * caller its page load. An unrecognized zone is dropped rather than stored.
 */
export async function recordDetectedTimezone(userId: string, tz: unknown): Promise<boolean> {
  const next = normalizeUserTimezone(tz);
  if (next === AUTO_TIMEZONE) return false;
  try {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { detectedTimezone: true } });
    if (!row || row.detectedTimezone === next) return false;
    await prisma.user.update({ where: { id: userId }, data: { detectedTimezone: next } });
    return true;
  } catch {
    return false;
  }
}

/**
 * Set the caller's own zone. Audited: it changes what an operator SEES on a
 * timestamp, so "the UI said 03:00" has to be answerable from Events. Actor is
 * the username — always self-service.
 */
export async function setUserTimezone(userId: string, username: string, timezone: string): Promise<string> {
  const before = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  if (!before) throw new AppError(404, "User not found");
  const previous = normalizeUserTimezone(before.timezone);
  const next = normalizeUserTimezone(timezone);
  if (previous === next) return next;

  await prisma.user.update({ where: { id: userId }, data: { timezone: next } });
  await logEvent({
    action: "user.timezone.changed",
    resourceType: "user",
    resourceId: userId,
    resourceName: username,
    actor: username,
    level: "info",
    message: `Display timezone changed from ${previous} to ${next}`,
    details: { from: previous, to: next },
  });
  return next;
}
