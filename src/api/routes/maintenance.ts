/**
 * src/api/routes/maintenance.ts — agent-binary listing and download.
 *
 * Mounted at /server-settings/maintenance. Capacity, backup/restore/history,
 * the in-app updater and restart moved to the polaris-shaped routes in
 * src/api/routes/settings/maintenance.ts (Server Settings → Maintenance tab);
 * what remains is the listing/download of the agent binaries the server
 * built (services/agentBuildService.ts), served strictly from the manifest
 * (services/agentDistService.ts). The Build card itself lives on
 * Integrations → Agents (routes/settings/agents.ts).
 */

import { basename } from "node:path";
import { Router } from "express";
import { listInstallers, resolveInstaller } from "../../services/agentDistService.js";
import { requirePermission } from "../middleware/permissions.js";
import { makeRateLimiter } from "../middleware/rateLimits.js";

// Both routes read the installer directory, and a download streams a file of
// tens of MB — cap a runaway script or stolen session per address.
export const installerLimiter = makeRateLimiter({ windowMs: 60_000, max: 30, message: "Too many installer requests — slow down." });

const router = Router();
router.use(requirePermission("serverSettingsData", "read"));

router.get("/agents", installerLimiter, (_req, res) => res.json(listInstallers()));

router.get("/agents/download/:file", installerLimiter, (req, res) => {
  const p = resolveInstaller(String(req.params.file));
  if (!p) return res.status(404).json({ error: "Installer not found in manifest" });
  // dotfiles: "allow" — see routes/agentBinary.ts (the path is manifest-allowlisted).
  res.download(p, basename(p), { dotfiles: "allow" });
});

export default router;
