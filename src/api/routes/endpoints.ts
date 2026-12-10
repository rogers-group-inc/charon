/**
 * src/api/routes/endpoints.ts — Operator view of enrolled agents + invitations.
 *
 * Gated by requirePermission("endpoints", "read"); revoke requires "write".
 * Invitation-code issue/list/revoke is gated by the "invitationCodes" key.
 */

import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { AppError } from "../../utils/errors.js";
import { revokeBearer } from "../../services/agentTokenService.js";
import { issueCode, listCodes, revokeCode } from "../../services/invitationCodeService.js";
import { requirePermission } from "../middleware/permissions.js";
import { logEvent } from "../../services/eventService.js";
import { maintenanceStateFor } from "../../services/maintenanceScheduleService.js";
import { getAlwaysAllow, setAlwaysAllow, MAX_ALWAYS_ALLOW } from "../../services/hostEnforcementService.js";
import { changeHostEnforcementMode } from "../../services/enforcementModeNotifyService.js";
import { notifySpecSchema } from "../../services/operationNotifyService.js";

const router = Router();

// ─── Invitation codes (mounted before /:id so "invitations" isn't an id) ─────
router.get("/invitations", requirePermission("invitationCodes", "read"), async (_req, res, next) => {
  try { res.json({ codes: await listCodes() }); } catch (err) { next(err); }
});

router.post("/invitations", requirePermission("invitationCodes", "write"), async (req, res, next) => {
  try {
    const body = z.object({ label: z.string().optional(), maxUses: z.number().int().min(1).max(10000).optional(), expiresInHours: z.number().int().min(1).max(8760).optional() }).parse(req.body);
    res.status(201).json(await issueCode(body, req.session.username ?? "operator"));
  } catch (err) { next(err); }
});

router.delete("/invitations/:id", requirePermission("invitationCodes", "write"), async (req, res, next) => {
  try { await revokeCode(String(req.params.id), req.session.username ?? "operator"); res.json({ ok: true }); } catch (err) { next(err); }
});

// ─── Host firewall enforcement (mounted before /:id) ─────────────────────────
// The always-allow networks every ENFORCING agent accepts ahead of any policy.
// Reading rides `enforcement` read; changing them — like the per-endpoint
// switch below — needs `enforcement` fullwrite (business rule 17).
router.get("/host-enforcement/always-allow", requirePermission("enforcement", "read"), async (_req, res, next) => {
  try { res.json({ cidrs: await getAlwaysAllow(), max: MAX_ALWAYS_ALLOW }); } catch (err) { next(err); }
});

router.put("/host-enforcement/always-allow", requirePermission("enforcement", "fullwrite"), async (req, res, next) => {
  try {
    const { cidrs } = z.object({ cidrs: z.array(z.string().min(1).max(64)).max(MAX_ALWAYS_ALLOW) }).parse(req.body);
    res.json({ cidrs: await setAlwaysAllow(cidrs, req.session.username ?? req.apiToken?.name), max: MAX_ALWAYS_ALLOW });
  } catch (err) { next(err); }
});

// ─── Endpoints ────────────────────────────────────────────────────────────────
router.get("/", async (req, res, next) => {
  try {
    const { status, q } = z.object({ status: z.string().optional(), q: z.string().optional() }).parse(req.query);
    const where: any = {};
    if (status) where.status = status;
    if (q) where.OR = [{ hostname: { contains: q, mode: "insensitive" } }, { boundUserName: { contains: q, mode: "insensitive" } }, { currentIp: { contains: q } }];
    const endpoints = await prisma.endpoint.findMany({
      where, orderBy: { lastSeenAt: "desc" },
      include: { tags: { include: { tag: true } } },
    });
    // Rule 22(k): which rows are in a maintenance window (alerting paused) — one grouped query.
    const inMaintenance = await maintenanceStateFor(endpoints.map((e) => e.id));
    res.json({
      endpoints: endpoints.map((e) => ({
        id: e.id, hostname: e.hostname, status: e.status, osPlatform: e.osPlatform, osVersion: e.osVersion,
        currentIp: e.currentIp, currentMac: e.currentMac, boundUserName: e.boundUserName,
        postureState: e.postureState, lastSeenAt: e.lastSeenAt, agentVersion: e.agentVersion,
        hostEnforcementMode: e.hostEnforcementMode,
        hostEnforcementReport: e.hostEnforcementReport, hostEnforcementReportAt: e.hostEnforcementReportAt,
        tags: e.tags.map((t) => t.tag.name),
        inMaintenance: inMaintenance.has(e.id),
        maintenanceSince: inMaintenance.get(e.id) ?? null,
      })),
    });
  } catch (err) { next(err); }
});

router.get("/:id", async (req, res, next) => {
  try {
    const e = await prisma.endpoint.findUnique({ where: { id: String(req.params.id) }, include: { tags: { include: { tag: true } } } });
    if (!e) throw new AppError(404, "Endpoint not found");
    const { bearerHash, ...safe } = e as any;
    res.json({ ...safe, tags: e.tags.map((t) => ({ name: t.tag.name, reasons: t.reasons })) });
  } catch (err) { next(err); }
});

// Turn host firewall enforcement on or off for one endpoint. `enforcement`
// fullwrite: this is the host-side twin of putting an integration into enforce.
// `notify` (business rule 23): who is emailed about the change; with the
// install's policy on, none is filled from the policy or refused 400 BEFORE
// the mode is written.
router.patch("/:id/host-enforcement", requirePermission("enforcement", "fullwrite"), async (req, res, next) => {
  try {
    const { mode, notify } = z.object({ mode: z.enum(["monitor", "enforce"]), notify: notifySpecSchema.nullable().optional() }).parse(req.body);
    const { email: _email, ...r } = await changeHostEnforcementMode(String(req.params.id), mode, notify, req.session.username ?? req.apiToken?.name);
    res.json(r);
  } catch (err) { next(err); }
});

router.post("/:id/revoke", requirePermission("endpoints", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const e = await prisma.endpoint.findUnique({ where: { id } });
    if (!e) throw new AppError(404, "Endpoint not found");
    await revokeBearer(id);
    await logEvent({ action: "endpoint.revoked", resourceType: "endpoint", resourceId: id, resourceName: e.hostname ?? id, actor: req.session.username, message: `Revoked endpoint "${e.hostname ?? id}"` });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

export default router;
