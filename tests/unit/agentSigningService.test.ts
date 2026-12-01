/**
 * tests/unit/agentSigningService.test.ts — optional Windows code signing.
 *
 * The properties that matter: the keystore password is sealed at rest, masked
 * on the way out, never on a command line, and never reused against a keystore
 * path that changed; and the jsign jar (code that will be executed) cannot be
 * chosen through the settings API.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  // A fixed test key, set before crypto.ts resolves one (the same way
  // settingSecret.test.ts does).
  process.env.CHARON_DATA_KEY = Buffer.alloc(32, 5).toString("base64");
  return { rows: new Map<string, any>() };
});

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: vi.fn(async ({ where }: any) => (h.rows.has(where.key) ? { key: where.key, value: h.rows.get(where.key) } : null)),
      upsert: vi.fn(async ({ where, create, update }: any) => { h.rows.set(where.key, h.rows.has(where.key) ? update.value : create.value); }),
      deleteMany: vi.fn(async ({ where }: any) => { h.rows.delete(where.key); }),
    },
  },
}));

import {
  buildJsignArgs, scrubSecrets, parseKeytoolAliases, parseJavaHome, isKeytoolMissing, aliasAdvisory,
  maskSigningConfig, mergeSigningConfig, normalizeTsaUrl, isSigningConfigured, jsignJarCandidates,
  updateSigningConfig, getSigningConfigRaw, getSigningConfigMasked, recordSigningFailure, getSigningAlert,
  clearSigningFailure, testSigningSetup,
  SIGNING_PASSWORD_ENV, DEFAULT_TSA_URL, AGENT_SIGNING_SETTING_KEY, SECRET_MASK,
} from "../../src/services/agentSigningService.js";
import { isEncryptedEnvelope } from "../../src/utils/crypto.js";

const ABS = process.platform === "win32" ? "C:\\keys\\codesign.pfx" : "/etc/charon/codesign.pfx";
const ABS2 = process.platform === "win32" ? "C:\\other\\mine.pfx" : "/tmp/mine.pfx";
const EMPTY = { enabled: false, keystorePath: "", keystorePassword: "", alias: "", tsaUrl: DEFAULT_TSA_URL };

beforeEach(() => { h.rows.clear(); delete process.env.CHARON_JSIGN_JAR; });

describe("jsign invocation", () => {
  it("never puts the password on the command line", () => {
    const args = buildJsignArgs({ jarPath: "/opt/charon/tools/jsign.jar", keystorePath: ABS, alias: "codesign", tsaUrl: DEFAULT_TSA_URL, filePath: "/x/charon-agent-windows-amd64.exe" });
    expect(args).toEqual([
      "-jar", "/opt/charon/tools/jsign.jar", "--storetype", "PKCS12", "--keystore", ABS,
      "--storepass", `env:${SIGNING_PASSWORD_ENV}`, "--alias", "codesign",
      "--tsaurl", DEFAULT_TSA_URL, "--tsmode", "RFC3161", "/x/charon-agent-windows-amd64.exe",
    ]);
    expect(SIGNING_PASSWORD_ENV).toBe("CHARON_SIGNING_PASSWORD");
  });

  it("omits --alias when none is configured", () => {
    expect(buildJsignArgs({ jarPath: "j.jar", keystorePath: ABS, tsaUrl: DEFAULT_TSA_URL, filePath: "f.exe" })).not.toContain("--alias");
  });

  it("scrubs the password out of tool output", () => {
    expect(scrubSecrets("keystore password was incorrect: hunter2-long", ["hunter2-long"])).toBe("keystore password was incorrect: [redacted]");
    expect(scrubSecrets("abc", ["ab"])).toBe("abc"); // too short to be a secret worth redacting
    expect(scrubSecrets("x", [undefined])).toBe("x");
  });

  it("only looks for the jar at fixed locations or an absolute .jar in the environment", () => {
    const fixed = jsignJarCandidates();
    expect(fixed.every((p) => p.endsWith("jsign.jar"))).toBe(true);
    process.env.CHARON_JSIGN_JAR = "relative/jsign.jar";
    expect(jsignJarCandidates()).toEqual(fixed);
    process.env.CHARON_JSIGN_JAR = ABS; // absolute, but not a jar
    expect(jsignJarCandidates()).toEqual(fixed);
    const jar = process.platform === "win32" ? "C:\\tools\\jsign.jar" : "/srv/tools/jsign.jar";
    process.env.CHARON_JSIGN_JAR = jar;
    expect(jsignJarCandidates()[0]).toBe(jar);
  });
});

describe("pure helpers", () => {
  it("parses keytool aliases and java.home", () => {
    expect(parseKeytoolAliases("Keystore type: PKCS12\n\ncodesign, Jan 1, 2026, PrivateKeyEntry, \nroot, Jan 1, 2026, trustedCertEntry, \n")).toEqual(["codesign", "root"]);
    expect(parseJavaHome("Property settings:\n    java.home = /usr/lib/jvm/java-21\n    java.io.tmpdir = /tmp\n")).toBe("/usr/lib/jvm/java-21");
    expect(parseJavaHome("nothing")).toBeNull();
  });

  it("words the alias advisory and the missing-keytool case", () => {
    expect(aliasAdvisory("a", ["a", "b"])).toContain("found");
    expect(aliasAdvisory("z", ["a"])).toContain("NOT in this keystore");
    expect(aliasAdvisory("", ["a", "b"])).toContain("set an alias");
    expect(aliasAdvisory("", ["a"])).toBe("");
    expect(isKeytoolMissing("keytool not available — password not verified")).toBe(true);
    expect(isKeytoolMissing("keystore password was incorrect")).toBe(false);
  });

  it("validates the timestamp URL and defaults a blank one", () => {
    expect(normalizeTsaUrl("")).toBe(DEFAULT_TSA_URL);
    expect(normalizeTsaUrl("https://tsa.example.test/")).toBe("https://tsa.example.test");
    expect(() => normalizeTsaUrl("file:///etc/passwd")).toThrow();
    expect(() => normalizeTsaUrl("https://user:pw@tsa.example.test")).toThrow();
    expect(() => normalizeTsaUrl("not a url")).toThrow();
  });

  it("needs path, password and TSA to count as configured", () => {
    expect(isSigningConfigured({ ...EMPTY, keystorePath: ABS, keystorePassword: "pw" })).toBe(true);
    expect(isSigningConfigured({ ...EMPTY, keystorePath: ABS })).toBe(false);
    expect(isSigningConfigured({ ...EMPTY, keystorePath: ABS, keystorePassword: "pw", tsaUrl: "" })).toBe(false);
  });
});

describe("config merge", () => {
  it("seals a new password, masks it on the way out", () => {
    const next = mergeSigningConfig({ enabled: true, keystorePath: ABS, keystorePassword: "correct horse" }, EMPTY);
    expect(isEncryptedEnvelope(next.keystorePassword)).toBe(true);
    expect(next.keystorePassword).not.toContain("correct horse");
    const masked = maskSigningConfig(next);
    expect(masked.keystorePassword).toBe(SECRET_MASK);
    expect(masked.keystorePasswordSet).toBe(true);
    expect(JSON.stringify(masked)).not.toContain("correct horse");
  });

  it("an echoed mask or an omitted password keeps the stored one", () => {
    const stored = mergeSigningConfig({ keystorePath: ABS, keystorePassword: "pw-one-two" }, EMPTY);
    expect(mergeSigningConfig({ keystorePassword: SECRET_MASK, alias: "a" }, stored).keystorePassword).toBe(stored.keystorePassword);
    expect(mergeSigningConfig({ enabled: true }, stored).keystorePassword).toBe(stored.keystorePassword);
    expect(mergeSigningConfig({ keystorePassword: "" }, stored).keystorePassword).toBe(stored.keystorePassword);
  });

  it("never reuses the stored password against a different keystore path", () => {
    const stored = mergeSigningConfig({ keystorePath: ABS, keystorePassword: "pw-one-two" }, EMPTY);
    expect(() => mergeSigningConfig({ keystorePath: ABS2, keystorePassword: SECRET_MASK }, stored)).toThrow(/keystore path changed/);
    expect(() => mergeSigningConfig({ keystorePath: ABS2 }, stored)).toThrow(/keystore path changed/);
    // Re-entering the password with the new path is the supported way.
    const moved = mergeSigningConfig({ keystorePath: ABS2, keystorePassword: "pw-three" }, stored);
    expect(moved.keystorePath).toBe(ABS2);
    expect(moved.keystorePassword).not.toBe(stored.keystorePassword);
  });

  it("refuses a relative keystore path and control characters", () => {
    expect(() => mergeSigningConfig({ keystorePath: "codesign.pfx" }, EMPTY)).toThrow(/absolute/);
    expect(() => mergeSigningConfig({ alias: "a\nb" }, EMPTY)).toThrow();
  });

  it("ignores fields it does not own — there is no way to set a jar path", () => {
    const next = mergeSigningConfig({ jsignJarPath: "/tmp/evil.jar", keystorePasswordSet: true } as any, EMPTY);
    expect(Object.keys(next).sort()).toEqual(["alias", "enabled", "keystorePassword", "keystorePath", "tsaUrl"]);
  });
});

describe("persistence", () => {
  it("stores the password sealed, returns it masked, and opens it only for in-process use", async () => {
    const masked = await updateSigningConfig({ enabled: true, keystorePath: ABS, keystorePassword: "s3cret-value" });
    expect(masked.keystorePassword).toBe(SECRET_MASK);
    const stored = h.rows.get(AGENT_SIGNING_SETTING_KEY);
    expect(JSON.stringify(stored)).not.toContain("s3cret-value");
    expect(isEncryptedEnvelope(stored.keystorePassword)).toBe(true);
    expect((await getSigningConfigRaw()).keystorePassword).toBe("s3cret-value");
    expect((await getSigningConfigMasked()).keystorePassword).toBe(SECRET_MASK);
  });

  it("is off by default, and an unset config is not 'configured'", async () => {
    const cfg = await getSigningConfigRaw();
    expect(cfg.enabled).toBe(false);
    expect(isSigningConfigured(cfg)).toBe(false);
    await expect(testSigningSetup()).resolves.toMatchObject({ ok: false });
  });

  it("records, reads and clears the failure stamp; disabling signing clears it", async () => {
    await recordSigningFailure({ at: "2026-01-01T00:00:00.000Z", buildId: "b1", version: "0.2.0", files: ["charon-agent-windows-amd64.exe"], error: "jsign exited non-zero" });
    expect((await getSigningAlert()).failure).toMatchObject({ version: "0.2.0", files: ["charon-agent-windows-amd64.exe"] });
    await clearSigningFailure();
    expect((await getSigningAlert()).failure).toBeNull();

    await updateSigningConfig({ enabled: true, keystorePath: ABS, keystorePassword: "s3cret-value" });
    await recordSigningFailure({ at: "2026-01-02T00:00:00.000Z", buildId: "b2", version: "0.2.1", files: [], error: "x" });
    await updateSigningConfig({ enabled: false });
    expect((await getSigningAlert()).failure).toBeNull();
  });
});
