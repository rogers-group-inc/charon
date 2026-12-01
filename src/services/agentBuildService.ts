/**
 * src/services/agentBuildService.ts — builds the Charon Agent on the server.
 *
 * Ported from polaris's agentBuildService. Drives the Build button on
 * Integrations → Agents and the boot-time auto-build (jobs/autoBuildAgents).
 * One build compiles the Go agent in `agent/` for all six OS × architecture
 * targets, serially, by invoking `go build` directly (no `make`).
 *
 * Lifecycle:
 *
 *   POST /server-settings/agents/build → startBuild()
 *       → returns at once; phases: preparing → building:linux-amd64 → …
 *         → signing (optional) → writing-manifest → complete
 *         (or → failed / cancelled at any step)
 *
 * The version stamped into the binaries, used as the directory name and
 * written to the manifest is `agent/VERSION` — NOT the app version: an app
 * release that does not touch `agent/` produces no new agent build.
 *
 * What differs from polaris, deliberately:
 *
 *   - Binaries are compiled into a private staging directory and only moved
 *     under data/agents/<version>/ once every target built. A failed or
 *     cancelled build therefore never leaves a half-replaced version on disk.
 *   - The manifest records each file's SHA-256 (after signing). Push
 *     deployment refuses a file without one and the host re-checks it
 *     (business rule 12), so the digest is computed here, from the bytes that
 *     will actually be served.
 *
 * State is in memory and per process: one active build plus a short FIFO
 * queue. The build runs wherever the request landed (or on the leader, for
 * the auto-build); the output directory is shared state on disk.
 *
 * No Go toolchain is a supported install shape, not an error: goAvailable()
 * reports it, the card says so, startBuild() refuses with a 409 — nothing
 * here runs at boot or throws at import.
 */

import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile, stat, readdir, rm } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DIST_DIR, STATE_DIR } from "../utils/paths.js";
import { AppError } from "../utils/errors.js";
import { truncate } from "../utils/text.js";
import { logger } from "../utils/logger.js";
import { prisma } from "../db.js";
import { logEvent } from "./eventService.js";
import { getManifest, VERSION_RE, type AgentManifest } from "./agentDistService.js";
import {
  getSigningConfigRaw, signingAvailability, signFile, recordSigningFailure,
  clearSigningFailure, SigningCancelledError,
} from "./agentSigningService.js";

const execFileAsync = promisify(execFile);

// ─── Agent source + version ───────────────────────────────────────────

/**
 * Where the agent's Go source lives: CHARON_AGENT_SRC_DIR when set, else
 * `agent/` beside the app (the same place in a git checkout and in the image,
 * which copies `agent/` to /app/agent). Null when there is no VERSION file
 * there — an install that shipped without the agent source.
 */
export function getAgentSourceDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  // An explicit override is the only place looked: silently falling back to
  // another directory would build something other than what was configured.
  const override = process.env.CHARON_AGENT_SRC_DIR?.trim();
  const candidates = override
    ? [resolvePath(override)]
    : [resolvePath(here, "..", "..", "agent"), resolvePath(process.cwd(), "agent")];
  for (const dir of candidates) {
    if (existsSync(resolvePath(dir, "VERSION")) && existsSync(resolvePath(dir, "go.mod"))) return dir;
  }
  return null;
}

/**
 * The agent's version: the contents of `agent/VERSION`. Read each time (one
 * tiny file) so an in-place update is seen without a restart. Null when the
 * source is absent or the file does not hold a plain version — the value is
 * used as a directory name and passed to the linker.
 */
