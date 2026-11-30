/**
 * src/services/credentials/credentialService.ts — ported from polaris
 * src/services/credentialService.ts (Server Settings → Credentials).
 *
 * Named credential store. Charon is agent-based, so it keeps only the types
 * it actually connects with: WinRM and SSH (agent push deployment, onboarding)
 * and REST API (a base URL + bearer token). polaris's SNMP and HTTP-check
 * types — device polling — are not carried.
 *
 * Charon adaptation: secret fields are AES-256-GCM envelopes AT REST (see
 * "Charon: encryption at rest" below) and masked at the API boundary via
 * `stripSecrets()`; usage resolution is empty (no Asset inventory).
 */

import { trimTrailing } from "../../utils/trimTrailing.js";
import { prisma } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AppError } from "../../utils/errors.js";
import { encryptSecret, decryptSecret, isEncryptedEnvelope } from "../../utils/crypto.js";
import { SECRET_MASK, isMaskedSecret } from "../../utils/secretMask.js";
export type CredentialType = "winrm" | "ssh" | "restapi";
export interface WinRmConfig {
  username: string;
  password: string;
  port?: number;
  useHttps?: boolean;
}

/**
 * SSH credential. `privateKey` wins over `password` at every connect site
 * (remoteExec.withSshClient, monitoringService.probeSsh).
 *
 * `publicKey` is the `authorized_keys` one-liner for a Polaris-GENERATED
 * keypair (windowsSshOnboardingService). It is deliberately NOT a secret:
 * it must survive `stripSecrets` so the Windows onboarding script can be
 * re-rendered at any time from the stored credential. Regenerating the key
 * to recover a public half nobody kept would mean re-touching every endpoint
 * that trusts the old one.
 */
export interface SshConfig {
  username: string;
  password?: string;
  privateKey?: string;
  publicKey?: string;
  /**
   * Unlocks an ENCRYPTED `privateKey`. Only meaningful for an operator-supplied
   * key from their own escrow — a Polaris-generated deployment key is never
   * exported, so a passphrase on it would just sit next to the key it protects.
   * Without this, ssh2 fails at parse with "Encrypted private OpenSSH key
   * detected, but no passphrase given".
   */
  passphrase?: string;
  port?: number;
  /**
   * Authenticate the SERVER via trust-on-first-use host-key pinning
   * (sshHostKeyService). Opt-in, mirroring WinRM's `verifyTls`: absent /
   * false keeps the pre-2026-08 behavior where ssh2 accepts ANY host key,
   * so enabling it can't break an install whose hosts were never pinned.
   * New credentials default it ON in the form.
   */
  verifyHostKey?: boolean;
}

/**
 * REST API credential — a base URL + bearer token. Used by the REST API
 * polling method when the asset's source doesn't already have a token
 * (i.e. manually-created assets, or any asset where the operator wants
 * to override with a different token). FMG/FortiGate-discovered firewalls
 * keep using the integration's stored token by default.
 *
 * verifyTls defaults to false (parity with FortiOS REST behaviour where
 * self-signed device certs are common); operators flip it on when their
 * target presents a real cert.
 */
export interface RestApiConfig {
  baseUrl: string;
  apiToken: string;
  verifyTls?: boolean;
}

export type CredentialConfig = WinRmConfig | SshConfig | RestApiConfig;

