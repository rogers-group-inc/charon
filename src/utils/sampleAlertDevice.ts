/**
 * src/utils/sampleAlertDevice.ts — the MADE-UP endpoint an automation test
 * alert is about (polaris business rule 65, ported under Charon rule 22).
 *
 * A "Send Test Email" fired against a real endpoint would carry a real
 * hostname, a real IP and a real bound user — mailed on demand, by anyone with
 * `automationManagement:fullwrite`, to an address they chose. A test is a
 * SPECIMEN of the email, not a rehearsal against live inventory, so every fact
 * in it is invented here instead.
 *
 * The values are drawn from the ranges reserved for documentation, so nothing
 * in a test email can collide with a real address:
 *   - IPv4 from 192.0.2.0/24 (RFC 5737 TEST-NET-1)
 *   - MAC from 00:00:5E:00:53:00–FF (RFC 7042 documentation range)
 *   - names under example.com / "EXAMPLE-" (RFC 2606)
 *
 * **No `id`**, deliberately: `{asset.link}` renders empty and `pruneDeadLinks`
 * drops the "Open endpoint" button — there is no endpoint page to open, and a
 * button that opens nothing is worse than no button. The test Notification
 * carries no assetId either, so it cannot appear on a real endpoint's alerts.
 */

import type { AssetTemplateDetail } from "./notificationTemplate.js";

/** The endpoint name every test alert is about. */
export const SAMPLE_ALERT_HOSTNAME = "EXAMPLE-WS-01";

/**
 * The facts table of a test email, invented end to end. Kept in the shape
 * `buildTemplateContext` takes so it drops straight into the `assetDetail`
 * slot a real fire fills from the database. When a new `{asset.*}` token is
 * added, add its field HERE too — otherwise the test email prunes a row the
 * real alert prints.
 */
export const SAMPLE_ALERT_DEVICE: AssetTemplateDetail = {
  // Deliberately absent — see the header.
  id: null,
  ipAddress: "192.0.2.51",
  macAddress: "00:00:5e:00:53:2f",
  assetType: "workstation",
  status: "online",
  os: "windows",
  osVersion: "Example OS 1.0",
  boundUser: "example.user@example.com",
  postureState: "compliant",
  agentVersion: "0.0.0-example",
  domain: "example.com",
  managedBy: ["Example MDM"],
  tags: ["example-tag"],
};
