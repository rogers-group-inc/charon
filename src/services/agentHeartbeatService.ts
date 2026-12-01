/**
 * src/services/agentHeartbeatService.ts — One agent heartbeat.
 *
 * Marks the endpoint online, records where it is on the network and which
 * agent build it runs, and hands the OS-session report to the os-user binding
 * (which is a no-op unless the operator opted in).
 *
 * Runs once a minute for every endpoint, so it stays at one write plus the
 * binding service's single read; nothing here scans.
 */

import { prisma } from "../db.js";
import { applyOsUsers, type OsUser } from "./osUserBindingService.js";

export interface HeartbeatInput {
  ip?: string;
  mac?: string;
  hostname?: string;
  osVersion?: string;
  agentVersion?: string;
  /** Absent from an agent that predates the report — then the binding is left alone. */
  osUsers?: OsUser[];
}

export interface HeartbeatResult {
  ok: true;
  /** True when the user binding changed and the endpoint's tags must be reconciled. */
  bindingChanged: boolean;
}

/**
 * @param sourceIp the address the request arrived from — the fallback when the
 *                 agent did not report one, and always the "last seen" address.
 */
export async function recordHeartbeat(endpointId: string, input: HeartbeatInput, sourceIp: string | null): Promise<HeartbeatResult> {
  const ip = input.ip ?? sourceIp ?? undefined;
  await prisma.endpoint.update({
    where: { id: endpointId },
    data: {
      status: "online",
      lastSeenAt: new Date(),
      lastSeenIp: sourceIp ?? ip ?? null,
      // `undefined` leaves a column as it is: a heartbeat that omits a field
      // must not blank what an earlier one reported.
      currentIp: ip,
      currentMac: input.mac ?? undefined,
      hostname: input.hostname ?? undefined,
      osVersion: input.osVersion ?? undefined,
      agentVersion: input.agentVersion ?? undefined,
    },
  });
  const bindingChanged = input.osUsers ? await applyOsUsers(endpointId, input.osUsers) : false;
  return { ok: true, bindingChanged };
}