export interface CredentialRecord {
  id: string;
  name: string;
  type: CredentialType;
  config: Record<string, unknown>;
  // Ownership dimension for the `credentials` function key — the username
  // that created the row, or null for a row that predates the column
  // (unowned; fullwrite-only). Never inferred: the routes stamp it on
  // create and no update path may rewrite it, or a write-level operator
  // could adopt someone else's credential by saving it.
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SaveCredentialInput {
  name: string;
  type: CredentialType;
  config: Record<string, unknown>;
  createdBy?: string | null;
}

export interface UpdateCredentialInput {
  name?: string;
  config?: Record<string, unknown>;
}

const MASK = SECRET_MASK;

/**
 * Field names treated as secrets. Returned masked on every GET and
 * preserved from the stored value on PUT when the caller resubmits the
 * mask (or an empty string).
 */
const SECRET_FIELDS_BY_TYPE: Record<CredentialType, string[]> = {
  winrm:   ["password"],
  ssh:     ["password", "privateKey", "passphrase"],
  restapi: ["apiToken"],
};

function secretFieldsFor(type: string): string[] {
  return SECRET_FIELDS_BY_TYPE[type as CredentialType] ?? [];
}

export function stripSecrets(cred: CredentialRecord): CredentialRecord {
  const config = { ...(cred.config || {}) } as Record<string, unknown>;
  for (const field of secretFieldsFor(cred.type)) {
    const v = config[field];
    if (typeof v === "string" && v.length > 0) {
      config[field] = MASK;
    }
  }
  return { ...cred, config };
}

function isMaskedValue(v: unknown): boolean {
  return isMaskedSecret(v) || (typeof v === "string" && v.trim() === "");
}

function normalizeName(name: string): string {
  return name.trim();
}

function validateWinRmConfig(config: Record<string, unknown>): void {
  if (typeof config.username !== "string" || !config.username) {
    throw new AppError(400, "WinRM requires a username");
  }
  if (typeof config.password !== "string" || !config.password) {
    throw new AppError(400, "WinRM requires a password");
  }
  if (config.port !== undefined && config.port !== null) {
    const p = Number(config.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new AppError(400, "WinRM port must be between 1 and 65535");
    }
  }
}

function validateSshConfig(config: Record<string, unknown>): void {
  if (typeof config.username !== "string" || !config.username) {
    throw new AppError(400, "SSH requires a username");
  }
  const hasPassword = typeof config.password === "string" && config.password.length > 0;
  const hasKey      = typeof config.privateKey === "string" && config.privateKey.length > 0;
  if (!hasPassword && !hasKey) {
    throw new AppError(400, "SSH requires either a password or a private key");
  }
  if (config.port !== undefined && config.port !== null) {
    const p = Number(config.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new AppError(400, "SSH port must be between 1 and 65535");
    }
  }
  if (config.verifyHostKey !== undefined && typeof config.verifyHostKey !== "boolean") {
    throw new AppError(400, "SSH verifyHostKey must be a boolean");
  }
  // A passphrase unlocks a private key and means nothing without one. Catching
  // it here beats a connect-time parse error the operator has to decode.
  if (typeof config.passphrase === "string" && config.passphrase.length > 0 && !hasKey) {
    throw new AppError(400, "SSH passphrase only applies to a private key — add the key, or clear the passphrase");
  }
}

function validateRestApiConfig(config: Record<string, unknown>): void {
  if (typeof config.baseUrl !== "string" || !config.baseUrl) {
    throw new AppError(400, "REST API credential requires a baseUrl");
  }
  // Defensive URL parse — operators may paste a hostname with no scheme,
  // a trailing path, or even a stray newline. We require an http(s) scheme
  // because the polling code can't talk anything else, and we trim trailing
  // slashes so the probe path concatenation doesn't double up. The trim
  // happens at validation time so the stored value is canonical.
  let u: URL;
  try { u = new URL(config.baseUrl.trim()); }
  catch { throw new AppError(400, "REST API baseUrl must be a valid URL (e.g. https://device.example/)"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new AppError(400, "REST API baseUrl must use http:// or https://");
  }
  config.baseUrl = trimTrailing(u.toString(), "/");
  if (typeof config.apiToken !== "string" || !config.apiToken) {
    throw new AppError(400, "REST API credential requires an apiToken");
  }
  if (config.verifyTls !== undefined && typeof config.verifyTls !== "boolean") {
    throw new AppError(400, "REST API verifyTls must be a boolean");
  }
}

export function validateConfig(type: CredentialType, config: Record<string, unknown>): void {
  if (type === "winrm")        validateWinRmConfig(config);
  else if (type === "ssh")     validateSshConfig(config);
  else if (type === "restapi") validateRestApiConfig(config);
  else throw new AppError(400, `Unknown credential type "${type}"`);
  validateAllowReboot(type, config);
}

/**
 * The credential kinds that can reboot a FortiGate, FortiSwitch or FortiAP
 * (business rule 115): an SSH login (`execute reboot`) and a REST API token
 * (FortiOS `system/os/reboot`). Pure; shared by the validator, the reboot
 * resolver and the form.
 */
export function credentialCanReboot(type: string): boolean {
  return type === "ssh" || type === "restapi";
}

/** `allowReboot` is on, on a kind that can carry it. Pure. */
export function credentialAllowsReboot(type: string, config: Record<string, unknown> | null | undefined): boolean {
  return credentialCanReboot(type) && (config ?? {}).allowReboot === true;
}

/**
 * `allowReboot` (rule 115) is a boolean, and only on a kind that can reboot.
 * `true` sent on a kind that can never reboot (WinRM) is refused
 * so the operator does not believe it did something. A `false` is not stored
 * — absence is the default.
 */
function validateAllowReboot(type: CredentialType, config: Record<string, unknown>): void {
  const v = config.allowReboot;
  if (v === undefined || v === null) { delete config.allowReboot; return; }
  if (typeof v !== "boolean") throw new AppError(400, "allowReboot must be a boolean");
  if (!v) { delete config.allowReboot; return; }
  if (credentialCanReboot(type)) return;
  throw new AppError(400, `A ${type} credential cannot reboot a device — Allow reboots applies to SSH and REST API credentials`);
}

/**
 * Merge incoming config onto the stored one, preserving any secret field
 * whose incoming value is either the mask sentinel or empty. Lets the
 * edit modal round-trip a masked value without wiping the real secret.
 */
export function mergeConfigPreservingSecrets(
  type: CredentialType,
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing, ...incoming };
  for (const field of secretFieldsFor(type)) {
    if (isMaskedValue(incoming[field])) {
      merged[field] = existing[field];
    }
  }
  return merged;
}

// ─── Charon: encryption at rest + scoping to the Credentials-tab types ─────
//
// Polaris stores credential secrets plaintext (masked at the API). Charon's
// rule is AES-256-GCM envelopes at rest (utils/crypto.ts), so every secret
// field is sealed on write and opened only when a caller asks to reveal
// (the test probe). Masking (stripSecrets) works unchanged: an
// envelope is a non-empty string and is replaced by the mask like plaintext.
//
// The `credentials` table predates this tab in Charon (its comment named
// "ldap" | "restapi" for integrations). Rows of any other type are not this
// tab's: they are hidden from the list and every by-id call 404s on them, so
// nothing here can edit, test or delete a credential another surface owns.

export const CREDENTIAL_TYPES: readonly CredentialType[] = ["winrm", "ssh", "restapi"];

function isTabType(type: string): type is CredentialType {
  return (CREDENTIAL_TYPES as readonly string[]).includes(type);
}

/** Seal every secret field of a (plaintext, validated) config. Pure apart from the key. */
export function sealSecrets(type: string, config: Record<string, unknown>): Record<string, unknown> {
  const out = { ...config };
  for (const field of secretFieldsFor(type)) {
    const v = out[field];
    if (typeof v === "string" && v.length > 0 && !isEncryptedEnvelope(v)) out[field] = encryptSecret(v);
  }
  return out;
}

/** Open every sealed secret field. A row written before sealing (plaintext) passes through. */
export function openSecrets(type: string, config: Record<string, unknown>): Record<string, unknown> {
  const out = { ...config };
  for (const field of secretFieldsFor(type)) {
    const v = out[field];
    if (isEncryptedEnvelope(v)) {
      try {
        out[field] = decryptSecret(v);
      } catch {
        throw new AppError(500, "A stored credential secret could not be decrypted — has CHARON_DATA_KEY changed?");
      }
    }
  }
  return out;
}

function toRecord(row: unknown): CredentialRecord {
  return row as CredentialRecord;
}

async function findByName(name: string, excludeId?: string): Promise<CredentialRecord | null> {
  // Names are unique across the whole table, integration rows included.
  const found = await prisma.credential.findUnique({ where: { name } });
  if (!found) return null;
  if (excludeId && found.id === excludeId) return null;
  return toRecord(found);
}

async function findTabRow(id: string) {
  const row = await prisma.credential.findUnique({ where: { id } });
  if (!row || !isTabType(row.type)) throw new AppError(404, "Credential not found");
  return row;
}

export async function listCredentials(): Promise<CredentialRecord[]> {
  const rows = await prisma.credential.findMany({
    where: { type: { in: [...CREDENTIAL_TYPES] } },
    orderBy: { name: "asc" },
  });
  return rows.map((r) => stripSecrets(toRecord(r)));
}

export async function getCredential(id: string, opts?: { revealSecrets?: boolean }): Promise<CredentialRecord> {
  const cred = toRecord(await findTabRow(id));
  if (!opts?.revealSecrets) return stripSecrets(cred);
  return { ...cred, config: openSecrets(cred.type, (cred.config as Record<string, unknown>) || {}) };
}

export async function createCredential(input: SaveCredentialInput): Promise<CredentialRecord> {
  const name = normalizeName(input.name);
  if (!name) throw new AppError(400, "Credential name is required");
  if (!isTabType(input.type)) {
    throw new AppError(400, `Credential type must be one of: ${CREDENTIAL_TYPES.join(", ")}`);
  }
  if (!input.config || typeof input.config !== "object") {
    throw new AppError(400, "Credential config is required");
  }
  validateConfig(input.type, input.config);
  if (await findByName(name)) {
    throw new AppError(409, `A credential named "${name}" already exists`);
  }
  const created = await prisma.credential.create({
    data: {
      name,
      type: input.type,
      config: sealSecrets(input.type, input.config) as Prisma.InputJsonValue,
      // Stamped once, at create. `updateCredential` takes no createdBy and
      // never writes one, so ownership cannot be reassigned by an edit.
      createdBy: input.createdBy ?? null,
    },
  });
  return stripSecrets(toRecord(created));
}

export async function updateCredential(id: string, input: UpdateCredentialInput): Promise<CredentialRecord> {
  const existing = await findTabRow(id);

  const data: Prisma.CredentialUpdateInput = {};
  if (input.name !== undefined) {
    const name = normalizeName(input.name);
    if (!name) throw new AppError(400, "Credential name cannot be empty");
    if (await findByName(name, id)) {
      throw new AppError(409, `A credential named "${name}" already exists`);
    }
    data.name = name;
  }
  if (input.config) {
    const merged = mergeConfigPreservingSecrets(
      existing.type as CredentialType,
      openSecrets(existing.type, (existing.config as Record<string, unknown>) || {}),
      input.config,
    );
    validateConfig(existing.type as CredentialType, merged);
    data.config = sealSecrets(existing.type, merged) as Prisma.InputJsonValue;
  }
  const updated = await prisma.credential.update({ where: { id }, data });
  return stripSecrets(toRecord(updated));
}

// ─── Credential usage ("where is this credential wired?") ───────────────────
//
// Polaris resolves usage through the monitor-settings tiers (asset / class /
// integration) plus its firmware-repository binding and agent installs, all of
// which hang off its Asset inventory. Charon has no assets, so every usage
// answer is the empty one — the same shapes, so the table's Assets column
// reads 0 and the usage slide-in renders its empty state.

export interface CredentialUsageAsset {
  assetId: string;
  hostname: string | null;
  ipAddress: string | null;
  assetType: string;
  monitored: boolean;
  status: string;
  streams: string[];
}

export interface CredentialUsageClassGroup {
  integrationId: string | null;
  integrationName: string | null;
  assetType: string;
  streams: string[];
  assets: CredentialUsageAsset[];
}

export interface CredentialUsageIntegrationGroup {
  integrationId: string;
  integrationName: string;
  assets: CredentialUsageAsset[];
}

export interface CredentialUsageOperationGroup {
  kind: "agent";
  label: string;
  assets: CredentialUsageAsset[];
}

export interface CredentialUsage {
  credentialId: string;
  total: number;
  monitoringTotal: number;
  assetLevel: CredentialUsageAsset[];
  classLevel: CredentialUsageClassGroup[];
  integrationLevel: CredentialUsageIntegrationGroup[];
  operationLevel: CredentialUsageOperationGroup[];
  classRefCount: number;
  integrationRefCount: number;
}

/** Effective-usage asset count per credential — always empty in Charon (no assets). */
export async function getCredentialUsageCounts(): Promise<Record<string, number>> {
  return {};
}

/** Full usage breakdown for one credential (404 when it is not this tab's). */
export async function getCredentialUsage(id: string): Promise<CredentialUsage> {
  await findTabRow(id);
  return {
    credentialId: id, total: 0, monitoringTotal: 0,
    assetLevel: [], classLevel: [], integrationLevel: [], operationLevel: [],
    classRefCount: 0, integrationRefCount: 0,
  };
}

export async function deleteCredential(id: string): Promise<void> {
  await findTabRow(id); // 404 if missing or not this tab's
  // Nothing here blocks the delete; an AgentDeployment that used it keeps its
  // history row (the relation is SET NULL).
  try {
    await prisma.credential.delete({ where: { id } });
  } catch (err: any) {
    if (err?.code === "P2025") throw new AppError(404, "Credential not found");
    throw err;
  }
}
