/**
 * src/services/agentHeartbeatService.ts — One agent heartbeat.
 *
 * Marks the endpoint online, records where it is on the network, which agent
 * build it runs and what the device says it is (hostname, OS, device facts),
 * and hands the OS-session report to the os-user binding (a no-op unless the
 * operator opted in).
 *
 * The device's identity feeds the device_* tag sources, so a change to the
 * hostname, the OS or the facts must reconcile the endpoint's tags — and a
 * hostname change is audited, because renaming a host is how a device would
 * claim another host's tags (business rule 16).
 *
 * Runs once a minute for every endpoint: one read and one write by primary
 * key, plus the binding service's read. Nothing here scans.
 */

import { prisma } from "../db.js";
import { applyOsUsers, type OsUser } from "./osUserBindingService.js";
import { parseDeviceFacts, type DeviceFacts } from "./tagService.js";
import { logEvent } from "./eventService.js";
import { followAssetRename } from "./alertRenameService.js";

export interface HeartbeatInput {
  ip?: string;
  mac?: string;
  hostname?: string;
  osVersion?: string;
  agentVersion?: string;
  /** Absent from an agent that predates the report — then the binding is left alone. */
  osUsers?: OsUser[];
  /** Absent from an agent that predates the report — then the stored facts are left alone. */
  facts?: DeviceFacts;
}

export interface HeartbeatResult {
  ok: true;
  /** True when the user binding changed and the endpoint's tags must be reconciled. */
  bindingChanged: boolean;
  /** True when the hostname, OS or device facts changed (device_* tag sources). */
  factsChanged: boolean;
  /** True when the endpoint's address changed — it sits in other hosts' peer sets. */
  ipChanged: boolean;
}

/**
 * @param sourceIp the address the request arrived from — the fallback when the
 *                 agent did not report one, and always the "last seen" address.
 */
export async function recordHeartbeat(endpointId: string, input: HeartbeatInput, sourceIp: string | null): Promise<HeartbeatResult> {
  const before = await prisma.endpoint.findUnique({
    where: { id: endpointId },
    select: { hostname: true, osVersion: true, deviceFacts: true, currentIp: true },
  });
  const facts = input.facts === undefined ? undefined : parseDeviceFacts(input.facts);
  const hostnameChanged = input.hostname !== undefined && input.hostname !== (before?.hostname ?? undefined);
  const osChanged = input.osVersion !== undefined && input.osVersion !== (before?.osVersion ?? undefined);
  const deviceFactsChanged = facts !== undefined && JSON.stringify(facts) !== JSON.stringify(parseDeviceFacts(before?.deviceFacts));

  const ip = input.ip ?? sourceIp ?? undefined;
  const ipChanged = ip !== undefined && ip !== (before?.currentIp ?? undefined);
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
      ...(deviceFactsChanged ? { deviceFacts: facts as object } : {}),
    },
  });

  // A rename after enrollment can move the endpoint into (or out of) a
  // hostname-sourced tag. Legitimate renames happen; silent ones must not.
  if (hostnameChanged && before?.hostname) {
    await logEvent({
      action: "endpoint.hostname_changed",
      level: "warning",
      resourceType: "endpoint",
      resourceId: endpointId,
      resourceName: input.hostname,
      message: `Endpoint "${before.hostname}" now reports its hostname as "${input.hostname}" — hostname-based tags follow the new name`,
      details: { from: before.hostname, to: input.hostname, ip: sourceIp },
    });
    // Open alerts about this endpoint follow the rename (business rule 22,
    // polaris rule 134). Best-effort: an alert rename must never fail a heartbeat.
    if (input.hostname) {
      await followAssetRename(endpointId, before.hostname, input.hostname).catch(() => 0);
    }
  }

  const bindingChanged = input.osUsers ? await applyOsUsers(endpointId, input.osUsers) : false;
  return { ok: true, bindingChanged, factsChanged: hostnameChanged || osChanged || deviceFactsChanged, ipChanged };
}
