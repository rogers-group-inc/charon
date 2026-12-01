/**
 * tests/unit/agentInstallScripts.test.ts — the scripts a push deployment runs.
 *
 * These run as root / Administrator on customer hosts, so every substituted
 * value is allowlisted and the integrity checks are pinned here: the staged
 * binary's SHA-256 is verified before install on every OS, the Windows
 * download accepts only a pinned certificate, agent.conf (which carries the
 * enrollment code, then the bearer) is root / SYSTEM only, and an upgrade
 * never touches it.
 */

import { describe, it, expect } from "vitest";
import {
  agentBinaryFilename, selectAgentBinary, normalizeArch, parseUnixProbe, renderAgentConf,
  unixInstallScript, unixUpgradeScript, unixUninstallScript,
  windowsInstallPs, windowsUpgradePs, windowsUninstallPs,
  assertBinaryFilename, assertPins, assertSha256, AGENT_CONF_PATHS, AGENT_SERVICE_NAME,
} from "../../src/services/agentInstallScripts.js";

const SHA = "a".repeat(64);
const PIN = "b".repeat(64);
const PIN2 = "c".repeat(64);
const URL_OK = "https://charon.example.test";
const CODE = "charon_inv_AbC-123_xyz0";

const manifest = (["linux", "darwin", "windows"] as const).flatMap((os) =>
  (["amd64", "arm64"] as const).map((arch) => ({ platform: os, arch, filename: agentBinaryFilename(os, arch), sha256: SHA })));

describe("binary selection", () => {
  it("names binaries the way the build does", () => {
    expect(agentBinaryFilename("linux", "amd64")).toBe("charon-agent-linux-amd64");
    expect(agentBinaryFilename("windows", "arm64")).toBe("charon-agent-windows-arm64.exe");
  });

  it("normalizes uname / PROCESSOR_ARCHITECTURE answers to Go arch names", () => {
    expect(normalizeArch("x86_64")).toBe("amd64");
    expect(normalizeArch("AMD64\r\n")).toBe("amd64");
    expect(normalizeArch("aarch64")).toBe("arm64");
    expect(normalizeArch("ARM64")).toBe("arm64");
    expect(normalizeArch("i686")).toBe("386");
    expect(normalizeArch("")).toBeNull();
    expect(normalizeArch("x86_64; rm -rf /")).toBe("x86_64rmrf");
  });

  it("picks the host's OS and architecture", () => {
    expect(selectAgentBinary(manifest, { os: "linux", arch: "x86_64" })?.filename).toBe("charon-agent-linux-amd64");
    expect(selectAgentBinary(manifest, { os: "windows", arch: "ARM64" })?.filename).toBe("charon-agent-windows-arm64.exe");
    expect(selectAgentBinary(manifest, { os: "darwin", arch: "arm64" })?.filename).toBe("charon-agent-darwin-arm64");
  });

  it("never selects a binary without a SHA-256", () => {
    const noSha = manifest.map((f) => ({ ...f, sha256: undefined }));
    expect(selectAgentBinary(noSha, { os: "linux", arch: "amd64" })).toBeNull();
    const badSha = manifest.map((f) => ({ ...f, sha256: "not-a-digest" }));
    expect(selectAgentBinary(badSha, { os: "linux", arch: "amd64" })).toBeNull();
  });

  it("never guesses: unknown or unsupported architecture selects nothing", () => {
    expect(selectAgentBinary(manifest, { os: "linux", arch: null })).toBeNull();
    expect(selectAgentBinary(manifest, { os: "linux", arch: "i686" })).toBeNull();
    expect(selectAgentBinary(manifest, { os: "linux", arch: "riscv64" })).toBeNull();
  });

  it("ignores a manifest entry whose file name is not the one the build produces", () => {
    const tampered = [{ platform: "linux", arch: "amd64", filename: "evil-linux-amd64", sha256: SHA }];
    expect(selectAgentBinary(tampered, { os: "linux", arch: "amd64" })).toBeNull();
    // Right name, wrong platform label: a windows file can never land on a linux host.
    const mislabelled = [{ platform: "linux", arch: "amd64", filename: "charon-agent-windows-amd64.exe", sha256: SHA }];
    expect(selectAgentBinary(mislabelled, { os: "linux", arch: "amd64" })).toBeNull();
  });
});

