/**
 * src/api/routes/settings/credentials.ts — Server Settings: Credentials tab
 * (stored credentials) plus the manufacturer-alias map the Identification tab
 * edits.
 *
 * Ported from polaris src/api/routes/credentials.ts and
 * manufacturerAliases.ts to back public/js/server-settings-credentials.js at
 * the paths public/js/settings-api.js calls. Mounted WITHOUT a router-level
 * gate (router.ts) — every route declares its own requirePermission(), because
 * a router.use() gate here would also fire for every other /server-settings
 * path that passes through this router.
 *
 * Charon is agent-based: the stored credential types are WinRM, SSH (agent
 * push deployment) and REST API. polaris's SNMP / HTTP credential types, MIB
 * database and manufacturer profiles (device polling) are not carried.
 *
 * Permission mapping (polaris key → Charon key):
 *   credentials           → credentials (same; write/fullwrite ownership rule)
 *   manufacturer aliases  → serverSettingsSystem (read / write)
 *   assets (test targets) → n/a: Charon has no Asset inventory, so asset
 *     targets are refused and the operator types a host.
 *
 * Mounts:
 *   default export     → /api/v1/server-settings  (manufacturer-aliases)
 *   credentialsRouter  → /api/v1/credentials
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { requirePermission } from "../../middleware/permissions.js";
import { makeRateLimiter } from "../../middleware/rateLimits.js";
import { AppError } from "../../../utils/errors.js";
import { logEvent } from "../../../services/eventService.js";
import * as credentialService from "../../../services/credentials/credentialService.js";
import * as aliasService from "../../../services/credentials/manufacturerAliasService.js";
import { probeCredentialAgainstHost } from "../../../services/credentials/credentialProbeService.js";
import { normalizeProbeTarget } from "../../../services/credentials/probeTarget.js";
import { resolveAllowedHost } from "../../../utils/netGuard.js";

// ─── Schemas ─────────────────────────────────────────────────────────────────

const CredentialTypeEnum = z.enum(credentialService.CREDENTIAL_TYPES as [credentialService.CredentialType, ...credentialService.CredentialType[]]);

const CreateCredentialSchema = z.object({
  name:   z.string().min(1),
  type:   CredentialTypeEnum,
  config: z.record(z.string(), z.unknown()),
});

const UpdateCredentialSchema = z.object({
  name:   z.string().min(1).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

// POST /credentials/test. polaris accepts an assetId OR a typed host; Charon has
// no Asset inventory, so an assetId is refused below and the host is the target.
const TestSchema = z.object({
  assetId: z.string().uuid("assetId must be a UUID").optional(),
  host:    z.string().min(1).max(300).optional(),
  type:    CredentialTypeEnum,
  config:  z.record(z.string(), z.unknown()),
  id:      z.string().uuid().optional(),
}).refine((v) => !!v.assetId || !!v.host || v.type === "restapi", {
  message: "Provide either an assetId or a host to test against",
});

const IdParam = z.string().uuid("Invalid id");

const AliasCreateSchema = z.object({
  alias:     z.string().min(1),
  canonical: z.string().min(1),
});

const AliasUpdateSchema = z.object({
  alias:     z.string().min(1).optional(),
  canonical: z.string().min(1).optional(),
});

// ─── Shared helpers ──────────────────────────────────────────────────────────

const NO_ASSETS = "Charon has no asset inventory — enter the device's IP address or hostname instead";

function actorOf(req: Request): string | undefined {
  return req.session?.username ?? (req.apiToken ? `token:${req.apiToken.name}` : undefined);
}

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try { await fn(req, res); } catch (err) { next(err); }
  };
}

function zodMessage(err: z.ZodError): string {
  return err.issues.map((e) => e.message).join("; ");
}

function parseOr400<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError(400, zodMessage(parsed.error));
  return parsed.data;
}

/**
 * polaris assertOwnership for the `credentials` key: fullwrite reaches any
 * row; write only rows whose createdBy is the caller. A null owner (rows that
 * predate the column, or a token-created row) is fullwrite-only.
 */
function assertCredentialOwnership(req: Request, createdBy: string | null, verb: string): void {
  if (req.permissionLevel === "fullwrite") return;
  const me = req.session?.username;
  if (me && createdBy && createdBy === me) return;
  throw new AppError(
    403,
    createdBy
      ? `Forbidden — only ${createdBy} or a role with Full Read-Write on Credentials can ${verb} this one`
      : `Forbidden — this credential has no recorded owner; ${verb} needs Full Read-Write on Credentials`,
  );
}

/**
 * Validate an operator-typed target (rule 110): no scheme/port/path, must
 * resolve, and not loopback / link-local / metadata. Returns the dial address
 * (the checked IP for ssh, the name otherwise), or a refusal string the caller
 * renders as a test RESULT.
 */
