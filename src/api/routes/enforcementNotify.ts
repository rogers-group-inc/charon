/**
 * src/api/routes/enforcementNotify.ts — the install's enforcement-change
 * notification policy and the mode-change dialogs' defaults (business rule
 * 23, ported from polaris rule 217's /assets/operation-notify-policy and
 * …/schedules/defaults).
 *
 *   GET /enforcement-notify/defaults  enforcement:fullwrite — what the
 *        mode-change dialog opens with: { notify, users, catalog, channels,
 *        policy }. Fullwrite because only a caller who can change a mode opens
 *        the dialog, and it lists users' addresses.
 *   GET /enforcement-notify/policy    enforcement:read — { policy, canEdit };
 *        the picker's catalogue (users, roles, channels) only with canEdit.
 *   PUT /enforcement-notify/policy    enforcement:fullwrite — an
 *        administrator's act, install-wide; the same bar as switching a mode.
 */

import { Router } from "express";
import { hasPermission, requirePermission } from "../middleware/permissions.js";
import {
  getOperationNotifyPolicy,
  notifyDialogDefaults,
  notifyPickerCatalog,
  operationNotifyPolicyInputSchema,
  saveOperationNotifyPolicy,
} from "../../services/operationNotifyService.js";

const router = Router();

router.get("/defaults", requirePermission("enforcement", "fullwrite"), async (req, res, next) => {
  try {
    res.json(await notifyDialogDefaults(req.session?.userId ?? null));
  } catch (err) { next(err); }
});

router.get("/policy", requirePermission("enforcement", "read"), async (req, res, next) => {
  try {
    const policy = await getOperationNotifyPolicy();
    const canEdit = hasPermission(req, "enforcement", "fullwrite");
    res.json({ policy, canEdit, ...(canEdit ? await notifyPickerCatalog() : {}) });
  } catch (err) { next(err); }
});

router.put("/policy", requirePermission("enforcement", "fullwrite"), async (req, res, next) => {
  try {
    const body = operationNotifyPolicyInputSchema.parse(req.body ?? {});
    res.json({ policy: await saveOperationNotifyPolicy(body, req.session?.username ?? req.apiToken?.name ?? "unknown") });
  } catch (err) { next(err); }
});

export default router;
