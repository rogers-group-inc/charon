/**
 * tests/unit/agentDeployService.test.ts — what a push deployment sends to a host.
 *
 * The host transports are swapped for recorders (the service's own test
 * seam), so these assert the contract between the deploy service, the
 * manifest and the install scripts: which files are staged under which names,
 * that the digest passed to the host is the manifest's, that an install
 * carries a single-use code inside agent.conf and an upgrade carries no
 * config at all, and that nothing is sent when the binary on the server's
 * disk no longer matches its manifest digest.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const h = vi.hoisted(() => {
  const sep = process.platform === "win32" ? "\\" : "/";
  const tmp = process.env.TEMP || process.env.TMPDIR || "/tmp";
  const root = `${tmp}${sep}charon-deploy-${process.pid}-${Date.now()}`;
  return {
    root,
    dist: [root, "data", "agents"].join(sep),
    rows: new Map<string, any>(),
    codes: [] as any[],
    events: [] as any[],
    revoked: [] as string[],
    serverUrl: "https://charon.example.test" as string | undefined,
    groups: [] as any[][],
    groupByArgs: [] as any[],
    setting: null as unknown,
  };
});

vi.mock("../../src/utils/paths.js", () => ({ STATE_DIR: h.root, AGENT_DIST_DIR: h.dist }));
vi.mock("../../src/db.js", () => ({
  prisma: {
    agentDeployment: {
      findUnique: vi.fn(async ({ where }: any) => h.rows.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }: any) => { const r = { ...h.rows.get(where.id), ...data }; h.rows.set(where.id, r); return r; }),
      updateMany: vi.fn(async () => ({ count: 0 })),
      groupBy: vi.fn(async (args: any) => { h.groupByArgs.push(args); return h.groups[args.by[0] === "status" ? 0 : 1] ?? []; }),
    },
    invitationCode: { updateMany: vi.fn(async () => ({ count: 1 })) },
    setting: { findUnique: vi.fn(async () => (h.setting === null ? null : { value: h.setting })) },
  },
}));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async (e: any) => { h.events.push(e); }) }));
vi.mock("../../src/services/credentials/credentialService.js", () => ({
  getCredential: vi.fn(async (id: string) => ({ id, name: "deploy", type: id.startsWith("winrm") ? "winrm" : "ssh", config: { username: "u", password: "p" } })),
}));
vi.mock("../../src/services/certPinService.js", () => ({ getAgentCertPins: vi.fn(async () => ["b".repeat(64), "c".repeat(64)]) }));
vi.mock("../../src/services/invitationCodeService.js", () => ({
  issueCode: vi.fn(async (input: any, actor: string) => { const c = { id: `code-${h.codes.length + 1}`, plaintext: `charon_inv_test${h.codes.length + 1}`, input, actor }; h.codes.push(c); return c; }),
}));
vi.mock("../../src/services/agentTokenService.js", () => ({ revokeBearer: vi.fn(async (id: string) => { h.revoked.push(id); }) }));
vi.mock("../../src/utils/remoteExec.js", () => ({ withSshClient: vi.fn(), sshExec: vi.fn(), sftpPut: vi.fn(), winrmRunPowershell: vi.fn() }));

import {
  __setDeployTransportsForTests, retryDeployment, startUpgrade, startUninstall, BULK_POOL, DEPLOY_CODE_TTL_MINUTES,
  installedSummary, inferAgentServerUrl, deriveAgentServerUrl, AGENT_AUTO_UPGRADE_SETTING_KEY,
  type DeployTransports,
} from "../../src/services/agentDeployService.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const BINARIES: Record<string, string> = {
  "charon-agent-linux-amd64": "linux-amd64-bytes",
  "charon-agent-darwin-arm64": "darwin-arm64-bytes",
  "charon-agent-windows-amd64.exe": "windows-amd64-bytes",
};

interface Sent { kind: "unix" | "windows"; host: string; files?: Array<{ name: string; body: string; mode: number }>; script?: string; sha256?: string; ps?: string; scriptName?: string }
let sent: Sent[] = [];
let arch = "amd64";

const recorder: DeployTransports = {
  async probe({ os }) { return { os, arch }; },
  async unixRun(host, _cred, files, script, sha256) {
    sent.push({ kind: "unix", host, files: files.map((f) => ({ name: f.name, body: f.body.toString("utf8"), mode: f.mode })), script, sha256 });
  },
  async windowsRun(host, _t, _cred, ps, scriptName) { sent.push({ kind: "windows", host, ps, scriptName }); },
};

function seedManifest() {
  rmSync(h.root, { recursive: true, force: true });
  mkdirSync(join(h.dist, "0.2.0"), { recursive: true });
  const files = Object.entries(BINARIES).map(([filename, body]) => {
    writeFileSync(join(h.dist, "0.2.0", filename), body);
    const [, , os, a] = filename.replace(".exe", "").split("-");
    return { platform: os, arch: a, filename, sha256: sha(body) };
  });
  writeFileSync(join(h.dist, "manifest.json"), JSON.stringify({ version: "0.2.0", files }));
}

function row(id: string, over: Record<string, unknown> = {}) {
  h.rows.set(id, { id, host: "host1.example.test", osPlatform: "linux", transport: "ssh", credentialId: "ssh-1", status: "failed", invitationCodeId: null, endpointId: null, ...over });
}

/** Detached runs: wait until the row leaves the given in-flight states. */
async function settle(id: string, inflight: string[]) {
  for (let i = 0; i < 400; i++) {
    if (!inflight.includes(h.rows.get(id).status)) { await new Promise((r) => setTimeout(r, 10)); return h.rows.get(id); }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`deployment ${id} stuck in ${h.rows.get(id).status}`);
}

