/**
 * src/api/routes/serviceObjects.ts — The protocol/port objects policies
 * reference. Mounted at /service-objects behind policies:read; writes need
 * policies:write (the objects only exist to be used by policies).
 */

import { Router } from "express";
import { z } from "zod";
import { listServiceObjects, createServiceObject, updateServiceObject, deleteServiceObject } from "../../services/serviceObjectService.js";
import { requirePermission } from "../middleware/permissions.js";

const protocolSchema = z.enum(["tcp", "udp", "icmp", "any"]);
const createSchema = z.object({
  name: z.string().min(1).max(63),
  protocol: protocolSchema,
  ports: z.string().max(512).nullable().optional(),
  description: z.string().max(500).nullable().optional(),
});
const updateSchema = z.object({
  protocol: protocolSchema.optional(),
  ports: z.string().max(512).nullable().optional(),
  description: z.string().max(500).nullable().optional(),
});

const router = Router();

router.get("/", async (_req, res, next) => {
  try { res.json({ serviceObjects: await listServiceObjects() }); } catch (err) { next(err); }
});

router.post("/", requirePermission("policies", "write"), async (req, res, next) => {
  try {
    res.status(201).json(await createServiceObject(createSchema.parse(req.body), req.session.username ?? req.apiToken?.name));
  } catch (err) { next(err); }
});

router.put("/:id", requirePermission("policies", "write"), async (req, res, next) => {
  try {
    res.json(await updateServiceObject(String(req.params.id), updateSchema.parse(req.body), req.session.username ?? req.apiToken?.name));
  } catch (err) { next(err); }
});

router.delete("/:id", requirePermission("policies", "write"), async (req, res, next) => {
  try {
    await deleteServiceObject(String(req.params.id), req.session.username ?? req.apiToken?.name);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

export default router;
