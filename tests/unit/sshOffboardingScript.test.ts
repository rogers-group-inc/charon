/**
 * tests/unit/sshOffboardingScript.test.ts — the scripts that undo SSH onboarding.
 *
 * They run as root / SYSTEM on hosts leaving the fleet, so the tests weight
 * two things: nothing the operator supplies can inject code, and the script
 * removes only what onboarding provably created (marker checks before every
 * destructive step).
 */

import { describe, it, expect } from "vitest";
import ssh2 from "ssh2";
import { spawnSync } from "node:child_process";
import {
  buildWindowsOffboardingScript, buildLinuxOffboardingScript, assertValidRetiredKeys, LINUX_ACCOUNT_COMMENT,
} from "../../src/services/sshOffboardingScript.js";
import { buildLinuxOnboardingScript, WINDOWS_ACCOUNT_DESCRIPTION } from "../../src/services/sshOnboardingScript.js";

const key = (comment: string) => String(ssh2.utils.generateKeyPairSync("ed25519", { comment }).public).trim();
const CURRENT = key("charon-agent-deploy");
const RETIRED = key("charon-agent-deploy-old");

const WIN = { publicKey: CURRENT, username: "charon-agent", accountMode: "create" as const };
const LIN = { publicKey: CURRENT, username: "charon-agent", accountMode: "create" as const };

describe("assertValidRetiredKeys", () => {
  it("drops duplicates of the current key (comment ignored) and validates the rest", () => {
    const sameBodyOtherComment = CURRENT.split(" ").slice(0, 2).join(" ") + " renamed";
    expect(assertValidRetiredKeys([sameBodyOtherComment, RETIRED, RETIRED], CURRENT)).toEqual([RETIRED]);
    expect(assertValidRetiredKeys(undefined, CURRENT)).toEqual([]);
    expect(() => assertValidRetiredKeys(["ssh-ed25519 AAAA'; rm -rf / #"], CURRENT)).toThrow();
  });
});

describe("Windows offboarding", () => {
  const ps = buildWindowsOffboardingScript({ ...WIN, retiredPublicKeys: [RETIRED] });

  it("removes the current and retired keys by body, keeping every other line", () => {
    expect(ps).toContain(`$CharonKeys = @('${CURRENT}', '${RETIRED}')`);
    expect(ps).toContain("Remove-CharonKeys -Path $authKeys -Keys $CharonKeys");
    expect(ps).toContain("function Remove-CharonKeys");
    expect(ps).toContain("function Test-CharonKeyPresent"); // the matcher the strip helper calls
  });

  it("removes the account only when it still carries the onboarding description", () => {
    expect(ps).toContain(`$charonAccount.Description -ne '${WINDOWS_ACCOUNT_DESCRIPTION}'`);
    expect(ps.indexOf("Description -ne")).toBeLessThan(ps.indexOf("Remove-LocalUser -Name $CharonUser"));
  });

  it("never removes an account onboarding did not create", () => {
    const existing = buildWindowsOffboardingScript({ ...WIN, accountMode: "existing" });
    expect(existing).not.toContain("Remove-LocalUser");
    expect(existing).toContain("onboarding did not create it");
  });

  it("removes the Charon firewall rule and leaves the built-in one closed", () => {
    expect(ps).toContain("$fwName = 'Charon SSH (TCP 22)'");
    expect(ps).toContain("Remove-NetFirewallRule");
    expect(ps).not.toMatch(/^\s*Enable-NetFirewallRule/m);
    expect(ps).toContain("Get-Service -Name 'charon-agent'");
  });

  it("leaves no template placeholder or polaris name behind", () => {
    expect(ps).not.toMatch(/__[A-Z_]+__/);
    expect(ps.toLowerCase()).not.toContain("polaris");
  });

  it("refuses injection through the username or the key", () => {
    expect(() => buildWindowsOffboardingScript({ ...WIN, username: "x'; Remove-Item C:\\ -Recurse #" })).toThrow();
    expect(() => buildWindowsOffboardingScript({ ...WIN, publicKey: "ssh-ed25519 AAAA') ; calc ; ('" })).toThrow();
    expect(() => buildWindowsOffboardingScript({ ...WIN, accountMode: "nope" as any })).toThrow();
  });
});

describe("Linux offboarding", () => {
  const sh = buildLinuxOffboardingScript({ ...LIN, retiredPublicKeys: [RETIRED], charonServerIp: "192.0.2.10" });

  it("is syntactically valid bash", () => {
    // Only where a working bash exists (on Windows, `bash` may be the WSL
    // launcher with no distribution behind it).
    const probe = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0 || probe.stdout.trim() !== "ok") return;
    const r = spawnSync("bash", ["-n"], { input: sh, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("removes the keys, the marked sudoers drop-in, the marked account and the firewall allowance", () => {
    expect(sh).toContain(`CHARON_KEYS=( '${CURRENT}' '${RETIRED}' )`);
    expect(sh).toContain('charon_strip_keys "$AUTH_KEYS" "${CHARON_KEYS[@]}"');
    expect(sh).toContain("CHARON_SUDOERS='/etc/sudoers.d/charon-agent'");
    expect(sh).toContain('grep -q "Managed by Charon"');
    expect(sh).toContain(`[ "$CHARON_GECOS" = '${LINUX_ACCOUNT_COMMENT}' ]`);
    expect(sh.indexOf('"$CHARON_GECOS" =')).toBeLessThan(sh.indexOf('userdel --remove "$CHARON_USER"'));
    expect(sh).toContain("CHARON_SERVER='192.0.2.10'");
    expect(sh).toContain("/etc/systemd/system/charon-agent.service");
    expect(sh).not.toMatch(/__[A-Z_]+__/);
    expect(sh.toLowerCase()).not.toContain("polaris");
  });

  it("the markers it checks are the ones the ONBOARDING script writes", () => {
    const on = buildLinuxOnboardingScript({ publicKey: CURRENT, username: "charon-agent", accountMode: "create" });
    expect(on).toContain(`--comment "${LINUX_ACCOUNT_COMMENT}"`);
    expect(on).toContain("# Managed by Charon");
    expect(on).toContain("/etc/sudoers.d/charon-agent");
  });

  it("leaves an existing account and an untouched firewall alone", () => {
    const existing = buildLinuxOffboardingScript({ ...LIN, accountMode: "existing" });
    expect(existing).not.toContain("userdel");
    expect(existing).toContain("no Charon server address configured");
    expect(existing).not.toContain("firewall-cmd --permanent");
  });

  it("refuses injection through the username, the key or the server address", () => {
    expect(() => buildLinuxOffboardingScript({ ...LIN, username: "x; rm -rf /" })).toThrow();
    expect(() => buildLinuxOffboardingScript({ ...LIN, publicKey: "ssh-ed25519 AAAA' ; id ; '" })).toThrow();
    expect(() => buildLinuxOffboardingScript({ ...LIN, charonServerIp: "1.2.3.4; id" })).toThrow();
  });
});
