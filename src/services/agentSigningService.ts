/**
 * src/services/agentSigningService.ts — optional code signing of the Windows
 * agent binaries (internal-CA PKCS#12 via jsign).
 *
 * Ported from polaris's agentSigningService. Owns the `agent.codeSigning`
 * Setting (the operator's signing config), the `agent.signing.lastFailure`
 * Setting (a durable failure stamp — in-memory build state lives an hour,
 * which is too short for something an operator may not look at for days), and
 * the jsign invocation itself, and the operator-uploaded ("managed")
 * keystore: installKeystore() / removeManagedKeystore() / keystoreCertInfo().
 *
 * ── Why an internal CA rather than a public one ────────────────────────────
 * Freshly compiled Go binaries are a textbook match for Defender's ML
 * heuristics, and every in-app build produces a new hash, so per-file
 * reputation resets each time. An internal CA buys a deterministic allow on a
 * managed fleet (a Defender for Endpoint certificate indicator, or an App
 * Control publisher rule) instead of waiting on cloud reputation. The trade,
 * accepted deliberately: it covers only machines that trust the internal
 * root. Signing is OFF by default and nothing requires it.
 *
 * ── Keystore ───────────────────────────────────────────────────────────────
 * A PKCS#12 (.pfx/.p12) file on the Charon host. The password reaches jsign
 * via `--storepass env:CHARON_SIGNING_PASSWORD` (jsign's env: indirection),
 * never via argv, so it cannot appear in process listings or error output;
 * the same indirection carries it to keytool's `-storepass:env` in the test
 * path. At rest it is a crypto.ts envelope inside the Setting row
 * (utils/settingSecret.ts, business rules 3 / 3b) and a GET only ever returns
 * the mask. The private key itself lives on disk, so its custody rests on
 * host hardening (0400, owned by the service user) — nothing in this module
 * can enforce that.
 *
 * A stored password never follows a changed keystore PATH: changing the path
 * in the same save as echoing the mask is refused (the destination rule in
 * settingSecret.ts) — otherwise write access to this setting would let someone
 * point the stored password at a keystore of their own and watch it open.
 *
 * ── The jsign jar is NOT configurable from the UI ──────────────────────────
 * It is run with `java -jar`, i.e. as code, as the Charon service user. A
 * path typed into a settings form would turn settings-write into code
 * execution, so the jar is found only at fixed install locations or through
 * the CHARON_JSIGN_JAR environment variable (operator-installed, like the
 * unit file).
 *
 * ── Timestamping is REQUIRED ───────────────────────────────────────────────
 * For PKCS12, jsign timestamps only when told to. Without a countersignature
 * every signature in the fleet goes invalid the moment the signing cert
 * expires — so `tsaUrl` is part of isSigningConfigured().
 *
 * Signing is FAIL-OPEN by design: a failure marks the sign step failed,
 * stamps the failure Setting and writes a warning Event, but the build
 * completes and ships unsigned binaries. Signing never blocks a rollout.
 */

import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { stat, access, writeFile, rename, unlink, chmod } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { resolve as resolvePath, isAbsolute } from "node:path";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { STATE_DIR, SIGNING_DIR } from "../utils/paths.js";
import { ensurePrivateDir } from "../utils/privateFiles.js";
import { SECRET_MASK } from "../utils/secretMask.js";
import { trimTrailing } from "../utils/trimTrailing.js";
import { maskSettingSecret, nextSettingSecret, openSettingSecret } from "../utils/settingSecret.js";

const execFileAsync = promisify(execFile);

// ─── Setting keys + constants ─────────────────────────────────────────

export const AGENT_SIGNING_SETTING_KEY = "agent.codeSigning";
export const SIGNING_FAILURE_SETTING_KEY = "agent.signing.lastFailure";

/**
 * Env var the keystore password is passed through, for BOTH jsign
 * (`--storepass env:<name>`) and keytool (`-storepass:env <name>`). Never argv.
 */
export const SIGNING_PASSWORD_ENV = "CHARON_SIGNING_PASSWORD";

/**
 * Default RFC3161 timestamp authority. A public TSA is correct even though the
 * signing cert is internal — a TSA countersigns *when*, not *who*. Operators
 * on a closed network point this at their own timestamping endpoint.
 */
export const DEFAULT_TSA_URL = "http://timestamp.digicert.com";

