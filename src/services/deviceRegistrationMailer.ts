/**
 * src/services/deviceRegistrationMailer.ts — where browser registration
 * emails (business rule 20(c) / 20(d)) are delivered.
 *
 * Everything ABOVE this seam is ported whole from polaris: who is told
 * (deviceRegistrationNotifyService — the approver list, the person, the
 * waiting / approved / rejected / replaced / settings-changed triggers) and
 * what they are told (utils/deviceRegistrationEmail.ts — subject, text, html
 * per reader time zone). Delivery is polaris's:
 * operationNotifyService.deliverOperationEmail — one message per address,
 * rendered in that reader's time zone, through the install's oldest enabled
 * email channel (SMTP / Microsoft 365, the Automations → Delivery channels),
 * with the `{brand.header}` placeholder filled by the brand letterhead.
 *
 * CHARON: `deviceEmailDeliveryAvailable` answers whether such a channel is
 * enabled. Polaris has no such check (a send with no channel fails and is
 * logged); Charon keeps it because no integration is guaranteed — an install
 * with no email channel is a supported shape, not a failure: the notify
 * service then skips its emails quietly (no `user.device.email_failed` Event
 * per request), the registration screen does not offer "Email me a code",
 * and POST /auth/device/email-code answers 503.
 */

import type { RenderedEmail } from "../utils/deviceRegistrationEmail.js";
import { deliverOperationEmail, emailDeliveryAvailable } from "./operationNotifyService.js";

/** Who one message goes to. */
export interface DeviceEmailTarget {
  to: string[];
}

/** Renders the message for one reader's IANA time zone. */
export type DeviceEmailRender = (zone: string) => RenderedEmail;

/** Is there a way to send email at all — an enabled SMTP or Microsoft 365 channel? */
export async function deviceEmailDeliveryAvailable(): Promise<boolean> {
  return emailDeliveryAvailable();
}

/**
 * Deliver one email to each address in `target.to` (polaris
 * deliverOperationEmail with no Cc / Bcc and the default channel). Returns
 * null when sent, otherwise why not. Never throws.
 */
export async function deliverDeviceRegistrationEmail(target: DeviceEmailTarget, render: DeviceEmailRender): Promise<string | null> {
  return deliverOperationEmail({ to: target.to, cc: [], bcc: [], channelIds: [] }, render);
}
