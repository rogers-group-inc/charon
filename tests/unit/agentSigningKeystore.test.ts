/**
 * tests/unit/agentSigningKeystore.test.ts — the uploaded ("managed")
 * code-signing keystore: installKeystore / removeManagedKeystore /
 * keystoreCertInfo.
 *
 * keytool is replaced by a fake that answers from h.keytool, and the state
 * directory is a temp one, so these assert what Charon does around the tool:
 * the upload is validated BEFORE it replaces anything, a wrong password or a
 * keystore without a private key leaves the installed keystore and the config
 * untouched, the password reaches keytool through the environment only, it is
 * stored sealed, and removal only ever touches the managed file.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, mkdirSync, writeFileSync } from "node:fs";

const h = vi.hoisted(() => {
  process.env.CHARON_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
  const sep = process.platform === "win32" ? "\\" : "/";
  const tmp = process.env.TEMP || process.env.TMPDIR || "/tmp";
  const root = `${tmp}${sep}charon-signing-${process.pid}-${Date.now()}`;
  return {
    root,
    signingDir: [root, "data", "signing"].join(sep),
    rows: new Map<string, any>(),
    // "ok" | "wrong-password" | "missing" | "cert-only"
    keytool: "ok" as string,
    calls: [] as Array<{ cmd: string; args: string[]; env: Record<string, string> }>,
  };
});

vi.mock("../../src/utils/paths.js", () => ({ STATE_DIR: h.root, SIGNING_DIR: h.signingDir }));
vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: vi.fn(async ({ where }: any) => (h.rows.has(where.key) ? { key: where.key, value: h.rows.get(where.key) } : null)),
      upsert: vi.fn(async ({ where, create, update }: any) => { h.rows.set(where.key, h.rows.has(where.key) ? update.value : create.value); }),
      deleteMany: vi.fn(async ({ where }: any) => { h.rows.delete(where.key); }),
    },
  },
}));

const VERBOSE = (entry: string) => [
  "Alias name: codesign",
  `Entry type: ${entry}`,
  "Owner: CN=Example Publisher, O=Example Org",
  "Issuer: CN=Example Issuing CA, DC=example, DC=test",
  "Valid from: Wed Aug 26 00:00:00 UTC 2026 until: Fri Aug 26 00:00:00 UTC 2028",
  "\t SHA256: 11:22:33",
].join("\n");

vi.mock("node:child_process", () => {
  const execFile = (cmd: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === "function" ? opts : cb;
    const o = typeof opts === "function" ? {} : opts;
    setImmediate(() => {
      h.calls.push({ cmd, args, env: o?.env ?? {} });
      // No java and no keytool anywhere: the degraded, unverified path.
      if (h.keytool === "missing" || cmd !== "keytool") return done(Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" }), "", "");
      if (h.keytool === "wrong-password") return done(Object.assign(new Error("exit 1"), { stderr: "keytool error: java.io.IOException: keystore password was incorrect" }), "", "");
      const entry = h.keytool === "cert-only" ? "trustedCertEntry" : "PrivateKeyEntry";
      if (args.includes("-v")) return done(null, VERBOSE(entry), "");
      done(null, `codesign, Aug 26, 2026, ${entry},\n`, "");
    });
    return { killed: false, kill() { return true; } };
  };
  (execFile as any)[Symbol.for("nodejs.util.promisify.custom")] = (cmd: string, args: string[], opts: any) =>
    new Promise((resolve, reject) => execFile(cmd, args, opts, (err: any, stdout: string, stderr: string) => err ? reject(err) : resolve({ stdout, stderr })));
  return { execFile, default: { execFile } };
});

import {
  installKeystore, removeManagedKeystore, keystoreCertInfo, getSigningConfigRaw, getSigningConfigMasked, updateSigningConfig,
  MANAGED_KEYSTORE_PATH, AGENT_SIGNING_SETTING_KEY, SIGNING_PASSWORD_ENV,
} from "../../src/services/agentSigningService.js";
import { isEncryptedEnvelope } from "../../src/utils/crypto.js";

const pfx = (fill: number) => Buffer.concat([Buffer.from([0x30, 0x82, 0x0a, 0x00]), Buffer.alloc(200, fill)]);
const PW = "keystore-pw-12345";

beforeEach(() => {
  rmSync(h.root, { recursive: true, force: true });
  h.rows.clear();
  h.calls.length = 0;
  h.keytool = "ok";
});
afterAll(() => rmSync(h.root, { recursive: true, force: true }));

describe("installKeystore", () => {
  it("stores the keystore outside any served directory, points the config at it, and seals the password", async () => {
    const res = await installKeystore(pfx(1), PW);
    expect(res).toMatchObject({ path: MANAGED_KEYSTORE_PATH, verified: true });
    expect(res.info).toMatchObject({ subject: "CN=Example Publisher, O=Example Org", hasPrivateKey: true, fingerprintSha256: "11:22:33" });
    expect(MANAGED_KEYSTORE_PATH.startsWith(h.signingDir)).toBe(true);
    expect(MANAGED_KEYSTORE_PATH).not.toContain("uploads");
    expect(readFileSync(MANAGED_KEYSTORE_PATH).equals(pfx(1))).toBe(true);
    // Nothing but the keystore is left behind.
    expect(readdirSync(h.signingDir)).toEqual(["codesign.pfx"]);

    const stored = h.rows.get(AGENT_SIGNING_SETTING_KEY);
    expect(stored.keystorePath).toBe(MANAGED_KEYSTORE_PATH);
    expect(isEncryptedEnvelope(stored.keystorePassword)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(PW);
    expect((await getSigningConfigMasked()).keystorePassword).not.toBe(PW);
    expect((await getSigningConfigRaw()).keystorePassword).toBe(PW);
  });

  it.skipIf(process.platform === "win32")("keeps the directory and the keystore owner-only", async () => {
    await installKeystore(pfx(1), PW);
    expect(statSync(h.signingDir).mode & 0o777).toBe(0o700);
    expect(statSync(MANAGED_KEYSTORE_PATH).mode & 0o777).toBe(0o400);
  });

  it("hands keytool the password through the environment, never on the command line", async () => {
    await installKeystore(pfx(1), PW);
    const kt = h.calls.filter((c) => c.cmd === "keytool");
    expect(kt.length).toBeGreaterThan(0);
    for (const c of kt) {
      expect(c.args.join(" ")).not.toContain(PW);
      expect(c.args).toContain("-storepass:env");
      expect(c.env[SIGNING_PASSWORD_ENV]).toBe(PW);
    }
  });

  it("a wrong password replaces NOTHING: the installed keystore and its config survive", async () => {
    await installKeystore(pfx(1), PW);
    const before = JSON.stringify(h.rows.get(AGENT_SIGNING_SETTING_KEY));
    h.keytool = "wrong-password";
    await expect(installKeystore(pfx(2), "not-the-password")).rejects.toMatchObject({ httpStatus: 400, message: expect.stringContaining("could not be opened") });
    expect(readFileSync(MANAGED_KEYSTORE_PATH).equals(pfx(1))).toBe(true);
    expect(JSON.stringify(h.rows.get(AGENT_SIGNING_SETTING_KEY))).toBe(before);
    expect(readdirSync(h.signingDir)).toEqual(["codesign.pfx"]);
  });

  it("the error never echoes the password that was tried", async () => {
    h.keytool = "wrong-password";
    const err: any = await installKeystore(pfx(2), "not-the-password").catch((e) => e);
    expect(err.message).not.toContain("not-the-password");
  });

  it("refuses a keystore that holds no private key — it could never sign", async () => {
    await installKeystore(pfx(1), PW);
    h.keytool = "cert-only";
    await expect(installKeystore(pfx(3), PW)).rejects.toMatchObject({ httpStatus: 400, message: expect.stringContaining("no private key") });
    expect(readFileSync(MANAGED_KEYSTORE_PATH).equals(pfx(1))).toBe(true);
  });

  it("refuses a PEM file, an empty password, and a non-keystore before anything is written", async () => {
    await expect(installKeystore(Buffer.from("-----BEGIN CERTIFICATE-----\n" + "A".repeat(100)), PW)).rejects.toMatchObject({ httpStatus: 400, message: expect.stringContaining("PEM") });
    await expect(installKeystore(pfx(1), "")).rejects.toMatchObject({ httpStatus: 400 });
    await expect(installKeystore(Buffer.alloc(200, 0x89), PW)).rejects.toMatchObject({ httpStatus: 400 });
    expect(existsSync(h.signingDir)).toBe(false);
    expect(h.calls).toHaveLength(0);
  });

  it("without keytool the upload is stored UNVERIFIED and says so", async () => {
    h.keytool = "missing";
    const res = await installKeystore(pfx(4), PW);
    expect(res.verified).toBe(false);
    expect(res.info).toBeNull();
    expect(res.warning).toMatch(/NOT verified/);
    expect(readFileSync(MANAGED_KEYSTORE_PATH).equals(pfx(4))).toBe(true);
  });

  it("an upload replaces an operator-typed keystore path, with the new password", async () => {
    const typed = process.platform === "win32" ? "C:\\keys\\mine.pfx" : "/etc/charon/mine.pfx";
    await updateSigningConfig({ enabled: true, keystorePath: typed, keystorePassword: "typed-password-1" });
    await installKeystore(pfx(1), PW);
    const raw = await getSigningConfigRaw();
    expect(raw).toMatchObject({ enabled: true, keystorePath: MANAGED_KEYSTORE_PATH, keystorePassword: PW });
  });
});

describe("removeManagedKeystore", () => {
  it("deletes the uploaded keystore and clears its path and password", async () => {
    await installKeystore(pfx(1), PW);
    expect(await removeManagedKeystore()).toEqual({ removed: true });
    expect(existsSync(MANAGED_KEYSTORE_PATH)).toBe(false);
    expect(h.rows.get(AGENT_SIGNING_SETTING_KEY)).toMatchObject({ keystorePath: "", keystorePassword: "" });
    expect(await removeManagedKeystore()).toEqual({ removed: false });
  });

  it("never touches a keystore the operator placed themselves, nor its config", async () => {
    const own = [h.root, "mine.pfx"].join(process.platform === "win32" ? "\\" : "/");
    mkdirSync(h.root, { recursive: true });
    writeFileSync(own, pfx(9));
    await updateSigningConfig({ keystorePath: own, keystorePassword: "typed-password-1" });
    expect(await removeManagedKeystore()).toEqual({ removed: false });
    expect(existsSync(own)).toBe(true);
    expect((await getSigningConfigRaw())).toMatchObject({ keystorePath: own, keystorePassword: "typed-password-1" });
  });
});

describe("keystoreCertInfo", () => {
  it("is null without a keystore or a password, without spawning anything", async () => {
    expect(await keystoreCertInfo({ keystorePath: "", keystorePassword: PW })).toBeNull();
    expect(await keystoreCertInfo({ keystorePath: MANAGED_KEYSTORE_PATH, keystorePassword: "" })).toBeNull();
    expect(h.calls).toHaveLength(0);
  });

  it("is null — not an error — when keytool is missing or the password is wrong", async () => {
    h.keytool = "missing";
    expect(await keystoreCertInfo({ keystorePath: MANAGED_KEYSTORE_PATH, keystorePassword: PW })).toBeNull();
    h.keytool = "wrong-password";
    expect(await keystoreCertInfo({ keystorePath: MANAGED_KEYSTORE_PATH, keystorePassword: PW })).toBeNull();
  });
});
