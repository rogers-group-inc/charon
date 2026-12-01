/**
 * src/api/routes/settings/agents.ts — Server Settings agent surfaces, at
 * polaris's /server-settings/agents/* paths (ported from polaris
 * serverSettings.ts; the cert-pin rotation routes stay in webServer.ts):
 *
 *   windows-ssh            the SSH Deployment card: onboarding config, the
 *                          deployment keypair, the onboarding scripts
 *   script-publish/*       publish the Windows onboarding pair to Intune; run
 *                          the onboarding script on chosen Azure Arc machines
 *   ssh-host-keys          pinned SSH host keys (TOFU, business rule 11)
 *   tls-cert-pins          pinned TLS certificates + "trust the new one"
 *   server-url             the URL a deployed agent calls back to
 *   installed(-summary)    push-deployed agents + versions vs the manifest
 *   upgrade-all            upgrade every outdated push-deployed agent
 *   build/*, prune         build the agent binaries on this server
 *   signing(/keystore)     optional Windows code signing; keystore upload
 *   auto-build             the auto-build switch
 *   auto-upgrade-setting   upgrade the fleet after each published build (off)
 *
 * Mounted BEFORE the blanket /server-settings gate (src/api/router.ts); every
 * route declares its own requirePermission. Routes that act on hosts or a
 * customer tenant chain a second key (polaris's chained gates).
 */

import { Router } from "express";
import { z } from "zod";
import multer from "multer";
import { requirePermission } from "../../middleware/permissions.js";
import { adminActionLimiter } from "../../middleware/rateLimits.js";
import { AppError } from "../../../utils/errors.js";

const router = Router();

function actorOf(req: { session?: { username?: string } }): string {
  return req.session?.username ?? "unknown";
}

// ─── SSH Deployment card (onboarding) ───────────────────────────────────────

const WindowsSshConfigSchema = z.object({
  // Which OS's account fields are being saved (they are kept per OS);
  // charonServerIp is shared.
  platform: z.enum(["windows", "linux"]).optional(),
  accountMode: z.enum(["existing", "create"]).optional(),
  username: z.string().max(129).optional(),
  charonServerIp: z.string().max(64).optional(),
});

router.get("/agents/windows-ssh", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { getOnboardingState } = await import("../../../services/windowsSshOnboardingService.js");
    res.json(await getOnboardingState());
  } catch (err) { next(err); }
});

router.put("/agents/windows-ssh", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const body = WindowsSshConfigSchema.parse(req.body ?? {});
    const { saveOnboardingConfig } = await import("../../../services/windowsSshOnboardingService.js");
    res.json(await saveOnboardingConfig(body, actorOf(req)));
  } catch (err) { next(err); }
});

// Chained gate: this CREATES AND MUTATES a credential (the fleet-wide
// deployment key), so it also demands credentials:write.
router.post(
  "/agents/windows-ssh/generate",
  requirePermission("serverSettingsSystem", "write"),
  requirePermission("credentials", "write"),
  adminActionLimiter,
  async (req, res, next) => {
    try {
      const { generateKeypair } = await import("../../../services/windowsSshOnboardingService.js");
      res.json(await generateKeypair(actorOf(req)));
    } catch (err) { next(err); }
  },
);

// The script as JSON (the card previews it; the browser downloads it). 400s
// when no keypair exists yet — the fix is an action on this same card.
router.get("/agents/windows-ssh/script", requirePermission("serverSettingsSystem", "read"), async (req, res, next) => {
  try {
    // "offboarding" is the script that removes what the onboarding script
    // installed — same read gate: it carries only the public key.
    const kind = req.query.kind === "detection" ? "detection" : req.query.kind === "offboarding" ? "offboarding" : "remediation";
    const platform = req.query.platform === "linux" ? "linux" : "windows";
    const { getOnboardingScript } = await import("../../../services/windowsSshOnboardingService.js");
    res.json(await getOnboardingScript(platform, kind));
  } catch (err) { next(err); }
});

