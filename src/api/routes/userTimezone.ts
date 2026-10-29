/**
 * src/api/routes/userTimezone.ts — ported from polaris.
 *
 * The caller's OWN display timezone (the account menu's Timezone row).
 *
 *   GET  /me/timezone          → { timezone, serverTimezone, options }
 *   PUT  /me/timezone          → { timezone }
 *   POST /me/timezone/detected → { recorded }  (the browser's zone, on boot)
 *
 * Strictly per-caller, never addressable for another user. NO
 * requirePermission gate: what zone a timestamp is drawn in changes nothing
 * about which data an account can reach, so gating it on a function key would
 * leave some signed-in user unable to fix their own clock. The blanket
 * requireAuth is the whole gate; a session is required (API tokens have no
 * account to set this on).
 */

import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../utils/errors.js";
import {
  AUTO_TIMEZONE,
  getUserTimezone,
  isValidTimeZone,
  listTimeZones,
  recordDetectedTimezone,
  serverTimeZone,
  setUserTimezone,
} from "../../services/userTimezoneService.js";

// Strict, unlike the service's lenient read-side normalizer: a zone this build
// cannot format in gets a 400 rather than a 200 that silently stored "auto".
const TimezoneSchema = z.object({
  timezone: z
    .string()
    .trim()
    .refine((t) => t === AUTO_TIMEZONE || isValidTimeZone(t), { message: "Unrecognized IANA timezone" }),
});
const DetectedSchema = z.object({ timezone: z.string().trim().max(64) });

const router = Router();

function sessionUserId(req: { session?: { userId?: string } }): string {
  const userId = req.session?.userId;
  if (!userId) throw new AppError(401, "Not authenticated");
  return userId;
}

router.get("/", async (req, res, next) => {
  try {
    res.json({
      timezone: await getUserTimezone(sessionUserId(req)),
      serverTimezone: serverTimeZone(),
      options: listTimeZones(),
    });
  } catch (err) {
    next(err);
  }
});

// Always 200 when authenticated, even when nothing was stored: this fires on
// every page load and must never surface as a broken boot.
router.post("/detected", async (req, res, next) => {
  try {
    const userId = sessionUserId(req);
    const { timezone } = DetectedSchema.parse(req.body);
    res.json({ recorded: await recordDetectedTimezone(userId, timezone) });
  } catch (err) {
    next(err);
  }
});

router.put("/", async (req, res, next) => {
  try {
    const userId = sessionUserId(req);
    const { timezone } = TimezoneSchema.parse(req.body);
    res.json({ timezone: await setUserTimezone(userId, req.session?.username ?? "unknown", timezone) });
  } catch (err) {
    next(err);
  }
});

export default router;