beforeEach(() => {
  seedManifest();
  h.rows.clear(); h.codes.length = 0; h.events.length = 0; h.revoked.length = 0;
  sent = []; arch = "amd64";
  h.groups = []; h.groupByArgs.length = 0; h.setting = null;
  process.env.CHARON_PUBLIC_URL = "https://charon.example.test";
  __setDeployTransportsForTests(recorder);
});
afterAll(() => { __setDeployTransportsForTests(null); rmSync(h.root, { recursive: true, force: true }); delete process.env.CHARON_PUBLIC_URL; });

describe("install", () => {
  it("stages the bare binary, install.sh and agent.conf on Linux, with the manifest digest", async () => {
    row("d1");
    await retryDeployment("d1", "alice");
    const after = await settle("d1", ["pending", "uploading"]);
    expect(after.status).toBe("enrolling");
    expect(after.installerFilename).toBe("charon-agent-linux-amd64");
    expect(after.agentVersion).toBe("0.2.0");
    expect(after.arch).toBe("amd64");

    expect(sent).toHaveLength(1);
    const s = sent[0];
    expect(s.script).toBe("install.sh");
    expect(s.sha256).toBe(sha(BINARIES["charon-agent-linux-amd64"]));
    expect(s.files!.map((f) => [f.name, f.mode])).toEqual([["agent.bin", 0o755], ["install.sh", 0o700], ["agent.conf", 0o600]]);
    expect(s.files![0].body).toBe("linux-amd64-bytes");
    expect(s.files![1].body).toContain("charon-agent.service");

    // A fresh single-use, short-lived code, delivered inside agent.conf.
    expect(h.codes).toHaveLength(1);
    expect(h.codes[0].input).toMatchObject({ maxUses: 1, expiresInMinutes: DEPLOY_CODE_TTL_MINUTES });
    expect(DEPLOY_CODE_TTL_MINUTES).toBe(10);
    const conf = s.files![2].body;
    expect(conf).toContain(`enrollment_token  = ${h.codes[0].plaintext}`);
    expect(conf).toContain("server_url        = https://charon.example.test");
    expect(conf).toContain(`cert_fingerprints = sha256:${"b".repeat(64)},sha256:${"c".repeat(64)}`);
    expect(after.invitationCodeId).toBe("code-1");

    // The code is never written to the audit log.
    expect(JSON.stringify(h.events)).not.toContain(h.codes[0].plaintext);
    expect(h.events.map((e) => e.action)).toContain("agent.installed");
  });

  it("sends Windows one script that embeds agent.conf and names the manifest digest", async () => {
    row("d2", { osPlatform: "windows", transport: "winrm", credentialId: "winrm-1" });
    await retryDeployment("d2", "alice");
    expect((await settle("d2", ["pending", "uploading"])).status).toBe("enrolling");
    const s = sent[0];
    expect(s.kind).toBe("windows");
    expect(s.scriptName).toBe("charon-agent-install.ps1");
    expect(s.ps).toContain("$file      = 'charon-agent-windows-amd64.exe'");
    expect(s.ps).toContain(`$sha       = '${sha(BINARIES["charon-agent-windows-amd64.exe"])}'`);
    expect(s.ps).not.toContain(h.codes[0].plaintext); // base64 inside the script, not clear text
    expect(s.ps).toContain(Buffer.from(`enrollment_token  = ${h.codes[0].plaintext}`).toString("base64").slice(0, 24));
  });

  it("picks the binary for the probed architecture and fails cleanly when there is none", async () => {
    row("d3", { osPlatform: "darwin" });
    arch = "arm64";
    await retryDeployment("d3", "alice");
    expect((await settle("d3", ["pending", "uploading"])).installerFilename).toBe("charon-agent-darwin-arm64");

    row("d4"); // linux/arm64 is not in this manifest
    await retryDeployment("d4", "alice");
    const failed = await settle("d4", ["pending", "uploading"]);
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toContain("No linux/arm64 agent binary");
    expect(sent).toHaveLength(1); // nothing was sent for d4
    expect(h.codes).toHaveLength(1); // and no code was minted for it
  });

  it("sends nothing when the binary on disk no longer matches its manifest digest", async () => {
    writeFileSync(join(h.dist, "0.2.0", "charon-agent-linux-amd64"), "tampered");
    row("d5");
    await retryDeployment("d5", "alice");
    const failed = await settle("d5", ["pending", "uploading"]);
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toContain("no longer matches its manifest SHA-256");
    expect(sent).toHaveLength(0);
  });

  it("refuses to run without a server URL or without a built agent", async () => {
    delete process.env.CHARON_PUBLIC_URL;
    row("d6");
    await retryDeployment("d6", "alice");
    expect((await settle("d6", ["pending", "uploading"])).lastError).toMatch(/No agent server URL|agent pin|certificate/i);

    process.env.CHARON_PUBLIC_URL = "https://charon.example.test";
    rmSync(join(h.dist, "manifest.json"));
    row("d7");
    await retryDeployment("d7", "alice");
    expect((await settle("d7", ["pending", "uploading"])).lastError).toContain("No agent binaries have been built");
    expect(sent).toHaveLength(0);
  });
});

