/**
 * src/api/routes/contacts.ts — address-book CRUD + unified recipient search
 * (ported from polaris; Charon rule 22(l)).
 *
 * Mounted at /api/v1/contacts.
 *   GET    /                  contacts:read    (list, paginated + server-side search)
 *   GET    /search            contacts:read    (users ∪ contacts, typeahead-ranked)
 *   POST   /preview           contacts:read    (dry-run a contact's endpoint filter)
 *   GET    /filter-schema     contacts:read    (endpoint-filter builder vocabulary)
 *   GET    /endpoint-search   contacts:read + endpoints:read (the editor's "pin a device" lookup)
 *   GET    /:id               contacts:read    (one row)
 *   POST   /                  contacts:write   (create — createdBy stamped to the caller)
 *   PUT    /:id               contacts:write   (edit own; fullwrite edits anyone's)
 *   DELETE /:id               contacts:write   (delete own; fullwrite deletes anyone's)
 *
 * OWNERSHIP (polaris rule 43(c)). The write verbs use the ownership dimension
 * of the `contacts` key, the same one Credentials uses: fullwrite reaches any
 * row; write only rows whose createdBy is the caller; a row with no recorded
 * owner is fullwrite-only.
 *
 * VISIBILITY GATE (polaris rule 35). Directory-synced entries are narrowed by
 * `automationManagement:read`, NOT by the `contacts` key every built-in role
 * holds. Charon ports no directory sync (contactService header), so today no
 * such row exists; the gate is kept so one can slot in without widening access.
 * It FILTERS rather than 403s. Polaris's POST /:id/adopt and its live directory
 * search (`directory=1`) are not carried.
 *
 * Literal paths are declared BEFORE "/:id" so they aren't captured as ids.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { hasPermission, requirePermission } from "../middleware/permissions.js";
import { AppError } from "../../utils/errors.js";
import { makeRateLimiter } from "../middleware/rateLimits.js";
import { SCOPE_FIELD_OPS, scopeConditionMeta } from "../../services/notificationTypes.js";
import { listScopeOptions } from "../../services/notificationRuleService.js";
import {
  CONTACT_PAGE_DEFAULT,
  CONTACT_PAGE_MAX,
  createContact,
  deleteContact,
  getContact,
  listContacts,
  previewContactAssets,
  searchAddressBook,
  searchEndpointsForPin,
  updateContact,
} from "../../services/contactService.js";

// The endpoint-ownership half, shared by the write verbs and the preview
// dry-run. `assetCondition` stays `unknown` here and is validated in
// contactService against the automations scope-condition schema.
const filterInputFields = {
  assetCondition: z.unknown().optional(),
  assetAllDevices: z.boolean().optional(),
  assetIds: z.array(z.string()).max(500).optional(),
};

const contactInputSchema = z.object({
  email: z.string().min(1).max(320),
  name: z.string().max(200).nullish(),
  description: z.string().max(1000).nullish(),
  jobTitle: z.string().max(200).nullish(),
  department: z.string().max(200).nullish(),
  phone: z.string().max(64).nullish(),
  ...filterInputFields,
});

const previewInputSchema = z.object(filterInputFields);

// z.coerce because these arrive as query strings. The limit is capped here AND
// in the service: a route is not the only caller.
const listQuerySchema = z.object({
  q: z.string().max(200).optional(),
  origin: z.enum(["manual", "directory", "entra", "ad", "all"]).optional().default("all"),
  limit: z.coerce.number().int().min(1).max(CONTACT_PAGE_MAX).optional().default(CONTACT_PAGE_DEFAULT),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

// The typeahead fires per keystroke (debounced in the browser); polaris's
// contactSearchLimiter stand-in.
const contactSearchLimiter = makeRateLimiter({ windowMs: 60_000, max: 240, message: "Too many address-book searches — slow down." });

/** May this caller see directory-synced entries? A function of the ROLE only. */
function canSeeDirectory(req: Request): boolean {
  return hasPermission(req, "automationManagement", "read");
}

/** The audit actor: the session user, or the API token's name. */
function actorOf(req: Request): string | null {
  return req.session?.username ?? (req.apiToken ? `api:${req.apiToken.name}` : null);
}

/**
 * polaris assertOwnership for the `contacts` key: fullwrite reaches any row;
 * write only rows whose createdBy is the caller. A null owner is
 * fullwrite-only.
 */
