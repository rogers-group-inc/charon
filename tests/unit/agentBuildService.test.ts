/**
 * tests/unit/agentBuildService.test.ts — the in-app agent build.
 *
 * `go` itself is never run here: the pure pieces (version parsing, the Go
 * floor) are tested directly, and the build / prune paths run against a temp
 * data directory with child_process mocked, so the assertions are about what
 * Charon does around the compiler — the argv it passes, the staging →
 * publish order, the manifest (with a SHA-256 per file), and what a failed or
 * refused build leaves behind.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const h = vi.hoisted(() => {
  // Hoisted above the imports, so no node: modules here — plain strings only.
  const sep = process.platform === "win32" ? "\\" : "/";
  const tmp = process.env.TEMP || process.env.TMPDIR || "/tmp";
  const root = `${tmp}${sep}charon-build-${process.pid}-${Date.now()}`;
  return {
    root,
    dist: [root, "data", "agents"].join(sep),
    src: [root, "agent"].join(sep),
    goVersion: "go version go1.26.3 linux/amd64" as string | null,
    failOn: null as string | null,
    calls: [] as Array<{ args: string[]; env: Record<string, string>; cwd: string }>,
    events: [] as any[],
    groupBy: vi.fn(async () => [] as Array<{ agentVersion: string | null }>),
    signing: { enabled: false },
    autoUpgrade: null as unknown,
    upgradeAll: vi.fn(async (_actor: string) => ({ started: 3, current: 1, targetVersion: "0.2.0" })),
  };
});

vi.mock("../../src/utils/paths.js", () => ({ STATE_DIR: h.root, AGENT_DIST_DIR: h.dist }));
vi.mock("../../src/db.js", () => ({
  prisma: {
    agentDeployment: { groupBy: h.groupBy },
    setting: { findUnique: vi.fn(async ({ where }: any) => (where.key === "agent.autoUpgradeOnNewBuild" && h.autoUpgrade !== null ? { value: h.autoUpgrade } : null)) },
  },
}));
vi.mock("../../src/services/agentDeployService.js", () => ({ AGENT_AUTO_UPGRADE_SETTING_KEY: "agent.autoUpgradeOnNewBuild", upgradeAllOutdated: h.upgradeAll }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async (e: any) => { h.events.push(e); }) }));
vi.mock("../../src/services/agentSigningService.js", () => ({
  getSigningConfigRaw: vi.fn(async () => ({ enabled: h.signing.enabled, keystorePath: "", keystorePassword: "", alias: "", tsaUrl: "" })),
  signingAvailability: vi.fn(async () => ({ ok: false, enabled: true, error: "Java runtime not found on PATH" })),
  signFile: vi.fn(),
  recordSigningFailure: vi.fn(async () => {}),
  clearSigningFailure: vi.fn(async () => {}),
  getSigningAlert: vi.fn(async () => ({ failure: null })),
  SigningCancelledError: class extends Error {},
}));

// A fake `go`: `go version` answers h.goVersion (ENOENT when null); `go build`
// writes a recognisable file at -o, or fails for the platform in h.failOn.
vi.mock("node:child_process", async () => {
  const { writeFileSync: write } = await import("node:fs");
  const execFile = (cmd: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === "function" ? opts : cb;
    const o = typeof opts === "function" ? {} : opts;
    const child = { killed: false, kill() { this.killed = true; return true; } };
    setImmediate(() => {
      if (cmd !== "go") return done(Object.assign(new Error("ENOENT"), { code: "ENOENT" }), "", "");
      if (args[0] === "version") {
        if (h.goVersion === null) return done(Object.assign(new Error("spawn go ENOENT"), { code: "ENOENT" }), "", "");
        return done(null, h.goVersion + "\n", "");
      }
      h.calls.push({ args, env: o?.env ?? {}, cwd: o?.cwd });
      if (args[0] === "build") {
        const target = `${o.env.GOOS}-${o.env.GOARCH}`;
        if (h.failOn === target) return done(new Error("exit status 1"), "", "./main.go:1: syntax error");
        write(args[args.indexOf("-o") + 1], `binary for ${target}`);
      }
      done(null, "", "");
    });
    return child;
  };
  // promisify(execFile) must resolve { stdout, stderr } like the real one.
  (execFile as any)[Symbol.for("nodejs.util.promisify.custom")] = (cmd: string, args: string[], opts: any) =>
    new Promise((resolve, reject) => execFile(cmd, args, opts, (err: any, stdout: string, stderr: string) => err ? reject(err) : resolve({ stdout, stderr })));
  return { execFile, default: { execFile } };
});

import {
  parseGoVersion, compareVersions, evaluateGoVersion, GO_MINIMUM, buildOutputName, BUILD_PLATFORMS,
  goAvailable, getAgentVersion, getAgentSourceDir, startBuild, getBuild, getCurrentBuildAndQueue,
  cancelBuild, getInventory, pruneOldAgentVersions, keepLastN, __resetBuildStateForTests,
} from "../../src/services/agentBuildService.js";
import { agentBinaryFilename, selectAgentBinary } from "../../src/services/agentInstallScripts.js";

function reset(version: string | null = "0.2.0") {
  rmSync(h.root, { recursive: true, force: true });
  mkdirSync(h.root, { recursive: true });
  if (version !== null) {
    mkdirSync(h.src, { recursive: true });
    writeFileSync(join(h.src, "VERSION"), version + "\n");
    writeFileSync(join(h.src, "go.mod"), "module github.com/charon/agent\n\ngo 1.26.0\n");
  }
  h.goVersion = "go version go1.26.3 linux/amd64";
  h.failOn = null;
  h.calls.length = 0;
  h.events.length = 0;
  h.signing.enabled = false;
  h.autoUpgrade = null;
  h.upgradeAll.mockClear();
  h.groupBy.mockReset();
  h.groupBy.mockResolvedValue([]);
  __resetBuildStateForTests();
  process.env.CHARON_AGENT_SRC_DIR = h.src;
  delete process.env.CHARON_AGENT_KEEP_VERSIONS;
  delete process.env.GOMODCACHE;
  delete process.env.GOCACHE;
}

async function waitForBuild(buildId: string) {
  for (let i = 0; i < 400; i++) {
    const b = getBuild(buildId);
    if (b && ["complete", "failed", "cancelled"].includes(b.phase)) {
      // let the finally block (staging cleanup) and the post-build prune settle
      await new Promise((r) => setTimeout(r, 30));
      return b;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("build did not finish");
}

beforeEach(() => reset());
afterAll(() => { rmSync(h.root, { recursive: true, force: true }); delete process.env.CHARON_AGENT_SRC_DIR; });

describe("Go version handling", () => {
  it("parses every shape `go version` prints", () => {
    expect(parseGoVersion("go version go1.26.3 linux/amd64")).toBe("1.26.3");
    expect(parseGoVersion("go version go1.26 windows/amd64")).toBe("1.26");
    expect(parseGoVersion("go version go1.27rc1 linux/arm64")).toBe("1.27");
    expect(parseGoVersion("go version devel +abc123")).toBeNull();
  });

  it("compares numerically, not lexically", () => {
    expect(compareVersions("1.9", "1.10")).toBeLessThan(0);
    expect(compareVersions("1.26", "1.26")).toBe(0);
    expect(compareVersions("1.26.3", "1.26")).toBeGreaterThan(0);
  });

  it("enforces the floor, and lets an unrecognised toolchain through", () => {
    expect(evaluateGoVersion("go version go1.26.0 linux/amd64").meetsMinimum).toBe(true);
    expect(evaluateGoVersion("go version go1.30.1 linux/amd64").meetsMinimum).toBe(true);
    expect(evaluateGoVersion("go version go1.25.9 linux/amd64")).toMatchObject({ ok: true, track: "1.25", meetsMinimum: false });
    expect(evaluateGoVersion("go version devel +abc").meetsMinimum).toBe(true);
    expect(GO_MINIMUM).toBe("1.26");
  });

  it("the floor matches agent/go.mod", () => {
    const gomod = readFileSync(join(process.cwd(), "agent", "go.mod"), "utf8");
    const m = /^go (\d+\.\d+)/m.exec(gomod);
    expect(m?.[1]).toBe(GO_MINIMUM);
  });

  it("reports a missing toolchain instead of throwing", async () => {
    h.goVersion = null;
    await expect(goAvailable()).resolves.toMatchObject({ ok: false, meetsMinimum: false, error: "go not found on PATH" });
  });
});

describe("agent source", () => {
  it("reads agent/VERSION, and the real one is a plain version", () => {
    expect(getAgentVersion()).toBe("0.2.0");
    expect(getAgentSourceDir()).toBe(h.src);
    expect(readFileSync(join(process.cwd(), "agent", "VERSION"), "utf8").trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("refuses a VERSION that is not a plain version — it becomes a directory name and a linker flag", () => {
    for (const bad of ["../../etc", "1.0.0 -X main.x=y", "", "v1.2.3", "1.2"]) {
      writeFileSync(join(h.src, "VERSION"), bad);
      expect(getAgentVersion()).toBeNull();
    }
  });

  it("names outputs exactly as the install scripts select them", () => {
    for (const { os, arch } of BUILD_PLATFORMS) expect(buildOutputName(os, arch)).toBe(agentBinaryFilename(os, arch));
    expect(BUILD_PLATFORMS).toHaveLength(6);
  });
});

describe("startBuild refusals", () => {
  it("409s with a sentence when the source, or Go, is missing or too old — and builds nothing", async () => {
    h.goVersion = null;
    await expect(startBuild({ actor: "alice" })).rejects.toMatchObject({ httpStatus: 409, message: expect.stringContaining("Go is not installed") });
    h.goVersion = "go version go1.24.2 linux/amd64";
    await expect(startBuild({ actor: "alice" })).rejects.toMatchObject({ httpStatus: 409, message: expect.stringContaining("requires Go 1.26") });
    reset(null);
    await expect(startBuild({ actor: "alice" })).rejects.toMatchObject({ httpStatus: 409, message: expect.stringContaining("agent source") });
    expect(h.calls).toHaveLength(0);
    expect(existsSync(h.dist)).toBe(false);
  });
});

describe("a build", () => {
  it("compiles six static targets and publishes a manifest with a SHA-256 for each", async () => {
    const { buildId, version, queuePosition } = await startBuild({ actor: "alice" });
    expect(version).toBe("0.2.0");
    expect(queuePosition).toBe(0);
    const b = await waitForBuild(buildId);
    expect(b.phase).toBe("complete");
    expect((b as any).activeChild).toBeUndefined();

    const builds = h.calls.filter((c) => c.args[0] === "build");
    expect(h.calls[0].args).toEqual(["mod", "download"]);
    expect(builds.map((c) => `${c.env.GOOS}/${c.env.GOARCH}`)).toEqual(["linux/amd64", "linux/arm64", "darwin/amd64", "darwin/arm64", "windows/amd64", "windows/arm64"]);
    for (const c of builds) {
      expect(c.cwd).toBe(h.src);
      expect(c.env.CGO_ENABLED).toBe("0");
      expect(c.env.GOTOOLCHAIN).toBe("local");
      expect(c.args).toContain("-trimpath");
      expect(c.args).toContain("-ldflags=-s -w -X main.version=0.2.0");
      expect(c.args[c.args.length - 1]).toBe("./cmd/charon-agent");
    }

    const manifest = JSON.parse(readFileSync(join(h.dist, "manifest.json"), "utf8"));
    expect(manifest.version).toBe("0.2.0");
    expect(manifest.files).toHaveLength(6);
    expect(manifest.signed).toBeUndefined();
    for (const f of manifest.files) {
      const bytes = readFileSync(join(h.dist, "0.2.0", f.filename));
      expect(f.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
    // What push deployment will accept is exactly what was built.
    expect(selectAgentBinary(manifest.files, { os: "windows", arch: "amd64" })?.filename).toBe("charon-agent-windows-amd64.exe");
    // No staging directory or temp manifest left behind.
    expect(readdirSync(h.dist).sort()).toEqual(["0.2.0", "manifest.json"]);

    const actions = h.events.map((e) => e.action);
    expect(actions).toContain("agent.build.started");
    expect(actions).toContain("agent.build.completed");
    expect(h.events.find((e) => e.action === "agent.build.started").actor).toBe("alice");
  });

  it("a failed target publishes NOTHING and leaves the previous version and manifest intact", async () => {
    await waitForBuild((await startBuild({ actor: "alice" })).buildId);
    const before = readFileSync(join(h.dist, "manifest.json"), "utf8");
    const beforeBin = readFileSync(join(h.dist, "0.2.0", "charon-agent-linux-amd64"), "utf8");

    writeFileSync(join(h.src, "VERSION"), "0.3.0\n");
    h.failOn = "darwin-arm64";
    const b = await waitForBuild((await startBuild({ actor: "alice" })).buildId);
    expect(b.phase).toBe("failed");
    expect(b.error).toContain("darwin/arm64");
    expect(b.steps.find((s) => s.platform === "darwin" && s.arch === "arm64")).toMatchObject({ status: "failed", error: expect.stringContaining("syntax error") });
    expect(b.steps.find((s) => s.platform === "windows")?.status).toBe("pending");

    expect(readFileSync(join(h.dist, "manifest.json"), "utf8")).toBe(before);
    expect(readFileSync(join(h.dist, "0.2.0", "charon-agent-linux-amd64"), "utf8")).toBe(beforeBin);
    expect(existsSync(join(h.dist, "0.3.0"))).toBe(false);
    expect(readdirSync(h.dist).filter((n) => n.startsWith(".build-"))).toEqual([]);
    expect(h.events.map((e) => e.action)).toContain("agent.build.failed");
  });

  it("signing switched on but unavailable is fail-open: the build completes, marked unsigned", async () => {
    h.signing.enabled = true;
    const b = await waitForBuild((await startBuild({ actor: "alice" })).buildId);
    expect(b.phase).toBe("complete");
    expect(b.steps.find((s) => s.platform === "sign")).toMatchObject({ status: "failed" });
    expect(JSON.parse(readFileSync(join(h.dist, "manifest.json"), "utf8")).signed).toBe(false);
    expect(h.events.find((e) => e.action === "agent.build.sign_failed")?.level).toBe("warning");
  });

  it("queues a second request behind the first, and a queued build can be cancelled", async () => {
    const first = await startBuild({ actor: "alice" });
    const second = await startBuild({ actor: "bob" });
    expect(second.queuePosition).toBe(1);
    expect(getCurrentBuildAndQueue().queue.map((q) => q.buildId)).toEqual([second.buildId]);
    await cancelBuild(second.buildId, "bob");
    expect(getBuild(second.buildId)?.phase).toBe("cancelled");
    expect(getCurrentBuildAndQueue().queue).toEqual([]);
    await expect(cancelBuild(second.buildId, "bob")).rejects.toMatchObject({ httpStatus: 409 });
    await expect(cancelBuild("00000000-0000-4000-8000-000000000000", "bob")).rejects.toMatchObject({ httpStatus: 404 });
    expect((await waitForBuild(first.buildId)).phase).toBe("complete");
  });
});

describe("auto-upgrade after a build", () => {
  it("is off by default: a published build starts no upgrade", async () => {
    expect((await waitForBuild((await startBuild({ actor: "alice" })).buildId)).phase).toBe("complete");
    expect(h.upgradeAll).not.toHaveBeenCalled();
    expect(h.events.map((e) => e.action)).not.toContain("agent.upgrade_all_auto_kickoff");
  });

  it("only an explicit true enables it", async () => {
    for (const v of [{ enabled: false }, { enabled: "true" }, {}, "yes"]) {
      reset();
      h.autoUpgrade = v;
      await waitForBuild((await startBuild({ actor: "alice" })).buildId);
      expect(h.upgradeAll, JSON.stringify(v)).not.toHaveBeenCalled();
    }
  });

  it("when on, a published build starts upgrade-all as the system actor and audits how many agents started", async () => {
    h.autoUpgrade = { enabled: true };
    const { buildId } = await startBuild({ actor: "alice" });
    await waitForBuild(buildId);
    expect(h.upgradeAll).toHaveBeenCalledTimes(1);
    expect(h.upgradeAll).toHaveBeenCalledWith("system:auto-upgrade-on-new-build");
    const ev = h.events.find((e) => e.action === "agent.upgrade_all_auto_kickoff");
    expect(ev).toMatchObject({ level: "warning", actor: "system:auto-upgrade-on-new-build", resourceId: buildId });
    expect(ev.message).toContain("3 agent(s) started");
    expect(ev.details).toMatchObject({ started: 3, current: 1, targetVersion: "0.2.0", builtBy: "alice" });
    // It runs after the manifest swap, never before.
    const actions = h.events.map((e) => e.action);
    expect(actions.indexOf("agent.upgrade_all_auto_kickoff")).toBeGreaterThan(actions.indexOf("agent.build.completed"));
  });

  it("a build that published nothing starts no upgrade", async () => {
    h.autoUpgrade = { enabled: true };
    h.failOn = "linux-amd64";
    expect((await waitForBuild((await startBuild({ actor: "alice" })).buildId)).phase).toBe("failed");
    expect(h.upgradeAll).not.toHaveBeenCalled();
  });

  it("a failure to start the upgrade does not fail the build", async () => {
    h.autoUpgrade = { enabled: true };
    h.upgradeAll.mockRejectedValueOnce(new Error("no manifest"));
    expect((await waitForBuild((await startBuild({ actor: "alice" })).buildId)).phase).toBe("complete");
  });
});

describe("inventory", () => {
  it("says plainly when Go is absent, and that nothing can be built", async () => {
    h.goVersion = null;
    const inv = await getInventory();
    expect(inv).toMatchObject({ sourcePresent: true, sourceVersion: "0.2.0", goAvailable: false, goTooOld: false, canBuild: false, manifest: null, stale: false, goMinimum: "1.26" });
    expect(inv.files).toHaveLength(6);
    expect(inv.files.every((f) => !f.present)).toBe(true);
  });

  it("flags a toolchain below the floor separately from a missing one", async () => {
    h.goVersion = "go version go1.22.7 linux/amd64";
    expect(await getInventory()).toMatchObject({ goAvailable: true, goTooOld: true, canBuild: false });
  });

  it("reports built files, staleness against agent/VERSION, and older versions", async () => {
    await waitForBuild((await startBuild({ actor: "alice" })).buildId);
    mkdirSync(join(h.dist, "0.1.9"), { recursive: true });
    writeFileSync(join(h.dist, "0.1.9", "charon-agent-linux-amd64"), "old");
    writeFileSync(join(h.src, "VERSION"), "0.2.1\n");
    const inv = await getInventory();
    expect(inv.canBuild).toBe(true);
    expect(inv.stale).toBe(true);
    expect(inv.manifest?.version).toBe("0.2.0");
    expect(inv.files.every((f) => f.present && /^[0-9a-f]{64}$/.test(f.sha256 ?? ""))).toBe(true);
    // "Built" on the card: each published file's mtime, as an ISO string.
    expect(inv.files.every((f) => typeof f.mtime === "string" && !Number.isNaN(Date.parse(f.mtime)))).toBe(true);
    expect(inv.oldVersions).toEqual([{ version: "0.1.9", bytes: 3 }]);
  });
});

describe("pruneOldAgentVersions", () => {
  function seed(versions: string[]) {
    const now = Date.now() / 1000;
    versions.forEach((v, i) => {
      const d = join(h.dist, v);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "charon-agent-linux-amd64"), "x".repeat(10));
      utimesSync(d, now - (versions.length - i) * 1000, now - (versions.length - i) * 1000); // later in the list = newer
    });
  }

  it("keeps the current version, versions in use, and the newest N; removes the rest", async () => {
    seed(["0.1.0", "0.1.1", "0.1.2", "0.1.3", "0.1.4", "0.2.0"]);
    mkdirSync(join(h.dist, "not-a-version"), { recursive: true });
    writeFileSync(join(h.dist, "manifest.json"), JSON.stringify({ version: "0.1.0", files: [] }));
    h.groupBy.mockResolvedValue([{ agentVersion: "0.1.1" }, { agentVersion: null }]);
    process.env.CHARON_AGENT_KEEP_VERSIONS = "2";

    const r = await pruneOldAgentVersions();
    expect(r.keepLastN).toBe(2);
    expect(r.removed.map((x) => x.version).sort()).toEqual(["0.1.2", "0.1.3"]);
    expect(r.removed[0].bytes).toBe(10);
    expect(Object.fromEntries(r.protected.map((p) => [p.version, p.reason]))).toEqual({
      "0.1.0": "current", "0.1.1": "in-use", "0.1.4": "keep-last-n", "0.2.0": "keep-last-n",
    });
    expect(existsSync(join(h.dist, "0.1.2"))).toBe(false);
    expect(existsSync(join(h.dist, "not-a-version"))).toBe(true); // only version directories are ever touched
    // One grouped query, however many deployments exist.
    expect(h.groupBy).toHaveBeenCalledTimes(1);
  });

  it("fails closed: removes nothing when it cannot tell what is in use", async () => {
    seed(["0.1.0", "0.1.1", "0.1.2", "0.1.3", "0.1.4"]);
    h.groupBy.mockRejectedValue(new Error("db down"));
    const r = await pruneOldAgentVersions();
    expect(r.removed).toEqual([]);
    expect(readdirSync(h.dist)).toHaveLength(5);
  });

  it("defaults to keeping three and ignores a nonsense override", () => {
    expect(keepLastN()).toBe(3);
    process.env.CHARON_AGENT_KEEP_VERSIONS = "-4";
    expect(keepLastN()).toBe(3);
    process.env.CHARON_AGENT_KEEP_VERSIONS = "0";
    expect(keepLastN()).toBe(0);
  });
});