describe("upgrade", () => {
  it("swaps the binary only: no agent.conf, no enrollment code", async () => {
    row("u1", { status: "active", endpointId: "ep-1", agentVersion: "0.1.9" });
    await startUpgrade("u1", "alice");
    const after = await settle("u1", ["upgrading"]);
    expect(after.status).toBe("active");
    expect(after.agentVersion).toBe("0.2.0");
    const s = sent[0];
    expect(s.script).toBe("upgrade.sh");
    expect(s.files!.map((f) => f.name)).toEqual(["agent.new", "upgrade.sh"]);
    expect(s.sha256).toBe(sha(BINARIES["charon-agent-linux-amd64"]));
    expect(h.codes).toHaveLength(0);
    expect(h.revoked).toEqual([]);
  });

  it("Windows upgrade carries no config either", async () => {
    row("u2", { status: "active", osPlatform: "windows", endpointId: "ep-2" });
    await startUpgrade("u2", "alice");
    await settle("u2", ["upgrading"]);
    expect(sent[0].scriptName).toBe("charon-agent-upgrade.ps1");
    expect(sent[0].ps).not.toContain("confB64");
    expect(sent[0].ps).not.toContain("New-Service");
  });

  it("only an active agent can be upgraded", async () => {
    row("u3", { status: "failed" });
    await expect(startUpgrade("u3", "alice")).rejects.toMatchObject({ httpStatus: 409 });
  });
});

