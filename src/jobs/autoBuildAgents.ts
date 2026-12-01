/**
 * src/jobs/autoBuildAgents.ts — rebuild the agent binaries when `agent/VERSION`
 * has moved past what is on disk (leader, once, 60 s after it takes the lock).
 *
 * Ported from polaris's autoBuildAgents. An update that bumps `agent/VERSION`
 * restarts the app; a minute later the leader notices the manifest is behind
 * and builds, so the operator does not have to remember the Build button
 * before the next push deployment or upgrade-all.
 *
 * Gates, in order — each one a quiet return:
 *
 *   1. No manifest → skip. A fresh install must not spend a minute of CPU on a
 *      feature the operator has not used: the FIRST build is always a click.
 *   2. Manifest version === agent/VERSION → nothing to do. An app release that
 *      does not touch agent/ causes no build.
 *   3. No agent source on this server → skip.
 *   4. Setting `agent.autoBuildOnVersionMismatch` = { enabled: false } → skip.
 *      The escape hatch for installs that want every build human-initiated.
 *   5. Go missing or too old → skip with a warning Event, so the staleness is
 *      visible on the Events page rather than discovered at the next deploy.
 *   6. Otherwise start the build through the same path as the button, with the
 *      actor "system:auto-build".
 *
 * Leader-only (business rule 5): with several web processes each one would
 * otherwise start its own build of the same version.
 */

import { prisma } from "../db.js";
import { getManifest } from "../services/agentDistService.js";
import { getAgentVersion, goAvailable, startBuild, GO_MINIMUM } from "../services/agentBuildService.js";
import { logEvent } from "../services/eventService.js";
import { logger } from "../utils/logger.js";

const STARTUP_DELAY_MS = 60_000;
export const AUTO_BUILD_SETTING_KEY = "agent.autoBuildOnVersionMismatch";
export const AUTO_BUILD_ACTOR = "system:auto-build";

export type AutoBuildOutcome = "no-manifest" | "current" | "no-source" | "disabled" | "no-go" | "started" | "start-failed";

let timer: NodeJS.Timeout | null = null;

async function isAutoBuildDisabled(): Promise<boolean> {
  try {
    const row = await prisma.setting.findUnique({ where: { key: AUTO_BUILD_SETTING_KEY } });
    return (row?.value as { enabled?: boolean } | null)?.enabled === false; // default ON
  } catch {
    return false;
  }
}

/** One pass (exported for tests). */
export async function autoBuildIfStale(): Promise<AutoBuildOutcome> {
  const manifest = getManifest();
  if (!manifest) return "no-manifest";

  const wanted = getAgentVersion();
  if (!wanted) return "no-source";
  if (manifest.version === wanted) return "current";

  if (await isAutoBuildDisabled()) {
    logger.info({ from: manifest.version, to: wanted }, `Auto-build skipped — ${AUTO_BUILD_SETTING_KEY} is off`);
    return "disabled";
  }

  const go = await goAvailable();
  if (!go.ok || go.meetsMinimum === false) {
    const why = go.ok
      ? `Go ${go.track ?? "(unknown)"} is installed but the build requires Go ${GO_MINIMUM} or newer`
      : "Go is not installed";
    logger.warn({ from: manifest.version, to: wanted, reason: why }, "Agent binaries are out of date but the Go toolchain is not usable — skipping the auto-build");
    await logEvent({
      level: "warning", action: "agent.build.auto_skipped", actor: AUTO_BUILD_ACTOR, resourceType: "agent-build", resourceName: wanted,
      message: `Agent binaries v${manifest.version} are behind agent/VERSION ${wanted}, but ${why} on the Charon server. Install or upgrade Go, then build from Integrations → Agents.`,
      details: { from: manifest.version, to: wanted, reason: why },
    }).catch(() => { /* best-effort */ });
    return "no-go";
  }

  await logEvent({
    action: "agent.build.auto_started", actor: AUTO_BUILD_ACTOR, resourceType: "agent-build", resourceName: wanted,
    message: `Auto-building agent binaries: ${manifest.version} → ${wanted}`, details: { from: manifest.version, to: wanted },
  }).catch(() => { /* best-effort */ });
  try {
    await startBuild({ actor: AUTO_BUILD_ACTOR });
    return "started";
  } catch (err) {
    logger.warn({ err }, "Auto-build kickoff failed");
    return "start-failed";
  }
}

/** Leader-only (rule 5). One shot per leadership term. */
export function scheduleAutoBuildAgents(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    autoBuildIfStale().catch((err) => logger.warn({ err }, "Agent auto-build check failed"));
  }, STARTUP_DELAY_MS);
  timer.unref();
}

export function stopAutoBuildAgents(): void {
  if (timer) { clearTimeout(timer); timer = null; }
}
