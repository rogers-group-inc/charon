/**
 * src/api/middleware/deviceGate.ts — the registered-browser gate (business
 * rule 20(b), ported from polaris 212(b)). Mounted on the API router directly
 * after `registerSessionDevice`, ahead of every mount, so no route can skip it.
 *
 * With the gate on (Users › Authentication › Browser Registration, or
 * CHARON_DEVICE_GATE=on), a SIGNED-IN SESSION may do nothing and see no data
 * unless the browser it is on is an active, unexpired browser registered to
 * that account. Deny by default: only ALLOWED below works without one.
 *
 * Every refusal is the same `403 { code: "device_not_registered" }` — missing,
 * unknown, pending, revoked, expired and another account's browser are not
 * told apart, so the answer reveals nothing about which tokens exist.
 *
 * Not gated (they are not browser sessions, and each has its own credential):
 * API bearer tokens, agent bearers (/agents/*) and the agent WebSocket (an
 * HTTP upgrade, never this router), agent enrollment, HA enroll, /health and
 * /metrics (outside /api/v1).
 *
 * CHARON ADAPTATION — HTTPS. Polaris refuses every signed-in request it sees
 * as plain HTTP, because its cookie is `__Host-` only. Charon never
 * hard-requires `req.secure` (TLS may terminate in front of a proxy whose
 * protocol header the app does not see): over plain HTTP the cookie is the
 * plain `charon_device` name (utils/deviceCookie.ts) and the gate works the
 * same. The server logs once that the cookie is weaker there.
 */

import type { NextFunction, Request, Response } from "express";
import { deviceGateConfig } from "../../services/deviceGateSettingsService.js";
import { logger } from "../../utils/logger.js";
import { resolveSessionDevice } from "./deviceRegistration.js";

export const DEVICE_NOT_REGISTERED = "device_not_registered";

/**
 * What a signed-in browser may reach with no registered browser, as
 * `METHOD path` relative to /api/v1: signing in (every provider, every step —
 * a second account may sign in here), signing out, the registration screen's
 * own routes, and the public branding it is drawn with. A GET entry also
 * admits HEAD.
 */
export const DEVICE_GATE_ALLOWED: ReadonlySet<string> = new Set([
  // Sign-in, every provider and step.
  "POST /auth/login",
  "POST /auth/login/totp",
  "POST /auth/login/password-change",
  "POST /auth/login/passkey/options",
  "POST /auth/login/passkey",
  "GET /auth/passkeys/config",
  "POST /auth/passkeys/login/options",
  "POST /auth/passkeys/login",
  "GET /auth/password-policy",
  "GET /auth/saml/config",
  "GET /auth/saml/login",
  "POST /auth/saml/callback",
  "GET /auth/oidc/config",
  "GET /auth/oidc/login",
  "GET /auth/oidc/callback",
  "GET /auth/entra-proxy/config",
  "GET /auth/entra-proxy/login",
  // Sign-out.
  "POST /auth/logout",
  "POST /auth/saml/logout",
  // The registration screen.
  "GET /auth/device",
  "POST /auth/device/request",
  "POST /auth/device/enroll",
  "POST /auth/device/email-code",
  "POST /auth/device/self-approve",
  "GET /branding",
]);

function isDeviceGateAllowed(method: string, path: string): boolean {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return DEVICE_GATE_ALLOWED.has(`${m} ${path}`);
}

let warnedInsecure = false;

/**
 * True when the gate lets this request through. Shared by the API middleware
 * and the protected-page gate in app.ts.
 */
export async function deviceGatePasses(req: Request, res: Response): Promise<boolean> {
  const cfg = await deviceGateConfig();
  if (!cfg.enabled) return true;
  if (!req.session?.userId || req.apiToken) return true; // not a browser session; requireAuth decides
  if (!req.secure && !warnedInsecure) {
    warnedInsecure = true;
    logger.warn(
      "[Browser registration] A signed-in request arrived over plain HTTP as Charon sees it, so the browser "
        + "cookie is the plain charon_device name (no __Host- / Secure). Serve Charon over HTTPS through the "
        + "proxy, or make sure the proxy's X-Forwarded-Proto reaches the app (trust proxy), for the stronger cookie.",
    );
  }
  const state = await resolveSessionDevice(req, res);
  return state === "active";
}

export async function requireRegisteredDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (isDeviceGateAllowed(req.method, req.path)) return next();
    if (await deviceGatePasses(req, res)) return next();
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "Browser registration check failed; refusing");
  }
  res.status(403).json({ error: "This browser is not registered.", code: DEVICE_NOT_REGISTERED });
}
