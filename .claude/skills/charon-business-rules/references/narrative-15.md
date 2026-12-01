<a id="rule-15"></a>
## Rule 15 — A user binding is only as strong as the way it was made

### What happened

The agent's login window went away with the GUI (2026-12-01, branch
`worktree-go-agent-phase1`). Three ways to bind a user to a device replaced it: a terminal
prompt for local accounts, a browser confirmation for SAML / OIDC (there is no password a
terminal could collect, and a server has no browser), and — optionally — trusting the agent's
report of who is signed in to the operating system, for workstations where nobody should have
to run a command.

The old GUI also had two gaps this closed: it answered `mfaRequired` with an error, and its
SAML / OIDC button did nothing.

### Why it matters

`Endpoint.boundUserKey` is what turns a user's directory groups into the device's ZTNA tags,
and so into network access. Each of the three paths can be abused differently:

- **Device-code phishing.** An attacker starts a browser sign-in on a device they control and
  gets a victim to complete it; the attacker's device now holds the victim's tags.
- **A lying device.** Anyone with administrator rights on an enrolled endpoint can make its
  agent report any OS user.
- **A password that is half a login.** Binding on the password step alone would skip TOTP.

### The decision

- **Provenance is recorded** in `Endpoint.boundVia` (`login` | `os-user`), and the weaker
  never overrides the stronger: `bindOsUser()` and `clearBinding(id, "os-user")` are
  conditional writes, so a heartbeat can neither replace nor log out a person who logged in.
- **Browser flow** (`agentLoginService`): the user code is TYPED into `/agent-login.html` and
  never carried in the link (the page does not read the address bar); confirmation is a POST
  from the person's own session, CSRF-protected, session-only (`requireSessionUser`); the page
  shows the device's hostname, platform and requesting address first; the device code is
  stored as SHA-384 and is useless to another endpoint; one live request per endpoint, single
  use, ten minutes. Unknown, expired and used codes fail identically. It adds NO second login
  path — the page sits behind the ordinary sign-in, whatever mode is in force.
- **It is still a device flow.** A person talked into typing a stranger's code and confirming
  a stranger's device has been phished. The `agent.login.browser_confirmed` Event records the
  agent's address, the browser's, and whether they match. Requiring them to match was
  considered and not adopted: it breaks the headless-server case the flow exists for.
- **OS-user binding is opt-in and narrow**: default `login`; turning it on needs
  `authentication` fullwrite and writes a warning Event; it resolves only to an account the
  directory mirror already holds (a local account named like a directory user does not
  match); two directory users signed in at once binds nobody. A read failure of the setting
  answers `login`.
- **TOTP**: `/agents/login` returns `mfaRequired` after the password step and binds only when
  a second call carries a code that verifies; the password is checked again on that call.

### Tests

- `tests/unit/agentLogin.test.ts` — hash-only storage, single use, identical failures,
  cross-endpoint codes, session-only confirm, the body cannot name the user.
- `tests/unit/osUserBinding.test.ts` — the default, the directory-only match, ambiguity, the
  login-outranks-os-user conditional writes, no lookups for a steady fleet.
- `tests/unit/agentsRoutes.test.ts` — a password alone never binds a TOTP account; password
  login is refused in SAML and OIDC modes.
