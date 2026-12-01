# Charon Agent

The endpoint side of Charon ZTNA: one static Go binary that runs as a privileged service and
doubles as the administrator's command line on the host. There is no GUI.

It was forked from the Polaris agent — the config file, pinned TLS, HTTP/WebSocket transport, the
Windows service handler and the enroll → poll → restart-on-new-pins cycle are Polaris's; tags,
policies, posture, the firewall view, user binding and the CLI are Charon's.

> **Review before production.** The agent runs as root / LocalSystem, holds a bearer credential
> and — on Linux, in `enforce` mode — writes packet-filter rules on the host. Its protocol, trust
> model, enforcement semantics and install scripts need human security review before deployment
> (see `SECURITY.md`).

## What it does

| | |
|---|---|
| Enrolls | Swaps the one-time code in `agent.conf` for a long-lived bearer, then removes the code. |
| Trusts | Only the server's pinned leaf-certificate SHA-256 (never system roots). Follows a staged pin rotation without re-enrolling. |
| Reports | Heartbeat (address, OS, agent version, who is signed in to the OS) and posture (disk encryption, firewall, antivirus). |
| Receives | Its own ZTNA tags and the segmentation policies they pull in, pushed by the server and cached for offline reads. |
| Reads | The host firewall — nftables on Linux, Windows Defender Firewall on Windows (`firewall show`, always read-only). |
| Enforces | **Linux only:** in `enforce` mode it writes its own nftables table, `inet charon`, from the host-targeted policies. Windows and macOS report `unsupported` and never write. |
| Binds a user | `charon-agent login` (terminal for local accounts, a browser confirmation for SAML / OIDC). |

## Host enforcement

Every endpoint starts in `monitor`: the agent works out what it *would* install and writes
nothing. An operator switches an endpoint to `enforce` on the server.

**What is enforced.** Inbound traffic only, at the destination host. A policy counts when its
target is `host` or `both` and this endpoint is its destination. Policies are applied in the order
the server sends them:

- `allow` *source tag* → *service* accepts that service from the tag's current member addresses
  (no source tag = from anyone); `deny` drops it.
- A service that appears in at least one `allow` policy is **governed**: after all policies, every
  such TCP / UDP port (and ICMP, when a policy names it) is dropped for everyone else. An allow of
  `any` — or of TCP / UDP with no ports — accepts, but governs nothing.
- Always accepted first, whatever the policies say: loopback, established / related connections,
  IPv6 neighbour discovery, and the operator's always-allow networks.

**It can only restrict.** The chain hooks `input` at priority −10 with policy `accept`, ahead of
the distribution's own firewall and beside it: an accept in `inet charon` does not open a port
that firewalld, ufw or another nftables table closes, and anything Charon does not govern is left
to those. The agent reads and writes `inet charon` and nothing else.

```
table inet charon {
	set p0_4 { type ipv4_addr; elements = { 10.89.1.3 } }
	…
	chain input {
		type filter hook input priority filter - 10; policy accept;
		iifname "lo" accept
		ct state established,related accept
		icmpv6 type 133-136 accept
		ip saddr @always4 accept
		ip6 saddr @always6 accept
		ip saddr @p0_4 tcp dport 5432 accept    # policy web-to-db
		ip6 saddr @p0_6 tcp dport 5432 accept
		tcp dport 5432 drop                     # governed tcp/5432
	}
}
```

**Lifecycle.**

| Situation | What the agent does | Reported status |
|---|---|---|
| `monitor` | Writes nothing; removes an `inet charon` left from enforce. | `monitoring` |
| `enforce`, plan applied | Replaces the whole table in one atomic netlink batch — packets see the old table or the new one, never half. | `applied` |
| `enforce`, server unreachable after the apply | A heartbeat must succeed within 30 s of a new plan. If none does the table is removed, and that revision is not tried again until the state changes or the agent restarts. | `rolled_back` |
| `enforce`, plan unbuildable or refused by the kernel | Nothing partial is installed. An unbuildable plan leaves the previous table as it was; a failed apply removes the table. | `error` |
| `enforce` on Windows / macOS | Nothing. | `unsupported` |
| Held locally (`firewall disable`) | Removes the table and keeps it off, whatever the server says. | `held` |
| Service stopped | The table stays — the host remains protected. | — |

A plan that passed its 30 s trial is remembered (`enforcement.json`), so a reboot while the server
is down re-installs it without a new trial. Limits: 4 096 rules, 65 536 addresses per set; a plan
over either limit is not applied at all. Peer addresses and always-allow networks that do not
parse are skipped and counted, never guessed at.

**Locked out?** From the console, as root:

```
charon-agent firewall disable    # service running: remove the table and hold enforcement off
charon-agent firewall clear      # no service needed: remove the table once
nft delete table inet charon     # no agent needed at all
```

`firewall disable` survives restarts (marker file `enforcement.hold`) until `firewall enable`.

## Command line

```
charon-agent [-conf <path>]         run the service (what systemd / the SCM / launchd start)
charon-agent status [-json]         enrollment, connection, bound user
charon-agent tags [-json]           ZTNA tags on this host, and why          (admin)
charon-agent policies [-json]       segmentation policies for this host      (admin)
charon-agent firewall show [-json] [-raw] [-all]
                                    the host firewall, read-only             (admin)
charon-agent firewall diff [-json]  what Charon would install vs what is installed (admin)
charon-agent firewall disable       remove Charon's table and hold enforcement off (admin)
charon-agent firewall enable        lift the hold                            (admin)
charon-agent firewall clear         remove Charon's table once; needs root, not the service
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

So `tags`, `policies` and every `firewall` command need `sudo` on Linux / macOS or an elevated
prompt on Windows. `status` is readable by any local user and therefore shows counts, the
enforcement mode and its status only — never tag, policy or peer names or addresses.
`firewall clear` does not use the channel at all: it talks to the kernel directly, so it works
with the service stopped and exits 0 when there is no table.

## Files

| | Linux | macOS | Windows |
|---|---|---|---|
| Binary | `/usr/local/bin/charon-agent` | `/usr/local/bin/charon-agent` | `%ProgramFiles%\Charon\Agent\charon-agent.exe` |
| Config | `/var/lib/charon-agent/agent.conf` | `/etc/charon-agent/agent.conf` | `%ProgramData%\Charon\agent\agent.conf` |
| State cache | `state.json` beside the config | same | same |
| Enforcement hold | `enforcement.hold` beside the config (mode 0600), present while held | same | same |
| Verified plan | `enforcement.json` beside the config (mode 0600) | — | — |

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

The nftables applier has tests that run against a real kernel. They rewrite `inet charon`, so they
skip unless `CHARON_FWTEST_KERNEL=1` is set and the process is root with `CAP_NET_ADMIN` — run
them in a throwaway container only (`podman run --rm --cap-add NET_ADMIN -e CHARON_FWTEST_KERNEL=1
…`, with the `nft` binary installed), never on a host the agent enforces on.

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
internal/firewall/    host firewall inventory (read-only); the enforcement planner (plan.go) and
                      the nftables applier (apply_linux.go)
internal/enforce/     enforcement lifecycle: monitor / apply / trial + rollback / hold, reporting
internal/posture/     disk encryption / firewall / antivirus signals
internal/osuser/      interactive OS sessions
internal/collectors/  host identity (hostname, OS, primary address)
```
