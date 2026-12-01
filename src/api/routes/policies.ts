/**
 * src/api/routes/policies.ts — Segmentation policies (tag → tag over services).
 * Mounted at /policies behind policies:read; writes need policies:write.
 *
 * A policy here is intent: creating one writes no firewall. Host enforcement
 * is per-endpoint and off (monitor) by default; Fortinet enforcement is
 * per-integration and dry-run by default.
 */

import { Router } from "express";
import { z } from "zod";
import { listPolicies, createPolicy, updatePolicy, deletePolicy } from "../../services/policyService.js";
import { requirePermission } from "../middleware/permissions.js";

const tagRef = z.string().min(1).max(64).nullable().optional();
const fields = {
  description: z.string().max(500).nullable().optional(),
  // null = "any" on that side. At least one side must name a tag (the service checks).
  srcTagId: tagRef,
  dstTagId: tagRef,
  // Empty / omitted = any service.
  serviceIds: z.array(z.string().min(1).max(64)).max(64).optional(),
  action: z.enum(["allow", "deny"]).optional(),
  targets: z.enum(["host", "fortinet", "both"]).optional(),
  priority: z.number().int().min(1).max(65535).optional(),
  enabled: z.boolean().optional(),
};
const createSchema = z.object({ name: z.string().min(1).max(63), ...fields });
const updateSchema = z.object(fields);

const router = Router();

router.get("/", async (_req, res, next) => {
  try { res.json({ policies: await listPolicies() }); } catch (err) { next(err); }
});

router.post("/", requirePermission("policies", "write"), async (req, res, next) => {
  try {
    res.status(201).json(await createPolicy(createSchema.parse(req.body), req.session.username ?? req.apiToken?.name));
  } catch (err) { next(err); }
});

router.put("/:id", requirePermission("policies", "write"), async (req, res, next) => {
  try {
    res.json(await updatePolicy(String(req.params.id), updateSchema.parse(req.body), req.session.username ?? req.apiToken?.name));
  } catch (err) { next(err); }
});

router.delete("/:id", requirePermission("policies", "write"), async (req, res, next) => {
  try {
    await deletePolicy(String(req.params.id), req.session.username ?? req.apiToken?.name);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

export default router;
