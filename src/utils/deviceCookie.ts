/**
 * src/utils/deviceCookie.ts — reading and writing the browser cookie (business
 * rule 20, ported from polaris rule 212 / 212(b)).
 *
 * Two names:
 *   `__Host-charon_device` — written whenever the request is HTTPS as Express
 *       sees it (`trust proxy` + X-Forwarded-Proto behind nginx). The `__Host-`
 *       prefix makes the browser refuse it unless it is Secure, Path=/ and has
 *       no Domain, so no sibling host or plain-HTTP page can plant it.
 *   `charon_device`        — written when the app sees plain HTTP. CHARON
 *       ADAPTATION: polaris refuses the gate over plain HTTP; Charon never
 *       hard-requires `req.secure` (TLS may terminate in front of a proxy whose
 *       protocol header the app does not see), so the gate works on this name
 *       too — the cookie is then as strong as the session cookie beside it
 *       (also non-Secure there). Read as a fallback, and moved onto the
 *       `__Host-` name, same token, on the next HTTPS request.
 *
 * HttpOnly always: page script never sees the token. The token is never logged
 * and never put in a response body.
 */

import type { Request, Response } from "express";
import { readCookie } from "./loginRedirect.js";

export const DEVICE_COOKIE = "__Host-charon_device";
export const LEGACY_DEVICE_COOKIE = "charon_device";

export interface PresentedDeviceToken {
  token: string | null;
  /** True when the token came from the non-`__Host-` name. */
  legacy: boolean;
}

export function readDeviceToken(cookieHeader: string | undefined): PresentedDeviceToken {
  const current = readCookie(cookieHeader, DEVICE_COOKIE);
  if (current) return { token: current, legacy: false };
  const legacy = readCookie(cookieHeader, LEGACY_DEVICE_COOKIE);
  return { token: legacy, legacy: !!legacy };
}

/**
 * Put `token` in the browser for `maxAgeMs`. On HTTPS it is the `__Host-`
 * cookie and any plain one is cleared; on plain HTTP it can only be the plain,
 * non-Secure cookie.
 */
export function setDeviceCookie(req: Request, res: Response, token: string, maxAgeMs: number, hadLegacy = false): void {
  if (req.secure) {
    res.cookie(DEVICE_COOKIE, token, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: maxAgeMs });
    if (hadLegacy) res.clearCookie(LEGACY_DEVICE_COOKIE, { path: "/" });
    return;
  }
  res.cookie(LEGACY_DEVICE_COOKIE, token, { httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: maxAgeMs });
}
