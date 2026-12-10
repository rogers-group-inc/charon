/**
 * src/api/middleware/deviceRegistration.ts — tie each signed-in session to the
 * browser it is on (business rule 20), and say whether that browser is
 * registered (rules 20(b) and 20(d)). Ported from polaris rule 212.
 *
 * WHY HERE AND NOT IN THE LOGIN HANDLER. The browser is recognised by the
 * device cookie, and the SAML assertion arrives as a cross-site POST from the
 * IdP, which carries no `SameSite=Lax` cookie: registering inside the SAML
 * callback would see no cookie and call every SAML sign-in a new browser. The
 * first authenticated request AFTER sign-in is same-site on every auth path
 * (local + TOTP, passkey, LDAP, SAML, OIDC, Entra App Proxy) — the page load's
 * /auth/me at the latest — so resolving here treats them all alike.
 *
 * WHAT IT DOES, per signed-in, non-bearer request:
 *   1. Read the device cookie (`__Host-charon_device`, else `charon_device`).
 *   2. Resolve it against THIS account's live browsers — renewing the token
 *      when due (deviceGateService.resolveDevice) — and set `req.deviceState`.
 *   3. Gate OFF and nothing usable: register the browser as rule 20 always
 *      does (a new active row, `auth.device.new`). Gate ON: never create
 *      anything — except Auto-Registration (20(d)), below.
 *   4. Record the browser on the session (`sess.deviceId`), and once per
 *      DEVICE_TOUCH_MS refresh last-seen and slide its idle expiry forward.
 *      The cookie itself lasts the longest allowed setting (400 days); the
 *      server enforces the idle limit.
 * An "active" answer is cached per (session, token) for a few seconds, so the
 * database is not asked on every request.
 *
 * AUTO-REGISTRATION (20(d), off by default). A browser signing in from a
 * configured internal range (the private ranges, or typed CIDRs / addresses /
 * ranges) is registered on the spot. `req.ip` comes from X-Forwarded-For as
 * `trust proxy` allows, and Entra App Proxy delivers PUBLIC users from an
 * internal connector address, so an App Proxy session, or a request from the
 * App Proxy's trusted source addresses, is never auto-registered. Refused at
 * the per-person limit. CHARON ADAPTATION: polaris also refuses it over plain
 * HTTP; Charon never hard-requires `req.secure` (TLS may terminate in front).
 *
 * Bearer callers (API tokens, agent bearers) are not browser sessions and are
 * never touched here.
 *
 * Failure: with the gate off it fails OPEN (a browser-table problem must not
 * lock anyone out of an install that never asked for the gate); with the gate
 * on it fails CLOSED — the gate is deny-by-default.
 */

import type { NextFunction, Request, Response } from "express";
import { DEVICE_TOUCH_MS, attachSessionDevice, hashDeviceToken, isWellFormedDeviceToken, touchDevice } from "../../services/userDeviceService.js";
import {
  autoRegisterDevice,
  cachedActiveDevice,
  rememberActiveDevice,
  resolveDevice,
  type DeviceState,
} from "../../services/deviceGateService.js";
import { deviceGateConfig } from "../../services/deviceGateSettingsService.js";
import { isTrustedEntraProxySource } from "../../services/entraProxyAuthService.js";
import { readDeviceToken, setDeviceCookie } from "../../utils/deviceCookie.js";
import { DEVICE_GATE_LIMITS, type DeviceGateConfig } from "../../utils/deviceGateConfig.js";
import { buildAddressMatcher } from "../../utils/addressMatcher.js";
import { logger } from "../../utils/logger.js";

/** The longest idle setting allowed, in ms: the cookie's own max age. */
export const DEVICE_COOKIE_MAX_AGE_MS = DEVICE_GATE_LIMITS.lifetimeDays[1] * 86_400_000;

/** One matcher per typed list, rebuilt only when the list changes. */
let typedMatcher: { key: string; match: (ip: string | undefined) => boolean } | null = null;