/** Fixed places resolveJsignJar() looks. */
export const JSIGN_JAR_CANDIDATES: string[] = [
  resolvePath(process.cwd(), "tools", "jsign.jar"),
  resolvePath(STATE_DIR, "tools", "jsign.jar"),
  "/opt/charon/tools/jsign.jar",
];

/** `CHARON_JSIGN_JAR` (absolute path to a .jar) first, then the fixed locations. */
export function jsignJarCandidates(): string[] {
  const fromEnv = process.env.CHARON_JSIGN_JAR?.trim();
  if (fromEnv) {
    if (isAbsolute(fromEnv) && /\.jar$/i.test(fromEnv)) return [fromEnv, ...JSIGN_JAR_CANDIDATES];
    logger.warn("Ignoring CHARON_JSIGN_JAR: it must be an absolute path to a .jar file");
  }
  return JSIGN_JAR_CANDIDATES;
}

// ─── Config shape + mask/merge ────────────────────────────────────────

/** The config as code uses it — the password in the clear, in memory only. */
export interface AgentSigningConfig {
  enabled: boolean;
  /** Absolute path to the PKCS#12 keystore on the Charon host. */
  keystorePath: string;
  keystorePassword: string;
  /** Key alias. Only needed when the keystore holds more than one entry. */
  alias: string;
  /** RFC3161 timestamp authority URL. Required. */
  tsaUrl: string;
}

export interface MaskedSigningConfig extends Omit<AgentSigningConfig, "keystorePassword"> {
  keystorePassword: string; // SECRET_MASK or ""
  keystorePasswordSet: boolean;
}

/** The Setting row's value: the password as a sealed envelope. */
interface StoredSigningConfig extends Omit<AgentSigningConfig, "keystorePassword"> {
  keystorePassword: string;
}

const DEFAULT_STORED: StoredSigningConfig = {
  enabled: false,
  keystorePath: "",
  keystorePassword: "",
  alias: "",
  tsaUrl: DEFAULT_TSA_URL,
};

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
}

function readStored(value: unknown): StoredSigningConfig {
  const v = asObject(value);
  return {
    enabled: v.enabled === true,
    keystorePath: str(v.keystorePath),
    keystorePassword: typeof v.keystorePassword === "string" ? v.keystorePassword : "",
    alias: str(v.alias),
    tsaUrl: str(v.tsaUrl) || DEFAULT_TSA_URL,
  };
}

/** Mask the password; report whether one is stored. Pure. */
export function maskSigningConfig(stored: { enabled: boolean; keystorePath: string; keystorePassword: string; alias: string; tsaUrl: string }): MaskedSigningConfig {
  return {
    enabled: stored.enabled,
    keystorePath: stored.keystorePath,
    alias: stored.alias,
    tsaUrl: stored.tsaUrl,
    keystorePassword: maskSettingSecret(stored.keystorePassword),
    keystorePasswordSet: stored.keystorePassword.length > 0,
  };
}

