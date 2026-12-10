/**
 * src/api/routes/authDevices.ts — a person's OWN browsers (business rule 20,
 * ported from polaris rule 212): the registration screen's routes and "My
 * browsers". Mounted at /auth beside auth.ts, before requireAuth; every route
 * gates itself.
 *
 *   The registration screen (rules 20(b), 20(d), 20(e)) — GET /device and the
 *     POSTs under /device/. With the gate on these are the only routes, besides
 *     signing in and out, that a signed-in browser reaches without being
 *     registered (middleware/deviceGate.ts allowlists them). Session only: a
 *     bearer token has no browser.
 *   My browsers — /devices: list, sign out one, sign out the others, rename,
 *     remove. Self-service (requireSessionUser), so a person can sign out a lost
 *     laptop without an administrator. The browser the caller is on is never a
 *     target — signing out of it is the account menu's Sign out.
 *
 * CHARON ADAPTATION: polaris refuses the /device POSTs unless `req.secure`;
 * Charon never hard-requires it (TLS may terminate in front of the proxy) —
 * `https` is reported for the screen to show a soft note, nothing more.
 *
 * Thin: the lifecycle, its Events and its emails live in
 * services/deviceGateService.ts and services/userDeviceService.ts.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { requireSessionUser } from "../middleware/auth.js";
import { ensureSessionRoleSnapshot, hasPermission } from "../middleware/permissions.js";
import {
  deviceEnrollAccountLimiter,
  deviceEnrollAddressLimiter,
  deviceRequestLimiter,
  selfCodeAccountLimiter,
  selfCodeAddressLimiter,
} from "../middleware/rateLimits.js";
import { DEVICE_COOKIE_MAX_AGE_MS, resolveSessionDevice } from "../middleware/deviceRegistration.js";
import { listUserDevices, removeDevice, renameDevice, signOutDevice, signOutOtherDevices } from "../../services/userDeviceService.js";
import {
  emailSelfRegisterCode,
  logRegistrationNeeded,
  pendingRequestFor,
  redeemEnrollmentCode,
  registrationOffer,
  requestRegistration,
  selfApproveBrowser,
} from "../../services/deviceGateService.js";
import { deviceGateConfig } from "../../services/deviceGateSettingsService.js";
import { readDeviceToken, setDeviceCookie } from "../../utils/deviceCookie.js";
import { deviceLabelFromUserAgent } from "../../utils/deviceLabel.js";
import { AppError } from "../../utils/errors.js";

const DeviceRequestSchema = z.object({ label: z.string().trim().min(1).max(80) });
const DeviceEnrollSchema = z.object({ code: z.string().trim().min(1).max(40) });
// A pending browser approving itself already has its name.
const DeviceSelfApproveSchema = z.object({ label: z.string().trim().max(80).optional().default("") });
const RenameSchema = z.object({ name: z.string().max(80).nullable() });

const router = Router();

function deviceRequestInput(req: Request) {
  return {
    userId: req.session.userId!,
    username: req.session.username ?? req.session.userId!,
    cookieToken: readDeviceToken(req.get("cookie") ?? undefined).token,
    sessionId: req.sessionID,
    userAgent: req.get("user-agent"),
    ip: req.ip,
    authProvider: req.session.authProvider,
  };
}

async function requireGateOn(): Promise<void> {
  if (!(await deviceGateConfig()).enabled) throw new AppError(409, "Browser registration is not required on this server");
}

// ─── The registration screen ────────────────────────────────────────────────

// GET /api/v1/auth/device — this browser's state for the signed-in account.
// "unregistered" covers every reason a browser is refused; the reason is never
// told. Also what the screen may offer (registrationOffer).
router.get("/device", async (req, res, next) => {
  try {
    const cfg = await deviceGateConfig();
    const gate = cfg.enabled;
    if (!req.session?.userId || req.apiToken) {
      res.json({ gate, signedIn: false });
      return;
    }
    const state = await resolveSessionDevice(req, res);
    // A pending browser is shown its own request (name, thumbprint, when) so
    // its owner can read the thumbprint to whoever approves it.
    const request = state === "pending" && req.session.deviceId
      ? await pendingRequestFor(req.session.userId, req.session.deviceId)
      : null;
    const extra = gate && state !== "active" ? await registrationOffer(req.session.userId, cfg) : {};
    // The registration screen is showing on a browser nobody registered yet:
    // record it once per session (the screen re-reads this on every load).
    if (gate && state === "none" && !req.session.registrationNeededLogged) {
      req.session.registrationNeededLogged = true;
      logRegistrationNeeded(deviceRequestInput(req));
    }
    res.json({
      gate,
      signedIn: true,
      username: req.session.username,
      https: req.secure,
      state: state === "none" ? "unregistered" : state,
      ...(request ? { request } : {}),
      // A name to prefill on an unregistered browser ("Chrome on Windows").
      ...(state === "none" ? { suggestedName: deviceLabelFromUserAgent(req.get("user-agent")) } : {}),
      ...extra,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/auth/device/request { label } — ask for this browser to be registered.
router.post("/device/request", requireSessionUser, deviceRequestLimiter, async (req, res, next) => {
  try {
    await requireGateOn();
    const { label } = DeviceRequestSchema.parse(req.body);
    const presented = readDeviceToken(req.get("cookie") ?? undefined);
    const result = await requestRegistration({ ...deviceRequestInput(req), label });
    if (result.newToken) setDeviceCookie(req, res, result.newToken, DEVICE_COOKIE_MAX_AGE_MS, presented.legacy);
    req.session.deviceId = result.deviceId;
    res.status(result.newToken ? 201 : 200).json({ state: result.state });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/auth/device/self-approve { label } — rule 20(e): an approver
// the Self-approval setting covers approves the browser they are on. 403 when
// it does not cover them, 409 at their limit.
router.post("/device/self-approve", requireSessionUser, deviceRequestLimiter, async (req, res, next) => {
  try {
    await requireGateOn();
    const { label } = DeviceSelfApproveSchema.parse(req.body ?? {});
    const presented = readDeviceToken(req.get("cookie") ?? undefined);
    const result = await selfApproveBrowser({ ...deviceRequestInput(req), label });
    if (result.newToken) setDeviceCookie(req, res, result.newToken, DEVICE_COOKIE_MAX_AGE_MS, presented.legacy);
    req.session.deviceId = result.deviceId;
    res.json({ state: result.state });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/auth/device/enroll { code } — redeem a one-time enrollment code.
router.post("/device/enroll", requireSessionUser, deviceEnrollAddressLimiter, deviceEnrollAccountLimiter, async (req, res, next) => {
  try {
    await requireGateOn();
    const { code } = DeviceEnrollSchema.parse(req.body);
    const presented = readDeviceToken(req.get("cookie") ?? undefined);
    const result = await redeemEnrollmentCode({ ...deviceRequestInput(req), code });
    if (result.newToken) setDeviceCookie(req, res, result.newToken, DEVICE_COOKIE_MAX_AGE_MS, presented.legacy);
    req.session.deviceId = result.deviceId;
    res.json({ state: "active" });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/auth/device/email-code — Self-Registration (20(d)): email a
// one-time code to the account's own address, redeemed through /device/enroll.
// The code is never in this response. 503 while no mail delivery exists.
router.post("/device/email-code", requireSessionUser, selfCodeAddressLimiter, selfCodeAccountLimiter, async (req, res, next) => {
  try {
    await requireGateOn();
    const sent = await emailSelfRegisterCode({
      userId: req.session.userId!,
      username: req.session.username ?? req.session.userId!,
      userAgent: req.get("user-agent"),
      ip: req.ip,
    });
    res.set("Cache-Control", "no-store");
    res.json({ sent: true, maskedEmail: sent.maskedEmail, expiresAt: sent.expiresAt });
  } catch (err) {
    next(err);
  }
});

// ─── My browsers ────────────────────────────────────────────────────────────

function refuseCurrentDevice(req: Request): void {
  if (req.session.deviceId && req.session.deviceId === req.params.deviceId) {
    throw new AppError(400, "This is the browser you are using. Use Sign out in the account menu instead.");
  }
}

function selfDeviceActor(req: Request) {
  return { actor: req.session.username, keepSid: req.sessionID };
}

// GET /api/v1/auth/devices — the Endpoint column rides on endpoints:read. No
// requirePermission ran on this route, so resolve the snapshot first.
router.get("/devices", requireSessionUser, async (req, res, next) => {
  try {
    await ensureSessionRoleSnapshot(req);
    const endpoints = hasPermission(req, "endpoints", "read");
    res.json({ devices: await listUserDevices(req.session.userId!, req.session.deviceId, { withEndpoints: endpoints }), endpoints });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/auth/devices/sign-out-others — every browser but this one.
router.post("/devices/sign-out-others", requireSessionUser, async (req, res, next) => {
  try {
    res.json(await signOutOtherDevices(req.session.userId!, { ...selfDeviceActor(req), keepDeviceId: req.session.deviceId }));
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/auth/devices/:deviceId/sign-out
router.post("/devices/:deviceId/sign-out", requireSessionUser, async (req, res, next) => {
  try {
    refuseCurrentDevice(req);
    res.json(await signOutDevice(req.session.userId!, String(req.params.deviceId), selfDeviceActor(req)));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/v1/auth/devices/:deviceId { name } — rename (null clears); the current browser may be renamed.
router.patch("/devices/:deviceId", requireSessionUser, async (req, res, next) => {
  try {
    const { name } = RenameSchema.parse(req.body);
    await renameDevice(req.session.userId!, String(req.params.deviceId), name, selfDeviceActor(req));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/auth/devices/:deviceId — Remove: sign out AND forget.
router.delete("/devices/:deviceId", requireSessionUser, async (req, res, next) => {
  try {
    refuseCurrentDevice(req);
    res.json(await removeDevice(req.session.userId!, String(req.params.deviceId), selfDeviceActor(req)));
  } catch (err) {
    next(err);
  }
});

export default router;
