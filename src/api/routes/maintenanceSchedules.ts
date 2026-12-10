/**
 * src/api/routes/maintenanceSchedules.ts — endpoint maintenance-schedule CRUD
 * (Endpoints page → Maintenance modal), ported from polaris. Business rule 22(k).
 *
 * Mounted at /api/v1/maintenance-schedules.
 *   GET  /              maintenanceManagement:read  (list, with `canEdit` per row)
 *   GET  /occurrences   maintenanceManagement:read  (every schedule's occurrences
 *                  over a ?from/?to day range, as server-local wall-clock strings)
 *   GET  /server-time   maintenanceManagement:read  (the server's wall clock + zone,
 *                  so the browser prefills/validates the window pickers in the
 *                  zone the recurrence engine actually uses)
 *   GET  /endpoints/:endpointId          maintenanceManagement:read  (one
 *                  endpoint's open windows and when each ends)
 *   POST /endpoints/:endpointId/release  maintenanceManagement:write (end its
 *                  maintenance now — the Endpoints row menu's "End maintenance")
 *   POST /preview  maintenanceManagement:write  (dry-run the target filter →
 *                  capped endpoint list + total; revoked endpoints never match)
 *   POST / PUT/:id / DELETE/:id   maintenanceManagement:write  (CRUD; at write
 *                  only a schedule the caller created or whose every explicit
 *                  endpoint they enrolled; a criteria filter is fullwrite —
 *                  maintenanceScheduleService.assertScheduleInScope)
 *
 * polaris's path-check routes and per-asset schedule removal are not carried:
 * Charon has no path checks, and no endpoint edit modal with a Maintenance tab.
 *
 * Zod validates the outer shape; the recurrence blob + criteria are validated
 * in the service. Every mutation reconciles inline, so an ad-hoc now-starting
 * one-shot takes effect before the response returns.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { requirePermission, hasPermission } from "../middleware/permissions.js";
import {
  listSchedules,
  getSchedule,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  previewTargets,
  listOccurrences,
  getAssetMaintenanceInfo,
  operatorReleaseAsset,
  assertScheduleInScope,
  assertEndpointsOwned,
  scheduleCanEditMap,
  type MaintenanceCaller,
} from "../../services/maintenanceScheduleService.js";
import { serverClockInfo } from "../../utils/maintenanceRecurrence.js";

const scheduleInputSchema = z.object({
  name: z.string().min(1).max(200),
  enabled: z.boolean().optional(),
  criteria: z.unknown().optional(),
  assetIds: z.array(z.string()).max(500).optional(),
  schedule: z.unknown(),
});

const localDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected a local date like 2026-07-12");
const occurrencesQuerySchema = z.object({ from: localDay, to: localDay });

const previewInputSchema = z.object({
  criteria: z.unknown().optional(),
  assetIds: z.array(z.string()).max(500).optional(),
});

function callerOf(req: Request): MaintenanceCaller {
  return {
    username: req.session?.username ?? null,
    fullwrite: hasPermission(req, "maintenanceManagement", "fullwrite"),
  };
}

const maintenanceSchedulesRouter = Router();

maintenanceSchedulesRouter.get("/", requirePermission("maintenanceManagement", "read"), async (req, res, next) => {
  try {
    const schedules = await listSchedules();
    const canEdit = hasPermission(req, "maintenanceManagement", "write")
      ? await scheduleCanEditMap(callerOf(req), schedules)
      : new Map<string, boolean>();
    res.json({ schedules: schedules.map((s) => ({ ...s, canEdit: canEdit.get(s.id) === true })) });
  } catch (err) { next(err); }
});

// Static paths BEFORE any "/:id" so they aren't captured as an id.
maintenanceSchedulesRouter.get("/occurrences", requirePermission("maintenanceManagement", "read"), async (req, res, next) => {
  try {
    res.json(await listOccurrences(occurrencesQuerySchema.parse(req.query)));
  } catch (err) { next(err); }
});

// The window pickers are server-local wall clock with no offset. A browser
// prefilling them from its OWN clock posts the operator's digits for the server
// to read as its own, which on a UTC-clocked host yields a window already over.
maintenanceSchedulesRouter.get("/server-time", requirePermission("maintenanceManagement", "read"), (_req, res) => {
  res.json(serverClockInfo());
});

maintenanceSchedulesRouter.get("/endpoints/:endpointId", requirePermission("maintenanceManagement", "read"), async (req, res, next) => {
  try {
    res.json(await getAssetMaintenanceInfo(req.params.endpointId as string));
  } catch (err) { next(err); }
});

// End an endpoint's maintenance now. Holds for the rest of the current
// occurrence of each schedule it closed; an ad-hoc one-shot it ended is deleted.
maintenanceSchedulesRouter.post("/endpoints/:endpointId/release", requirePermission("maintenanceManagement", "write"), async (req, res, next) => {
  try {
    const id = req.params.endpointId as string;
    await assertEndpointsOwned([id], callerOf(req));
    res.json({ released: await operatorReleaseAsset(id, req.session?.username) });
  } catch (err) { next(err); }
});

maintenanceSchedulesRouter.post("/preview", requirePermission("maintenanceManagement", "write"), async (req, res, next) => {
  try {
    res.json(await previewTargets(previewInputSchema.parse(req.body)));
  } catch (err) { next(err); }
});

maintenanceSchedulesRouter.post("/", requirePermission("maintenanceManagement", "write"), async (req, res, next) => {
  try {
    const input = scheduleInputSchema.parse(req.body);
    await assertScheduleInScope(callerOf(req), input, null);
    const schedule = await createSchedule(input, req.session?.username);
    res.status(201).json({ schedule });
  } catch (err) { next(err); }
});

maintenanceSchedulesRouter.put("/:id", requirePermission("maintenanceManagement", "write"), async (req, res, next) => {
  try {
    const input = scheduleInputSchema.parse(req.body);
    const existing = await getSchedule(req.params.id as string);
    await assertScheduleInScope(callerOf(req), input, existing);
    const schedule = await updateSchedule(existing.id, input, req.session?.username);
    res.json({ schedule });
  } catch (err) { next(err); }
});

maintenanceSchedulesRouter.delete("/:id", requirePermission("maintenanceManagement", "write"), async (req, res, next) => {
  try {
    const existing = await getSchedule(req.params.id as string);
    await assertScheduleInScope(callerOf(req), null, existing);
    await deleteSchedule(existing.id, req.session?.username);
    res.status(204).end();
  } catch (err) { next(err); }
});

export default maintenanceSchedulesRouter;
