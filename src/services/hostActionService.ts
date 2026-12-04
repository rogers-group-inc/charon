/**
 * src/services/hostActionService.ts — ask root to do the few things the app may not (rule 18).
 *
 * The Charon service runs as the unprivileged `charon` user with NoNewPrivileges=true, so it
 * can neither sudo nor (without polkit) ask systemd to restart a unit. A privileged host
 * action is instead a REQUEST FILE: the app writes `<action>.request` into a spool directory
 * it owns, and a root-owned systemd path unit (deploy/systemd/charon-<action>.path) starts
 * the matching one-shot service, which does one fixed job:
 *
 *   restart      → systemctl restart --no-block charon.target
 *   nginx-apply  → validate + install the staged nginx site (deploy/scripts/charon-nginx-apply.sh)
 *
 * The request carries no command, path or argument — only an id echoed back in the result —
 * and the root side reads anything the app staged with the app's own privileges, so a symlink
 * planted in the spool can never make root read a file the app could not.
 *
 * The spool directory is read from the installed `.path` unit (its PathChanged= line), so the
 * app and the unit can never disagree about where to write. No unit = the action is not
 * available on this host (Docker, dev, an install from before rule 18): callers say so.
 */

import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";

export type HostAction = "restart" | "nginx-apply";

/** Where the installer puts the root units (overridable for tests). */
export function unitDir(): string {
  return process.env.CHARON_SYSTEMD_UNIT_DIR || "/etc/systemd/system";
}

/** Where the root services write results (systemd StateDirectory=charon-host-actions). */
export function resultDir(): string {
  return process.env.CHARON_HOST_ACTION_RESULT_DIR || "/var/lib/charon-host-actions";
}

export function pathUnitName(action: HostAction): string {
  return `charon-${action}.path`;
}

/** Pure: the file a `.path` unit watches (PathChanged= or PathModified=), or null. */
export function parseWatchedPath(unitText: string): string | null {
  for (const raw of unitText.split(/\r?\n/)) {
    const m = /^\s*Path(?:Changed|Modified)\s*=\s*(\S+)\s*$/.exec(raw);
    if (m && isAbsolute(m[1])) return m[1];
  }
  return null;
}

/** The request file for `action` as the installed unit watches it, or null when absent. */
export function requestFilePath(action: HostAction): string | null {
  try {
    return parseWatchedPath(readFileSync(join(unitDir(), pathUnitName(action)), "utf8"));
  } catch {
    return null;
  }
}

/** True when this host has the root unit for `action` and its spool directory exists. */
export function isHostActionAvailable(action: HostAction): boolean {
  const req = requestFilePath(action);
  return !!req && existsSync(dirname(req));
}

/** The spool directory for `action` (where staged payloads go), or null when unavailable. */
export function spoolDir(action: HostAction): string | null {
  const req = requestFilePath(action);
  return req ? dirname(req) : null;
}

/**
 * Write the request file for `action`. Returns the request id the root side echoes back in
 * its result. Throws when the action is not available on this host.
 */
export function requestHostAction(action: HostAction): string {
  const req = requestFilePath(action);
  if (!req || !existsSync(dirname(req))) {
    throw new Error(`host action "${action}" is not installed on this host (no ${pathUnitName(action)})`);
  }
  const id = randomUUID();
  // Write-then-rename: the unit fires on the completed file, never on a half-written one.
  const tmp = `${req}.${process.pid}.tmp`;
  writeFileSync(tmp, `${id}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, req);
  return id;
}

export interface HostActionResult {
  ok: boolean;
  exitCode: number;
  output: string;
}

/** Pure: parse a result file ("<id>\n<exit code>\n<output…>") if it answers `id`. */
export function parseResult(text: string, id: string): HostActionResult | null {
  const [rid, code, ...rest] = text.split("\n");
  if (rid?.trim() !== id) return null;
  const exitCode = Number.parseInt(code ?? "", 10);
  if (!Number.isFinite(exitCode)) return null;
  return { ok: exitCode === 0, exitCode, output: rest.join("\n").trim() };
}

/**
 * Wait for the root service's answer to request `id`. Resolves null on timeout (the unit
 * never ran — not installed, disabled, or rate-limited by systemd).
 */
export async function awaitHostActionResult(
  action: HostAction, id: string, timeoutMs = 30_000, pollMs = 250,
): Promise<HostActionResult | null> {
  const file = join(resultDir(), `${action}.result`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = parseResult(await readFile(file, "utf8"), id);
      if (r) return r;
    } catch { /* not written yet */ }
    await new Promise((res) => setTimeout(res, pollMs));
  }
  return null;
}
