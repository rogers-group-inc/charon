# Charon Agent

The endpoint side of Charon ZTNA: one static Go binary that runs as a privileged service and
doubles as the administrator's command line on the host. There is no GUI.

It was forked from the Polaris agent — the config file, pinned TLS, HTTP/WebSocket transport, the
Windows service handler and the enroll → poll → restart-on-new-pins cycle are Polaris's; tags,
policies, posture, the firewall view, user binding and the CLI are Charon's.

> **Review before production.** The agent runs as root / LocalSystem, holds a bearer credential
> and is the enforcement point for host segmentation in a later phase. Its protocol, trust model
> and install scripts need human security review before deployment (see `SECURITY.md`).

## What it does

| | |
|---|---|
| Enrolls | Swaps the one-time code in `agent.conf` for a long-lived bearer, then removes the code. |
| Trusts | Only the server's pinned leaf-certificate SHA-256 (never system roots). Follows a staged pin rotation without re-enrolling. |
| Reports | Heartbeat (address, OS, agent version, who is signed in to the OS) and posture (disk encryption, firewall, antivirus). |
| Receives | Its own ZTNA tags and the segmentation policies they pull in, pushed by the server and cached for offline reads. |
| Reads | The host firewall — nftables on Linux, Windows Defender Firewall on Windows. **Read-only in this version.** |
| Binds a user | `charon-agent login` (terminal for local accounts, a browser confirmation for SAML / OIDC). |

Host firewall **enforcement is not implemented yet**. Policies are delivered and shown; nothing is
written to the host firewall, and every endpoint is in `monitor` mode.

## Command line

```
charon-agent [-conf <path>]         run the service (what systemd / the SCM / launchd start)
charon-agent status [-json]         enrollment, connection, bound user
charon-agent tags [-json]           ZTNA tags on this host, and why          (admin)
charon-agent policies [-json]       segmentation policies for this host      (admin)
charon-agent firewall show [-json] [-raw] [-all]
                                    the host firewall, read-only             (admin)
charon-agent login [-user <name>]   sign in and bind your user to this device
charon-agent logout                 clear the user binding
charon-agent version
```

The CLI holds no credential. It asks the running service over a local channel, and the service is
the only process that talks to the server. Privilege is enforced by the operating system, not by
the agent — the service listens on two endpoints:

| Endpoint | Linux (macOS: under `/var/run`) | Windows | Commands |
|---|---|---|---|
| user | `/run/charon-agent/agent.sock`, mode 0666 | `\\.\pipe\charon-agent` (Authenticated Users) | `status`, `login`, `logout` |
| admin | `/run/charon-agent/admin.sock`, mode 0600 | `\\.\pipe\charon-agent-admin` (SYSTEM + Administrators) | `tags`, `policies`, `firewall` |

So `tags`, `policies` and `firewall show` need `sudo` on Linux / macOS or an elevated prompt on
Windows. `status` is readable by any local user and therefore shows counts only — never tag or
policy names.

## Files

| | Linux | macOS | Windows |
|---|---|---|---|
| Binary | `/usr/local/bin/charon-agent` | `/usr/local/bin/charon-agent` | `%ProgramFiles%\Charon\Agent\charon-agent.exe` |
| Config | `/var/lib/charon-agent/agent.conf` | `/etc/charon-agent/agent.conf` | `%ProgramData%\Charon\agent\agent.conf` |
| State cache | `state.json` beside the config | same | same |

`agent.conf` (mode 0600; on Windows a protected ACL for SYSTEM and Administrators) is written by
the server at install time:

```
server_url        = https://charon.example.test
cert_fingerprint  = sha256:<hex>                  # canonical pin
cert_fingerprints = sha256:<hex>,sha256:<hex>     # canonical + staged
enrollment_token  = <one-time code>               # replaced by bearer_token after enrollment
```

`server_url` must be `https://` — the pin is checked in the TLS handshake, so the agent refuses
a plain-http URL (`CHARON_AGENT_ALLOW_INSECURE_HTTP=1` lifts that for a development stack only).

Optional keys: `heartbeat_interval_sec`, `posture_interval_sec`, `verbose = true`.
`CHARON_AGENT_CONF` overrides the config path.

## Deployment

The Charon server builds the agent itself and installs it — see Integrations → Agents in the UI.
You do not normally run anything in this directory by hand. The server copies the binary and a
generated `agent.conf` to the host over pinned SSH or WinRM, checks the binary's SHA-256 on the
host, registers the service and starts it.

## Building by hand

Requires Go (the version in `go.mod`). No C toolchain: every target is `CGO_ENABLED=0`.

```bash
make dev            # local-arch binary in this directory
make all            # all six targets into dist/<VERSION>/
make fmt-check vet test
make winres         # regenerate the Windows version resources — after every VERSION bump
```

`VERSION` is the single source of truth for the agent version; bump it with any agent change, and
run `make winres` in the same commit. On a Windows checkout the Go files are CRLF in the working
tree, so `gofmt -l` lists them — run `make fmt-check` on Linux or in CI, and never `gofmt -w` a
whole package on Windows.

## Layout

```
cmd/charon-agent/     main (service loop), cli.go, ipc_handler.go, Windows service handler
internal/config/      agent.conf: load, save, pin set
internal/pinned/      leaf-certificate pin verifier
internal/transport/   HTTP client + WebSocket
internal/state/       cached tags / policies / mode
internal/ipc/         CLI ↔ service channel (two endpoints, OS-enforced privilege)
internal/firewall/    host firewall inventory (read-only)
internal/posture/     disk encryption / firewall / antivirus signals
internal/osuser/      interactive OS sessions
internal/collectors/  host identity (hostname, OS, primary address)
```
