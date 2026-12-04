/**
 * src/api/routes/agents.ts — Endpoint-agent protocol surface.
 *
 * Two routers (mounted in router.ts BEFORE the session/requireAuth gate):
 *   agentsEnrollRouter  — POST /enroll: public, authenticated by the one-time
 *                         invitation code in the body. Swaps it for a bearer.
 *   agentsRouter        — everything else, guarded by requireAgentBearer:
 *       POST /heartbeat    — liveness + current IP/MAC/OS users; marks the endpoint online
 *       POST /posture      — posture blob → PostureState; reconcile on change
 *       GET  /config       — cert pins + active auth mode (agent self-config)
 *       GET  /state        — this endpoint's tags + policies + mode + peer sets (ETag / 304)
 *       POST /enforcement  — what the agent did with its policies (host firewall)
 *       POST /login        — bind {user ↔ device ↔ IP} with local credentials (+ TOTP)
 *       POST /login/start  — begin the browser sign-in (any auth mode)
 *       POST /login/poll   — has the browser sign-in been confirmed
 *       POST /logout       — clear the binding; reconcile
 *
 * Agents are programmatic clients with NO browser session — CSRF-exempt; the
 * bearer (or, for /enroll, the invitation code) is the auth. Every handler
 * acts on req.agent.endpointId — the endpoint the bearer belongs to — and
 * never on an id from the request.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { enroll } from "../../services/agentEnrollmentService.js";
import { ingestPosture } from "../../services/postureService.js";
import { getAgentCertPins, recordDeliveredPins } from "../../services/certPinService.js";
import { getActiveAuthMode, localLogin, totpLoginStep } from "../../services/authService.js";
import { bindVerification, clearBinding } from "../../services/verificationService.js";
import { recordHeartbeat } from "../../services/agentHeartbeatService.js";
import { getEndpointState, revisionMatches } from "../../services/agentStateService.js";
import { startLogin, pollLogin } from "../../services/agentLoginService.js";
import { publishStateRefresh } from "../../services/agentChannelService.js";
import { MAX_OS_USERS } from "../../services/osUserBindingService.js";
import { MANAGED_BY_VALUES } from "../../services/tagService.js";
import { ENFORCEMENT_STATUSES, recordEnforcementReport, schedulePeerRefreshForEndpoint } from "../../services/hostEnforcementService.js";
import { requireAgentBearer } from "../middleware/auth.js";
import { agentLoginLimiter } from "../middleware/rateLimits.js";
import { enqueueReconcile } from "../../jobs/tagReconcileJob.js";
import { AGENT_HEARTBEAT_INTERVAL_SEC } from "../../jobs/endpointSilenceJob.js";
import { AppError } from "../../utils/errors.js";
import { trimTrailing } from "../../utils/trimTrailing.js";

// ─── Schemas ─────────────────────────────────────────────────────────────────

const enrollSchema = z.object({
  code: z.string().min(1),
  hostname: z.string().optional(),
  osPlatform: z.string().optional(),
  osVersion: z.string().optional(),
  arch: z.string().optional(),
  agentVersion: z.string().optional(),
  // SHA-256 (hex) of the leaf certificate the agent is pinned to. A pinned
  // agent (every push-deployed one) sends it; when present it must be one of
  // the agent pins, or the enrollment is refused and the code burned.
  observedFingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
});

const heartbeatSchema = z.object({
  ip: z.string().max(64).optional(),
  mac: z.string().max(64).optional(),
  hostname: z.string().max(255).optional(),
  osVersion: z.string().max(255).optional(),
  agentVersion: z.string().max(64).optional(),
  // Interactive OS sessions. Optional so an agent that predates the report
  // leaves the binding alone; [] means "nobody is signed in".
  osUsers: z.array(z.object({ name: z.string().min(1).max(256), domain: z.string().max(256).optional() })).max(MAX_OS_USERS).optional(),
  // What the device says it is (business rule 16). Optional; an agent that
  // predates the report leaves the stored facts alone.
  facts: z.object({
    kind: z.enum(["server", "workstation"]).optional(),
    domain: z.string().max(255).optional(),
    managedBy: z.array(z.enum(MANAGED_BY_VALUES)).max(8).optional(),
  }).optional(),
});

const postureSchema = z.object({ posture: z.record(z.string(), z.unknown()) });

// What the agent did with its segmentation policies (business rule 17). The
// detail is the agent's own text: capped here, stored, never interpreted.
const enforcementSchema = z.object({
  revision: z.string().min(1).max(64),
  mode: z.enum(["monitor", "enforce"]),
  status: z.enum(ENFORCEMENT_STATUSES),
  backend: z.string().max(32).optional(),
  rules: z.number().int().min(0).max(1_000_000).optional(),
  sets: z.number().int().min(0).max(1_000_000).optional(),
  elements: z.number().int().min(0).max(100_000_000).optional(),
  detail: z.string().max(500).optional(),
});

const loginSchema = z.object({
  username: z.string().min(1).max(256),
  password: z.string().max(1024).optional(),
  // Sent on the second call, after the first answered { mfaRequired: true }.
  totp: z.string().max(64).optional(),
});

const loginPollSchema = z.object({ code: z.string().min(1).max(256) });

const sourceIp = (req: Request): string | null => (req.ip || req.socket.remoteAddress || null) ?? null;

/** Reconcile the endpoint's tags and tell its agent the bound user changed. */
async function bindingChanged(endpointId: string): Promise<void> {
  await enqueueReconcile(endpointId);
  await publishStateRefresh([endpointId]);
}