/** A TSA URL must be plain http(s) — it is handed to jsign as an argument. */
export function normalizeTsaUrl(raw: string): string {
  const v = trimTrailing(raw.trim(), "/");
  if (v === "") return DEFAULT_TSA_URL;
  let u: URL;
  try { u = new URL(v); } catch { throw new AppError(400, "The timestamp authority URL is not a valid URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new AppError(400, "The timestamp authority URL must be http or https");
  if (u.username || u.password) throw new AppError(400, "The timestamp authority URL must not carry credentials");
  return v;
}

/**
 * Merge an incoming (possibly partial, possibly mask-echoing) config onto the
 * stored one and return the value to STORE (password sealed). A blank TSA URL
 * falls back to the default rather than silently disabling signing. The
 * keystore path must be absolute — a relative one would resolve against
 * whatever directory the service happened to start in.
 */
export function mergeSigningConfig(incoming: Record<string, unknown>, current: StoredSigningConfig): StoredSigningConfig {
  const inc = asObject(incoming);
  const keystorePath = inc.keystorePath !== undefined ? str(inc.keystorePath) : current.keystorePath;
  if (keystorePath && !isAbsolute(keystorePath)) throw new AppError(400, "The keystore path must be an absolute path on the Charon server");
  if (/[\r\n\0]/.test(keystorePath)) throw new AppError(400, "The keystore path contains control characters");
  const alias = inc.alias !== undefined ? str(inc.alias) : current.alias;
  if (alias.length > 256 || /[\r\n\0]/.test(alias)) throw new AppError(400, "Invalid key alias");
  const incomingSecret = inc.keystorePassword === undefined || inc.keystorePassword === ""
    ? undefined // omitted or blank: keep what is stored
    : inc.keystorePassword;
  const keystorePassword = nextSettingSecret(
    current.keystorePassword,
    incomingSecret,
    [{ label: "keystore path", current: current.keystorePath, incoming: inc.keystorePath !== undefined ? keystorePath : undefined }],
    "keystore password",
  );
  // An omitted password with a CHANGED path is the same hazard as an echoed
  // mask: the stored password would be tried against a different keystore.
  if (incomingSecret === undefined && current.keystorePassword && keystorePath !== current.keystorePath) {
    throw new AppError(400, "The keystore path changed, so the stored keystore password is not reused: a saved secret is never sent to a new destination. Enter the keystore password again to save this change.");
  }
  return {
    enabled: typeof inc.enabled === "boolean" ? inc.enabled : current.enabled,
    keystorePath,
    keystorePassword,
    alias,
    tsaUrl: inc.tsaUrl !== undefined ? normalizeTsaUrl(str(inc.tsaUrl)) : current.tsaUrl,
  };
}

// ─── Setting persistence ──────────────────────────────────────────────

async function getStored(): Promise<StoredSigningConfig> {
  try {
    const row = await prisma.setting.findUnique({ where: { key: AGENT_SIGNING_SETTING_KEY } });
    return readStored(row?.value);
  } catch {
    return { ...DEFAULT_STORED };
  }
}

/** The config with the password opened. In-process use only — never serialized. */
export async function getSigningConfigRaw(): Promise<AgentSigningConfig> {
  const s = await getStored();
  let password = "";
  try {
    password = openSettingSecret(s.keystorePassword);
  } catch {
    // CHARON_DATA_KEY changed, or the envelope is damaged: signing cannot run,
    // which the fail-open build reports; never crash the build over it. The
    // error is not logged: it was raised while handling the password, and a
    // decrypt failure has only those two causes to report anyway.
    logger.warn("The stored code-signing keystore password could not be opened (CHARON_DATA_KEY changed, or the stored value is damaged)");
  }
  return { ...s, keystorePassword: password };
}

export async function getSigningConfigMasked(): Promise<MaskedSigningConfig> {
  return maskSigningConfig(await getStored());
}

/**
 * Merge-and-save; returns the masked result. Disabling signing also clears
 * the failure stamp — a deliberate opt-out shouldn't leave a stale alert.
 * The Event is the route's job (it knows the actor).
 */
export async function updateSigningConfig(input: Record<string, unknown>): Promise<MaskedSigningConfig> {
  const current = await getStored();
  const next = mergeSigningConfig(input, current);
  await prisma.setting.upsert({
    where: { key: AGENT_SIGNING_SETTING_KEY },
    update: { value: next as object },
    create: { key: AGENT_SIGNING_SETTING_KEY, value: next as object },
  });
  if (!next.enabled && current.enabled) await clearSigningFailure();
  return maskSigningConfig(next);
}

// ─── Failure stamp ────────────────────────────────────────────────────

export interface SigningFailure {
  /** ISO timestamp of the failure. */
  at: string;
  buildId: string;
  version: string;
  /** The Windows binaries that failed to sign (file names). */
  files: string[];
  /** Scrubbed one-line reason. */
  error: string;
}

export async function recordSigningFailure(failure: SigningFailure): Promise<void> {
  await prisma.setting.upsert({
    where: { key: SIGNING_FAILURE_SETTING_KEY },
    update: { value: failure as unknown as object },
    create: { key: SIGNING_FAILURE_SETTING_KEY, value: failure as unknown as object },
  });
}

export async function clearSigningFailure(): Promise<void> {
  await prisma.setting.deleteMany({ where: { key: SIGNING_FAILURE_SETTING_KEY } }).catch(() => {});
}

/** The current failure stamp (null = the last signed build was clean, or none ran). */
export async function getSigningAlert(): Promise<{ failure: SigningFailure | null }> {
  try {
    const row = await prisma.setting.findUnique({ where: { key: SIGNING_FAILURE_SETTING_KEY } });
    const v = asObject(row?.value);
    if (typeof v.at !== "string" || v.at === "") return { failure: null };
    return {
      failure: {
        at: v.at,
        buildId: str(v.buildId),
        version: str(v.version),
        files: Array.isArray(v.files) ? v.files.filter((f): f is string => typeof f === "string") : [],
        error: str(v.error),
      },
    };
  } catch {
    return { failure: null };
  }
}

// ─── jsign availability + invocation ──────────────────────────────────

/** First existing jar from jsignJarCandidates(). */
export async function resolveJsignJar(): Promise<string | null> {
  for (const p of jsignJarCandidates()) {
    try {
      if ((await stat(p)).isFile()) return p;
    } catch { /* keep probing */ }
  }
  return null;
}

export interface SigningAvailability {
  enabled: boolean;
  /** All required config fields present (keystore path + password + TSA). */
  configured: boolean;
  javaOk: boolean;
  javaVersion?: string;
  jarPath?: string;
  /** The keystore file exists and is readable by this process. */
  keystoreOk: boolean;
  /** enabled + configured + javaOk + jar found + keystore readable. */
  ok: boolean;
  error?: string;
}

export function isSigningConfigured(cfg: AgentSigningConfig): boolean {
  return Boolean(cfg.keystorePath && cfg.keystorePassword && cfg.tsaUrl);
}

/**
 * Everything the UI + build path need to know about whether signing can run
 * right now. Not cached — "install Java and reload" should just work, and the
 * probes are cheap.
 */
export async function signingAvailability(cfg?: AgentSigningConfig): Promise<SigningAvailability> {
  const config = cfg ?? (await getSigningConfigRaw());
  const configured = isSigningConfigured(config);

  let javaOk = false;
  let javaVersion: string | undefined;
  try {
    // `java -version` prints to STDERR by long-standing JDK convention.
    const { stderr, stdout } = await execFileAsync("java", ["-version"], { timeout: 5_000 });
    javaOk = true;
    javaVersion = (stderr || stdout).split("\n")[0]?.trim();
  } catch { /* no Java on PATH */ }

  const jarPath = (await resolveJsignJar()) ?? undefined;

  // Readability, not just existence: the keystore is deliberately 0400 and a
  // wrong owner is the likeliest misconfiguration after a manual copy.
  let keystoreOk = false;
  if (config.keystorePath) {
    try {
      await access(config.keystorePath, FS.R_OK);
      keystoreOk = (await stat(config.keystorePath)).isFile();
    } catch {
      keystoreOk = false;
    }
  }

  let error: string | undefined;
  if (!config.enabled) error = "Code signing is disabled";
  else if (!config.keystorePath) error = "No signing keystore configured";
  else if (!config.keystorePassword) error = "Keystore password is not set";
  else if (!config.tsaUrl) error = "No timestamp authority configured";
  else if (!javaOk) error = "Java runtime not found on PATH (install a headless Java runtime on the Charon server)";
  else if (!jarPath) error = `jsign jar not found (looked at: ${jsignJarCandidates().join(", ")})`;
  else if (!keystoreOk) error = "Signing keystore is not readable at the configured path (check path, owner and mode)";

  return {
    enabled: config.enabled,
    configured,
    javaOk,
    javaVersion,
    jarPath,
    keystoreOk,
    ok: config.enabled && configured && javaOk && !!jarPath && keystoreOk,
    error,
  };
}

/**
 * jsign argv for one file. The keystore password is deliberately NOT part of
 * the argv — `--storepass env:CHARON_SIGNING_PASSWORD` makes jsign read it
 * from the child env. `--tsmode RFC3161` is explicit because jsign's
 * Authenticode default is the legacy mode. Pure.
 */
export function buildJsignArgs(opts: { jarPath: string; keystorePath: string; alias?: string; tsaUrl: string; filePath: string }): string[] {
  const args = [
    "-jar", opts.jarPath,
    "--storetype", "PKCS12",
    "--keystore", opts.keystorePath,
    "--storepass", `env:${SIGNING_PASSWORD_ENV}`,
  ];
  if (opts.alias) args.push("--alias", opts.alias);
  args.push("--tsaurl", opts.tsaUrl, "--tsmode", "RFC3161");
  args.push(opts.filePath);
  return args;
}

/** Remove secret material from text destined for step errors / Events / logs. Pure. */
export function scrubSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  }
  return out;
}