// ─── Script publishing (SSH Deployment card → Publish pane) ──────────
//
// Pushes the generated onboarding scripts to a delivery vehicle instead of the
// operator downloading and uploading them by hand. Each vehicle is opt-in on
// its own integration, because each needs an additional vendor-side permission
// grant that the read-only discovery credential deliberately does not have.

router.get("/agents/script-publish/targets", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const [{ listPublishTargets: intune }, { listPublishTargets: arc }] = await Promise.all([
      import("../../../services/intunePublishService.js"),
      import("../../../services/arcPublishService.js"),
    ]);
    const [intuneTargets, arcTargets] = await Promise.all([intune(), arc()]);
    res.json({ intune: intuneTargets, arc: arcTargets });
  } catch (err) { next(err); }
});

// Arc machine roster for the picker. READ-ONLY — nothing executes here, so it
// sits at the read gate; the dispatch below is what carries the write gate.
router.get("/agents/script-publish/arc/machines", requirePermission("serverSettingsSystem", "read"), async (req, res, next) => {
  try {
    const integrationId = z.string().uuid().parse(req.query.integrationId);
    const { listMachines } = await import("../../../services/arcPublishService.js");
    res.json({ machines: await listMachines(integrationId) });
  } catch (err) { next(err); }
});

// EXECUTES the onboarding script as root / SYSTEM on the named machines. Same
// chained fullwrite gate as the Intune publish, and deliberately takes an
// explicit armIds list — there is no "all machines" affordance, because target
// selection IS the review gate on a vehicle with no unassigned state.
router.post(
  "/agents/script-publish/arc",
  requirePermission("serverSettingsSystem", "write"),
  requirePermission("integrations", "fullwrite"),
  adminActionLimiter,
  async (req, res, next) => {
    try {
      const { integrationId, armIds } = z.object({
        integrationId: z.string().uuid(),
        armIds: z.array(z.string().min(1)).max(10_000).min(1),
      }).parse(req.body ?? {});
      const { runOnboardingOnMachines } = await import("../../../services/arcPublishService.js");
      res.json(await runOnboardingOnMachines(integrationId, armIds, actorOf(req)));
    } catch (err) { next(err); }
  },
);

router.get("/agents/script-publish/arc/result", requirePermission("serverSettingsSystem", "read"), async (req, res, next) => {
  try {
    const integrationId = z.string().uuid().parse(req.query.integrationId);
    const armId = z.string().min(1).parse(req.query.armId);
    const { getMachineResult } = await import("../../../services/arcPublishService.js");
    res.json({ result: await getMachineResult(integrationId, armId) });
  } catch (err) { next(err); }
});

// CHAINED GATE at fullwrite: this uses stored integration credentials to create
// device-management policy in a customer tenant — a script that grants
// administrative SSH. Published policies are always left UNASSIGNED.
router.post(
  "/agents/script-publish/intune",
  requirePermission("serverSettingsSystem", "write"),
  requirePermission("integrations", "fullwrite"),
  adminActionLimiter,
  async (req, res, next) => {
    try {
      const { integrationId } = z.object({ integrationId: z.string().uuid() }).parse(req.body ?? {});
      const { publishOnboardingScripts } = await import("../../../services/intunePublishService.js");
      res.json(await publishOnboardingScripts(integrationId, actorOf(req)));
    } catch (err) { next(err); }
  },
);

// ─── Pinned server identities (business rule 11) ────────────────────────────

router.get("/agents/ssh-host-keys", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { listHostKeysWithEndpoints } = await import("../../../services/sshHostKeyService.js");
    res.json({ hostKeys: await listHostKeysWithEndpoints() });
  } catch (err) { next(err); }
});

