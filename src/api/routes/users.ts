/**
 * src/api/routes/users.ts — operator account management (the Users page).
 *
 * Mounted at /users behind requirePermission("users", "read"); every mutation
 * adds users:write. Thin: validate, run the escalation guards (they need the
 * caller's request), call userService, respond. All logic, Events and session
 * revocation live in services/userService.ts.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { requirePermission, assertNoPrivilegeEscalation, assertGrantWithinCaller, hasPermission } from "../middleware/permissions.js";
import { passwordInputSchema } from "../../utils/password.js";
import * as userService from "../../services/userService.js";
import { listUserDevices, removeDevice, renameDevice, signOutDevice, signOutOtherDevices } from "../../services/userDeviceService.js";
import { isDeviceApprover } from "../../services/deviceApproverService.js";
import { deviceGateConfig } from "../../services/deviceGateSettingsService.js";
import { AppError } from "../../utils/errors.js";

const CreateUserSchema = z.object({
  username: z.string().min(1).max(64),
  password: passwordInputSchema,
  roleId: z.string().uuid("roleId must be a UUID"),
});
const ResetPasswordSchema = z.object({ password: passwordInputSchema });
const UpdateRoleSchema = z.object({ roleId: z.string().uuid("roleId must be a UUID") });
const RenameDeviceSchema = z.object({ name: z.string().max(80).nullable() });

const router = Router();

function actorOf(req: Request): userService.Actor {
  return { userId: req.session?.userId, username: req.session?.username ?? req.apiToken?.name, sessionId: req.sessionID };
}

// Acting on an admin-equivalent account (reset, re-role, delete) is a way to
// BECOME it — refused unless the caller is admin-equivalent too.
async function assertMayActOn(req: Request, id: string): Promise<void> {
  const user = await userService.getUserForAction(id);
  assertNoPrivilegeEscalation(req, user.role.permissions, `the account "${user.username}"`);
}

router.get("/", async (req, res, next) => {
  try {
    // Rule 20(b): browsers waiting for approval, for the dot beside a username
    // — only to a browser approver (20(c)), and only while the gate is on.
    const showPending = (await deviceGateConfig()).enabled && (await isDeviceApprover(req.session?.userId));
    res.json(await userService.listUsers({ showPending }));
  } catch (err) { next(err); }
});

router.post("/", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const input = CreateUserSchema.parse(req.body);
    const role = await userService.getRoleForAssignment(input.roleId);
    assertGrantWithinCaller(req, role.permissions, `the role "${role.name}"`);
    res.status(201).json(await userService.createLocalUser(input, actorOf(req)));
  } catch (err) { next(err); }
});

router.put("/:id/password", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const { password } = ResetPasswordSchema.parse(req.body);
    await assertMayActOn(req, id);
    await userService.resetPassword(id, password, actorOf(req));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.put("/:id/role", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const { roleId } = UpdateRoleSchema.parse(req.body);
    const role = await userService.getRoleForAssignment(roleId);
    assertGrantWithinCaller(req, role.permissions, `the role "${role.name}"`);
    await assertMayActOn(req, id);
    res.json({ ok: true, user: await userService.changeRole(id, roleId, actorOf(req)) });
  } catch (err) { next(err); }
});

router.delete("/:id/role-review", requirePermission("users", "write"), async (req, res, next) => {
  try {
    await userService.dismissRoleReview(String(req.params.id), actorOf(req));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.delete("/:id/totp", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await assertMayActOn(req, id);
    await userService.resetTotp(id, actorOf(req));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.get("/:id/passkeys", async (req, res, next) => {
  try {
    res.json({ passkeys: await userService.listUserPasskeys(String(req.params.id)) });
  } catch (err) { next(err); }
});

router.delete("/:id/passkeys", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await assertMayActOn(req, id);
    res.json({ ok: true, removed: await userService.revokePasskeys(id, actorOf(req)) });
  } catch (err) { next(err); }
});

router.delete("/:id", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await assertMayActOn(req, id);
    await userService.deleteUser(id, actorOf(req));
    res.status(204).send();
  } catch (err) { next(err); }
});

// ─── Browsers (business rule 20) ─────────────────────────────────────────────
// The browsers an account has signed in from. Reading is users:read; every act
// on another account's browsers is users:write AND passes the escalation check
// (rule 10: ending an admin's sessions is not a lever a lesser role gets).
// Acting on your OWN account keeps the session you are using.

/** The browser the caller is on is signed out from the account menu, not here. */
function refuseOwnCurrentDevice(req: Request, targetUserId: string): void {
  if (req.session?.userId === targetUserId && req.session.deviceId === String(req.params.deviceId)) {
    throw new AppError(400, "This is the browser you are using. Sign out from the account menu instead.");
  }
}

function deviceActor(req: Request, targetUserId: string) {
  return {
    actor: req.session?.username ?? req.apiToken?.name,
    keepSid: req.session?.userId === targetUserId ? req.sessionID : undefined,
  };
}

// GET /api/v1/users/:id/devices — the Endpoint column rides on endpoints:read;
// `gate` tells the slide-over whether Approve / Reject / Issue code apply.
router.get("/:id/devices", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await userService.getUserForAction(id);
    const current = req.session?.userId === id ? req.session.deviceId : undefined;
    const endpoints = hasPermission(req, "endpoints", "read");
    res.json({ devices: await listUserDevices(id, current, { withEndpoints: endpoints }), endpoints, gate: (await deviceGateConfig()).enabled });
  } catch (err) { next(err); }
});

// POST /api/v1/users/:id/devices/sign-out-all — "Sign out everywhere".
router.post("/:id/devices/sign-out-all", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await assertMayActOn(req, id);
    res.json(await signOutOtherDevices(id, deviceActor(req, id)));
  } catch (err) { next(err); }
});

router.post("/:id/devices/:deviceId/sign-out", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await assertMayActOn(req, id);
    refuseOwnCurrentDevice(req, id);
    res.json(await signOutDevice(id, String(req.params.deviceId), deviceActor(req, id)));
  } catch (err) { next(err); }
});

// PATCH /api/v1/users/:id/devices/:deviceId { name } — rename (null clears).
router.patch("/:id/devices/:deviceId", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const { name } = RenameDeviceSchema.parse(req.body);
    await assertMayActOn(req, id);
    await renameDevice(id, String(req.params.deviceId), name, deviceActor(req, id));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// DELETE /api/v1/users/:id/devices/:deviceId — Remove: sign out AND forget.
router.delete("/:id/devices/:deviceId", requirePermission("users", "write"), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await assertMayActOn(req, id);
    refuseOwnCurrentDevice(req, id);
    res.json(await removeDevice(id, String(req.params.deviceId), deviceActor(req, id)));
  } catch (err) { next(err); }
});

export default router;
