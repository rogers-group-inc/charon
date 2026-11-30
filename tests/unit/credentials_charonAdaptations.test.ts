/**
 * tests/unit/credentials_charonAdaptations.test.ts — the pieces of the
 * Server Settings → Credentials port that differ from polaris:
 *
 *   - safeRegex: native engine + RE2-syntax contract + catastrophic-shape refusal
 *     (polaris uses re2js, which Charon does not carry);
 *   - credential secrets sealed with Charon's AES-256-GCM envelopes at rest,
 *     opened on reveal, masked at the API, mask round-trip preserving them;
 *   - only the agent-era credential types (winrm / ssh / restapi) are accepted.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { safeRegexProblem, compileSafeRegex, hasNestedQuantifier } from "../../src/utils/safeRegex.js";
import {
  sealSecrets,
  openSecrets,
  stripSecrets,
  mergeConfigPreservingSecrets,
  CREDENTIAL_TYPES,
} from "../../src/services/credentials/credentialService.js";
import { isEncryptedEnvelope } from "../../src/utils/crypto.js";
import { SECRET_MASK } from "../../src/utils/secretMask.js";
import { validateConfig, createCredential } from "../../src/services/credentials/credentialService.js";

beforeAll(() => {
  process.env.CHARON_DATA_KEY = randomBytes(32).toString("base64");
});

describe("safeRegex (Charon engine)", () => {
  it("accepts ordinary operator patterns and matches like RegExp", () => {
    expect(safeRegexProblem("^FortiSwitch\\s+(\\S+)$", { ignoreCase: true })).toBeNull();
    const re = compileSafeRegex("S(\\d+)", { ignoreCase: true });
    expect(re.exec("model s548df")).toEqual(["s548", "548"]);
    expect(re.test("nothing")).toBe(false);
    expect(re.execAll("S1 S22").map((m) => m.index)).toEqual([0, 3]);
  });

  it("refuses lookaround and backreferences (RE2 syntax contract)", () => {
    expect(safeRegexProblem("foo(?=bar)")).toMatch(/lookahead or lookbehind/);
    expect(safeRegexProblem("(?<!x)y")).toMatch(/lookahead or lookbehind/);
    expect(safeRegexProblem("(a)\\1")).toMatch(/backreference/);
  });

  it("refuses the nested-quantifier shapes at validation time", () => {
    expect(hasNestedQuantifier("(a+)+b")).toBe(true);
    expect(hasNestedQuantifier("(.*)*x")).toBe(true);
    expect(hasNestedQuantifier("(\\w+\\s?){2,}")).toBe(true);
    expect(hasNestedQuantifier("(ab)+c")).toBe(false);
    expect(hasNestedQuantifier("[(a+)+]")).toBe(false);
    expect(hasNestedQuantifier("(a+)?b")).toBe(false);
    expect(safeRegexProblem("(a+)+b")).toMatch(/repeats a group/);
  });

  it("still compiles the ported MIB parser's own fixed patterns", () => {
    expect(() => compileSafeRegex(String.raw`([A-Z][A-Za-z0-9-]*)\s+DEFINITIONS(?:\s+[A-Z-]+)*\s*::=\s*BEGIN`)).not.toThrow();
  });

  it("reports an invalid pattern in operator words", () => {
    expect(safeRegexProblem("(unclosed")).toMatch(/Invalid regex/);
  });
});

describe("credential secrets at rest", () => {
  it("seals only the type's secret fields and opens them back", () => {
    const cfg = { username: "deploy", privateKey: "a-key", passphrase: "p-key", verifyHostKey: true };
    const sealed = sealSecrets("ssh", cfg);
    expect(sealed.username).toBe("deploy");
    expect(isEncryptedEnvelope(sealed.privateKey)).toBe(true);
    expect(isEncryptedEnvelope(sealed.passphrase)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain("a-key");
    expect(openSecrets("ssh", sealed)).toEqual(cfg);
  });

  it("does not double-seal and passes legacy plaintext through on open", () => {
    const once = sealSecrets("winrm", { username: "u", password: "pw" });
    expect(sealSecrets("winrm", once).password).toBe(once.password);
    expect(openSecrets("winrm", { username: "u", password: "plain" }).password).toBe("plain");
  });

  it("masks sealed secrets at the API boundary", () => {
    const sealed = sealSecrets("ssh", { username: "u", password: "pw", privateKey: "KEY", passphrase: "" });
    const out = stripSecrets({ id: "x", name: "n", type: "ssh", config: sealed, createdBy: null, createdAt: new Date(), updatedAt: new Date() });
    expect(out.config.password).toBe(SECRET_MASK);
    expect(out.config.privateKey).toBe(SECRET_MASK);
    expect(out.config.passphrase).toBe("");
    expect(out.config.username).toBe("u");
  });

  it("a resubmitted mask keeps the stored secret on merge", () => {
    const merged = mergeConfigPreservingSecrets("restapi", { baseUrl: "https://a", apiToken: "real" }, { baseUrl: "https://b", apiToken: SECRET_MASK });
    expect(merged).toEqual({ baseUrl: "https://b", apiToken: "real" });
  });

  it("covers only the agent-era credential types", () => {
    expect([...CREDENTIAL_TYPES].sort()).toEqual(["restapi", "ssh", "winrm"]);
  });
});

describe("retired polaris credential types", () => {
  it("validateConfig refuses snmp and http", () => {
    expect(() => validateConfig("snmp" as any, { version: "v2c", community: "public" })).toThrow(/Unknown credential type/);
    expect(() => validateConfig("http" as any, { authMode: "bearer", apiToken: "t" })).toThrow(/Unknown credential type/);
  });

  it("createCredential refuses them before touching the database", async () => {
    await expect(createCredential({ name: "x", type: "snmp" as any, config: {} })).rejects.toThrow(/Credential type must be one of: winrm, ssh, restapi/);
  });
});