describe("uninstall", () => {
  it("removes the agent and revokes its bearer", async () => {
    row("x1", { status: "active", endpointId: "ep-9" });
    await startUninstall("x1", "alice");
    expect((await settle("x1", ["uninstalling"])).status).toBe("uninstalled");
    expect(sent[0].script).toBe("uninstall.sh");
    expect(h.revoked).toEqual(["ep-9"]);
  });
});

describe("scale", () => {
  it("bulk runs stay bounded", () => {
    expect(BULK_POOL).toBe(5);
  });
});

describe("installedSummary (the Charon Agent card's fleet line)", () => {
  const c = (n: number) => ({ _count: { _all: n } });

  it("counts installed agents per version against the manifest, from two grouped queries", async () => {
    h.groups = [
      [{ status: "active", ...c(7) }, { status: "upgrade_failed", ...c(2) }, { status: "upgrading", ...c(3) }, { status: "uninstalled", ...c(4) }, { status: "failed", ...c(1) }],
      [{ agentVersion: "0.2.0", ...c(5) }, { agentVersion: "0.1.9", ...c(3) }, { agentVersion: null, ...c(1) }],
    ];
    expect(await installedSummary()).toEqual({
      currentVersion: "0.2.0",
      byStatus: { active: 7, upgrade_failed: 2, upgrading: 3, uninstalled: 4, failed: 1 },
      outdated: 4,
      // Installed = active + upgrade_failed + upgrading; never failed installs or uninstalled records.
      totalActive: 12,
      upgrading: 3,
      upgradeFailed: 2,
      outOfDate: 4,
      byVersion: { "0.2.0": 5, "0.1.9": 3, unknown: 1 },
    });
    // Aggregates only — no row scan, whatever the fleet size.
    expect(h.groupByArgs).toHaveLength(2);
    expect(h.groupByArgs[1].where).toEqual({ status: { in: ["active", "upgrade_failed"] } });
  });

  it("with no build on disk nothing is out of date, and an empty fleet is all zeros", async () => {
    rmSync(join(h.dist, "manifest.json"));
    h.groups = [[{ status: "active", ...c(2) }], [{ agentVersion: "0.1.9", ...c(2) }]];
    expect(await installedSummary()).toMatchObject({ currentVersion: null, outOfDate: 0, outdated: 0, totalActive: 2 });
    h.groups = [[], []];
    expect(await installedSummary()).toMatchObject({ totalActive: 0, upgrading: 0, upgradeFailed: 0, outOfDate: 0, byVersion: {} });
  });
});

describe("agent server URL", () => {
  it("the derived URL ignores the override; the effective one prefers it", async () => {
    h.setting = { url: "https://override.example.test" };
    expect(await inferAgentServerUrl()).toBe("https://override.example.test");
    expect(await deriveAgentServerUrl()).toBe("https://charon.example.test");
    h.setting = null;
    expect(await inferAgentServerUrl()).toBe("https://charon.example.test");
  });

  it("names the auto-upgrade Setting key the build hook and the route share", () => {
    expect(AGENT_AUTO_UPGRADE_SETTING_KEY).toBe("agent.autoUpgradeOnNewBuild");
  });
});