describe("host probe parsing", () => {
  it("reads kernel and architecture", () => {
    expect(parseUnixProbe("Linux\nx86_64\n")).toEqual({ os: "linux", arch: "amd64" });
    expect(parseUnixProbe("Darwin\r\narm64\r\n")).toEqual({ os: "darwin", arch: "arm64" });
    expect(parseUnixProbe("FreeBSD\namd64\n").os).toBeNull();
    expect(parseUnixProbe("")).toEqual({ os: null, arch: null });
  });
});

describe("agent.conf", () => {
  it("carries the URL, both pin keys with the sha256: prefix, and the code", () => {
    const conf = renderAgentConf({ serverUrl: URL_OK, pins: [PIN, PIN2], enrollmentCode: CODE });
    expect(conf).toContain(`server_url        = ${URL_OK}\n`);
    expect(conf).toContain(`cert_fingerprint  = sha256:${PIN}\n`);
    expect(conf).toContain(`cert_fingerprints = sha256:${PIN},sha256:${PIN2}\n`);
    expect(conf).toContain(`enrollment_token  = ${CODE}\n`);
    // The agent fills these in itself; a bearer must never be pre-seeded.
    expect(conf).not.toMatch(/^agent_id/m);
    expect(conf).not.toMatch(/^bearer_token/m);
  });

  it("is parseable as the agent parses it: key = value lines and comments only", () => {
    const conf = renderAgentConf({ serverUrl: URL_OK, pins: [PIN], enrollmentCode: CODE });
    for (const line of conf.split("\n")) {
      if (line === "" || line.startsWith("#")) continue;
      expect(line).toMatch(/^[a-z_]+\s+= \S+$/);
    }
  });

  it("refuses a hostile URL, a missing or malformed pin, and a code that could add a line", () => {
    expect(() => renderAgentConf({ serverUrl: "https://x.test/'; rm -rf /", pins: [PIN], enrollmentCode: CODE })).toThrow();
    expect(() => renderAgentConf({ serverUrl: "https://x.test\nbearer_token = y", pins: [PIN], enrollmentCode: CODE })).toThrow();
    expect(() => renderAgentConf({ serverUrl: URL_OK, pins: [], enrollmentCode: CODE })).toThrow(/pin/i);
    expect(() => renderAgentConf({ serverUrl: URL_OK, pins: ["sha256:" + PIN], enrollmentCode: CODE })).toThrow();
    expect(() => renderAgentConf({ serverUrl: URL_OK, pins: [PIN], enrollmentCode: "abc\nserver_url = https://evil.test" })).toThrow();
    expect(() => renderAgentConf({ serverUrl: URL_OK, pins: [PIN], enrollmentCode: "" })).toThrow();
  });

  it("accepts upper-case pins and stores them lower-case", () => {
    expect(assertPins([PIN.toUpperCase()])).toEqual([PIN]);
  });
});