function inTypedRanges(ip: string | undefined, entries: string[]): boolean {
  const key = entries.join(",");
  if (!typedMatcher || typedMatcher.key !== key) typedMatcher = { key, match: buildAddressMatcher(entries) };
  return typedMatcher.match(ip);
}

/**
 * May this request's browser be auto-registered? Never an App Proxy session
 * or source, and only from a configured range.
 */
export async function autoRegisterEligible(req: Request, cfg: DeviceGateConfig): Promise<boolean> {
  if (!cfg.autoRegisterCidrs.length) return false;
  if (req.session?.authProvider === "entra-proxy") return false;
  try {
    if (await isTrustedEntraProxySource(req.ip)) return false;
  } catch {
    return false;
  }
  return inTypedRanges(req.ip, cfg.autoRegisterCidrs);
}

/**
 * Resolve the request's browser, set the cookie when a token was minted,
 * renewed or moved, and return the state. Also used by the protected-page gate
 * in app.ts, which runs outside the API router.
 */
export async function resolveSessionDevice(req: Request, res: Response): Promise<DeviceState> {
  const session = req.session;
  if (!session?.userId || req.apiToken) return "none";
  if (req.deviceState) return req.deviceState;
  const cfg = await deviceGateConfig();
  const { token, legacy } = readDeviceToken(req.get("cookie") ?? undefined);
  const now = Date.now();
  const cacheKey = isWellFormedDeviceToken(token) ? `${req.sessionID}|${hashDeviceToken(token)}` : null;

  let state: DeviceState;
  let deviceId: string | null = cacheKey ? cachedActiveDevice(cacheKey, now) : null;
  let cookieSet = false;
  const setCookie = (t: string, wasLegacy: boolean) => {
    // The cookie lives as long as the longest allowed setting; the SERVER
    // decides when a browser has gone unused too long.
    setDeviceCookie(req, res, t, DEVICE_COOKIE_MAX_AGE_MS, wasLegacy);
    cookieSet = true;
  };
  try {
    if (deviceId) {
      state = "active";
    } else {
      const resolved = await resolveDevice(session.userId, token, cfg);
      state = resolved.state;
      deviceId = resolved.deviceId;
      if (resolved.newToken) {
        setCookie(resolved.newToken, legacy);
      } else if (legacy && req.secure && token && state !== "none") {
        // Now on HTTPS: move the browser onto the __Host- cookie, same token.
        setCookie(token, true);
      }
      const input = {
        userId: session.userId,
        username: session.username ?? session.userId,
        sessionId: req.sessionID,
        cookieToken: token,
        userAgent: req.get("user-agent"),
        ip: req.ip,
        authProvider: session.authProvider,
      };
      if (state === "none" && !cfg.enabled) {
        const attached = await attachSessionDevice(input, cfg.lifetimeMs);
        deviceId = attached.deviceId;
        state = attached.status === "pending" ? "pending" : "active";
        if (attached.mintedToken) setCookie(attached.mintedToken, legacy);
      } else if (state !== "active" && cfg.enabled && cfg.autoRegister && (await autoRegisterEligible(req, cfg))) {
        const auto = await autoRegisterDevice(input, cfg);
        if (auto) {
          state = "active";
          deviceId = auto.deviceId;
          if (auto.newToken) setCookie(auto.newToken, legacy);
        }
      }
      if (state === "active" && deviceId && cacheKey && !cookieSet) {
        rememberActiveDevice(cacheKey, deviceId, now);
      }
    }
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "Could not resolve the session's browser");
    state = cfg.enabled ? "none" : "active";
  }

  const due = deviceId && (session.deviceId !== deviceId || now - (session.deviceSeenAt ?? 0) >= DEVICE_TOUCH_MS);
  if (deviceId && due) {
    session.deviceId = deviceId;
    session.deviceSeenAt = now;
    void touchDevice(deviceId, req.ip, state === "active" ? cfg.lifetimeMs : undefined);
  }
  req.deviceState = state;
  return state;
}

export async function registerSessionDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.session?.userId || req.apiToken) return next();
  await resolveSessionDevice(req, res);
  next();
}
