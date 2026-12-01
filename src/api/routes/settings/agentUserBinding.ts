/**
 * src/api/routes/settings/agentUserBinding.ts — How a user gets bound to an
 * endpoint: by logging in (default) or, additionally, from the agent's report
 * of who is signed in to the OS.
 *
 * Mounted under /server-settings (before the blanket gate) at
 * /agents/user-binding. Rides the `authentication` function key — it decides
 * what counts as proof of identity:
 *   GET → authentication:read      PUT → authentication:fullwrite
 * The write is fullwrite because turning "os-user" on lowers the bar from an
 * authentication to a device assertion for the whole fleet.
 */

import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "../../middleware/permissions.js";
import { getUserBindingSettings, updateUserBindingSettings } from "../../../services/osUserBindingService.js";

const updateSchema = z.object({ mode: z.enum(["login", "os-user"]) });

const router = Router();

router.get("/agents/user-binding", requirePermission("authentication", "read"), async (_req, res, next) => {
  try { res.json(await getUserBindingSettings()); } catch (err) { next(err); }
});

router.put("/agents/user-binding", requirePermission("authentication", "fullwrite"), async (req, res, next) => {
  try {
    res.json(await updateUserBindingSettings(updateSchema.parse(req.body), req.session.username ?? req.apiToken?.name));
  } catch (err) { next(err); }
});

export default router;