describe("linux scripts", () => {
  const install = unixInstallScript("linux");

  it("verifies the binary digest before anything is installed", () => {
    const verify = install.indexOf('verify_sha256 "${BIN_SRC}"');
    const place = install.indexOf('install -m 0755 -o root -g root "${BIN_SRC}"');
    expect(verify).toBeGreaterThan(-1);
    expect(place).toBeGreaterThan(verify);
    expect(install).toContain("set -euo pipefail");
  });

  it("installs to the paths the agent expects, config root-only", () => {
    expect(install).toContain("BIN_DST=/usr/local/bin/charon-agent");
    expect(install).toContain("CONF_DIR=/var/lib/charon-agent");
    expect(AGENT_CONF_PATHS.linux).toBe("/var/lib/charon-agent/agent.conf");
    expect(install).toContain('install -d -m 0700 -o root -g root "${CONF_DIR}"');
    expect(install).toContain('install -m 0600 -o root -g root "${CONF_SRC}" "${CONF_DST}"');
    // A symlinked config directory must not redirect the write.
    expect(install).toMatch(/if \[ -L "\$\{CONF_DIR\}" \]; then .*refusing/);
  });

  it("writes the unit: root with a bounded capability set, always restarted", () => {
    expect(install).toContain("UNIT=/etc/systemd/system/charon-agent.service");
    expect(install).toContain("ExecStart=/usr/local/bin/charon-agent -conf /var/lib/charon-agent/agent.conf");
    expect(install).toContain("User=root");
    expect(install).toContain("CapabilityBoundingSet=CAP_NET_ADMIN");
    expect(install).toContain("Restart=always");
    expect(install).not.toContain("DynamicUser");
    expect(install).toContain("systemctl enable charon-agent");
    expect(install).toContain("systemctl start  charon-agent");
    // The heredoc terminator must sit alone on its line or the unit swallows the script.
    expect(install).toMatch(/\nWantedBy=multi-user\.target\nUNIT\n/);
  });

  it("removes the staged copies — one of them holds the enrollment code", () => {
    expect(install).toContain('rm -f "${BIN_SRC}" "${CONF_SRC}"');
  });

  it("an upgrade swaps the binary and never touches agent.conf", () => {
    const up = unixUpgradeScript("linux");
    expect(up).toContain('verify_sha256 "${BIN_NEW}"');
    expect(up.indexOf("verify_sha256 \"${BIN_NEW}\"")).toBeLessThan(up.indexOf("systemctl stop charon-agent"));
    expect(up).toContain('install -m 0755 -o root -g root "${BIN_NEW}" "${BIN_DST}"');
    expect(up).toContain("systemctl start charon-agent");
    expect(up).not.toContain("agent.conf\"");
    expect(up).not.toContain("CONF_DST");
    expect(up).not.toContain("enrollment");
    // Upgrading a host that has no agent must fail loudly, not half-install one.
    expect(up).toContain("upgrade refused");
  });

  it("uninstall removes the unit, the binary, the config (bearer) and the sockets", () => {
    const un = unixUninstallScript("linux");
    expect(un).toContain("systemctl disable charon-agent");
    expect(un).toContain("rm -f /etc/systemd/system/charon-agent.service");
    expect(un).toContain("rm -rf /var/lib/charon-agent /run/charon-agent");
    expect(un).toContain("rm -f  /usr/local/bin/charon-agent");
  });
});

describe("macOS scripts", () => {
  it("installs a root LaunchDaemon with wheel ownership and the macOS config path", () => {
    const install = unixInstallScript("darwin");
    expect(install).toContain("PLIST=/Library/LaunchDaemons/com.charon.agent.plist");
    expect(install).toContain('install -m 0600 -o root -g wheel "${CONF_SRC}" "${CONF_DST}"');
    expect(install).toContain("<string>/etc/charon-agent/agent.conf</string>");
    expect(AGENT_CONF_PATHS.darwin).toBe("/etc/charon-agent/agent.conf");
    expect(install.indexOf("verify_sha256")).toBeLessThan(install.indexOf("install -m 0755"));
    expect(install).not.toContain("systemctl");
  });

  it("upgrade and uninstall use launchctl", () => {
    expect(unixUpgradeScript("darwin")).toContain('launchctl load "${PLIST}"');
    expect(unixUpgradeScript("darwin")).not.toContain("CONF_DST");
    expect(unixUninstallScript("darwin")).toContain("rm -rf /etc/charon-agent");
  });
});

