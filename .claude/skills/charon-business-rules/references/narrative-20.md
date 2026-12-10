<a id="rule-20"></a>
## Rule 20 — A browser is its own cookie, and with the gate on only a registered browser of the account sees anything

### Where it came from

Ported 2026-12-10 from Polaris, where it is business rule 212 (a)–(e): device registration
(2026-12-07), the thumbprint (212(a)), the registered-device gate (212(b)), the approver list
and its emails (212(c)), the Browser Registration settings (212(d)) and self-approval (212(e)).
Charon and Polaris share a UI and an operator audience, so the port keeps Polaris's behaviour,
wording and tests wherever Charon has the same surface. The Polaris narrative is the history;
this file records what it said and where Charon differs.

### The ask, as Polaris recorded it

> "After a person signs in (by any method the app supports), they can do nothing and see no
> data unless the device they are on is registered. This is a second layer on top of
> authentication, not a replacement for it. … Enforce it on the server; hiding screens in the
> UI is not enough."

It specified the token (32 random bytes, base64url, an HttpOnly SameSite=Lax cookie, only a
hash stored), deny-by-default with one `device_not_registered` code that never says which case
it was, pending requests approved under a list of approvers, one-time enrollment codes,
renewal at half-life with several previous hashes so a race or a lost response cannot lock a
browser out, revoke ending every session at once, rows never deleted, and settings an `.env`
can pin.

### Decisions carried over

- **Registration in middleware, not the login handler.** All sign-in modes meet in the session
  stamp, but a SAML ACS callback (and an OIDC redirect back) is a cross-site request: a
  `SameSite=Lax` cookie is not sent on it, so a returning browser would look new on every SSO
  sign-in. The first same-site authenticated request after any sign-in carries the cookie.
- **The advisory lock.** A fresh sign-in loads a page that fires several API calls at once,
  each without `session.deviceId`; the per-user `pg_advisory_xact_lock` and the
  `lastSessionId` lookup make them share one row and one `auth.device.new` Event.
- **Identity is the cookie, not the user agent.** The label ("Firefox on Windows") is a guess
  for display; clearing cookies or a private window reads as a new browser, which is the
  honest answer. The thumbprint (eight hex digits of the FIRST token hash, stored at creation)
  lets a person tell two "Chrome on Windows" rows apart and survives renewal.
- **Off by default.** Charon is public software; an install that upgrades must not be locked
  out. An operator opts in (the tab, or `CHARON_DEVICE_GATE=on`).
- **The way back in is the host.** `npm run device:enroll-code -- <username>` mints a one-time
  code from a shell on the install — the same access that can switch the gate off — so it
  grants nothing a stolen web login could reach.
- **Approvers are a list, not a function key**, and anyone on it may approve or reject any
  account's browser whatever their role (Polaris owner decision 2026-12-10: "whoever gets the
  approval email can act on it"). Revoke and enrollment codes keep the escalation guard
  (rule 10 here, rule 48 in Polaris): they act on an account that is already in.
- **`.env` wins and the tab stores only the default for a locked field**, so deleting the line
  returns the field to its default, never to an older value. A save never asks for
  confirmation; a change that lets more in writes a warning Event and is emailed to the
  approvers.
- **Self-approval is off by default** and tab-only. At "off" an own enrollment code is refused
  too — otherwise it is self-approval by another door.

### Where Charon differs from Polaris

- **SHA-384, not SHA-256**, for the token and enrollment-code hashes (rule 3). The thumbprint
  is still eight hex digits of the stored hash.
- **No `req.secure` requirement.** Polaris refused the gate and Auto-Registration over what
  Express believed was plain HTTP, because its cookie was `__Host-` only. Charon must work
  wherever TLS terminates (CLAUDE.md, deployment posture), so the cookie is
  `__Host-charon_device` when Express sees HTTPS and `charon_device` otherwise; plain HTTP logs
  a one-time warning. A browser on the plain cookie moves to the `__Host-` one, same token,
  once it is seen over HTTPS.
- **No "Discovered networks" Auto-Registration scope.** Polaris read its IP-management subnets;
  Charon has no network registry (FortiGate interfaces are not stored). The scopes are the
  private ranges and Custom typed CIDRs / addresses / IPv4 ranges;
  `CHARON_DEVICE_GATE_AUTO_REGISTER_CIDRS=discovered` is refused at boot.
- **The Asset column is the Endpoint column.** A browser's last address names the one
  non-revoked Endpoint whose `currentIp` it is (none, or more than one, names nobody), shown to
  `endpoints:read` and linked to that endpoint.
- **Approvers are administrators, roles and named accounts.** Charon accounts carry no tags and
  cannot be disabled, so those Polaris branches are gone.
- **Mail rides the notification engine's channels, and may be absent.** The waiting /
  approved / settings-changed builders and recipient lists are ported intact; every send goes
  through `deviceRegistrationMailer → deliverDeviceRegistrationEmail()`. It was a stub until
  the notification engine (rule 22) landed; since 2026-12-10 it is polaris's
  `operationNotifyService → deliverOperationEmail()` — one message per address in that
  reader's zone, through the oldest enabled SMTP / Microsoft 365 channel, with the brand
  letterhead. Unlike polaris, `deviceEmailDeliveryAvailable()` asks first whether such a
  channel exists: an install with no email channel is a supported shape, so the notify
  service skips quietly (no `user.device.email_failed` per request), Self-Registration by
  emailed code answers 503 and the screen hides it. The approvers list's "someone has an
  email address" check applies either way.
- **No automation wizard preset, no phone app.** Polaris's "User signs in from a new device"
  preset and its phone commits have no Charon surface.

### Limits, stated to operators

The token is a secret kept in the browser. It stops a stolen password from being used on
another machine. It does not prove the hardware, and software running on a registered machine
could copy it. Where devices are company-managed, a compliant-device requirement at the
identity provider (Conditional Access or equivalent) is stronger and should be preferred.