/**
 * Minimal structural view of the build state so this module doesn't import
 * agentBuildService (which imports us). cancelBuild() reaches through
 * `activeChild` to stop a running jsign exactly like a running `go build`.
 */
export interface SigningProcessSlot {
  cancelled?: boolean;
  activeChild?: ChildProcess;
}

export class SigningCancelledError extends Error {
  constructor() {
    super("Signing cancelled");
    this.name = "SigningCancelledError";
  }
}

/** Sign one PE file in place with jsign. */
export function signFile(
  slot: SigningProcessSlot,
  opts: { jarPath: string; keystorePath: string; keystorePassword: string; alias?: string; tsaUrl: string; filePath: string },
): Promise<void> {
  const args = buildJsignArgs(opts);
  return new Promise<void>((resolve, reject) => {
    const child = execFile(
      "java",
      args,
      {
        timeout: 120_000,
        env: { ...process.env, [SIGNING_PASSWORD_ENV]: opts.keystorePassword },
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        slot.activeChild = undefined;
        if (err) {
          if (slot.cancelled) return reject(new SigningCancelledError());
          const detail = scrubSecrets((stderr || stdout || err.message || "").trim(), [opts.keystorePassword]);
          return reject(new Error(detail || "jsign exited non-zero"));
        }
        resolve();
      },
    );
    slot.activeChild = child;
  });
}

