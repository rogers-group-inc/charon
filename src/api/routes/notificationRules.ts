/**
 * src/api/routes/notificationRules.ts — automation (notification rule) CRUD and the
 * builder's read-side helpers (ported from Polaris).
 *
 * Mounted at /api/v1/automations.
 *   GET  /                  automationManagement:read   (list)
 *   GET  /schema            automationManagement:read   (builder vocabulary)
 *   GET  /scope-options     automationManagement:read   (endpoint-filter picker lists + roles)
 *   GET  /recipient-users   automationManagement:read   (recipient picker)
 *   POST /dimension-values  automationManagement:read   (hostnames / IPs / MACs the
 *        draft's endpoints hold — the device-identifier picker)
 *   POST /preview           automationManagement:write  (dry-run a draft)
 *   POST /message-example   automationManagement:write  (the In-app Alert card's example)
 *   POST /test-delivery     automationManagement:write, session callers only
 *   POST / PUT/:id / DELETE/:id   automationManagement:write  (CRUD; each writes an Event)
 *
 * Polaris's /poll-cadence, /capacity-alert-hold and /:id/removal-impact (down-
 * detection coverage) have no Charon counterpart and are not carried.
 *
 * Validation via ruleInputSchema (notificationTypes); business logic in
 * notificationRuleService; preview/dry-run in notificationEngine.
 */

import { withBrokenReferences } from "../../services/actionReferenceService.js";
import { maskActionHeaders } from "../../utils/actionHeaderMask.js";
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "../middleware/permissions.js";
import { AppError } from "../../utils/errors.js";
import { ruleInputSchema, previewInputSchema, buildSchemaCatalog, scopeSchema } from "../../services/notificationTypes.js";
import { listRules, createRule, updateRule, deleteRule, listScopeOptions } from "../../services/notificationRuleService.js";
import { previewRule, previewAlertMessage } from "../../services/notificationEngine.js";
import { listDimensionValues, dimensionPickerMeta } from "../../services/notificationDimensionService.js";
import { listRecipientUsers } from "../../services/notificationRecipientService.js";
import { runTestDelivery } from "../../services/automationTestService.js";

const notificationRulesRouter = Router();

notificationRulesRouter.get("/", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    // api_call headers are secrets: masked in every response (rule 3).
    // Each row says what it names that no longer exists (Polaris rule 177).
    res.json({ rules: maskActionHeaders(await withBrokenReferences(await listRules())) });
  } catch (err) { next(err); }
});

// Static path BEFORE any "/:id" so it isn't captured as an id.
// `dimensionPickers` is merged in here rather than inside buildSchemaCatalog so
// notificationTypes doesn't have to import the dimension service.
notificationRulesRouter.get("/schema", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    res.json({
      ...buildSchemaCatalog(),
      dimensionPickers: dimensionPickerMeta(),
    });
  } catch (err) { next(err); }
});

// Scope-picker option lists for the wizard's endpoint-filtering step: the
// device kinds, OS platforms, managers and domains the fleet reports, the ZTNA
// tag names, and the roles for the recipient picker.
notificationRulesRouter.get("/scope-options", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    res.json(await listScopeOptions());
  } catch (err) { next(err); }
});

// Users for the rule-builder recipient picker (individual-account targets).
// Gated by automationManagement (a rule editor needs it) rather than
// users:read, since those are distinct permissions.
notificationRulesRouter.get("/recipient-users", requirePermission("automationManagement", "read"), async (_req, res, next) => {
  try {
    res.json({ users: await listRecipientUsers() });
  } catch (err) { next(err); }
});

// Preview accepts partial drafts: `{scope}`-only (wizard Step 2 device list)
// and `{trigger, scope}` (Step 3 current-values check) — name is defaulted.
notificationRulesRouter.post("/preview", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const input = previewInputSchema.parse(req.body);
    res.json(await previewRule(input));
  } catch (err) { next(err); }
});

