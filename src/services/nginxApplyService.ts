/**
 * src/services/nginxApplyService.ts — Stage → validate → apply nginx through root (rule 18).
 *
 * The app (unprivileged `charon` user, NoNewPrivileges) renders the config and stages it in
 * the nginx-apply spool directory, then asks root to apply it with a request file
 * (hostActionService). The root-owned charon-nginx-apply.service runs
 * deploy/scripts/charon-nginx-apply.sh, which reads the staged file with the app's own
 * privileges, runs `nginx -t`, and only reloads on success — rolling back otherwise — so a
 * bad render can never take nginx down. Its answer (exit code + output) comes back through
 * the result file.
 *
 * Best-effort by design: where the root unit is not installed (dev, Docker, an install from
 * before rule 18) apply returns a clear "skipped" result instead of throwing; callers that
 * NEED a reload (Server Settings → Web Server → Save & Apply) check isWrapperAvailable() first
 * and answer "not available in this deployment".
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { STATE_DIR } from "../utils/paths.js";
import { renderNginxConfig, type NginxSettings } from "./nginxRenderer.js";
import { awaitHostActionResult, isHostActionAvailable, requestHostAction, spoolDir } from "./hostActionService.js";
import { logger } from "../utils/logger.js";

/** Where the wrapper installs the site (deploy/scripts/charon-nginx-apply.sh LIVE). */
export const LIVE_NGINX_CONF = "/etc/nginx/conf.d/charon.conf";

/** The staged file's name inside the spool (the root wrapper reads exactly this name). */
export const STAGED_NAME = "nginx.conf.staged";

/** How long to wait for the root service's answer (nginx -t + reload take a second or two). */
const APPLY_TIMEOUT_MS = 45_000;

export interface ApplyResult {
  applied: boolean;
  skipped?: boolean;
  message: string;
  rendered: string;
}

/** True when this host has the root nginx-apply unit installed. */
export function isWrapperAvailable(): boolean {
  return isHostActionAvailable("nginx-apply");
}

/** The live site config as nginx reads it, or null when unreadable/absent (Docker, dev). */
export async function readLiveNginxConfig(): Promise<string | null> {
  try {
    return await readFile(LIVE_NGINX_CONF, "utf8");
  } catch {
    return null;
  }
}

/**
 * Stage `contents` and ask root to apply it. Returns the wrapper's exit status and combined
 * output (surfaced to the UI on failure). Throws only if the unit is absent — callers gate on
 * isWrapperAvailable().
 */
export async function applyNginxContents(contents: string): Promise<{ ok: boolean; output: string }> {
  const spool = spoolDir("nginx-apply");
  if (!spool || !isWrapperAvailable()) throw new Error("nginx apply service not installed on this host");
  writeFileSync(join(spool, STAGED_NAME), contents, { encoding: "utf-8", mode: 0o600 });
  const id = requestHostAction("nginx-apply");
  const r = await awaitHostActionResult("nginx-apply", id, APPLY_TIMEOUT_MS);
  if (!r) {
    const output = `the nginx apply service did not answer within ${APPLY_TIMEOUT_MS / 1000}s — ` +
      "check `systemctl status charon-nginx-apply.path charon-nginx-apply.service` on the host";
    logger.error({ output }, "nginx apply failed");
    return { ok: false, output };
  }
  const output = r.output || (r.ok ? "Applied and reloaded" : `apply failed (exit ${r.exitCode})`);
  if (r.ok) logger.info({ output }, "nginx config applied");
  else logger.error({ output, exitCode: r.exitCode }, "nginx apply failed");
  return { ok: r.ok, output };
}

export async function renderAndApply(settings: NginxSettings): Promise<ApplyResult> {
  const rendered = renderNginxConfig(settings);

  // No root unit (dev/Docker) → stage only, where an operator can pick it up.
  if (!isWrapperAvailable()) {
    mkdirSync(STATE_DIR, { recursive: true });
    const staged = resolve(STATE_DIR, "charon.conf.staged");
    writeFileSync(staged, rendered, "utf-8");
    logger.info({ staged }, "nginx apply service not present — staged config only (dev/Docker)");
    return { applied: false, skipped: true, message: "Staged (no apply service on this host)", rendered };
  }

  const r = await applyNginxContents(rendered);
  return r.ok
    ? { applied: true, message: r.output, rendered }
    : { applied: false, message: `Apply failed: ${r.output}`, rendered };
}