/** Pull alias names out of `keytool -list` output. Pure. */
export function parseKeytoolAliases(stdout: string): string[] {
  const out: string[] = [];
  for (const line of stdout.split("\n")) {
    // "myalias, Jan 1, 2026, PrivateKeyEntry, "
    const m = /^([^,]+),\s.*(?:PrivateKeyEntry|trustedCertEntry)/.exec(line.trim());
    if (m?.[1]) out.push(m[1].trim());
  }
  return out;
}

/** Pull `java.home` out of `java -XshowSettings:properties -version` output. Pure. */
export function parseJavaHome(output: string): string | null {
  const m = /^\s*java\.home\s*=\s*(.+?)\s*$/m.exec(output);
  return m?.[1] ? m[1] : null;
}

/** keytool beside the JVM when it is not on PATH (JAVA_HOME, then the JVM's own java.home). */
async function resolveKeytoolPath(): Promise<string | null> {
  const exe = process.platform === "win32" ? "keytool.exe" : "keytool";
  const candidates: string[] = [];
  if (process.env.JAVA_HOME) candidates.push(resolvePath(process.env.JAVA_HOME, "bin", exe));
  try {
    const { stderr, stdout } = await execFileAsync("java", ["-XshowSettings:properties", "-version"], { timeout: 10_000 });
    const home = parseJavaHome(stderr || stdout || "");
    if (home) candidates.push(resolvePath(home, "bin", exe));
  } catch { /* no java — nothing more to try */ }
  for (const c of candidates) {
    try {
      if ((await stat(c)).isFile()) return c;
    } catch { /* keep probing */ }
  }
  return null;
}

/**
 * Does the stored password open the keystore, and what aliases does it hold?
 * keytool (`-storepass:env`, never argv). A MISSING keytool degrades to
 * "unverified" rather than a failure — blaming the password because a tool is
 * absent would send the operator to the wrong field.
 */
async function verifyKeystore(cfg: Pick<AgentSigningConfig, "keystorePath" | "keystorePassword">): Promise<{ verified: boolean; aliases: string[]; error?: string }> {
  const args = ["-list", "-storetype", "PKCS12", "-keystore", cfg.keystorePath, "-storepass:env", SIGNING_PASSWORD_ENV];
  const opts = { timeout: 15_000, env: { ...process.env, [SIGNING_PASSWORD_ENV]: cfg.keystorePassword } };
  const fail = (err: any) => {
    const detail = scrubSecrets((err?.stderr || err?.stdout || err?.message || "").trim(), [cfg.keystorePassword]);
    return { verified: false, aliases: [], error: detail || "keystore could not be opened" };
  };
  try {
    const { stdout } = await execFileAsync("keytool", args, opts);
    return { verified: true, aliases: parseKeytoolAliases(stdout) };
  } catch (err: any) {
    if (err?.code !== "ENOENT") return fail(err);
  }
  const resolved = await resolveKeytoolPath();
  if (!resolved) return { verified: false, aliases: [], error: "keytool not available — password not verified" };
  try {
    const { stdout } = await execFileAsync(resolved, args, opts);
    return { verified: true, aliases: parseKeytoolAliases(stdout) };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { verified: false, aliases: [], error: "keytool not available — password not verified" };
    return fail(err);
  }
}