async function checkTypedHost(
  raw: string | undefined,
  type: string,
): Promise<{ host: string | null; refusal?: string }> {
  const target = normalizeProbeTarget(raw);
  if (target.error) return { host: null, refusal: target.error };
  let host = target.host;
  if (!host) return { host: null };
  try {
    const checked = await resolveAllowedHost(host);
    if (!checked) return { host: null, refusal: `${host} does not resolve. Check the name, or test against its address.` };
    if (type === "ssh") host = checked;
    return { host };
  } catch (err: any) {
    if (err?.code !== "BLOCKED_HOST") throw err;
    return {
      host: null,
      refusal: `${host} is a loopback / link-local / metadata address. Test against the device's routable address.`,
    };
  }
}

// Lazily runs polaris's boot-time alias seed + cache load (see
// manufacturerAliasService.ensureAliasesBooted). Per-route, not router.use.
async function aliasesBooted(_req: Request, _res: Response, next: NextFunction) {
  await aliasService.ensureAliasesBooted();
  next();
}

// polaris credentialTestLimiter (rateLimits.ts) — local so the shared file is untouched.
const credentialTestLimiter = makeRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 60,
  message: "Too many credential tests — wait a few minutes and retry.",
});

const SYS_READ = requirePermission("serverSettingsSystem", "read");
const SYS_WRITE = requirePermission("serverSettingsSystem", "write");

// ═════════════════════════════════════════════════════════════════════════════
// /api/v1/credentials
// ═════════════════════════════════════════════════════════════════════════════

/** Mounted at /api/v1/credentials (polaris path). */
export const credentialsRouter = Router();

// GET /credentials — secrets masked.
credentialsRouter.get("/", requirePermission("credentials", "read"), handle(async (_req, res) => {
  res.json(await credentialService.listCredentials());
}));

// GET /credentials/usage — per-credential asset counts (always {} in Charon).
// Registered before /:id so "usage" isn't read as an id.
credentialsRouter.get("/usage", requirePermission("credentials", "read"), handle(async (_req, res) => {
  res.json(await credentialService.getCredentialUsageCounts());
}));

// POST /credentials/test — exercise a credential against a typed host without
// persisting anything. Declared before /:id routes.
credentialsRouter.post("/test", credentialTestLimiter, requirePermission("credentials", "write"), handle(async (req, res) => {
  const input = parseOr400(TestSchema, req.body);

  // Testing a STORED credential merges its real secrets into the probe, so it
  // is ownership-scoped (borrowing someone else's password otherwise).
  if (input.id) {
    const owner = await credentialService.getCredential(input.id);
    assertCredentialOwnership(req, owner.createdBy, "test");
  }
  if (input.assetId) throw new AppError(400, NO_ASSETS);

  const typed = await checkTypedHost(input.host, input.type);
  if (typed.refusal && input.type !== "restapi") {
    res.json({ success: false, responseTimeMs: 0, error: typed.refusal, host: null });
    return;
  }
  const host = typed.host;

  let config = input.config || {};
  if (input.id) {
    const existing = await credentialService.getCredential(input.id, { revealSecrets: true });
    if (existing.type !== input.type) {
      throw new AppError(400, `Credential "${existing.name}" is type "${existing.type}", but the form sent "${input.type}"`);
    }
    config = credentialService.mergeConfigPreservingSecrets(input.type, existing.config || {}, config);
  }

  try {
    credentialService.validateConfig(input.type, config);
  } catch (err: any) {
    res.json({ success: false, responseTimeMs: 0, error: err?.message || "Credential config is invalid", host });
    return;
  }

  // A restapi credential dials its own baseUrl — same rule 110 guard on it.
  if (input.type === "restapi" && typeof config.baseUrl === "string") {
    let baseHost: string;
    try { baseHost = new URL(String(config.baseUrl)).hostname; } catch { baseHost = ""; }
    if (baseHost) {
      try {
        await resolveAllowedHost(baseHost);
      } catch (err: any) {
        if (err?.code !== "BLOCKED_HOST") throw err;
        res.json({
          success: false,
          responseTimeMs: 0,
          error: `The base URL points at ${baseHost}, a loopback / link-local / metadata address. Use the API's routable address.`,
          host,
        });
        return;
      }
    }
  }

  const result = await probeCredentialAgainstHost(host || "", input.type, config);
  const label = host || "(no target)";
  void logEvent({
    action: "credential.tested",
    resourceType: "credential",
    resourceId: input.id,
    actor: actorOf(req),
    level: result.success ? "info" : "warning",
    message: result.success
      ? `Credential test succeeded against ${label} (${result.responseTimeMs} ms)`
      : `Credential test failed against ${label}: ${result.error || "unknown error"}`,
    details: { assetId: null, host, hostSource: "manual", type: input.type },
  });
  res.json({ ...result, host });
}));

// GET /credentials/:id
credentialsRouter.get("/:id", requirePermission("credentials", "read"), handle(async (req, res) => {
  res.json(await credentialService.getCredential(parseOr400(IdParam, String(req.params.id))));
}));

// GET /credentials/:id/usage — usage breakdown for the slide-in (empty in Charon).
credentialsRouter.get("/:id/usage", requirePermission("credentials", "read"), handle(async (req, res) => {
  res.json(await credentialService.getCredentialUsage(parseOr400(IdParam, String(req.params.id))));
}));

