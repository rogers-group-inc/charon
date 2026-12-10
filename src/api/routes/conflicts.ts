/**
 * src/api/routes/conflicts.ts — the Events page Alerts panel's conflicts
 * (enforcement drift / errors, duplicate endpoints). Ported in shape from
 * polaris's conflicts route; the conflicts themselves are Charon's (see
 * conflictService).
 *
 * Mounted at /api/v1/conflicts behind events:read (router.ts). Per route:
 *   GET  /            list; ?mine=1 keeps the caller's own, ?kind= narrows
 *   GET  /count       badge count, in the account's stored scope; {count, scope}
 *   GET  /scope       the account's My / All choice
 *   PUT  /scope       store it (a view preference — needs a signed-in account)
 *   POST /:id/retry   enforcement:write — re-queue one drift/error row's delta
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { requirePermission } from "../middleware/permissions.js";
import { AppError } from "../../utils/errors.js";
import {
  listConflicts,
  countConflicts,
  getConflictScope,
  setConflictScope,
  normalizeConflictScope,
  retryEnforcementConflict,
  CONFLICT_SCOPES,
  type ConflictScope,
} from "../../services/conflictService.js";

const ListQuery = z.object({
  mine: z.enum(["0", "1", "true", "false"]).optional(),
  kind: z.enum(["enforcement_drift", "enforcement_error", "duplicate_endpoint"]).optional(),
});
const ConflictScopeSchema = z.object({ scope: z.enum(CONFLICT_SCOPES) });
const IdParam = z.object({ id: z.string().uuid() });

const router = Router();

/** The signed-in username, or null for an API bearer (which owns nothing). */
function callerUsername(req: Request): string | null {
  return req.session?.username ?? null;
}

/** The caller's stored scope; an API bearer always reads "all". */
async function callerConflictScope(req: Request): Promise<ConflictScope> {
  if (req.apiToken) return "all";
  const userId = req.session?.userId;
  return userId ? getConflictScope(userId) : normalizeConflictScope(undefined);
}

function actorOf(req: Request): string {
  if (req.session?.username) return req.session.username;
  if (req.apiToken?.name) return `api-token:${req.apiToken.name}`;
  return "unknown";
}

router.get("/", async (req, res, next) => {
  try {
    const q = ListQuery.parse(req.query);
    const wantMine = q.mine === "1" || q.mine === "true";
    const username = callerUsername(req);
    // "Mine" for a caller with no account (a bearer) is the empty set.
    if (wantMine && !username) {
      res.json({ conflicts: [], total: 0, mine: true });
      return;
    }
    const result = await listConflicts({ mine: wantMine ? username : null, kind: q.kind });
    res.json({ ...result, mine: wantMine });
  } catch (err) {
    next(err);
  }
});

router.get("/count", async (req, res, next) => {
  try {
    const scope = await callerConflictScope(req);
    const username = callerUsername(req);
    const count = await countConflicts(scope === "mine" && username ? username : null);
    res.json({ count, scope });
  } catch (err) {
    next(err);
  }
});

router.get("/scope", async (req, res, next) => {
  try {
    res.json({ scope: await callerConflictScope(req) });
  } catch (err) {
    next(err);
  }
});

router.put("/scope", async (req, res, next) => {
  try {
    const userId = req.session?.userId;
    if (!userId) throw new AppError(400, "A conflict view choice is kept per signed-in account");
    const { scope } = ConflictScopeSchema.parse(req.body);
    res.json({ scope: await setConflictScope(userId, scope) });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/retry", requirePermission("enforcement", "write"), async (req, res, next) => {
  try {
    const { id } = IdParam.parse(req.params);
    res.json(await retryEnforcementConflict(id, actorOf(req)));
  } catch (err) {
    next(err);
  }
});

export default router;