describe("windows scripts", () => {
  const base = { serverUrl: URL_OK, pins: [PIN, PIN2], filename: "charon-agent-windows-amd64.exe", sha256: SHA };
  const conf = renderAgentConf({ serverUrl: URL_OK, pins: [PIN, PIN2], enrollmentCode: CODE });
  const ps = windowsInstallPs({ ...base, agentConf: conf });

  it("downloads pinned to ANY agent pin and checks the digest before the binary is put in place", () => {
    expect(ps).toContain(`'${PIN},${PIN2}'.Split(',')`);
    expect(ps).toContain("Invoke-CharonPinnedDownload -Url ($serverUrl + '/api/v1/agents/binary/' + $file) -OutFile $newPath -ExpectedPins $pins");
    const download = ps.indexOf("Invoke-CharonPinnedDownload -Url");
    const check = ps.indexOf("if ($got -ne $sha)");
    const place = ps.indexOf("Move-Item -Force -LiteralPath $newPath -Destination $binaryPath");
    expect(download).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(download);
    expect(place).toBeGreaterThan(check);
    // A mismatch deletes the download rather than leaving it beside the service binary.
    expect(ps).toMatch(/if \(\$got -ne \$sha\) \{\s+Remove-Item -Force -LiteralPath \$newPath/);
  });

  it("locks the config directory to SYSTEM + Administrators BEFORE agent.conf is written", () => {
    const lock = ps.indexOf("/inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'");
    const write = ps.indexOf("[IO.File]::WriteAllBytes($tmpConf");
    expect(lock).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(lock);
    expect(ps).toContain("icacls.exe $confPath /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F'");
  });

  it("embeds agent.conf as base64 — the code never appears in the script in the clear", () => {
    expect(ps).not.toContain(CODE);
    const m = /\$confB64\s+= '([A-Za-z0-9+/=]+)'/.exec(ps);
    expect(m).not.toBeNull();
    expect(Buffer.from(m![1], "base64").toString("utf8")).toBe(conf);
  });

  it("registers the service the agent's SCM handler expects, with restart on failure", () => {
    expect(AGENT_SERVICE_NAME).toBe("charon-agent");
    expect(ps).toContain("New-Service -Name 'charon-agent'");
    expect(ps).toContain(`-BinaryPathName ('"' + $binaryPath + '" -conf "' + $confPath + '"')`);
    expect(ps).toContain("$installDir = Join-Path $env:ProgramFiles 'Charon\\Agent'");
    expect(ps).toContain("$confDir    = Join-Path $env:ProgramData  'Charon\\agent'");
    expect(ps).toContain("sc.exe failure charon-agent reset= 86400 actions= restart/5000/restart/5000/restart/10000");
    expect(ps).toContain("Start-Service -Name 'charon-agent'");
  });

  it("an upgrade verifies the digest, swaps the binary and writes no config", () => {
    const up = windowsUpgradePs(base);
    expect(up).toContain("if ($got -ne $sha)");
    expect(up.indexOf("if ($got -ne $sha)")).toBeLessThan(up.indexOf("Stop-Service -Name 'charon-agent' -Force"));
    expect(up).toContain("Move-Item -Force -LiteralPath $newPath -Destination $binaryPath");
    expect(up).not.toContain("confB64");
    expect(up).not.toContain("WriteAllBytes");
    expect(up).not.toContain("New-Service");
    expect(up).toContain("upgrade refused");
  });

  it("refuses a file name, URL, digest or pin that could break out of the script", () => {
    expect(() => windowsUpgradePs({ ...base, filename: "x'; Remove-Item C:\\ -Recurse; '.exe" })).toThrow();
    expect(() => windowsUpgradePs({ ...base, filename: "charon-agent-linux-amd64" })).toThrow(/Windows/);
    expect(() => windowsUpgradePs({ ...base, serverUrl: "https://x.test/' + (iex 'calc') + '" })).toThrow();
    expect(() => windowsUpgradePs({ ...base, sha256: "zz" })).toThrow();
    expect(() => windowsUpgradePs({ ...base, pins: [PIN, "'; calc; '"] })).toThrow();
    expect(() => assertBinaryFilename("../charon-agent-linux-amd64")).toThrow();
    expect(assertSha256(SHA.toUpperCase())).toBe(SHA);
  });

  it("uninstall removes the service, the binary and the config directory", () => {
    const un = windowsUninstallPs();
    expect(un).toContain("sc.exe delete charon-agent");
    expect(un).toContain("Remove-Item -Recurse -Force -LiteralPath $installDir");
    expect(un).toContain("Remove-Item -Recurse -Force -LiteralPath $confDir");
  });
});
