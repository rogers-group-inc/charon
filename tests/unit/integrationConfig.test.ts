import { describe, it, expect, beforeAll } from "vitest";
import { writeConfig, readConfigMasked, decryptConfig } from "../../src/services/integrationConfig.ts";
import { isEncryptedEnvelope, SECRET_MASK } from "../../src/utils/crypto.ts";

beforeAll(() => {
  process.env.CHARON_DATA_KEY = Buffer.alloc(32, 9).toString("base64");
});

describe("integration config secrets", () => {
  it("encrypts secret fields at rest, leaves non-secrets plaintext", () => {
    const stored = writeConfig("entraid", null, { tenantId: "t1", clientId: "c1", clientSecret: "s3cr3t" });
    expect(stored.tenantId).toBe("t1");
    expect(isEncryptedEnvelope(stored.clientSecret as string)).toBe(true);
  });

  it("masks secrets on read", () => {
    const stored = writeConfig("fortigate", null, { host: "fw", apiToken: "abc123" });
    const masked = readConfigMasked("fortigate", stored);
    expect(masked.host).toBe("fw");
    expect(masked.apiToken).toBe(SECRET_MASK);
  });

  it("preserves the stored secret when the mask is resubmitted (preserved-on-unchanged)", () => {
    const stored = writeConfig("fortigate", null, { host: "fw", apiToken: "abc123", vdom: "root" });
    const updated = writeConfig("fortigate", stored, { host: "fw", apiToken: SECRET_MASK, vdom: "dmz" });
    expect(updated.vdom).toBe("dmz");
    expect(updated.apiToken).toBe(stored.apiToken); // unchanged ciphertext
    expect(decryptConfig("fortigate", updated).apiToken).toBe("abc123");
  });

  it("refuses to reuse a stored secret when its destination moves (secret follows its destination)", () => {
    // Only keys the stored row HAS are compared (a key never stored is not a move).
    const stored = writeConfig("fortigate", null, { host: "fw", apiToken: "abc123", verifySsl: true });
    expect(() => writeConfig("fortigate", stored, { host: "fw2", apiToken: SECRET_MASK })).toThrow(/"host" was changed/);
    expect(() => writeConfig("fortigate", stored, { host: "fw", verifySsl: false, apiToken: "" })).toThrow(/"verifySsl" was changed/);
    // Re-entering the secret with the new destination is fine.
    const moved = writeConfig("fortigate", stored, { host: "fw2", apiToken: "new-token" });
    expect(decryptConfig("fortigate", moved).apiToken).toBe("new-token");
  });

  it("treats FortiManager's direct-mode FortiGate token as a secret", () => {
    const stored = writeConfig("fortimanager", null, { host: "fmg", apiToken: "a", useProxy: false, fortigateApiToken: "gate-token" });
    expect(isEncryptedEnvelope(stored.fortigateApiToken as string)).toBe(true);
    expect(readConfigMasked("fortimanager", stored).fortigateApiToken).toBe(SECRET_MASK);
    expect(() => writeConfig("fortimanager", stored, { useProxy: true, fortigateApiToken: SECRET_MASK })).toThrow(/"useProxy" was changed/);
  });

  it("Azure Arc: the client secret is sealed and masked, and follows its tenant and app registration", () => {
    const stored = writeConfig("azurearc", null, { tenantId: "tenant-a", clientId: "client-a", clientSecret: "arc-secret", allowRunCommand: false });
    expect(stored.tenantId).toBe("tenant-a");
    expect(isEncryptedEnvelope(stored.clientSecret as string)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain("arc-secret");
    expect(readConfigMasked("azurearc", stored).clientSecret).toBe(SECRET_MASK);
    expect(decryptConfig("azurearc", stored).clientSecret).toBe("arc-secret");

    // An ordinary edit keeps the stored secret...
    const edited = writeConfig("azurearc", stored, { tenantId: "tenant-a", clientId: "client-a", clientSecret: SECRET_MASK, allowRunCommand: true });
    expect(edited.allowRunCommand).toBe(true);
    expect(decryptConfig("azurearc", edited).clientSecret).toBe("arc-secret");
    // ...but re-pointing the tenant or the app registration does not (rule 11a):
    // the secret would be posted to a token endpoint the editor chose.
    expect(() => writeConfig("azurearc", stored, { tenantId: "tenant-evil", clientSecret: SECRET_MASK })).toThrow(/"tenantId" was changed/);
    expect(() => writeConfig("azurearc", stored, { clientId: "client-evil", clientSecret: "" })).toThrow(/"clientId" was changed/);
    const moved = writeConfig("azurearc", stored, { tenantId: "tenant-b", clientSecret: "new-secret" });
    expect(decryptConfig("azurearc", moved).clientSecret).toBe("new-secret");
  });

  it("Entra ID follows the same tenant / client rule", () => {
    const stored = writeConfig("entraid", null, { tenantId: "tenant-a", clientId: "client-a", clientSecret: "s3cr3t" });
    expect(() => writeConfig("entraid", stored, { tenantId: "tenant-evil", clientId: "client-a", clientSecret: SECRET_MASK })).toThrow(/"tenantId" was changed/);
    // Case and surrounding space are not a move.
    expect(decryptConfig("entraid", writeConfig("entraid", stored, { tenantId: " TENANT-A ", clientId: "client-a", clientSecret: SECRET_MASK })).clientSecret).toBe("s3cr3t");
  });

  it("round-trips a secret through decrypt", () => {
    const stored = writeConfig("activedirectory", null, { bindDn: "cn=svc", bindPassword: "p@ss" });
    expect(decryptConfig("activedirectory", stored).bindPassword).toBe("p@ss");
  });
});
