<a id="rule-18"></a>
## Rule 18 — The app never holds root; a privileged host action is a request root answers

### What happened

2026-12-04, on the lab dev server (Rocky Linux 9.9, installed with `deploy/install-rhel.sh`):
the first in-app update to get past the build step stopped at "Restart service — Waiting for
server to restart…" and never moved. `updateService → restartService()` ran
`systemd-run --no-block systemctl restart charon.target` as the `charon` user with its output
discarded; systemd answered "Failed to start transient service unit: Access denied". The host
has no polkit, and the installer granted the app no restart right — the updater's last step
had never worked on an RHEL install.

Looking for the grant exposed a second, older failure. The installer's one privilege grant was
a sudoers rule letting `charon` run `deploy/scripts/charon-nginx-apply.sh` (Server Settings →
Web Server → Save & Apply). But every Charon unit sets `NoNewPrivileges=true`, and under that
flag sudo refuses outright ("The 'no new privileges' flag is set, which prevents sudo from
running as root") — so nginx apply from the UI could never have run either. And had it run,
it would have been worse: the script lives in the checkout `chown -R charon` hands to the app,
so the app could have rewritten the file root then executed.

### Why it happened

The service was hardened (NoNewPrivileges) and the privilege paths were designed (sudo,
systemd-run) separately, and nothing exercised them together on a real install: dev stacks run
in containers, where both paths are skipped. Both failures were silent — the restart's output
was thrown away, and a sudo failure surfaced only as a generic apply error.

### The decision

- **Keep NoNewPrivileges.** It is the reason a compromised app process cannot turn into root
  through any setuid binary on the host. Weakening it to make sudo work was rejected.
- **No polkit rule.** It would need a package that minimal RHEL / Rocky hosts do not have, and
  a polkit grant for `manage-units` on `charon.target` would still be an app-held privilege.
- **Request files and root `.path` units.** The app writes `<action>.request` into a spool it
  owns; a root-owned `.path` unit starts a one-shot service with ONE fixed job. The request
  holds an id and nothing else — no command, path or argument crosses the boundary. A
  compromised app can at most ask for the two things it could already ask for: restart its own
  processes, and apply an nginx site that must pass `nginx -t`.
- **Root reads the spool as the app.** The wrapper `runuser`s `cat` for the request and the
  staged config, so a symlink to `/etc/shadow` planted in the spool reads nothing root could
  and the app could not.
- **Root answers outside the spool**, in its own `StateDirectory` (`/var/lib/charon-host-actions`,
  root-owned, world-readable), written then renamed — never into a directory the app can
  plant links in.
- **Root runs only root-owned files.** The installer copies the wrapper to
  `/usr/local/libexec/charon/` (root, 0755) on every run; the unit runs that copy. The cost is
  that a wrapper change reaches a host only when the installer re-runs — the in-app updater
  cannot touch root's copy, which is the point.
- **The app learns the spool from the installed unit** (`PathChanged=`), so app and root cannot
  disagree about where to write, and "no unit" cleanly means "not available here" (Docker,
  dev, an install from before this rule) — the Web Server tab and the restart button say so.
- **A restart that does not happen is a failure, not a wait.** The updater fails step 7 when
  the request is refused, and when the process is still alive 45 s later (inside the UI's 60 s
  restart poll). A pre-rule-18 host falls back to `systemd-run` and reports systemd's refusal
  with the remedy (re-run the installer, or restart by hand).

### Tests

- `tests/unit/hostActionService.test.ts` — the unit-path parser, request and result files, nginx
  apply against a simulated root side, `restartService()` through the unit, and the deploy
  artifacts: each `.path` watches the spool the installer creates, the one-shots are not
  `PartOf=charon.target`, the nginx unit runs the root-owned copy, the wrapper reads the spool
  as the app user and answers outside it, no sudoers rule is written, and every app unit keeps
  `NoNewPrivileges=true`.
