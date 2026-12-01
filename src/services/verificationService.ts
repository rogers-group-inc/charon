/**
 * src/services/verificationService.ts — Bind {user ↔ device ↔ IP}.
 *
 * A binding ties a directory identity to an endpoint + its current IP. It is
 * what the tag reconciler reads (endpoint.boundUserKey) to resolve
 * user-derived tags. There are two ways one comes about, recorded in
 * Endpoint.boundVia:
 *
 *   login    the person authenticated — `charon-agent login` in a terminal
 *            (local credentials) or the browser confirmation flow (any mode).
 *            Opens a VerificationSession.
 *   os-user  the agent reported who is signed in to the operating system and
 *            the operator opted in to trusting that (osUserBindingService).
 *            A device assertion, not an authentication: no session is opened.
 *
 * A login binding always outranks an os-user one. Logout (or a change of the
 * reported OS user) clears a binding, which reconciles the endpoint back to
 * its unbound tag set.
 */

import { prisma } from "../db.js";
import { logEvent } from "./eventService.js";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8h, matches operator sessions

export type BindingSource = "login" | "os-user";

export async function bindVerification(
  endpointId: string,
  input: { userKey: string; userName?: string; ip: string | null; mode: "local" | "saml" | "oidc" },
): Promise<void> {
  const now = new Date();
  await prisma.$transaction([
    prisma.endpoint.update({
      where: { id: endpointId },
      data: { boundUserKey: input.userKey, boundUserName: input.userName ?? input.userKey, boundAt: now, boundVia: "login", currentIp: input.ip ?? undefined },
    }),
    // Revoke any prior active session for this endpoint, then open a new one.
    prisma.verificationSession.updateMany({ where: { endpointId, revokedAt: null }, data: { revokedAt: now } }),
    prisma.verificationSession.create({
      data: { endpointId, userKey: input.userKey, userName: input.userName ?? input.userKey, ip: input.ip, mode: input.mode, expiresAt: new Date(now.getTime() + SESSION_TTL_MS) },
    }),
  ]);
  await logEvent({ action: "agent.login", resourceType: "endpoint", resourceId: endpointId, actor: input.userKey, message: `${input.userKey} verified on endpoint ${endpointId} (${input.mode})` });
}

/**
 * Bind from the agent's OS-session report. Refuses to displace a login
 * binding: the update is conditional on the endpoint being unbound or already
 * os-user bound, so a login that lands between the caller's read and this
 * write wins. Returns whether the binding was written.
 */
export async function bindOsUser(endpointId: string, input: { userKey: string; userName?: string }): Promise<boolean> {
  const res = await prisma.endpoint.updateMany({
    where: { id: endpointId, OR: [{ boundVia: null }, { boundVia: "os-user" }] },
    data: { boundUserKey: input.userKey, boundUserName: input.userName ?? input.userKey, boundAt: new Date(), boundVia: "os-user" },
  });
  if (res.count !== 1) return false;
  await logEvent({
    action: "agent.os_user_bound",
    resourceType: "endpoint",
    resourceId: endpointId,
    actor: input.userKey,
    message: `${input.userKey} bound to endpoint ${endpointId} from the agent's OS-session report`,
  });
  return true;
}

/**
 * Clear the binding. With `only`, clear it only when it was made that way —
 * the os-user path passes "os-user" so a heartbeat can never log a person out.
 * Returns whether a binding was cleared.
 */
export async function clearBinding(endpointId: string, only?: BindingSource): Promise<boolean> {
  const ep = await prisma.endpoint.findUnique({ where: { id: endpointId }, select: { boundUserKey: true, boundVia: true } });
  if (!ep) return false;
  if (only && ep.boundVia !== only) return false;
  const now = new Date();
  const [cleared] = await prisma.$transaction([
    prisma.endpoint.updateMany({
      where: { id: endpointId, ...(only ? { boundVia: only } : {}) },
      data: { boundUserKey: null, boundUserName: null, boundAt: null, boundVia: null },
    }),
    prisma.verificationSession.updateMany({ where: { endpointId, revokedAt: null }, data: { revokedAt: now } }),
  ]);
  if (cleared.count !== 1) return false;
  if (ep.boundUserKey) {
    await logEvent({ action: "agent.logout", resourceType: "endpoint", resourceId: endpointId, actor: ep.boundUserKey, message: `Cleared user binding on endpoint ${endpointId}` });
  }
  return true;
}
