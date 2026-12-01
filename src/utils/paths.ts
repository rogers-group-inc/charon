/**
 * src/utils/paths.ts — Resolve where Charon's persistent state lives on disk.
 *
 * Single opt-in env var: CHARON_STATE_DIR.
 *   - Unset (RHEL prod, dev): falls back to the project root, so .env,
 *     .setup-complete, data/backups/, and public/uploads/ stay where they live
 *     on a git-checkout install.
 *   - Set (Docker image): redirects all state under one directory so the
 *     container needs a single bind mount. The Dockerfile pins this to
 *     /app/state.
 *
 * Layout under STATE_DIR:
 *   .env
 *   .setup-complete
 *   data/backups/
 *   data/agents/          agent binaries the server built (per version) + manifest
 *   data/signing/         an uploaded code-signing keystore (owner-only; never served)
 *   public/uploads/       branding logo, etc.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const STATE_DIR = process.env.CHARON_STATE_DIR
  ? resolve(process.env.CHARON_STATE_DIR)
  : PROJECT_ROOT;

export const ENV_FILE = resolve(STATE_DIR, ".env");
export const SETUP_COMPLETE_MARKER = resolve(STATE_DIR, ".setup-complete");
export const BACKUP_DIR = resolve(STATE_DIR, "data", "backups");
export const UPLOADS_DIR = resolve(STATE_DIR, "public", "uploads");

// Endpoint-agent binaries. Like polaris, Charon compiles its Go agent in-app
// (src/services/agentBuildService.ts): each build lands under
// data/agents/<version>/ and data/agents/manifest.json names the files —
// with their SHA-256 — that may be served and deployed.
export const AGENT_DIST_DIR = resolve(STATE_DIR, "data", "agents");

/**
 * Where an uploaded code-signing keystore is stored (agentSigningService →
 * MANAGED_KEYSTORE_PATH). Deliberately NOT under UPLOADS_DIR: that directory
 * is served at /uploads/<file>, so a keystore placed there would be
 * downloadable by anyone who could guess the name. This directory is never
 * mounted by any static handler. Under STATE_DIR so it survives in-app
 * updates and container recreation like backups and agent binaries do.
 * (Ported from polaris.)
 */
export const SIGNING_DIR = resolve(STATE_DIR, "data", "signing");
