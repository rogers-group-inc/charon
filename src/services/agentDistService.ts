/**
 * src/services/agentDistService.ts — the agent binaries on disk: the manifest
 * and the allowlist of what may be served or deployed.
 *
 * The server builds the Go agent itself (services/agentBuildService.ts), like
 * polaris: one static binary per OS × architecture under
 * data/agents/<version>/, and a manifest.json naming the current version. The
 * Charon Agent card (Integrations → Agents) lists them, the maintenance and
 * public binary routes serve them, and push deployment installs them;
 * cert-pin rotation lives on Server Settings → Web Server (certPinService).
 *
 * manifest.json shape (written atomically by the build):
 *   { "version": "0.2.0", "builtAt": "2026-01-01T00:00:00.000Z",
 *     "files": [ { "platform": "linux", "arch": "amd64",
 *                  "filename": "charon-agent-linux-amd64", "sha256": "…" } ] }
 *
 * `sha256` is load-bearing: push deployment selects only files that carry one
 * and the host checks it before installing (business rule 12). A file is
 * servable only when the manifest names it — the manifest IS the allowlist.
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { AGENT_DIST_DIR } from "../utils/paths.js";

export interface AgentFile {
  platform: string;
  arch: string;
  filename: string;
  sha256?: string;
}
export interface AgentManifest {
  version: string;
  /** ISO time the build finished. */
  builtAt?: string;
  /** True when the Windows binaries were code-signed, false when signing was on but failed. */
  signed?: boolean;
  files: AgentFile[];
}

/** A version directory name: the manifest's `version` is joined into a path. */
export const VERSION_RE = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

function manifestPath(): string {
  return resolve(AGENT_DIST_DIR, "manifest.json");
}

export function getManifest(): AgentManifest | null {
  try {
    if (!existsSync(manifestPath())) return null;
    const parsed = JSON.parse(readFileSync(manifestPath(), "utf-8"));
    // A manifest of another shape (hand-edited, or from another product) is
    // "no manifest", not a crash in every caller.
    if (!parsed || typeof parsed.version !== "string" || !VERSION_RE.test(parsed.version) || !Array.isArray(parsed.files)) return null;
    parsed.files = parsed.files.filter((f: any) => f && typeof f.filename === "string" && typeof f.platform === "string" && typeof f.arch === "string");
    return parsed;
  } catch {
    return null;
  }
}

/** Resolve a requested installer to an absolute path, or null if not allowed.
 *  Only files named in the manifest are servable (no path traversal). */
export function resolveInstaller(filename: string): string | null {
  const manifest = getManifest();
  if (!manifest) return null;
  if (/[\\/]/.test(filename) || filename.startsWith(".")) return null;
  const entry = manifest.files.find((f) => f.filename === filename);
  if (!entry) return null;
  const p = resolve(AGENT_DIST_DIR, manifest.version, filename);
  return existsSync(p) ? p : null;
}

/** List installers actually present on disk under the manifest version dir. */
export function listInstallers(): { manifest: AgentManifest | null; present: string[] } {
  const manifest = getManifest();
  let present: string[] = [];
  if (manifest) {
    const dir = resolve(AGENT_DIST_DIR, manifest.version);
    try { present = readdirSync(dir); } catch { present = []; }
  }
  return { manifest, present };
}
