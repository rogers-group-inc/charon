<a id="rule-23"></a>
## Rule 23 — An install may require every enforcement-mode change to email someone, and name who always hears — and the policy never changes what is written

### What happened

Ported 2026-12-10 from Polaris, where it is business rule 217 (2026-12-08): an install-wide
"require an email for every reboot and firmware upgrade" switch plus an **Always notify** To /
Cc / Bcc merged into every notification of that operation. Polaris's owner asked for a setting
an administrator sets once, so that a change board hears about every one of those operations
whoever makes them.

Charon has no reboots and no firmware upgrades. Its operations with the same weight are the two
enforcement-mode switches: an integration's `EnforcementMode` (dry-run ⇄ enforce — live
Fortinet writes, rules 1 and 2) and an endpoint's `hostEnforcementMode` (monitor ⇄ enforce —
the agent's host firewall, rule 17). Until this port neither switch could email anyone; the
change was visible only as an Event.

### Why it happened

Polaris's policy rides its operation-notify machinery (`operationNotifyService`: a
`NotifySpec` picked in the dialog, resolved at each send, `deliverOperationEmail` as the one
sender). Charon had the notification engine (rule 22) but not that machinery, and the
browser-registration emails (rule 20) were waiting on the same sender. The port brings
`operationNotifyService` over once: it is the transport behind
`deviceRegistrationMailer` and the home of the policy.

### The decision

- **Polaris's semantics, mapped onto a change made now.** Both Charon switches are immediate,
  so every change is Polaris's "run started now": with recipients of its own it goes as asked;
  with none and the policy on it takes the policy's To (`enforceRunNotifyPolicy`), or is
  refused 400 when the policy names nobody ("tick Email notifications and add a recipient").
  Polaris's booking-specific halves (automation booking notices, group-upgrade summaries,
  remembered per-kind specs) have no Charon counterpart and were not ported.
- **The policy never changes what is written.** Enforcement changes are safety-critical
  (rules 1, 2, 17). The refusal is the only way the policy touches a change, and it happens
  BEFORE anything is written (`prepareModeChangeNotify`), so a refused change leaves the mode,
  the Fortinet objects and the agent's ruleset exactly as they were. A change that goes ahead
  is written by the same setter, with the same Event and agent refresh, as without a policy.
  The email is sent afterwards and fire-and-forget: a failed send is a warning Event and never
  rolls the change back. A settings outage reads as OFF, so a failed settings read can never
  stop an operator switching back to dry-run or monitor.
- **A no-op is not an operation.** Asking for the mode an integration or endpoint is already
  in writes nothing, emails nobody and does not consult the policy (Polaris has no such case:
  a reboot always does something).
- **Both directions are covered.** Switching back to dry-run / monitor is as much a change of
  enforcement posture as switching on, so both open the same dialog and both are covered by the
  policy. The integrations page used to confirm only "enable"; it now opens the dialog both
  ways so the Email notifications box is always offered.
- **API callers are held to the same rule.** A bearer (API token, script) sends no `notify`;
  with the policy on it takes the policy's To or is refused, exactly as Polaris's run-now
  route does for any caller.
- **Home and key.** Polaris put the policy in the Assets page Settings modal, at the key that
  guards that modal. Charon's enforcement settings already live on the Endpoints page header
  (Always-allow networks, `enforcement` key), so the policy sits beside it as **Enforcement
  notifications**, read at `enforcement:read` and changed at `enforcement:fullwrite` — the same
  bar as flipping either switch. No new function key.
- **The reboot-reason switch did not move.** Polaris moved "Require a reason for every reboot"
  beside its policy (polaris fe76cc80a). Charon's `rebootConfig` governs reboots, which Charon
  does not have; placing it beside an enforcement policy would suggest it applies to
  enforcement changes. It stays on Server Settings → Customization.
- **The helpers live in their own file.** Polaris keeps `notifyEditor` and the policy helpers
  in `recipient-picker.js`; Charon puts them in `public/js/operation-notify.js` over
  `window.PolarisRecipientPicker`, keeping the automations' picker a verbatim port. Recipients
  are accounts, roles and typed addresses (Charon has no regions, tags, address book or device
  contacts). The dialog pre-fills the operator themselves rather than their last choice
  (Polaris's per-kind `lastRebootNotify` / `lastFirmwareNotify` columns were not added).

**Rejected.** A per-integration or per-endpoint policy (Polaris's owner chose install-wide); a
new permission key (the `enforcement` fullwrite holder is already the administrator of both
switches); blocking or delaying the write until the email is accepted by the mail server (a
mail outage would then stop an operator returning a firewall to dry-run).

Pinned by `tests/unit/operationNotifyService.test.ts`,
`tests/unit/enforcementModeNotifyService.test.ts`, `tests/unit/operationNotifyDom.test.ts`,
`tests/integration/enforcementNotifyPolicy.test.ts`.