/** Is this verifyKeystore() error the degraded "no keytool" case? Pure. */
export function isKeytoolMissing(error?: string): boolean {
  return Boolean(error && error.startsWith("keytool not available"));
}

// ─── Operator-uploaded keystore (ported from polaris) ─────────────────

/**
 * Where an uploaded keystore is stored. One fixed filename, so re-uploading on
 * renewal replaces in place rather than accumulating keys on disk — every
 * surviving copy of a fleet-trusted signing key is another place it can leak
 * from. Under SIGNING_DIR, which no static handler serves (see paths.ts).
 */
export const MANAGED_KEYSTORE_PATH = resolvePath(SIGNING_DIR, "codesign.pfx");

/** Mode for the stored keystore: readable only by the service user. */
const KEYSTORE_MODE = 0o400;

/**
 * Cheap structural gate before anything touches disk. A PKCS#12 is DER, so it
 * opens with an ASN.1 SEQUENCE tag (0x30); a PEM export — the likeliest operator
 * mistake, since `openssl pkcs12` and the Windows wizard can both emit
 * base64 — starts with "-----". Naming that case explicitly saves an operator
 * from re-reading the docs. Pure.
 */
export function looksLikePkcs12(buf: Buffer): { ok: boolean; error?: string } {
  if (buf.length < 64) return { ok: false, error: "File is too small to be a PKCS#12 keystore" };
  if (buf.subarray(0, 5).toString("latin1") === "-----") {
    return { ok: false, error: "That looks like a PEM file — export the certificate as PKCS#12 (.pfx/.p12) with its private key" };
  }
  if (buf[0] !== 0x30) {
    return { ok: false, error: "Not a PKCS#12 keystore (expected DER encoding)" };
  }
  return { ok: true };
}

export interface KeystoreCertInfo {
  /** Certificate subject DN as keytool reports it ("Owner:"). */
  subject?: string;
  issuer?: string;
  /** Raw "until" text from keytool — locale-formatted, shown verbatim. */
  validUntilRaw?: string;
  /** ISO form, only when the raw text parsed. */
  validUntil?: string;
  /** Whole days until expiry; negative once expired. Only when parseable. */
  daysRemaining?: number;
  /** SHA-256 fingerprint — the value to paste into a Defender indicator. */
  fingerprintSha256?: string;
  /** False when the keystore holds no PrivateKeyEntry (i.e. cannot sign). */
  hasPrivateKey: boolean;
  aliases: string[];
}

/**
 * Parse `keytool -list -v` output. Pure so the shapes are unit-testable without
 * a keystore.
 *
 * `nowMs` is injected rather than read from the clock so `daysRemaining` is
 * deterministic in tests. Dates are LOCALE-FORMATTED by keytool, so the raw
 * text is always kept and the parsed form is best-effort — a locale this can't
 * read loses the countdown, never the displayed expiry.
 */
export function parseKeytoolCertInfo(stdout: string, nowMs: number): KeystoreCertInfo {
  const info: KeystoreCertInfo = {
    hasPrivateKey: /^\s*Entry type:\s*PrivateKeyEntry\s*$/m.test(stdout),
    aliases: [],
  };

  for (const m of stdout.matchAll(/^\s*Alias name:\s*(.+?)\s*$/gm)) {
    if (m[1]) info.aliases.push(m[1]);
  }

  const owner = /^\s*Owner:\s*(.+?)\s*$/m.exec(stdout);
  if (owner?.[1]) info.subject = owner[1];
  const issuer = /^\s*Issuer:\s*(.+?)\s*$/m.exec(stdout);
  if (issuer?.[1]) info.issuer = issuer[1];

  const valid = /^\s*Valid from:\s*(.+?)\s+until:\s*(.+?)\s*$/m.exec(stdout);
  if (valid?.[2]) {
    info.validUntilRaw = valid[2];
    const parsed = Date.parse(valid[2]);
    if (!Number.isNaN(parsed)) {
      info.validUntil = new Date(parsed).toISOString();
      info.daysRemaining = Math.floor((parsed - nowMs) / 86_400_000);
    }
  }

  // keytool prints fingerprints on their own indented lines under
  // "Certificate fingerprints:".
  const fp = /^\s*SHA-?256:\s*([0-9A-Fa-f:]+)\s*$/m.exec(stdout);
  if (fp?.[1]) info.fingerprintSha256 = fp[1].toUpperCase();

  return info;
}