// Forgetting a pin re-opens first-use trust for that host — audited.
router.delete("/agents/ssh-host-keys/:id", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const { deleteHostKey } = await import("../../../services/sshHostKeyService.js");
    await deleteHostKey(String(req.params.id), actorOf(req));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Charon keeps no archive of decommissioned hosts' pins (polaris rule 123); empty list for the ported UI.
router.get("/agents/archived-host-pins", requirePermission("serverSettingsSystem", "read"), (_req, res) => {
  res.json({ archivedPins: [] });
});

router.get("/agents/tls-cert-pins", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { listCertPinsWithUsers } = await import("../../../services/tlsCertPinService.js");
    res.json({ certPins: await listCertPinsWithUsers() });
  } catch (err) { next(err); }
});

// Trust EXACTLY the changed certificate the administrator compared: the body
// names the pending fingerprint they saw; a different one presented since is a
// 409, not a silent trust.
router.post("/agents/tls-cert-pins/:id/trust", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const fingerprint = typeof req.body?.fingerprint === "string" ? req.body.fingerprint : "";
    if (!fingerprint) throw new AppError(400, "fingerprint is required — the new certificate's SHA-256 as shown");
    const { trustPendingCert } = await import("../../../services/tlsCertPinService.js");
    res.json(await trustPendingCert(String(req.params.id), fingerprint, actorOf(req)));
  } catch (err) { next(err); }
});

router.delete("/agents/tls-cert-pins/:id", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const { deleteCertPin } = await import("../../../services/tlsCertPinService.js");
    await deleteCertPin(String(req.params.id), actorOf(req));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─── Agent server URL ───────────────────────────────────────────────────────

router.get("/agents/server-url", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { prisma } = await import("../../../db.js");
    const { inferAgentServerUrl, deriveAgentServerUrl, AGENT_SERVER_URL_SETTING_KEY } = await import("../../../services/agentDeployService.js");
    const row = await prisma.setting.findUnique({ where: { key: AGENT_SERVER_URL_SETTING_KEY } });
    const override = (row?.value as { url?: string } | null)?.url ?? null;
    // `derived` is what the URL would be without the override (the card's hint).
    const [effective, derived] = await Promise.all([inferAgentServerUrl(), deriveAgentServerUrl()]);
    res.json({ override, effective, derived });
  } catch (err) { next(err); }
});

router.put("/agents/server-url", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const { url } = z.object({ url: z.string().max(512).nullable() }).parse(req.body ?? {});
    const { setAgentServerUrlOverride } = await import("../../../services/agentDeployService.js");
    res.json({ effective: await setAgentServerUrlOverride(url, actorOf(req)) });
  } catch (err) { next(err); }
});

// ─── Installed agents (push deployments) ────────────────────────────────────

router.get("/agents/installed-summary", requirePermission("endpoints", "read"), async (_req, res, next) => {
  try {
    const { installedSummary } = await import("../../../services/agentDeployService.js");
    res.json(await installedSummary());
  } catch (err) { next(err); }
});

router.get("/agents/installed", requirePermission("endpoints", "read"), async (_req, res, next) => {
  try {
    const { listDeployments } = await import("../../../services/agentDeployService.js");
    const { getManifest } = await import("../../../services/agentDistService.js");
    res.json({ agents: await listDeployments(), currentVersion: getManifest()?.version ?? null });
  } catch (err) { next(err); }
});

// Runs installers on every outdated host: endpoints fullwrite (rule 12) on top
// of the tab's system-settings write.
router.post(
  "/agents/upgrade-all",
  requirePermission("serverSettingsSystem", "write"),
  requirePermission("endpoints", "fullwrite"),
  adminActionLimiter,
  async (req, res, next) => {
    try {
      const { upgradeAllOutdated } = await import("../../../services/agentDeployService.js");
      res.status(202).json(await upgradeAllOutdated(actorOf(req)));
    } catch (err) { next(err); }
  },
);

