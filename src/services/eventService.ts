/**
 * src/services/eventService.ts — Append to the audit log.
 *
 * Every meaningful state change (enrollment, login, tag reconcile, enforcement
 * apply, integration edit) records an Event. Best-effort: a failed write never
 * breaks the underlying operation.
 */

import { prisma } from "../db.js";
import { logger } from "../utils/logger.js";

export type EventLevel = "info" | "warning" | "error";

const LEVEL_RANK: Record<EventLevel, number> = { info: 0, warning: 1, error: 2 };

export interface EventInput {
  level?: EventLevel;
  action: string;
  resourceType?: string;
  resourceId?: string;
  resourceName?: string;
  actor?: string;
  message: string;
  details?: unknown;
}

export async function logEvent(input: EventInput): Promise<void> {
  const level = input.level ?? "info";
  try {
    await prisma.event.create({
      data: {
        level,
        levelRank: LEVEL_RANK[level],
        action: input.action,
        resourceType: input.resourceType ?? null,
        resourceId: input.resourceId ?? null,
        resourceName: input.resourceName ?? null,
        actor: input.actor ?? null,
        message: input.message,
        details: (input.details ?? undefined) as any,
      },
    });
  } catch (err: any) {
    logger.warn({ err: err?.message, action: input.action }, "Failed to write audit Event");
  }
}

/** Polaris's name for the input shape (the ported notification code imports it). */
export type LogEventInput = EventInput;

/**
 * Batch variant of logEvent (ported from polaris eventLogService for the
 * notification delivery drain, business rule 22) — many audit rows in ONE
 * `createMany` instead of N awaited creates. Never throws; returns the number
 * of rows written.
 */
export async function logEventsBatch(inputs: EventInput[]): Promise<number> {
  if (inputs.length === 0) return 0;
  try {
    const rows = inputs.map((i) => {
      const level = i.level ?? "info";
      return {
        level,
        levelRank: LEVEL_RANK[level],
        action: i.action,
        resourceType: i.resourceType ?? null,
        resourceId: i.resourceId ?? null,
        resourceName: i.resourceName ?? null,
        actor: i.actor ?? null,
        message: i.message,
        details: (i.details ?? undefined) as any,
      };
    });
    await prisma.event.createMany({ data: rows });
    return rows.length;
  } catch (err: any) {
    logger.warn({ err: err?.message, count: inputs.length }, "Failed to write audit Event batch");
    return 0;
  }
}
