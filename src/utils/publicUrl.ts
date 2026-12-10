/**
 * src/utils/publicUrl.ts — CHARON_PUBLIC_URL as a link base for the
 * notification engine (ported from polaris's POLARIS_PUBLIC_URL reader).
 *
 * The alert email's View / Acknowledge / Open endpoint links and the web-push
 * deep links are built on it. CHARON_PUBLIC_URL may be unset (TLS terminates
 * in front of the app, and an install need not declare its public name): then
 * this returns null, email links are omitted, and push links fall back to a
 * relative path the service worker resolves against its own origin. A
 * notification never fails over a missing public URL.
 */

import { trimTrailing } from "./trimTrailing.js";

/**
 * CHARON_PUBLIC_URL as a link base: trimmed, every trailing "/" removed, null
 * when unset or blank. A stray space or a doubled slash in the value must not
 * mail broken links (`https://host/ /alert-ack.html`). A path in the value is
 * kept.
 *
 * Read on every call, never cached — tests flip the variable per case.
 */
export function publicBaseUrl(): string | null {
  const raw = process.env.CHARON_PUBLIC_URL;
  if (!raw) return null;
  const base = trimTrailing(raw.trim(), "/");
  return base || null;
}