/**
 * Read the installed keystore's certificate details for display. Returns null
 * when there's no keystore, no keytool, or the password doesn't open it — every
 * one of which is already reported by signingAvailability()/testSigningSetup(),
 * so this stays a best-effort enrichment rather than a second error channel.
 */
export async function keystoreCertInfo(
  cfg: Pick<AgentSigningConfig, "keystorePath" | "keystorePassword">,
  nowMs: number = Date.now(),
): Promise<KeystoreCertInfo | null> {
  if (!cfg.keystorePath || !cfg.keystorePassword) return null;
  const args = [
    "-list", "-v", "-storetype", "PKCS12",
    "-keystore", cfg.keystorePath,
    "-storepass:env", SIGNING_PASSWORD_ENV,
  ];
  const opts = {
    timeout: 15_000,
    env: { ...process.env, [SIGNING_PASSWORD_ENV]: cfg.keystorePassword },
    maxBuffer: 4 * 1024 * 1024,
  };
  try {
    const { stdout } = await execFileAsync("keytool", args, opts);
    return parseKeytoolCertInfo(stdout, nowMs);
  } catch (err: any) {
    if (err?.code !== "ENOENT") return null;
  }
  const resolved = await resolveKeytoolPath();
  if (!resolved) return null;
  try {
    const { stdout } = await execFileAsync(resolved, args, opts);
    return parseKeytoolCertInfo(stdout, nowMs);
  } catch {
    return null;
  }
}

export interface InstallKeystoreResult {
  path: string;
  /** False when keytool was unavailable — stored, but unverified. */
  verified: boolean;
  info: KeystoreCertInfo | null;
  /** Operator-facing note when something is off but not fatal. */
  warning?: string;
}

/**
 * Validate an uploaded PKCS#12 and, only if it opens, install it as the managed
 * keystore and point the config at it.
 *
 * Validate-then-commit is the whole point: the alternative is writing bytes to
 * disk, pointing signing at them, and finding out at the next build that the
 * password was wrong — by which time the previous working keystore is already
 * overwritten. So the upload lands on a temp path in the SAME directory (making
 * the promote a same-filesystem rename), is opened with the supplied password,
 * and is only promoted once it answers.
 *
 * A keystore with no PrivateKeyEntry is REFUSED rather than warned about: it
 * cannot sign, so accepting it would swap a working config for one guaranteed
 * to fail at the next build.
 *
 * When keytool is genuinely unavailable the upload is accepted UNVERIFIED —
 * jsign doesn't need keytool, so refusing would block a host that can sign
 * perfectly well; the caller surfaces the warning.
 *
 * Charon: the directory is created owner-only (privateFiles.ts) and the
 * password is sealed by updateSigningConfig() like any other save. Passing the
 * password explicitly alongside the new path is what the destination rule in
 * mergeSigningConfig() requires — the upload never reuses a stored password.
 */
export async function installKeystore(
  buffer: Buffer,
  password: string,
): Promise<InstallKeystoreResult> {
  const shape = looksLikePkcs12(buffer);
  if (!shape.ok) throw new AppError(400, shape.error ?? "Not a PKCS#12 keystore");
  if (!password) throw new AppError(400, "The keystore password is required to validate the upload");

  ensurePrivateDir(SIGNING_DIR);
  // Ends in .pfx so the repo's `*.pfx` ignore rule covers it too on a
  // git-checkout install — an upload in flight is still a private key.
  const tmpPath = resolvePath(SIGNING_DIR, "codesign.upload.pfx");
  // A previous upload that died mid-way left a 0400 file writeFile cannot reopen.
  await unlink(tmpPath).catch(() => { /* none */ });
  await writeFile(tmpPath, buffer, { mode: KEYSTORE_MODE });

  try {
    const probe = await verifyKeystore({ keystorePath: tmpPath, keystorePassword: password });
    let verified = probe.verified;
    let warning: string | undefined;
    let info: KeystoreCertInfo | null = null;

    if (!probe.verified) {
      if (!isKeytoolMissing(probe.error)) {
        // Wrong password, corrupt file — say so and keep the previous keystore.
        throw new AppError(400, `Keystore could not be opened: ${probe.error ?? "unknown error"}`);
      }
      verified = false;
      warning =
        "Stored, but NOT verified — keytool was unavailable, so the password could not be checked. " +
        "Signing itself does not use keytool; a wrong password will surface at the next build.";
    } else {
      info = await keystoreCertInfo({ keystorePath: tmpPath, keystorePassword: password });
      if (info && !info.hasPrivateKey) {
        throw new AppError(
          400,
          "That keystore holds no private key, so it cannot sign. Re-export the certificate WITH its private key.",
        );
      }
    }

    // Same-directory rename → atomic promote; a crash mid-upload can't leave a
    // half-written keystore in place of a working one. The current keystore is
    // 0400, which Windows (dev only) refuses to rename over — drop it first there.
    if (process.platform === "win32") await unlink(MANAGED_KEYSTORE_PATH).catch(() => { /* none */ });
    await rename(tmpPath, MANAGED_KEYSTORE_PATH);
    await chmod(MANAGED_KEYSTORE_PATH, KEYSTORE_MODE).catch(() => {
      /* best effort — Windows has no POSIX mode */
    });

    await updateSigningConfig({ keystorePath: MANAGED_KEYSTORE_PATH, keystorePassword: password });
    return { path: MANAGED_KEYSTORE_PATH, verified, info, warning };
  } finally {
    await unlink(tmpPath).catch(() => {
      /* already promoted, or never written */
    });
  }
}