function assertContactOwnership(req: Request, createdBy: string | null, verb: string): void {
  if (hasPermission(req, "contacts", "fullwrite")) return;
  const me = actorOf(req);
  if (me && createdBy && createdBy === me) return;
  throw new AppError(
    403,
    createdBy
      ? `Forbidden — only ${createdBy} or a role with Full Read-Write on Contacts can ${verb} this entry`
      : `Forbidden — this entry has no recorded owner; ${verb} needs Full Read-Write on Contacts`,
  );
}

const contactsRouter = Router();

contactsRouter.get("/", requirePermission("contacts", "read"), async (req, res, next) => {
  try {
    const query = listQuerySchema.parse(req.query);
    const directoryVisible = canSeeDirectory(req);
    const page = await listContacts({ ...query, includeDirectorySynced: directoryVisible });
    res.json({
      contacts: page.contacts,
      total: page.total,
      limit: query.limit,
      offset: query.offset,
      directoryVisible,
      // No directory feeds Charon's address book (see the file header); the
      // keys keep polaris's payload shape so the ported tab renders unchanged.
      directorySyncAvailable: false,
      directorySources: [],
    });
  } catch (err) { next(err); }
});

contactsRouter.get("/search", contactSearchLimiter, requirePermission("contacts", "read"), async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : "";
    const directoryVisible = canSeeDirectory(req);
    const entries = await searchAddressBook(q, {
      callerUsername: actorOf(req),
      includeDirectorySynced: directoryVisible,
    });
    res.json({ entries, directoryAvailable: false, directoryVisible });
  } catch (err) { next(err); }
});

contactsRouter.post("/preview", requirePermission("contacts", "read"), async (req, res, next) => {
  try {
    const input = previewInputSchema.parse(req.body);
    res.json(await previewContactAssets(input));
  } catch (err) { next(err); }
});

/**
 * The endpoint-filter builder's vocabulary + value suggestions, so the address
 * book renders the SAME nested condition tree the automation wizard does. Its
 * own route rather than /automations/schema + /scope-options: those are gated
 * `automationManagement:read`, and browsing the address book must not require
 * permission to edit automations. Built from the one shared source
 * (scopeConditionMeta over SCOPE_FIELD_OPS), so the two can't drift.
 */
contactsRouter.get("/filter-schema", requirePermission("contacts", "read"), async (_req, res, next) => {
  try {
    const options = await listScopeOptions();
    res.json({
      scopeCondition: scopeConditionMeta(SCOPE_FIELD_OPS),
      options: {
        ...options,
        assetTypes: options.assetTypes.map((t) => ({ name: t, label: t.charAt(0).toUpperCase() + t.slice(1) })),
      },
    });
  } catch (err) { next(err); }
});

contactsRouter.get(
  "/endpoint-search",
  requirePermission("contacts", "read"),
  requirePermission("endpoints", "read"),
  async (req, res, next) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : "";
      res.json({ endpoints: await searchEndpointsForPin(q) });
    } catch (err) { next(err); }
  },
);

contactsRouter.get("/:id", requirePermission("contacts", "read"), async (req, res, next) => {
  try {
    const contact = await getContact(String(req.params.id));
    if (!contact) throw new AppError(404, "Contact not found");
    res.json({ contact });
  } catch (err) { next(err); }
});

contactsRouter.post("/", requirePermission("contacts", "write"), async (req, res, next) => {
  try {
    const input = contactInputSchema.parse(req.body);
    const contact = await createContact(input, actorOf(req));
    res.status(201).json({ contact });
  } catch (err) { next(err); }
});

contactsRouter.put("/:id", requirePermission("contacts", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const existing = await getContact(id);
    if (!existing) throw new AppError(404, "Contact not found");
    assertContactOwnership(req, existing.createdBy, "edit");
    const input = contactInputSchema.parse(req.body);
    const contact = await updateContact(id, input, actorOf(req) ?? undefined);
    res.json({ contact });
  } catch (err) { next(err); }
});

contactsRouter.delete("/:id", requirePermission("contacts", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const existing = await getContact(id);
    if (!existing) throw new AppError(404, "Contact not found");
    assertContactOwnership(req, existing.createdBy, "delete");
    await deleteContact(id, actorOf(req) ?? undefined);
    res.status(204).end();
  } catch (err) { next(err); }
});

export default contactsRouter;