// The In-app Alert card's example: the draft's message rendered against ONE of
// its own endpoints (`assetId`, or a random pick when absent / out of scope),
// plus every token's value for that endpoint so the variable chips can show it on
// hover. Same gate as /preview — it is the same dry run, read-only.
const messageExampleSchema = z.object({
  rule: previewInputSchema,
  assetId: z.string().max(100).nullish(),
});

notificationRulesRouter.post("/message-example", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const body = messageExampleSchema.parse(req.body);
    res.json(await previewAlertMessage(body.rule, body.assetId ?? null));
  } catch (err) { next(err); }
});

/**
 * Fire ONE action of a draft for real, so an operator can see the delivery
 * work before saving. Creates a genuine (test-flagged) alert and dispatches
 * immediately — see automationTestService for the three safety properties
 * (ruleId always null, notify-only, recipients rewritten to the caller).
 *
 * Session callers only: the delivery resolves the CALLER and nobody else, and a
 * bearer token has no user to be. There is no recipient mode to choose: the old
 * `mode: "self" | "recipients"` field is gone rather than defaulted, so a stale
 * browser tab posting `"recipients"` has it STRIPPED by this non-strict object
 * and still reaches only the sender.
 */
const testDeliverySchema = z.object({
  rule: previewInputSchema,
  // channelId picks WHICH of a multi-channel notify action's channels to test;
  // omitted = its primary, i.e. every pre-multi-channel client.
  path: z.object({ index: z.number().int().min(0).max(199), channelId: z.string().max(100).optional() }),
  target: z.enum(["delivery", "event"]).default("delivery"),
  // No `assetId`. A test alert is about an INVENTED endpoint
  // (`utils/sampleAlertDevice`), never a real one — and this non-strict object
  // strips the field from a stale client rather than 400ing it.
});

notificationRulesRouter.post("/test-delivery", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const userId = req.session?.userId;
    const username = req.session?.username;
    if (!userId || !username) throw new AppError(401, "Sign in to send a test");
    const body = testDeliverySchema.parse(req.body);
    res.json(await runTestDelivery({
      rule: body.rule,
      path: body.path,
      target: body.target,
      actorUserId: userId,
      actorUsername: username,
    }));
  } catch (err) { next(err); }
});

/**
 * Values the draft's OWN endpoints currently hold for one device-identifier
 * dimension (hostname / IP / MAC), so the builder can offer a picker instead of
 * a free-text box an operator has to spell exactly. Read-level like
 * /scope-options: it's an option list for the same surface.
 *
 * POST (not GET) because the body carries the draft's whole scope — including a
 * condition tree — which doesn't belong in a query string. A stale client's
 * `narrow` (Polaris's sibling-dimension narrowing) is stripped by this
 * non-strict object: no Charon dimension narrows another.
 */
const dimensionValuesSchema = z.object({
  metric: z.string().min(1).max(100),
  dimension: z.string().min(1).max(100),
  scope: scopeSchema.default({}),
});

notificationRulesRouter.post("/dimension-values", requirePermission("automationManagement", "read"), async (req, res, next) => {
  try {
    const { metric, dimension, scope } = dimensionValuesSchema.parse(req.body);
    res.json(await listDimensionValues(metric, dimension, scope));
  } catch (err) { next(err); }
});

notificationRulesRouter.post("/", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const input = ruleInputSchema.parse(req.body);
    const rule = await createRule(input, req.session?.username);
    res.status(201).json({ rule: maskActionHeaders(rule) });
  } catch (err) { next(err); }
});

notificationRulesRouter.put("/:id", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    const input = ruleInputSchema.parse(req.body);
    const rule = await updateRule(req.params.id as string, input, req.session?.username);
    res.json({ rule: maskActionHeaders(rule) });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2025") return next(new AppError(404, "Notification rule not found"));
    next(err);
  }
});

notificationRulesRouter.delete("/:id", requirePermission("automationManagement", "write"), async (req, res, next) => {
  try {
    await deleteRule(req.params.id as string, req.session?.username);
    res.status(204).end();
  } catch (err) {
    if ((err as { code?: string })?.code === "P2025") return next(new AppError(404, "Notification rule not found"));
    next(err);
  }
});

export default notificationRulesRouter;