/**
 * Delete the managed keystore and clear the config's pointer to it.
 *
 * Only ever touches MANAGED_KEYSTORE_PATH — an operator-typed path pointing at
 * a keystore they placed themselves is left alone, since Charon didn't put it
 * there and deleting it would be a surprise. The password is cleared too: a
 * stored password with no keystore is a secret kept for nothing.
 */
export async function removeManagedKeystore(): Promise<{ removed: boolean }> {
  let removed = false;
  try {
    await unlink(MANAGED_KEYSTORE_PATH);
    removed = true;
  } catch {
    /* nothing stored */
  }
  const stored = await getStored();
  if (stored.keystorePath === MANAGED_KEYSTORE_PATH) {
    const next: StoredSigningConfig = { ...stored, keystorePath: "", keystorePassword: "" };
    await prisma.setting.upsert({
      where: { key: AGENT_SIGNING_SETTING_KEY },
      update: { value: next as object },
      create: { key: AGENT_SIGNING_SETTING_KEY, value: next as object },
    });
  }
  return { removed };
}

/** The alias advisory for the test result. Pure. */
export function aliasAdvisory(alias: string, aliases: string[]): string {
  if (alias) {
    return aliases.includes(alias)
      ? ` Alias "${alias}" found.`
      : ` WARNING: alias "${alias}" is NOT in this keystore (found: ${aliases.join(", ") || "none"}).`;
  }
  return aliases.length > 1
    ? ` Keystore holds ${aliases.length} entries (${aliases.join(", ")}) — set an alias to pick one.`
    : "";
}

/**
 * Test-button dry run: availability probe + a real keystore open. Does NOT
 * invoke jsign and makes no network call, so a pass does not prove the TSA is
 * reachable — the message says so.
 */
export async function testSigningSetup(): Promise<{ ok: boolean; message: string }> {
  const cfg = await getSigningConfigRaw();
  if (!isSigningConfigured(cfg)) {
    return { ok: false, message: "Signing configuration is incomplete — keystore path, password and timestamp URL are all required" };
  }
  const avail = await signingAvailability({ ...cfg, enabled: true });
  if (!avail.javaOk) return { ok: false, message: "Java runtime not found on PATH (install a headless Java runtime on the Charon server)" };
  if (!avail.jarPath) return { ok: false, message: "jsign jar not found — place it at tools/jsign.jar under the Charon state directory or set CHARON_JSIGN_JAR" };
  if (!avail.keystoreOk) return { ok: false, message: avail.error ?? "Signing keystore is not readable" };

  const ks = await verifyKeystore(cfg);
  if (!ks.verified) {
    if (isKeytoolMissing(ks.error)) {
      return { ok: true, message: `Ready: ${avail.javaVersion ?? "java"}, keystore readable. Password NOT verified (keytool unavailable). Timestamping via ${cfg.tsaUrl}, which is not contacted by this test.` };
    }
    return { ok: false, message: `Keystore could not be opened: ${ks.error}` };
  }
  return {
    ok: true,
    message: `Ready: keystore opened, ${avail.javaVersion ?? "java"}.${aliasAdvisory(cfg.alias, ks.aliases)} Timestamping via ${cfg.tsaUrl} (not contacted by this test). Signing runs on the next agent build.`,
  };
}

export { SECRET_MASK };
