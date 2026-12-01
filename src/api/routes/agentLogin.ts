/**
 * src/api/routes/agentLogin.ts — The browser half of `charon-agent login`.
 *
 * Mounted at /agent-login behind requireAuth. A signed-in person types the
 * code their terminal shows, sees which device asked, and confirms:
 *
 *   GET  /request?code=…  — which device is this code for (nothing is changed)
 *   POST /confirm         — bind the signed-in user to that device
 *
 * No function key: the action binds the CALLER'S OWN identity, so any
 * signed-in user may take it. It is session-only (requireSessionUser) — an
 * API token is not a person and cannot confirm. The POST is CSRF-protected
 * like every other session write, which is what stops a signed-in operator
 * being made to confirm by following a link (agentLoginService has the full
 * threat notes).
 */

import { Router } from "express";
import { z } from "zod";
import { requireSessionUser } from "../middleware/auth.js";
import { agentLoginConfirmLimiter } from "../middleware/rateLimits.js";
import { describeLogin, confirmLogin } from "../../services/agentLoginService.js";
import { publishStateRefresh } from "../../services/agentChannelService.js";
import { enqueueReconcile } from "../../jobs/tagReconcileJob.js";
import { AppError } from "../../utils/errors.js";

const codeSchema = z.string().min(1).max(32);
const confirmSchema = z.object({ code: codeSchema });

const router = Router();
router.use(requireSessionUser, agentLoginConfirmLimiter);

router.get("/request", async (req, res, next) => {
  try {
    const code = codeSchema.parse(req.query.code);
    res.set("Cache-Control", "no-store");
    res.json(await describeLogin(code));
  } catch (err) { next(err); }
});

router.post("/confirm", async (req, res, next) => {
  try {
    const { code } = confirmSchema.parse(req.body);
    const username = req.session.username;
    if (!username) throw new AppError(401, "Unauthorized — sign in to confirm a device");
    const browserIp = (req.ip || req.socket.remoteAddress || null) ?? null;
    const { endpointId, hostname } = await confirmLogin(code, { username, authProvider: req.session.authProvider }, browserIp);
    await enqueueReconcile(endpointId);
    await publishStateRefresh([endpointId]);
    res.json({ ok: true, hostname, user: username });
  } catch (err) { next(err); }
});

export default router;
