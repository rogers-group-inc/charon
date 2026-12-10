/**
 * src/api/routes/notifications.ts — triggered automation alerts (ported from
 * polaris, business rule 22).
 *
 * Mounted at /api/v1/alerts. Gates (polaris's keys):
 *   GET  /            alerts:read       (list; filters severity / acknowledged / assetId / search)
 *   GET  /counts      alerts:read       (live counts for the Events Alerts badge + sidebar dot)
 *   POST /acknowledge alerts:write      (and, per rule 22(m) / polaris rule 141(e), at
 *                     Read-Write only an alert whose endpoint — the lead, or any
 *                     grouped member — the caller enrolled; an alert with no
 *                     endpoint is Full Read-Write; assertAlertsInScope checks every
 *                     id before any write)
 *   POST /clear       alertClear:write  (its own key, as in polaris) + the same scope
 *                     as acknowledge. GET / rows carry canAcknowledge / canClear.
 *   GET  /:id         alerts:read       (one alert, for the acknowledge page)
 *
 * Charon divergences: polaris narrows the READS to the caller's regions, and
 * widens the write scope by the caller's tags. Charon has no regions and no
 * operator tags, so an alerts:read caller reads every alert and the write scope
 * is the owner half alone (notificationService.alertScopeFlags).
 *
 * Rule CRUD lives in notificationRules.ts; business logic in notificationService.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { requirePermission, hasPermission } from "../middleware/permissions.js";
import { intQuery, boolQuery } from "../../utils/queryParams.js";
import {
  listNotifications,
  acknowledgeNotifications,
  clearNotifications,
  getNotificationForViewer,
  liveAlertCounts,
  alertScopeFlags,
  assertAlertsInScope,
  type AlertWriteCaller,
} from "../../services/notificationService.js";

const ListQuery = z.object({
  severity: z.string().max(200).optional(),
  acknowledged: z.enum(["true", "false"]).optional(),
  assetId: z.string().max(100).optional(),
  search: z.string().max(200).optional(),
  includeCleared: z.string().max(5).optional(),
  sortBy: z.string().max(40).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
  limit: z.string().max(6).optional(),
  offset: z.string().max(9).optional(),
});

const AckSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(2000),
  note: z.string().max(2000).optional(),
  // Provenance for the audit Event only — never a gate, and deliberately a
  // closed set so a caller can't write arbitrary text into the log. Absent =
  // the in-app surfaces.
  source: z.enum(["ack_page", "web_push_action"]).optional(),
});

const ClearSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(2000),
});

const notificationsRouter = Router();

const csvList = (v: string | undefined): string[] | undefined => {
  if (typeof v !== "string" || v.trim() === "") return undefined;
  return v.split(",").map((s) => s.trim()).filter(Boolean);
};

/** Who an acknowledgement / clear is attributed to: the signed-in operator, or
 *  the API token acting through its role. */
function actorOf(req: { session?: { username?: string }; apiToken?: { name?: string } }): string {
  if (req.session?.username) return req.session.username;
  if (req.apiToken?.name) return `api-token:${req.apiToken.name}`;
  return "unknown";
}

/**
 * Rule 22(m): the caller as the acknowledge / clear scope judges it. Judged on
 * the `alerts` key for both verbs (clear additionally needs alertClear:write,
 * which has no fullwrite rung of its own). An API token owns nothing, so below
 * Full Read-Write it reaches no alert (the rule 22(h) convention).
 */
function alertWriteCaller(req: Request): AlertWriteCaller {
  return {
    username: req.apiToken ? null : (req.session?.username ?? null),
    fullwrite: hasPermission(req, "alerts", "fullwrite"),
  };
}

notificationsRouter.get("/", requirePermission("alerts", "read"), async (req, res, next) => {
  try {
    const q = ListQuery.parse(req.query);
    const result = await listNotifications({
      filters: {
        severity: csvList(q.severity),
        acknowledged: q.acknowledged === "true" ? true : q.acknowledged === "false" ? false : undefined,
        assetId: q.assetId,
        search: q.search,
        includeCleared: boolQuery(q.includeCleared),
      },
      sortBy: q.sortBy,
      sortDir: q.sortDir === "asc" ? "asc" : "desc",
      limit: intQuery(q.limit),
      offset: intQuery(q.offset),
    });
    // Rule 22(m): per-row verbs for THIS caller (clear also needs its key).
    const mayAck = hasPermission(req, "alerts", "write");
    const mayClear = hasPermission(req, "alertClear", "write");
    const flags = mayAck || mayClear
      ? await alertScopeFlags(alertWriteCaller(req), result.notifications.map((n) => n.id))
      : { all: false, inScope: new Map<string, boolean>() };
    const reach = (id: string) => flags.all || flags.inScope.get(id) === true;
    res.json({ ...result, notifications: result.notifications.map((n) => ({ ...n, canAcknowledge: mayAck && reach(n.id), canClear: mayClear && reach(n.id) })) });
  } catch (err) { next(err); }
});

notificationsRouter.get("/counts", requirePermission("alerts", "read"), async (_req, res, next) => {
  try {
    res.json(await liveAlertCounts());
  } catch (err) { next(err); }
});

notificationsRouter.post("/acknowledge", requirePermission("alerts", "write"), async (req, res, next) => {
  try {
    const { ids, note, source } = AckSchema.parse(req.body);
    await assertAlertsInScope(alertWriteCaller(req), ids, "acknowledge");
    const count = await acknowledgeNotifications(ids, actorOf(req), note, { source: source ?? "ui" });
    res.json({ acknowledged: count });
  } catch (err) { next(err); }
});

notificationsRouter.post("/clear", requirePermission("alertClear", "write"), async (req, res, next) => {
  try {
    const { ids } = ClearSchema.parse(req.body);
    await assertAlertsInScope(alertWriteCaller(req), ids, "clear");
    const count = await clearNotifications(ids, actorOf(req));
    res.json({ cleared: count });
  } catch (err) { next(err); }
});

/**
 * One alert. Backs public/alert-ack.html, the page an emailed Acknowledge
 * button lands on — declared LAST so it can never capture a literal sibling.
 */
notificationsRouter.get("/:id", requirePermission("alerts", "read"), async (req, res, next) => {
  try {
    const alert = await getNotificationForViewer(String(req.params.id));
    if (!alert) {
      res.status(404).json({ error: "Alert not found" });
      return;
    }
    res.json(alert);
  } catch (err) { next(err); }
});

export default notificationsRouter;