// Auto-upgrade after a published build (agentBuildService → runBuild). Default
// OFF. Turning it on is a standing "upgrade all", so the PUT carries the same
// chained gate as the upgrade-all button itself.
router.get("/agents/auto-upgrade-setting", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { prisma } = await import("../../../db.js");
    const { AGENT_AUTO_UPGRADE_SETTING_KEY } = await import("../../../services/agentDeployService.js");
    const row = await prisma.setting.findUnique({ where: { key: AGENT_AUTO_UPGRADE_SETTING_KEY } });
    res.json({ enabled: (row?.value as { enabled?: unknown } | null)?.enabled === true });
  } catch (err) { next(err); }
});

router.put(
  "/agents/auto-upgrade-setting",
  requirePermission("serverSettingsSystem", "write"),
  requirePermission("endpoints", "fullwrite"),
  adminActionLimiter,
  async (req, res, next) => {
    try {
      const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body ?? {});
      const { prisma } = await import("../../../db.js");
      const { AGENT_AUTO_UPGRADE_SETTING_KEY } = await import("../../../services/agentDeployService.js");
      const { logEvent } = await import("../../../services/eventService.js");
      await prisma.setting.upsert({ where: { key: AGENT_AUTO_UPGRADE_SETTING_KEY }, create: { key: AGENT_AUTO_UPGRADE_SETTING_KEY, value: { enabled } }, update: { value: { enabled } } });
      await logEvent({
        level: "warning", action: "agent.auto_upgrade_setting.changed", actor: actorOf(req), resourceType: "setting", resourceName: AGENT_AUTO_UPGRADE_SETTING_KEY,
        message: `Agent auto-upgrade on new build ${enabled ? "enabled" : "disabled"}`, details: { enabled },
      });
      res.json({ enabled });
    } catch (err) { next(err); }
  },
);

// ─── Agent build (services/agentBuildService.ts) ────────────────────────────
//
// Reading the build state is serverSettingsSystem:read. Starting, cancelling
// and pruning are serverSettingsSystem:write: a build runs the Go toolchain on
// this server and decides which bytes every later push deployment installs.
// (Installing them on hosts is a separate grant — endpoints fullwrite.)

const BuildIdSchema = z.string().uuid();

router.get("/agents/build/inventory", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { getInventory } = await import("../../../services/agentBuildService.js");
    res.json(await getInventory());
  } catch (err) { next(err); }
});

router.get("/agents/build/current", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { getCurrentBuildAndQueue } = await import("../../../services/agentBuildService.js");
    res.json(getCurrentBuildAndQueue());
  } catch (err) { next(err); }
});

router.get("/agents/build/:buildId", requirePermission("serverSettingsSystem", "read"), async (req, res, next) => {
  try {
    const buildId = BuildIdSchema.parse(req.params.buildId);
    const { getBuild } = await import("../../../services/agentBuildService.js");
    const build = getBuild(buildId);
    if (!build) throw new AppError(404, "Build not found (it may have finished more than an hour ago, or run on another node)");
    res.json(build);
  } catch (err) { next(err); }
});

router.post("/agents/build", requirePermission("serverSettingsSystem", "write"), adminActionLimiter, async (req, res, next) => {
  try {
    const { startBuild } = await import("../../../services/agentBuildService.js");
    res.status(202).json(await startBuild({ actor: actorOf(req) }));
  } catch (err) { next(err); }
});

router.delete("/agents/build/:buildId", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const buildId = BuildIdSchema.parse(req.params.buildId);
    const { cancelBuild } = await import("../../../services/agentBuildService.js");
    await cancelBuild(buildId, actorOf(req));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post("/agents/prune", requirePermission("serverSettingsSystem", "write"), adminActionLimiter, async (req, res, next) => {
  try {
    const { pruneOldAgentVersions } = await import("../../../services/agentBuildService.js");
    const { logEvent } = await import("../../../services/eventService.js");
    const result = await pruneOldAgentVersions();
    if (result.removed.length > 0) {
      await logEvent({ action: "agent.versions.pruned", actor: actorOf(req), resourceType: "agent-build", message: `Pruned ${result.removed.length} old agent version(s)`, details: { removed: result.removed, trigger: "manual" } });
    }
    res.json(result);
  } catch (err) { next(err); }
});

// The auto-build switch (jobs/autoBuildAgents.ts). Default on.
router.get("/agents/auto-build", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { prisma } = await import("../../../db.js");
    const { AUTO_BUILD_SETTING_KEY } = await import("../../../jobs/autoBuildAgents.js");
    const row = await prisma.setting.findUnique({ where: { key: AUTO_BUILD_SETTING_KEY } });
    res.json({ enabled: (row?.value as { enabled?: boolean } | null)?.enabled !== false });
  } catch (err) { next(err); }
});

