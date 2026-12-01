/**
 * src/services/agentLoginService.ts — Browser sign-in for `charon-agent login`.
 *
 * When the active auth mode is SAML or OIDC there is no password a terminal
 * could collect, so the agent borrows a browser — any browser, on any machine,
 * which is what makes it work on a headless server:
 *
 *   1. start    (agent, bearer)   mint a DEVICE code (the agent's secret, stored
 *                                 here only as SHA-384) and a short USER code.
 *   2. the person opens /agent-login.html, signs in to Charon the ordinary way
 *      (whatever mode is in force — this service adds no second login path),
 *      types the user code, is shown WHICH device asked, and confirms.
 *   3. confirm  (signed-in session) binds that user to the endpoint.
 *   4. poll     (agent, bearer)   reports pending → bound, or expired.
 *
 * Why it is shaped this way — the threat is device-code phishing: an attacker
 * starts a login on a device THEY control and gets a victim to complete it,
 * which would hand the attacker's device the victim's user tags.
 *   - The user code is TYPED, never carried in the link, so a link alone
 *     completes nothing.
 *   - Confirmation is a POST from an authenticated page (CSRF-protected like
 *     every other session write), so a signed-in operator cannot be made to
 *     confirm by visiting a URL.
 *   - The confirmation page shows the device's hostname, platform and the
 *     address the request came from, and the person must confirm that device.
 *   - Requests are single-use, live ten minutes, and the device code proves
 *     the polling agent is the one that started the request.
 * It remains a device flow: a person who is talked into typing a stranger's
 * code and confirming a stranger's device has been phished. The Event written
 * at confirmation records both addresses for exactly that investigation.
 *
 * Only a session may confirm — never an API token (a token is not a person).
 */

import { randomBytes, randomInt } from "node:crypto";
import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { sha384hex } from "../utils/crypto.js";
import { bindVerification } from "./verificationService.js";
import { logEvent } from "./eventService.js";

export const LOGIN_REQUEST_TTL_MS = 10 * 60 * 1000;
export const LOGIN_POLL_INTERVAL_SEC = 3;
/** Pending requests one endpoint may hold at once; a new start retires the rest. */
const USER_CODE_LEN = 8;
/** No 0/O, 1/I/L — the code is read off a terminal and typed by hand. */
const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export interface LoginStart {
  /** The agent's secret. Returned once; only its hash is stored. */
  code: string;
  /** Shown to the person, grouped XXXX-XXXX. */
  userCode: string;
  expiresInSec: number;
  pollIntervalSec: number;
}

export interface LoginRequestView {
  hostname: string | null;
  osPlatform: string | null;
  requestIp: string | null;
  expiresAt: Date;
}

export type LoginPoll = { status: "pending" } | { status: "expired" } | { status: "bound"; user: string };

function newUserCode(): string {
  let out = "";
  for (let i = 0; i < USER_CODE_LEN; i++) out += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return out;
}

