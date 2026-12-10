/**
 * src/utils/alertSubject.ts — what an alert is ABOUT, as a label (ported from
 * polaris).
 *
 * Most alerts are about an endpoint and the subject is its hostname. Event-
 * triggered alerts are the exception: an event automation fires on whatever
 * the audit Event happened to (an integration, a user, a backup), and some
 * fire on `resourceType: "system"` — Charon itself. Those Events carry NO
 * resourceName (there is nothing to name; it's this install), so the subject
 * would come out empty and the email would lead with a blank line and nothing
 * saying the alert was about the Charon server rather than an endpoint.
 *
 * Naming it here rather than at the one call site keeps the label identical
 * across the fields that have to agree — the template context's {asset}, the
 * Notification.assetHostname the in-app list renders, and the event-path
 * cooldown key, which dedupes on assetId-or-hostname and would stop matching
 * across ticks if the stored row and the in-batch key disagreed.
 */

/**
 * The Charon install itself, as an alert subject. "server", so a standalone
 * subject line in an inbox cannot be read as an endpoint named Charon.
 */
export const CHARON_SELF_LABEL = "Charon server";

/** Audit resourceTypes that mean "Charon itself", not a thing Charon tracks. */
const SELF_RESOURCE_TYPES = new Set(["system"]);

/**
 * The subject label for an event-triggered alert: the resource's own name when
 * the Event named one, the Charon-self label for a system-scoped Event, and ""
 * otherwise — an unnamed resource of a known type has nothing honest to say, so
 * the header line and facts row prune away rather than inventing a subject.
 */
export function eventSubjectLabel(
  resourceType: string | null | undefined,
  resourceName: string | null | undefined,
): string {
  const name = resourceName?.trim();
  if (name) return name;
  return SELF_RESOURCE_TYPES.has((resourceType ?? "").trim()) ? CHARON_SELF_LABEL : "";
}