export function getAgentVersion(): string | null {
  const dir = getAgentSourceDir();
  if (!dir) return null;
  try {
    const v = readFileSync(resolvePath(dir, "VERSION"), "utf-8").trim();
    return VERSION_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

// ─── Public types ─────────────────────────────────────────────────────

export const BUILD_PLATFORMS = [
  { os: "linux",   arch: "amd64" },
  { os: "linux",   arch: "arm64" },
  { os: "darwin",  arch: "amd64" },
  { os: "darwin",  arch: "arm64" },
  { os: "windows", arch: "amd64" },
  { os: "windows", arch: "arm64" },
] as const;

/** `charon-agent-<os>-<arch>[.exe]` — must match agentInstallScripts.agentBinaryFilename. */
export function buildOutputName(os: string, arch: string): string {
  return `charon-agent-${os}-${arch}${os === "windows" ? ".exe" : ""}`;
}

type BuildPhase =
  | "queued" | "preparing" | `building:${string}` | "signing" | "writing-manifest"
  | "complete" | "failed" | "cancelled";

interface BuildStep {
  platform: string;
  arch: string;
  status: "pending" | "running" | "success" | "failed";
  elapsedMs?: number;
  error?: string;
}

export interface BuildState {
  buildId: string;
  version: string;
  phase: BuildPhase;
  steps: BuildStep[];
  queuedAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
  goVersion?: string;
  error?: string;
  /** Username of the operator who triggered it, or "system:…" for automated. */
  actor: string;
  /** Set by cancelBuild(); the runner checks it between steps. */
  cancelled?: boolean;
  /** The running `go` / `java` child, for cancellation. Never serialized. */
  activeChild?: ChildProcess;
}

// ─── Module-local state ───────────────────────────────────────────────

/** Max waiting builds. Beyond this startBuild 409s. */
const QUEUE_DEPTH_LIMIT = 3;
/** Finished entries older than this are dropped from memory. */
const FINISHED_STATE_TTL_MS = 60 * 60 * 1000;
const STEP_TIMEOUT_MS = 5 * 60_000;

const buildStates: Map<string, BuildState> = new Map();
let currentBuildId: string | null = null;
const buildQueue: string[] = [];

class CancelledError extends Error {
  constructor() { super("Build cancelled"); this.name = "CancelledError"; }
}

// ─── Go detection ─────────────────────────────────────────────────────

/**
 * The Go minor line the agent build requires — the floor the running app
 * enforces. `agent/go.mod`'s `go` directive, the Dockerfile's golang stage and
 * deploy/install-rhel.sh state the same line; every operator-facing string
 * interpolates this constant rather than repeating the number.
 */
export const GO_MINIMUM = "1.26";

/** Parse the version out of `go version` output ("go version go1.26.3 linux/amd64" → "1.26.3"). */
export function parseGoVersion(raw: string): string | null {
  const m = String(raw).match(/go(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return m[3] === undefined ? `${m[1]}.${m[2]}` : `${m[1]}.${m[2]}.${m[3]}`;
}

/** Numeric, component-wise compare of dotted versions ("1.9" < "1.10"). Returns <0, 0, >0. */
export function compareVersions(a: string, b: string): number {
  const pa = String(a).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface GoAvailability {
  /** The `go` binary ran. */
  ok: boolean;
  /** Raw `go version` output, for display. */
  version?: string;
  /** Minor line, e.g. "1.26". Absent when unparseable. */
  track?: string;
  /** False only when the version parsed AND is below GO_MINIMUM. */
  meetsMinimum?: boolean;
  error?: string;
}

/** Decide from `go version` output. Pure — the probe below is the only I/O. */
export function evaluateGoVersion(raw: string): GoAvailability {
  const versionNumber = parseGoVersion(raw);
  const track = versionNumber ? versionNumber.split(".").slice(0, 2).join(".") : undefined;
  // An UNPARSEABLE version is treated as meeting the minimum, on purpose:
  // refusing to build on a `devel` toolchain we failed to recognize is a worse
  // outcome than letting the compiler speak for itself.
  const meetsMinimum = track ? compareVersions(track, GO_MINIMUM) >= 0 : true;
  return { ok: true, version: raw.trim(), track, meetsMinimum };
}

/**
 * Probe the host's Go toolchain. Not cached: Go can be installed without
 * restarting Charon, and "install Go and reload" should just work.
 */
export async function goAvailable(): Promise<GoAvailability> {
  try {
    const { stdout } = await execFileAsync("go", ["version"], { timeout: 5_000 });
    return evaluateGoVersion(stdout);
  } catch (err: any) {
    return { ok: false, meetsMinimum: false, error: err?.code === "ENOENT" ? "go not found on PATH" : (err?.message ?? "go not found on PATH") };
  }
}

/** The environment every `go` child runs in. */
function goEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const cache = resolvePath(STATE_DIR, "data", ".cache");
  return {
    ...process.env,
    // The service user's home may not exist or may be hidden from the unit
    // (ProtectHome); Go wants a writable one even though both caches are set
    // explicitly below.
    HOME: STATE_DIR,
    GOCACHE: process.env.GOCACHE || resolvePath(cache, "go-build"),
    // An image may ship a pre-populated module cache (GOMODCACHE in its
    // environment) so the build needs no network; otherwise keep one in state.
    GOMODCACHE: process.env.GOMODCACHE || resolvePath(cache, "go-mod"),
    // Never let `go` download a different toolchain behind the operator's back.
    GOTOOLCHAIN: process.env.GOTOOLCHAIN ?? "local",
    ...extra,
  };
}

// ─── Build kickoff ────────────────────────────────────────────────────

export interface StartBuildResult {
  buildId: string;
  version: string;
  /** 0 = running now; 1..N = queued at that position. */
  queuePosition: number;
}

/**
 * Start (or queue) a build. Every refusal is an AppError the route can return
 * as is: 409 for "this server cannot build right now", with a complete
 * sentence saying what to do.
 */
export async function startBuild(input: { actor: string }): Promise<StartBuildResult> {
  const version = getAgentVersion();
  if (!version) {
    throw new AppError(409, "The agent source (agent/ with a VERSION file) is not present on this Charon server, so there is nothing to build.");
  }
  const go = await goAvailable();
  if (!go.ok) {
    throw new AppError(409, `Go is not installed on this Charon server (${go.error ?? "go not found on PATH"}). Install Go ${GO_MINIMUM} or newer and try again.`);
  }
  if (go.meetsMinimum === false) {
    throw new AppError(409, `Go ${go.track ?? "(unknown)"} is installed on this Charon server, but building the agent requires Go ${GO_MINIMUM} or newer. Upgrade the toolchain and try again.`);
  }
  if (buildQueue.length >= QUEUE_DEPTH_LIMIT) {
    throw new AppError(409, `The build queue is full (${QUEUE_DEPTH_LIMIT} already waiting). Wait for one to finish.`);
  }

  const buildId = randomUUID();
  const state: BuildState = {
    buildId,
    version,
    phase: "queued",
    steps: BUILD_PLATFORMS.map((p) => ({ platform: p.os, arch: p.arch, status: "pending" })),
    queuedAt: new Date(),
    goVersion: go.version,
    actor: input.actor,
  };
  buildStates.set(buildId, state);

  // Synchronous between the check and the mutation, so two concurrent
  // requests cannot both decide to run immediately.
  if (currentBuildId === null && buildQueue.length === 0) {
    activateBuild(buildId);
    await logEvent({ action: "agent.build.started", actor: input.actor, resourceType: "agent-build", resourceId: buildId, resourceName: version, message: `Agent build v${version} started`, details: { buildId, goVersion: go.version } });
    return { buildId, version, queuePosition: 0 };
  }
  buildQueue.push(buildId);
  const queuePosition = buildQueue.length;
  await logEvent({ action: "agent.build.queued", actor: input.actor, resourceType: "agent-build", resourceId: buildId, resourceName: version, message: `Agent build v${version} queued (position ${queuePosition})`, details: { buildId, queuePosition } });
  return { buildId, version, queuePosition };
}

function activateBuild(buildId: string): void {
  const state = buildStates.get(buildId);
  if (!state) return;
  // agent/VERSION may have moved while this build waited; build what is there now.
  state.version = getAgentVersion() ?? state.version;
  state.phase = "preparing";
  state.startedAt = new Date();
  currentBuildId = buildId;
  setImmediate(() => {
    runBuild(buildId).catch((err) => logger.error({ err, buildId }, "Agent build crashed unexpectedly"));
  });
}

// ─── Build runner ─────────────────────────────────────────────────────

async function runBuild(buildId: string): Promise<void> {
  const state = buildStates.get(buildId);
  if (!state) {
    currentBuildId = null;
    advanceQueue();
    return;
  }
  const stagingDir = resolvePath(AGENT_DIST_DIR, `.build-${buildId}`);
  try {
    await doRun(state, stagingDir);
  } catch (err: any) {
    state.finishedAt = new Date();
    if (err instanceof CancelledError) {
      // cancelBuild() already wrote agent.build.cancelled.
      state.phase = "cancelled";
      state.error = state.error ?? "Build cancelled";
    } else {
      state.phase = "failed";
      state.error = err?.message ?? String(err);
      await logEvent({ level: "warning", action: "agent.build.failed", actor: state.actor, resourceType: "agent-build", resourceId: buildId, resourceName: state.version, message: `Agent build v${state.version} failed: ${state.error}`, details: { buildId, error: state.error } }).catch(() => {});
    }
  } finally {
    state.activeChild = undefined;
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    currentBuildId = null;
    advanceQueue();
    gcFinishedStates();
  }
}

/** Run one `go` command, parking the child on the state so cancelBuild() can stop it. */
function runGo(state: BuildState, args: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = execFile("go", args, { cwd, timeout: STEP_TIMEOUT_MS, env: goEnv(extraEnv), maxBuffer: 8 * 1024 * 1024 }, (err, _stdout, stderr) => {
      state.activeChild = undefined;
      if (!err) return resolve();
      if (state.cancelled) return reject(new CancelledError());
      (err as any).stderr = stderr;
      reject(err);
    });
    state.activeChild = child;
  });
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("error", reject).on("data", (c) => hash.update(c)).on("end", () => resolve(hash.digest("hex")));
  });
}