router.put("/agents/auto-build", requirePermission("serverSettingsSystem", "write"), async (req, res, next) => {
  try {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body ?? {});
    const { prisma } = await import("../../../db.js");
    const { AUTO_BUILD_SETTING_KEY } = await import("../../../jobs/autoBuildAgents.js");
    const { logEvent } = await import("../../../services/eventService.js");
    await prisma.setting.upsert({ where: { key: AUTO_BUILD_SETTING_KEY }, create: { key: AUTO_BUILD_SETTING_KEY, value: { enabled } }, update: { value: { enabled } } });
    await logEvent({ action: "agent.auto_build.changed", actor: actorOf(req), resourceType: "setting", resourceName: AUTO_BUILD_SETTING_KEY, message: `Agent auto-build ${enabled ? "enabled" : "disabled"}` });
    res.json({ enabled });
  } catch (err) { next(err); }
});

// ─── Code signing of the Windows agent binaries (optional) ──────────────────

const SigningSchema = z.object({
  enabled: z.boolean().optional(),
  keystorePath: z.string().max(1024).optional(),
  // The mask echoed back means "keep the stored password".
  keystorePassword: z.string().max(1024).optional(),
  alias: z.string().max(256).optional(),
  tsaUrl: z.string().max(512).optional(),
}).strict();

router.get("/agents/signing", requirePermission("serverSettingsSystem", "read"), async (_req, res, next) => {
  try {
    const { getSigningConfigMasked, getSigningConfigRaw, signingAvailability, getSigningAlert, keystoreCertInfo, MANAGED_KEYSTORE_PATH } = await import("../../../services/agentSigningService.js");
    const [config, availability, alert] = await Promise.all([getSigningConfigMasked(), signingAvailability(), getSigningAlert()]);
    // Certificate details for display — only worth a keytool spawn when a
    // keystore is actually there. Never throws: null just hides the block.
    const certInfo = availability.keystoreOk ? await keystoreCertInfo(await getSigningConfigRaw()) : null;
    // jarPath is shown (read-only) so an operator can see WHICH jar signs; it
    // is resolved on the server (CHARON_JSIGN_JAR / tools/jsign.jar) and is
    // deliberately not settable here — SigningSchema is strict and has no such
    // field, so no request can point `java -jar` at another file.
    res.json({
      config,
      availability: { ...availability, jarFound: !!availability.jarPath },
      lastFailure: alert.failure,
      certInfo,
      keystoreManaged: config.keystorePath === MANAGED_KEYSTORE_PATH,
      managedKeystorePath: MANAGED_KEYSTORE_PATH,
    });
  } catch (err) { next(err); }
});

// Keystore upload. Memory storage, small cap: a code-signing PKCS#12 is a few
// KB (a chain makes it tens), and the bytes must be validated BEFORE anything
// replaces the working keystore — installKeystore() does that. The password
// travels in the multipart body, never the query string, and is never logged
// or echoed. Not under /uploads: the keystore lands in SIGNING_DIR, which no
// static handler serves.
const keystoreUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 256 * 1024, files: 1, fields: 4 } });