// POST /credentials — write-level callers may create; stamped with their username.
credentialsRouter.post("/", requirePermission("credentials", "write"), handle(async (req, res) => {
  const input = parseOr400(CreateCredentialSchema, req.body);
  const saved = await credentialService.createCredential({
    name: input.name,
    type: input.type,
    config: input.config,
    createdBy: req.session?.username ?? null,
  });
  const reboot = credentialService.credentialAllowsReboot(saved.type, saved.config);
  void logEvent({
    action: "credential.created",
    resourceType: "credential",
    resourceId: saved.id,
    resourceName: saved.name,
    actor: actorOf(req),
    message: `Credential "${saved.name}" (${saved.type}) created${reboot ? " — reboots allowed" : ""}`,
    ...(reboot ? { details: { allowReboot: true } } : {}),
  });
  res.status(201).json(saved);
}));

// PUT /credentials/:id — own rows at write, any row at fullwrite.
credentialsRouter.put("/:id", requirePermission("credentials", "write"), handle(async (req, res) => {
  const id = parseOr400(IdParam, String(req.params.id));
  const existing = await credentialService.getCredential(id);
  assertCredentialOwnership(req, existing.createdBy, "edit");
  const input = parseOr400(UpdateCredentialSchema, req.body);
  const saved = await credentialService.updateCredential(id, { name: input.name, config: input.config });
  const rebootBefore = credentialService.credentialAllowsReboot(existing.type, existing.config);
  const rebootAfter = credentialService.credentialAllowsReboot(saved.type, saved.config);
  const rebootNote = rebootBefore === rebootAfter ? "" : rebootAfter ? " — reboots now allowed" : " — reboots no longer allowed";
  void logEvent({
    action: "credential.updated",
    resourceType: "credential",
    resourceId: saved.id,
    resourceName: saved.name,
    actor: actorOf(req),
    level: rebootBefore !== rebootAfter ? "warning" : "info",
    message: `Credential "${saved.name}" updated${rebootNote}`,
    ...(rebootBefore !== rebootAfter ? { details: { allowReboot: rebootAfter } } : {}),
  });
  res.json(saved);
}));

// DELETE /credentials/:id — own rows at write, any row at fullwrite.
credentialsRouter.delete("/:id", requirePermission("credentials", "write"), handle(async (req, res) => {
  const id = parseOr400(IdParam, String(req.params.id));
  const existing = await credentialService.getCredential(id);
  assertCredentialOwnership(req, existing.createdBy, "delete");
  await credentialService.deleteCredential(id);
  void logEvent({
    action: "credential.deleted",
    resourceType: "credential",
    resourceId: id,
    resourceName: existing.name,
    actor: actorOf(req),
    message: `Credential "${existing.name}" deleted`,
  });
  res.status(204).send();
}));

// ═════════════════════════════════════════════════════════════════════════════
// /api/v1/server-settings — manufacturer aliases
// ═════════════════════════════════════════════════════════════════════════════

const router = Router();
export default router;

// ─── Manufacturer aliases ────────────────────────────────────────────────────
// polaris mounts these at /api/v1/manufacturer-aliases; Charon serves them
// under /server-settings (settings-api.js paths adjusted to match).

router.get("/manufacturer-aliases", SYS_READ, aliasesBooted, handle(async (_req, res) => {
  res.json(await aliasService.listAliases());
}));

router.post("/manufacturer-aliases", SYS_WRITE, aliasesBooted, handle(async (req, res) => {
  const saved = await aliasService.createAlias(parseOr400(AliasCreateSchema, req.body));
  void logEvent({
    action: "manufacturer_alias.created",
    resourceType: "manufacturer_alias",
    resourceId: saved.id,
    resourceName: saved.canonical,
    actor: actorOf(req),
    message: `Manufacturer alias "${saved.alias}" → "${saved.canonical}" created`,
  });
  res.status(201).json(saved);
}));

router.put("/manufacturer-aliases/:id", SYS_WRITE, aliasesBooted, handle(async (req, res) => {
  const id = parseOr400(IdParam, String(req.params.id));
  const saved = await aliasService.updateAlias(id, parseOr400(AliasUpdateSchema, req.body));
  void logEvent({
    action: "manufacturer_alias.updated",
    resourceType: "manufacturer_alias",
    resourceId: saved.id,
    resourceName: saved.canonical,
    actor: actorOf(req),
    message: `Manufacturer alias "${saved.alias}" → "${saved.canonical}" updated`,
  });
  res.json(saved);
}));

router.delete("/manufacturer-aliases/:id", SYS_WRITE, aliasesBooted, handle(async (req, res) => {
  const id = parseOr400(IdParam, String(req.params.id));
  const existing = (await aliasService.listAliases()).find((a) => a.id === id);
  await aliasService.deleteAlias(id);
  void logEvent({
    action: "manufacturer_alias.deleted",
    resourceType: "manufacturer_alias",
    resourceId: id,
    resourceName: existing?.canonical,
    actor: actorOf(req),
    message: existing
      ? `Manufacturer alias "${existing.alias}" → "${existing.canonical}" deleted`
      : "Manufacturer alias deleted",
  });
  res.status(204).send();
}));