async function doRun(state: BuildState, stagingDir: string): Promise<void> {
  const agentSourceDir = getAgentSourceDir();
  if (!agentSourceDir) throw new AppError(500, "The agent source directory is not present on this server");
  if (!VERSION_RE.test(state.version)) throw new AppError(500, "agent/VERSION does not hold a plain version");

  // Phase: preparing. A staging directory left by a build that died with the
  // process is dead weight; only one build runs at a time, so any other one
  // found here is stale.
  try {
    for (const e of await readdir(AGENT_DIST_DIR, { withFileTypes: true })) {
      if (e.isDirectory() && e.name.startsWith(".build-") && resolvePath(AGENT_DIST_DIR, e.name) !== stagingDir) {
        await rm(resolvePath(AGENT_DIST_DIR, e.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch { /* data/agents does not exist yet */ }
  await mkdir(stagingDir, { recursive: true });
  await mkdir(resolvePath(STATE_DIR, "data", ".cache"), { recursive: true });

  // Resolve module dependencies first. `go mod download` only reads the
  // source (unlike `go mod tidy`) and is a fast no-op against a warm module
  // cache; against a cold one it needs the network, and failing HERE gives a
  // clear "no access to the module proxy" instead of six compiler errors.
  if (state.cancelled) throw new CancelledError();
  try {
    await runGo(state, ["mod", "download"], agentSourceDir);
  } catch (err: any) {
    if (err instanceof CancelledError) throw err;
    throw new AppError(500, `go mod download failed: ${truncate(err?.stderr || err?.message || String(err), 600)}`);
  }

  // Build each platform serially: parallel builds thrash the shared GOCACHE.
  for (let i = 0; i < BUILD_PLATFORMS.length; i++) {
    if (state.cancelled) throw new CancelledError();
    const { os, arch } = BUILD_PLATFORMS[i];
    const step = state.steps[i];
    state.phase = `building:${os}-${arch}`;
    step.status = "running";
    const started = Date.now();
    try {
      await runGo(state, [
        "build", "-trimpath",
        `-ldflags=-s -w -X main.version=${state.version}`,
        "-o", resolvePath(stagingDir, buildOutputName(os, arch)),
        "./cmd/charon-agent",
      ], agentSourceDir, { CGO_ENABLED: "0", GOOS: os, GOARCH: arch });
      step.status = "success";
      step.elapsedMs = Date.now() - started;
    } catch (err: any) {
      step.status = "failed";
      step.elapsedMs = Date.now() - started;
      if (err instanceof CancelledError) throw err;
      step.error = truncate(err?.stderr || err?.message || String(err), 800);
      throw new AppError(500, `go build failed for ${os}/${arch}: ${step.error}`);
    }
  }

  // Phase: signing (opt-in, fail-open). Before hashing: the manifest digest
  // must describe the bytes that are served.
  const signed = await signWindowsBinaries(state, stagingDir);
  if (state.cancelled) throw new CancelledError();

  // Phase: writing-manifest. Hash, publish the files, then swap the manifest.
  state.phase = "writing-manifest";
  const files: AgentManifest["files"] = [];
  for (const { os, arch } of BUILD_PLATFORMS) {
    const filename = buildOutputName(os, arch);
    files.push({ platform: os, arch, filename, sha256: await sha256File(resolvePath(stagingDir, filename)) });
  }
  const versionDir = resolvePath(AGENT_DIST_DIR, state.version);
  await mkdir(versionDir, { recursive: true });
  for (const f of files) await rename(resolvePath(stagingDir, f.filename), resolvePath(versionDir, f.filename));

  const manifest: AgentManifest = { version: state.version, builtAt: new Date().toISOString(), files };
  if (signed !== "disabled") manifest.signed = signed;
  const manifestPath = resolvePath(AGENT_DIST_DIR, "manifest.json");
  await writeFile(manifestPath + ".tmp", JSON.stringify(manifest, null, 2) + "\n", { encoding: "utf-8" });
  await rename(manifestPath + ".tmp", manifestPath);

  // Phase: complete
  state.phase = "complete";
  state.finishedAt = new Date();
  await logEvent({
    action: "agent.build.completed", actor: state.actor, resourceType: "agent-build", resourceId: state.buildId, resourceName: state.version,
    message: `Agent build v${state.version} completed`,
    details: {
      buildId: state.buildId,
      totalElapsedMs: state.finishedAt.getTime() - (state.startedAt ?? state.queuedAt).getTime(),
      platforms: state.steps.map((s) => ({ platform: s.platform, arch: s.arch, elapsedMs: s.elapsedMs })),
      signed,
    },
  });

  // Best-effort: with the new version published, drop versions beyond the
  // keep window. A failure here does not fail the build.
  void (async () => {
    try {
      const r = await pruneOldAgentVersions();
      if (r.removed.length > 0) {
        const bytes = r.removed.reduce((n, e) => n + e.bytes, 0);
        await logEvent({ action: "agent.versions.pruned", actor: state.actor, resourceType: "agent-build", message: `Pruned ${r.removed.length} old agent version(s), freed ${(bytes / (1024 * 1024)).toFixed(1)} MiB`, details: { removed: r.removed, trigger: "post-build" } });
      }
    } catch (err) {
      logger.warn({ err }, "Post-build prune failed");
    }
  })();

  // Auto-upgrade (opt-in, default OFF; ported from polaris). Reached only after
  // the manifest swap above — a failed or cancelled build never gets here, so
  // an upgrade can only ever target bytes that were actually published.
  // Fire-and-forget: the build's "complete" must not wait on the fleet.
  //
  // Scale: upgradeAllOutdated() selects ids + versions only, flips the outdated
  // rows to "upgrading" in ONE updateMany, then runs them BULK_POOL (5) at a
  // time. 100 agents ≈ 20 rounds; 2000 agents ≈ 400 rounds, i.e. hours, never
  // 2000 concurrent SSH / WinRM sessions. A second build during that window
  // re-enters here, but rows already "upgrading" are not selected again.
  void (async () => {
    try {
      const { AGENT_AUTO_UPGRADE_SETTING_KEY, upgradeAllOutdated } = await import("./agentDeployService.js");
      const row = await prisma.setting.findUnique({ where: { key: AGENT_AUTO_UPGRADE_SETTING_KEY } });
      if ((row?.value as { enabled?: unknown } | null)?.enabled !== true) return;
      const r = await upgradeAllOutdated("system:auto-upgrade-on-new-build");
      await logEvent({
        level: r.started > 0 ? "warning" : "info",
        action: "agent.upgrade_all_auto_kickoff", actor: "system:auto-upgrade-on-new-build",
        resourceType: "agent-build", resourceId: state.buildId, resourceName: state.version,
        message: `Auto-upgrade after build v${state.version}: ${r.started} agent(s) started, ${r.current} already current`,
        details: { buildId: state.buildId, targetVersion: r.targetVersion, started: r.started, current: r.current, builtBy: state.actor },
      });
    } catch (err) {
      logger.warn({ err }, "Post-build auto-upgrade failed to start");
    }
  })();
}

// ─── Windows binary signing (optional) ────────────────────────────────

/**
 * Sign the Windows binaries in place, one step each. Returns what the manifest
 * and the completed Event record: "disabled", true (all signed) or false (at
 * least one failed — fail-open, the build continues unsigned). Only
 * cancellation propagates.
 */
async function signWindowsBinaries(state: BuildState, dir: string): Promise<"disabled" | boolean> {
  const cfg = await getSigningConfigRaw();
  if (!cfg.enabled) return "disabled";
  if (state.cancelled) throw new CancelledError();

  state.phase = "signing";
  const failures: Array<{ file: string; error: string }> = [];
  const avail = await signingAvailability(cfg);
  if (!avail.ok) {
    const error = truncate(avail.error ?? "signing unavailable", 800);
    state.steps.push({ platform: "sign", arch: "windows", status: "failed", error });
    failures.push({ file: "(preflight)", error });
  } else {
    for (const { os, arch } of BUILD_PLATFORMS) {
      if (os !== "windows") continue;
      if (state.cancelled) throw new CancelledError();
      const filename = buildOutputName(os, arch);
      const step: BuildStep = { platform: "sign", arch: `${os}-${arch}`, status: "running" };
      state.steps.push(step);
      const started = Date.now();
      try {
        await signFile(state, { jarPath: avail.jarPath!, keystorePath: cfg.keystorePath, keystorePassword: cfg.keystorePassword, alias: cfg.alias || undefined, tsaUrl: cfg.tsaUrl, filePath: resolvePath(dir, filename) });
        step.status = "success";
        step.elapsedMs = Date.now() - started;
      } catch (err: any) {
        step.elapsedMs = Date.now() - started;
        step.status = "failed";
        if (err instanceof SigningCancelledError) {
          step.error = "cancelled";
          throw new CancelledError();
        }
        step.error = truncate(err?.message ?? String(err), 800);
        failures.push({ file: filename, error: step.error });
      }
    }
  }

  if (failures.length === 0) {
    await clearSigningFailure().catch(() => {});
    await logEvent({ action: "agent.build.signed", actor: state.actor, resourceType: "agent-build", resourceId: state.buildId, resourceName: state.version, message: `Agent Windows binaries v${state.version} signed`, details: { buildId: state.buildId } });
    return true;
  }
  await recordSigningFailure({ at: new Date().toISOString(), buildId: state.buildId, version: state.version, files: failures.map((f) => f.file), error: failures[0].error })
    .catch((err) => logger.warn({ err }, "Failed to persist the signing-failure stamp"));
  await logEvent({ level: "warning", action: "agent.build.sign_failed", actor: state.actor, resourceType: "agent-build", resourceId: state.buildId, resourceName: state.version, message: `Agent build v${state.version}: code signing failed — the Windows binaries ship UNSIGNED (${failures.map((f) => f.file).join(", ")})`, details: { buildId: state.buildId, failures } });
  return false;
}

// ─── Cancel + queue ───────────────────────────────────────────────────

/**
 * Cancel a build: a queued one is removed; a running one has its child
 * stopped (SIGTERM, then SIGKILL after 5 s). 404 for an unknown id, 409 for
 * one that already finished.
 */
export async function cancelBuild(buildId: string, actor: string): Promise<void> {
  const state = buildStates.get(buildId);
  if (!state) throw new AppError(404, "Build not found");
  if (state.phase === "complete" || state.phase === "failed" || state.phase === "cancelled") {
    throw new AppError(409, "The build already finished");
  }
  const wasQueued = state.phase === "queued";
  if (wasQueued) {
    const idx = buildQueue.indexOf(buildId);
    if (idx >= 0) buildQueue.splice(idx, 1);
    state.phase = "cancelled";
    state.error = "Cancelled while queued";
    state.finishedAt = new Date();
  } else {
    state.cancelled = true;
    state.error = "Build cancelled";
  }
  await logEvent({ action: "agent.build.cancelled", actor, resourceType: "agent-build", resourceId: buildId, resourceName: state.version, message: `Agent build v${state.version} cancelled${wasQueued ? " (was queued)" : ""}`, details: { buildId, wasQueued } });
  if (wasQueued) return;

  const child = state.activeChild;
  if (child && !child.killed) {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    setTimeout(() => {
      if (!child.killed) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
    }, 5_000).unref();
  }
}

function advanceQueue(): void {
  const nextId = buildQueue.shift();
  if (!nextId) return;
  const state = buildStates.get(nextId);
  if (!state) { advanceQueue(); return; }
  void logEvent({ action: "agent.build.started", actor: state.actor, resourceType: "agent-build", resourceId: nextId, resourceName: state.version, message: `Agent build v${state.version} started (was queued)`, details: { buildId: nextId } }).catch(() => {});
  activateBuild(nextId);
}

function gcFinishedStates(): void {
  const cutoff = Date.now() - FINISHED_STATE_TTL_MS;
  for (const [id, state] of buildStates) {
    if (id === currentBuildId || buildQueue.includes(id)) continue;
    if (state.finishedAt && state.finishedAt.getTime() < cutoff) buildStates.delete(id);
  }
}

// ─── Read helpers ─────────────────────────────────────────────────────

function publicView(state: BuildState | null | undefined): BuildState | null {
  if (!state) return null;
  const { activeChild: _drop, ...rest } = state;
  return rest as BuildState;
}

export function getBuild(buildId: string): BuildState | null {
  return publicView(buildStates.get(buildId));
}

/** The active build and the queue, for the card to rehydrate after a reload. */
export function getCurrentBuildAndQueue(): { current: BuildState | null; queue: BuildState[] } {
  return {
    current: currentBuildId ? publicView(buildStates.get(currentBuildId)) : null,
    queue: buildQueue.map((id) => publicView(buildStates.get(id))).filter((s): s is BuildState => !!s),
  };
}

/** Tests only: forget every build. */
export function __resetBuildStateForTests(): void {
  buildStates.clear();
  buildQueue.length = 0;
  currentBuildId = null;
}

// ─── Inventory ────────────────────────────────────────────────────────

export interface InventoryResult {
  /** The agent source is on this server (agent/ with VERSION + go.mod). */
  sourcePresent: boolean;
  /** agent/VERSION — what a build would produce. Null without the source. */
  sourceVersion: string | null;
  goAvailable: boolean;
  goVersion?: string;
  goError?: string;
  /** Go is present but below GO_MINIMUM. */
  goTooOld: boolean;
  /** The floor the build enforces, so the UI never hardcodes the number. */
  goMinimum: string;
  /** A build can start right now. */
  canBuild: boolean;
  manifest: AgentManifest | null;
  /** True when the manifest version differs from agent/VERSION. */
  stale: boolean;
  files: Array<{ platform: string; arch: string; filename: string; present: boolean; sizeBytes?: number; /** ISO mtime of the published file ("Built"). */ mtime?: string; sha256?: string }>;
  /** Version directories other than the manifest's. */
  oldVersions: Array<{ version: string; bytes: number }>;
  signing: { enabled: boolean; ok: boolean; error?: string; lastFailure: { at: string; version: string; error: string } | null };
}

async function dirBytes(dir: string): Promise<number> {
  let bytes = 0;
  try {
    for (const f of await readdir(dir, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      try { bytes += (await stat(resolvePath(dir, f.name))).size; } catch { /* raced with rm */ }
    }
  } catch { /* gone */ }
  return bytes;
}

/** What is available right now: toolchain, source version, manifest, files on disk. */
export async function getInventory(): Promise<InventoryResult> {
  const go = await goAvailable();
  const sourceVersion = getAgentVersion();
  const sourcePresent = getAgentSourceDir() !== null;
  const manifest = getManifest();

  const files: InventoryResult["files"] = [];
  for (const { os, arch } of BUILD_PLATFORMS) {
    const filename = buildOutputName(os, arch);
    const entry = manifest?.files.find((f) => f.filename === filename);
    let present = false, sizeBytes: number | undefined, mtime: string | undefined;
    if (manifest && entry) {
      try {
        const st = await stat(resolvePath(AGENT_DIST_DIR, manifest.version, filename));
        sizeBytes = st.size;
        mtime = st.mtime.toISOString();
        present = true;
      } catch { /* listed but missing */ }
    }
    files.push({ platform: os, arch, filename, present, sizeBytes, mtime, sha256: entry?.sha256 });
  }

  const oldVersions: InventoryResult["oldVersions"] = [];
  try {
    for (const e of await readdir(AGENT_DIST_DIR, { withFileTypes: true })) {
      if (!e.isDirectory() || !VERSION_RE.test(e.name) || e.name === manifest?.version) continue;
      oldVersions.push({ version: e.name, bytes: await dirBytes(resolvePath(AGENT_DIST_DIR, e.name)) });
    }
  } catch { /* no data/agents yet */ }

  const { getSigningAlert } = await import("./agentSigningService.js");
  const signingCfg = await getSigningConfigRaw();
  const signingState = signingCfg.enabled ? await signingAvailability(signingCfg) : null;
  const alert = signingCfg.enabled ? (await getSigningAlert()).failure : null;

  const goTooOld = go.ok && go.meetsMinimum === false;
  return {
    sourcePresent,
    sourceVersion,
    goAvailable: go.ok,
    goVersion: go.version,
    goError: go.error,
    goTooOld,
    goMinimum: GO_MINIMUM,
    canBuild: sourceVersion !== null && go.ok && !goTooOld,
    manifest,
    stale: !!manifest && sourceVersion !== null && manifest.version !== sourceVersion,
    files,
    oldVersions,
    signing: {
      enabled: signingCfg.enabled,
      ok: signingState?.ok ?? false,
      error: signingState?.error,
      lastFailure: alert ? { at: alert.at, version: alert.version, error: alert.error } : null,
    },
  };
}

// ─── Per-version cleanup ──────────────────────────────────────────────
//
// data/agents/ gains one directory per built version (six binaries, tens of
// MB). A version directory is deletable iff it is NOT the manifest's version,
// NOT the version a live push deployment last installed (kept so "what is on
// that host" stays answerable from disk), and NOT within the most recent N
// by mtime (default 3; CHARON_AGENT_KEEP_VERSIONS).

export interface PruneResult {
  scanned: number;
  protected: Array<{ version: string; reason: "current" | "in-use" | "keep-last-n" }>;
  keepLastN: number;
  removed: Array<{ version: string; bytes: number }>;
}

export function keepLastN(): number {
  const n = Number.parseInt(process.env.CHARON_AGENT_KEEP_VERSIONS ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

export async function pruneOldAgentVersions(): Promise<PruneResult> {
  const keep = keepLastN();
  const current = getManifest()?.version ?? null;

  // One grouped query — never a row per deployment (2000 endpoints).
  let inUse: Set<string>;
  try {
    const rows = await prisma.agentDeployment.groupBy({ by: ["agentVersion"], where: { status: { notIn: ["uninstalled", "failed"] }, agentVersion: { not: null } } });
    inUse = new Set(rows.map((r) => r.agentVersion).filter((v): v is string => !!v));
  } catch {
    // Cannot tell what is in use: fail closed and remove nothing.
    return { scanned: 0, protected: [], keepLastN: keep, removed: [] };
  }

  const dirs: Array<{ name: string; path: string; mtimeMs: number }> = [];
  try {
    for (const e of await readdir(AGENT_DIST_DIR, { withFileTypes: true })) {
      if (!e.isDirectory() || !VERSION_RE.test(e.name)) continue;
      const p = resolvePath(AGENT_DIST_DIR, e.name);
      try { dirs.push({ name: e.name, path: p, mtimeMs: (await stat(p)).mtimeMs }); } catch { /* raced */ }
    }
  } catch {
    return { scanned: 0, protected: [], keepLastN: keep, removed: [] };
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recent = new Set(dirs.slice(0, keep).map((d) => d.name));

  const reasons = new Map<string, "current" | "in-use" | "keep-last-n">();
  for (const d of dirs) {
    if (inUse.has(d.name)) reasons.set(d.name, "in-use");
    else if (d.name === current) reasons.set(d.name, "current");
    else if (recent.has(d.name)) reasons.set(d.name, "keep-last-n");
  }

  const removed: PruneResult["removed"] = [];
  for (const d of dirs) {
    if (reasons.has(d.name)) continue;
    const bytes = await dirBytes(d.path);
    try {
      await rm(d.path, { recursive: true, force: true });
      removed.push({ version: d.name, bytes });
    } catch (err) {
      logger.warn({ err, version: d.name }, "Failed to remove an old agent version directory");
    }
  }
  return {
    scanned: dirs.length,
    protected: [...reasons.entries()].map(([version, reason]) => ({ version, reason })),
    keepLastN: keep,
    removed,
  };
}