router.post(
  "/agents/signing/keystore",
  requirePermission("serverSettingsSystem", "write"),
  adminActionLimiter,
  (req, res, next) => {
    // A multer refusal is the operator's mistake, not a server fault.
    keystoreUpload.single("file")(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        return next(new AppError(err.code === "LIMIT_FILE_SIZE" ? 413 : 400,
          err.code === "LIMIT_FILE_SIZE" ? "The keystore is too large — 256 KB maximum" : `Upload rejected: ${err.message}`));
      }
      next(err);
    });
  },
  async (req, res, next) => {
    try {
      if (!req.file) throw new AppError(400, "Choose a PKCS#12 keystore (.pfx / .p12) to upload");
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (password.length > 1024) throw new AppError(400, "The keystore password is too long");
      const { installKeystore, getSigningConfigMasked, signingAvailability } = await import("../../../services/agentSigningService.js");
      const { logEvent } = await import("../../../services/eventService.js");
      const result = await installKeystore(req.file.buffer, password);
      // The certificate's identity is public and belongs in the audit trail;
      // the password never does.
      await logEvent({
        level: "warning", action: "agent.signing.keystore_uploaded", actor: actorOf(req), resourceType: "setting", resourceName: "agent.codeSigning",
        message: `Code-signing keystore uploaded${result.verified ? "" : " (unverified — keytool unavailable)"}`,
        details: {
          verified: result.verified, bytes: req.file.size,
          subject: result.info?.subject, issuer: result.info?.issuer, validUntil: result.info?.validUntil ?? result.info?.validUntilRaw,
          fingerprintSha256: result.info?.fingerprintSha256, aliases: result.info?.aliases,
        },
      });
      const [config, availability] = await Promise.all([getSigningConfigMasked(), signingAvailability()]);
      res.json({ ...result, config, availability: { ...availability, jarFound: !!availability.jarPath } });
    } catch (err) { next(err); }
  },
);

router.delete("/agents/signing/keystore", requirePermission("serverSettingsSystem", "write"), adminActionLimiter, async (req, res, next) => {
  try {
    const { removeManagedKeystore, getSigningConfigMasked, signingAvailability } = await import("../../../services/agentSigningService.js");
    const { logEvent } = await import("../../../services/eventService.js");
    const { removed } = await removeManagedKeystore();
    await logEvent({
      level: "warning", action: "agent.signing.keystore_removed", actor: actorOf(req), resourceType: "setting", resourceName: "agent.codeSigning",
      message: removed ? "Uploaded code-signing keystore removed" : "Uploaded code-signing keystore removal requested — none was stored",
      details: { removed },
    });
    const [config, availability] = await Promise.all([getSigningConfigMasked(), signingAvailability()]);
    res.json({ removed, config, availability: { ...availability, jarFound: !!availability.jarPath } });
  } catch (err) { next(err); }
});

router.put("/agents/signing", requirePermission("serverSettingsSystem", "write"), adminActionLimiter, async (req, res, next) => {
  try {
    const body = SigningSchema.parse(req.body ?? {});
    const { updateSigningConfig } = await import("../../../services/agentSigningService.js");
    const { logEvent } = await import("../../../services/eventService.js");
    const config = await updateSigningConfig(body);
    await logEvent({
      level: "warning", action: "agent.signing.changed", actor: actorOf(req), resourceType: "setting", resourceName: "agent.codeSigning",
      message: `Agent code signing ${config.enabled ? "enabled" : "disabled"}${body.keystorePassword && !/^•+$/.test(body.keystorePassword) ? " (keystore password changed)" : ""}`,
      details: { enabled: config.enabled, keystorePath: config.keystorePath, alias: config.alias, tsaUrl: config.tsaUrl },
    });
    res.json({ config });
  } catch (err) { next(err); }
});

router.post("/agents/signing/test", requirePermission("serverSettingsSystem", "write"), adminActionLimiter, async (_req, res, next) => {
  try {
    const { testSigningSetup } = await import("../../../services/agentSigningService.js");
    res.json(await testSigningSetup());
  } catch (err) { next(err); }
});

export default router;
