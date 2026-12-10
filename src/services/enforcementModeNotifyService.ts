/**
 * src/services/enforcementModeNotifyService.ts — an enforcement-mode change
 * with its email notification (business rule 23).
 *
 * The two mode switches — an integration's `EnforcementMode` (dry_run ⇄
 * enforce; rules 1, 2; fortinetEnforcementService.setEnforcementMode) and an
 * endpoint's `hostEnforcementMode` (monitor ⇄ enforce; rule 17;
 * hostEnforcementService.setHostEnforcementMode) — are Charon's "operations
 * started now" in polaris rule 217's sense. Each change here runs in this
 * order, and only this order:
 *
 *   1. No change (already in that mode): nothing is written, nobody is
 *      emailed, and the policy is not consulted.
 *   2. The notification is validated and the install's policy applied
 *      (operationNotifyService.prepareModeChangeNotify) BEFORE anything is
 *      written: with the policy on and no recipients the change takes the
 *      policy's To, or is refused 400 when the policy names nobody. A refusal
 *      writes nothing.
 *   3. The mode is written by the existing setter, unchanged — same write,
 *      same Event, same agent refresh as without a notification.
 *   4. The email goes out afterwards, fire-and-forget: a failed send is a
 *      warning Event (`enforcement.mode.email_failed` /
 *      `host_enforcement.mode.email_failed`) and never rolls the change back.
 */

import { prisma } from "../db.js";
import { AppError } from "../utils/errors.js";
import { logEvent } from "./eventService.js";
import { setEnforcementMode } from "./fortinetEnforcementService.js";
import { setHostEnforcementMode, type HostEnforcementMode } from "./hostEnforcementService.js";
import { deliverOperationEmail, prepareModeChangeNotify, targetFor, type NotifySpec, type PreparedNotify } from "./operationNotifyService.js";
import { renderEnforcementModeEmail, type EnforcementModeEmailInput } from "../utils/enforcementModeEmail.js";

const TYPE_LABELS: Record<string, string> = { fortigate: "FortiGate", fortimanager: "FortiManager" };
const OS_LABELS: Record<string, string> = { windows: "Windows", linux: "Linux", macos: "macOS", darwin: "macOS" };

/** CHARON_PUBLIC_URL's origin, or null (mail needs an absolute link). */
function publicOrigin(): string | null {
  const raw = process.env.CHARON_PUBLIC_URL?.trim();
  if (!raw) return null;
  try { return new URL(raw).origin; } catch { return null; }
}

function hostLabel(): string | null {
  const o = publicOrigin();
  if (!o) return null;
  try { return new URL(o).host; } catch { return null; }
}

/** The prepared notification as the Event records it: who, never a secret. */
function notifyDetails(p: PreparedNotify): Record<string, unknown> {
  return { notifyEmails: p.notifyEmails, notifyChannelIds: p.notifyChannelIds };
}

/**
 * Send the change's email to the prepared recipients, with the policy's
 * merged in. Never throws; a failure is a warning Event. Exported for tests.
 */
export async function sendModeChangeEmail(
  prepared: PreparedNotify,
  facts: Omit<EnforcementModeEmailInput, "url" | "hostLabel"> & { resourceId: string; path: string },
): Promise<string | null> {
  if (prepared.notifyEmails.length === 0) return null;
  const { resourceId, path, ...rest } = facts;
  const origin = publicOrigin();
  const input: EnforcementModeEmailInput = { ...rest, url: origin ? origin + path : null, hostLabel: hostLabel() };
  let err: string | null;
  try {
    const target = await targetFor(prepared);
    err = await deliverOperationEmail(target, (zone) => renderEnforcementModeEmail(input, zone));
  } catch (e) {
    err = e instanceof Error ? e.message : String(e);
  }
  if (err) {
    const integration = facts.surface === "integration";
    await logEvent({
      action: integration ? "enforcement.mode.email_failed" : "host_enforcement.mode.email_failed",
      level: "warning",
      resourceType: integration ? "integration" : "endpoint",
      resourceId,
      resourceName: facts.subjectName,
      actor: "system",
      message: `The email about the enforcement-mode change on "${facts.subjectName}" was not sent: ${err}`,
      details: { ...notifyDetails(prepared), error: err } as never,
    });
  }
  return err;
}

/**
 * An integration's Fortinet enforcement mode, with its notification. 404 for
 * an unknown integration; 400 from the policy before any write.
 */
export async function changeIntegrationEnforcementMode(
  integrationId: string,
  mode: "dry_run" | "enforce",
  notify: NotifySpec | null | undefined,
  actor: string | undefined,
): Promise<{ mode: "dry_run" | "enforce"; changed: boolean; notified: string[]; email: Promise<string | null> | null }> {
  const integ = await prisma.integration.findUnique({ where: { id: integrationId }, select: { id: true, name: true, type: true, enforcementMode: true } });
  if (!integ) throw new AppError(404, "Integration not found");
  if (integ.enforcementMode === mode) return { mode, changed: false, notified: [], email: null };
  const prepared = await prepareModeChangeNotify(notify);
  await setEnforcementMode(integrationId, mode, actor);
  const email = prepared.notifyEmails.length === 0 ? null : sendModeChangeEmail(prepared, {
    surface: "integration",
    subjectName: integ.name,
    detail: TYPE_LABELS[integ.type] ?? integ.type,
    from: integ.enforcementMode,
    to: mode,
    enabling: mode === "enforce",
    actor: actor ?? "unknown",
    at: new Date(),
    resourceId: integ.id,
    path: "/integrations.html",
  });
  return { mode, changed: true, notified: prepared.notifyEmails, email };
}

/**
 * An endpoint's host firewall enforcement mode, with its notification. The
 * setter's own 404 / 409 (revoked) stand; 400 from the policy before any write.
 */
export async function changeHostEnforcementMode(
  endpointId: string,
  mode: HostEnforcementMode,
  notify: NotifySpec | null | undefined,
  actor: string | undefined,
): Promise<{ id: string; hostEnforcementMode: HostEnforcementMode; changed: boolean; notified: string[]; email: Promise<string | null> | null }> {
  const ep = await prisma.endpoint.findUnique({ where: { id: endpointId }, select: { id: true, hostname: true, osPlatform: true, status: true, hostEnforcementMode: true } });
  if (!ep) throw new AppError(404, "Endpoint not found");
  if (ep.status === "revoked") throw new AppError(409, "This endpoint is revoked");
  if (ep.hostEnforcementMode === mode) return { id: ep.id, hostEnforcementMode: mode, changed: false, notified: [], email: null };
  const prepared = await prepareModeChangeNotify(notify);
  const result = await setHostEnforcementMode(endpointId, mode, actor);
  const name = ep.hostname ?? endpointId;
  const email = !result.changed || prepared.notifyEmails.length === 0 ? null : sendModeChangeEmail(prepared, {
    surface: "host",
    subjectName: name,
    detail: ep.osPlatform ? OS_LABELS[ep.osPlatform] ?? ep.osPlatform : null,
    from: ep.hostEnforcementMode,
    to: mode,
    enabling: mode === "enforce",
    actor: actor ?? "unknown",
    at: new Date(),
    resourceId: ep.id,
    path: `/endpoints.html?id=${encodeURIComponent(ep.id)}`,
  });
  return { ...result, notified: result.changed ? prepared.notifyEmails : [], email };
}
