/**
 * src/services/deviceRegistrationMailer.ts — THE hook point where browser
 * registration emails (business rule 20(c) / 20(d)) are delivered.
 *
 * Charon has no notification engine yet (a parallel port brings polaris's).
 * Everything ABOVE this seam is ported whole: who is told
 * (deviceRegistrationNotifyService — the approver list, the person, the
 * waiting / approved / rejected / replaced / settings-changed triggers) and
 * what they are told (utils/deviceRegistrationEmail.ts — subject, text, html
 * per reader time zone). This file is the one place a transport plugs in.
 *
 * WIRING THE ENGINE. Replace the body of `deliverDeviceRegistrationEmail` with
 * the engine's equivalent of polaris operationNotifyService
 * .deliverOperationEmail: one message per address, rendered in that reader's
 * time zone (`render(zone)`), through the first enabled email channel, with
 * the `{brand.header}` placeholder in the html replaced by the brand
 * letterhead (or removed). Return null when sent, else a one-line reason.
 * Then make `deviceEmailDeliveryAvailable` answer whether such a channel is
 * configured. Nothing else needs to change.
 *
 * Until then delivery is unavailable: the notify service skips its emails
 * quietly (no `user.device.email_failed` Event per request), the
 * registration screen does not offer "Email me a code", and
 * POST /auth/device/email-code answers 503.
 */

import type { RenderedEmail } from "../utils/deviceRegistrationEmail.js";

/** Who one message goes to. */
export interface DeviceEmailTarget {
  to: string[];
}

/** Renders the message for one reader's IANA time zone. */
export type DeviceEmailRender = (zone: string) => RenderedEmail;

/** Is there a way to send email at all? */
export async function deviceEmailDeliveryAvailable(): Promise<boolean> {
  return false;
}

/**
 * Deliver one email to each address in `target.to`. Returns null when sent,
 * otherwise why not. Never throws.
 */
export async function deliverDeviceRegistrationEmail(target: DeviceEmailTarget, render: DeviceEmailRender): Promise<string | null> {
  void target;
  void render;
  return "email delivery is not configured on this server (no notification engine)";
}
