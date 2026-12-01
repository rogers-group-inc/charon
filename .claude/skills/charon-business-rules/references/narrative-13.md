<a id="rule-13"></a>
## Rule 13 — The agent CLI's privilege is the operating system's

### What happened

The endpoint agent was rebuilt (2026-12-01, branch `worktree-go-agent-phase1`) from a per-user
Tauri desktop app into a Go service forked from the Polaris agent, so that it can run as root /
LocalSystem and, in a later phase, program the host firewall. The same change dropped the GUI:
an administrator now inspects a host with `charon-agent tags`, `policies` and `firewall show`,
and a person binds their user with `charon-agent login`.

That put a privileged, credential-holding service and an unprivileged command line in the same
binary on every enrolled host.

### Why it matters

Which tags a host holds and which policies apply to it describe how the network is segmented —
exactly what someone who has landed on a workstation as an ordinary user wants to know. The
bearer in `agent.conf` is the host's identity to the server. Neither may be reachable by a
local unprivileged account, and the check has to hold on five Linux distribution families,
macOS and Windows.

### The decision

- **The operating system enforces it, not the agent.** The service listens on two endpoints
  (`agent/internal/ipc`): a user endpoint any local account may open, and an admin endpoint
  only root (Unix socket mode 0600) or SYSTEM / Administrators (Windows pipe DACL) may open.
  A command is admitted by the endpoint it arrived on (`handleIPC()` receives the level from
  the listener). The alternative — one endpoint plus reading the peer's credentials
  (`SO_PEERCRED`, a pipe client token) — was rejected: it is per-OS parsing code in the
  privileged process, and a mistake there fails open.
- **The admin socket is created closed.** `Listen()` binds under umask 0177 and only then
  chmods to the endpoint's mode, so the admin socket is never briefly connectable.
- **Under UAC an un-elevated administrator is not an administrator** (the Administrators SID
  is deny-only), so `tags` needs an elevated prompt. That is intended.
- **The bearer never crosses the channel.** The CLI holds no credential; the service makes
  every server call.
- **`status` is for everyone, so it names nothing** — counts of tags and policies, never
  their names.
- **No remote execution.** Polaris's agent accepts server-pushed scripts and reboots; the
  fork removed `internal/scriptexec`, `internal/reboot` and the command poll. A Charon agent
  takes tags and policies from the server and nothing it would run.

### Tests

- `agent/internal/ipc/listen_unix_test.go` — the socket modes are 0666 / 0600; a stale socket
  is replaced.
- `agent/internal/ipc/admin_windows_test.go` — an un-elevated caller is refused the admin pipe.
- `agent/internal/ipc/ipc_test.go` — the level comes from the endpoint and cannot be claimed
  in a request; malformed and oversized requests never reach the handler.
- `agent/cmd/charon-agent/ipc_handler_test.go` — admin commands are refused on the user
  endpoint; `status` carries no tag or policy name and no bearer; unknown commands are refused.
