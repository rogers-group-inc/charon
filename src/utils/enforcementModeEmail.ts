/**
 * src/utils/enforcementModeEmail.ts — the email an enforcement-mode change
 * sends (business rule 23): an integration's Fortinet enforcement
 * dry-run ⇄ enforce (rules 1, 2), or an endpoint's host firewall
 * monitor ⇄ enforce (rule 17).
 *
 * Pure: facts + the reader's time zone in, { subject, text, html } out. The
 * layout is polaris's operation-email card (as utils/deviceRegistrationEmail.ts
 * draws it): a coloured band, `{brand.header}` top right (the letterhead,
 * filled at send by notificationDeliveryService.applyBrandLetterhead), a
 * facts table, the "Sent by Charon" footer. Red when the change turns live
 * writes ON, green when it turns them off.
 */

import { escapeHtml, formatLocalTime, type RenderedEmail } from "./deviceRegistrationEmail.js";

export type EnforcementSurface = "integration" | "host";

export interface EnforcementModeEmailInput {
  surface: EnforcementSurface;
  /** The integration's name, or the endpoint's hostname. */
  subjectName: string;
  /** Integration type label ("FortiGate", "FortiManager") or the endpoint's OS. */
  detail: string | null;
  from: string;
  to: string;
  /** true when the change turns live writes ON (enforce). */
  enabling: boolean;
  actor: string;
  at: Date;
  /** Absolute link to the page the change was made on; null without CHARON_PUBLIC_URL. */
  url: string | null;
  hostLabel: string | null;
}

const RED = "#b91c1c";
const GREEN = "#15803d";

/** The words an operator sees for a stored mode value. Pure. */
export function modeLabel(surface: EnforcementSurface, mode: string): string {
  if (surface === "integration") return mode === "enforce" ? "Enforce (live Fortinet writes)" : "Dry-run";
  return mode === "enforce" ? "Enforce (host firewall rules applied)" : "Monitor";
}

function headline(i: EnforcementModeEmailInput): string {
  if (i.surface === "integration") return i.enabling ? "Fortinet enforcement is LIVE" : "Fortinet enforcement switched to dry-run";
  return i.enabling ? "Host firewall enforcement turned ON" : "Host firewall enforcement turned off";
}

function summary(i: EnforcementModeEmailInput): string {
  if (i.surface === "integration") {
    return i.enabling
      ? `${i.actor} enabled live enforcement for "${i.subjectName}". Charon now writes its charon-* objects and policies to this firewall.`
      : `${i.actor} switched "${i.subjectName}" to dry-run. Charon logs what it would change and writes nothing to this firewall.`;
  }
  return i.enabling
    ? `${i.actor} turned host firewall enforcement on for "${i.subjectName}". Its agent applies the segmentation policies that target it.`
    : `${i.actor} turned host firewall enforcement off for "${i.subjectName}". Its agent removes its rules and returns to monitoring.`;
}

const WHY = "You get this email because you were named on an enforcement-mode change in Charon.";

export function renderEnforcementModeEmail(input: EnforcementModeEmailInput, zone: string): RenderedEmail {
  const facts: Array<[string, string]> = [
    [input.surface === "integration" ? "Integration" : "Endpoint", input.subjectName],
    ...(input.detail ? [[input.surface === "integration" ? "Type" : "OS", input.detail] as [string, string]] : []),
    ["Was", modeLabel(input.surface, input.from)],
    ["Now", modeLabel(input.surface, input.to)],
    ["Changed by", input.actor],
    ["Changed", formatLocalTime(input.at, zone)],
  ];
  const band = input.enabling ? RED : GREEN;
  const head = headline(input);
  const sum = summary(input);
  const label = 'style="padding:5px 14px 5px 0;font-size:13px;color:#6b7280;vertical-align:top;white-space:nowrap"';
  const value = 'style="padding:5px 0;font-size:13px;color:#1f2430;vertical-align:top"';
  const factsHtml = '<table role="presentation" cellpadding="0" cellspacing="0">' +
    facts.map(([k, v]) => `<tr><td ${label}>${escapeHtml(k)}</td><td ${value}>${escapeHtml(v)}</td></tr>`).join("") +
    "</table>";
  const button = input.url
    ? '<tr><td style="padding:16px 22px 4px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>' +
      `<td style="border-radius:6px;background:#1d4ed8"><a href="${escapeHtml(input.url)}" ` +
      'style="display:inline-block;padding:11px 18px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none">' +
      `${input.surface === "integration" ? "Open Integrations" : "Open Endpoints"}</a></td></tr></table></td></tr>`
    : "";
  const footer = `${escapeHtml(WHY)} Sent by Charon${input.hostLabel ? " · " + escapeHtml(input.hostLabel) : ""}`;
  const html = [
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;padding:16px 0;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif">',
    '<tr><td align="center">',
    '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="width:640px;max-width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden">',
    `<tr><td style="background:${band};height:5px;line-height:5px;font-size:0">&nbsp;</td></tr>`,
    '<tr><td style="padding:18px 22px 6px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>',
    '<td style="vertical-align:top">',
    '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#4b5563;font-weight:700">Enforcement</div>',
    `<div style="font-size:19px;font-weight:600;color:${band};margin-top:4px">${escapeHtml(head)}</div>`,
    `<div style="font-size:14px;color:#1f2430;margin-top:6px">${escapeHtml(sum)}</div>`,
    "</td>",
    '<td style="text-align:right;vertical-align:top">{brand.header}</td>',
    "</tr></table></td></tr>",
    '<tr><td style="padding:10px 22px 4px">',
    factsHtml,
    `<div style="font-size:12px;color:#6b7280;margin-top:6px">Times are shown in ${escapeHtml(zone)}.</div>`,
    "</td></tr>",
    button,
    `<tr><td style="padding:16px 22px 18px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb">${footer}</td></tr>`,
    "</table></td></tr></table>",
  ].join("");
  const text = [
    head, "", sum, "",
    facts.map(([k, v]) => `${k}: ${v}`).join("\n"),
    `Times are shown in ${zone}.`,
    ...(input.url ? ["", `Open: ${input.url}`] : []),
    "", WHY,
  ].join("\n");
  const subject = input.surface === "integration"
    ? `Charon: enforcement for ${input.subjectName} is now ${input.to === "enforce" ? "LIVE" : "dry-run"}`
    : `Charon: host firewall enforcement ${input.to === "enforce" ? "on" : "off"} for ${input.subjectName}`;
  return { subject, text, html };
}