/** "abcd efgh", "ABCD-EFGH" and "abcdefgh" are the same code. */
export function normalizeUserCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatUserCode(code: string): string {
  return code.length === USER_CODE_LEN ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** Begin a browser sign-in for an endpoint. Retires its earlier pending requests. */
export async function startLogin(endpointId: string, requestIp: string | null): Promise<LoginStart> {
  const now = new Date();
  // One live request per endpoint: a second `charon-agent login` supersedes
  // the first, and the table cannot grow from a looping client.
  await prisma.agentLoginRequest.deleteMany({ where: { OR: [{ endpointId, completedAt: null }, { expiresAt: { lt: now } }] } });

  const code = randomBytes(32).toString("base64url");
  // A user-code collision among live requests is ~1 in 10^12 per attempt; the
  // unique index turns one into a retry rather than a wrong binding.
  for (let attempt = 0; attempt < 5; attempt++) {
    const userCode = newUserCode();
    try {
      await prisma.agentLoginRequest.create({
        data: { endpointId, deviceCodeHash: sha384hex(code), userCode, requestIp, expiresAt: new Date(now.getTime() + LOGIN_REQUEST_TTL_MS) },
      });
      return { code, userCode: formatUserCode(userCode), expiresInSec: LOGIN_REQUEST_TTL_MS / 1000, pollIntervalSec: LOGIN_POLL_INTERVAL_SEC };
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err;
    }
  }
  throw new AppError(503, "Could not start a sign-in request — try again");
}

async function findPending(userCodeRaw: string) {
  const userCode = normalizeUserCode(userCodeRaw);
  // One message for "no such code", "expired" and "already used": the page
  // must not tell a guesser which codes exist.
  const notFound = new AppError(404, "That code is not valid or has expired. Run `charon-agent login` again for a new one.");
  if (userCode.length !== USER_CODE_LEN) throw notFound;
  const row = await prisma.agentLoginRequest.findUnique({
    where: { userCode },
    include: { endpoint: { select: { id: true, hostname: true, osPlatform: true, status: true } } },
  });
  if (!row || row.completedAt || row.expiresAt.getTime() <= Date.now() || row.endpoint.status === "revoked") throw notFound;
  return row;
}

/** What the confirmation page shows before the person commits. */
export async function describeLogin(userCode: string): Promise<LoginRequestView> {
  const row = await findPending(userCode);
  return { hostname: row.endpoint.hostname, osPlatform: row.endpoint.osPlatform, requestIp: row.requestIp, expiresAt: row.expiresAt };
}

/**
 * A signed-in person confirms the code: bind them to the endpoint. Returns
 * the endpoint id so the caller can reconcile its tags.
 */
export async function confirmLogin(
  userCode: string,
  user: { username: string; displayName?: string | null; authProvider?: string },
  browserIp: string | null,
): Promise<{ endpointId: string; hostname: string | null }> {
  const row = await findPending(userCode);
  // Claim the request first, atomically — two confirmations racing must not
  // both bind, and a request can never be completed twice.
  const claimed = await prisma.agentLoginRequest.updateMany({
    where: { id: row.id, completedAt: null, expiresAt: { gt: new Date() } },
    data: { completedAt: new Date(), userKey: user.username },
  });
  if (claimed.count !== 1) throw new AppError(404, "That code is not valid or has expired. Run `charon-agent login` again for a new one.");

  const mode = user.authProvider === "saml" || user.authProvider === "oidc" ? user.authProvider : "local";
  // The device's address is the one its agent reported from — not the browser's,
  // which may be a different machine entirely.
  await bindVerification(row.endpointId, { userKey: user.username, userName: user.displayName ?? user.username, ip: row.requestIp, mode });
  await logEvent({
    action: "agent.login.browser_confirmed",
    resourceType: "endpoint",
    resourceId: row.endpointId,
    resourceName: row.endpoint.hostname ?? row.endpointId,
    actor: user.username,
    message: `${user.username} confirmed a browser sign-in for endpoint "${row.endpoint.hostname ?? row.endpointId}"`,
    details: { agentIp: row.requestIp, browserIp, sameAddress: Boolean(row.requestIp) && row.requestIp === browserIp, authProvider: user.authProvider ?? null },
  });
  return { endpointId: row.endpointId, hostname: row.endpoint.hostname };
}

/** The agent asks whether its request has been confirmed. */
export async function pollLogin(endpointId: string, code: string): Promise<LoginPoll> {
  if (!code) return { status: "expired" };
  const row = await prisma.agentLoginRequest.findUnique({ where: { deviceCodeHash: sha384hex(code) } });
  // A code that belongs to another endpoint is treated exactly like no code.
  if (!row || row.endpointId !== endpointId) return { status: "expired" };
  if (row.completedAt && row.userKey) return { status: "bound", user: row.userKey };
  if (row.expiresAt.getTime() <= Date.now()) return { status: "expired" };
  return { status: "pending" };
}