// ─── Public: enrollment ──────────────────────────────────────────────────────
export const agentsEnrollRouter = Router();

agentsEnrollRouter.post("/", async (req, res, next) => {
  try {
    const input = enrollSchema.parse(req.body);
    const result = await enroll(input, sourceIp(req));
    res.status(201).json(result);
  } catch (err) { next(err); }
});

// ─── Bearer-guarded: telemetry + control ─────────────────────────────────────
export const agentsRouter = Router();
agentsRouter.use(requireAgentBearer);

agentsRouter.post("/heartbeat", async (req, res, next) => {
  try {
    const body = heartbeatSchema.parse(req.body);
    const result = await recordHeartbeat(req.agent!.endpointId, body, sourceIp(req));
    // Either change moves the endpoint's tags: who is bound, or what the
    // device is (hostname, OS, facts — the device_* tag sources).
    if (result.bindingChanged || result.factsChanged) await bindingChanged(req.agent!.endpointId);
    // Its address is an element of other hosts' peer sets.
    if (result.ipChanged) await schedulePeerRefreshForEndpoint(req.agent!.endpointId);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

agentsRouter.post("/posture", async (req, res, next) => {
  try {
    const body = postureSchema.parse(req.body);
    const { state, changed } = await ingestPosture(req.agent!.endpointId, body.posture);
    if (changed) await enqueueReconcile(req.agent!.endpointId);
    res.json({ ok: true, postureState: state });
  } catch (err) { next(err); }
});

agentsRouter.get("/config", async (req, res, next) => {
  try {
    const [pins, mode] = await Promise.all([getAgentCertPins(), getActiveAuthMode()]);
    // Record the pin set this agent was handed — Server Settings → Web Server's
    // rotate dialog tallies uptake from it. Best-effort: never fail the config.
    await recordDeliveredPins(req.agent!.endpointId, pins).catch(() => undefined);
    res.json({ serverCertPins: pins, authMode: mode, heartbeatIntervalSec: AGENT_HEARTBEAT_INTERVAL_SEC });
  } catch (err) { next(err); }
});

agentsRouter.get("/state", async (req, res, next) => {
  try {
    const state = await getEndpointState(req.agent!.endpointId);
    // The state names how this host is segmented: it must never be stored by
    // anything between the agent and the server.
    res.set("Cache-Control", "no-store");
    res.set("ETag", `"${state.revision}"`);
    if (revisionMatches(req.get("if-none-match"), state.revision)) return res.status(304).end();
    res.json(state);
  } catch (err) { next(err); }
});

agentsRouter.post("/enforcement", async (req, res, next) => {
  try {
    await recordEnforcementReport(req.agent!.endpointId, enforcementSchema.parse(req.body));
    res.json({ ok: true });
  } catch (err) { next(err); }
});

agentsRouter.post("/login", agentLoginLimiter, async (req, res, next) => {
  try {
    const mode = await getActiveAuthMode();
    if (mode !== "local") {
      throw new AppError(400, `Active auth mode is "${mode}" — sign in through the browser (charon-agent login prints the link); this endpoint accepts local credentials only`);
    }
    const { username, password, totp } = loginSchema.parse(req.body);
    if (!password) throw new AppError(400, "Password required for local login");
    const ip = sourceIp(req);
    const ctx = { ip: ip ?? undefined, userAgent: req.get("user-agent") || undefined };
    const result = await localLogin(username, password, ctx);
    if (result.status === "mfa_required") {
      // The password alone is never enough for an account with TOTP: the
      // binding is only made once the code verifies. A wrong code throws 401
      // and counts against the account's lockout, as on the web login.
      if (!totp) return res.json({ mfaRequired: true });
      await totpLoginStep({ userId: result.user.id, username: result.user.username }, totp.trim(), false, ctx);
    }
    await bindVerification(req.agent!.endpointId, { userKey: username, userName: result.user.displayName ?? username, ip, mode });
    await bindingChanged(req.agent!.endpointId);
    res.json({ ok: true, user: username });
  } catch (err) { next(err); }
});

agentsRouter.post("/login/start", agentLoginLimiter, async (req, res, next) => {
  try {
    const started = await startLogin(req.agent!.endpointId, sourceIp(req));
    // CHARON_PUBLIC_URL when the operator set one; otherwise the origin the
    // agent itself reached us on (which a browser on the same network can
    // reach too). Never required: the page path is the same either way.
    // trimTrailing, not /\/+$/ (quadratic on a run of slashes — see
    // utils/trimTrailing.ts): the Host header is caller-supplied.
    const base = trimTrailing(process.env.CHARON_PUBLIC_URL || `${req.protocol}://${req.get("host") ?? ""}`, "/");
    res.json({ url: `${base}/agent-login.html`, ...started });
  } catch (err) { next(err); }
});

agentsRouter.post("/login/poll", async (req, res, next) => {
  try {
    const { code } = loginPollSchema.parse(req.body);
    res.json(await pollLogin(req.agent!.endpointId, code));
  } catch (err) { next(err); }
});

agentsRouter.post("/logout", async (req, res, next) => {
  try {
    await clearBinding(req.agent!.endpointId);
    await bindingChanged(req.agent!.endpointId);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

export default agentsRouter;
