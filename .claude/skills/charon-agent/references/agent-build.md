# Agent build, versioning, distribution and push deployment

Charon builds and deploys its agent the way Polaris does: the server compiles the Go agent
itself, publishes bare binaries behind a manifest, and installs them over pinned SSH / WinRM.
There are no OS packages (no msi / deb / rpm).

## Layout and version

- `agent/` — one Go module (`github.com/charon/agent`, `go 1.26`), `CGO_ENABLED=0`. Package
  map: agent-protocol.md.
- `agent/VERSION` — the single source of truth (`^\d+\.\d+\.\d+(-[\w.]+)?$`). Bump it with
  ANY agent change and run `make winres` in `agent/` in the same commit: the Windows version
  resources (`agent/cmd/charon-agent/rsrc_windows_{amd64,arm64}.syso`, committed, linked
  automatically) have the version baked in.
- `agent/Makefile` — `all` (six targets), `dev`, `winres`, `fmt-check`, `vet`, `test`.
- CI: `.github/workflows/agent.yml` — `actions/setup-go` from `agent/go.mod`; gofmt check,
  `go vet`, `go test` on ubuntu-latest, and `go vet` / `go test` on windows-latest (the agent
  has Windows-only code and tests). It tests; it publishes nothing.
- On a Windows checkout the Go files are CRLF in the working tree, so `gofmt -l` lists them
  all — never `gofmt -w` a package there. To reproduce CI locally:
  `podman run … docker.io/library/golang:1.26`, copy `agent/` in, strip CRs, then gofmt / vet /
  test.

## In-app build (`src/services/agentBuildService.ts`)

Integrations → Agents → Charon Agent card → Build (`public/js/agent-build.js`). Routes under
`/server-settings/agents/build*`, `serverSettingsSystem` read / write.

**The card** is polaris's Agent card, ported whole (`public/js/agent-build.js` is polaris's
file with the edits Charon forces; `agent-cards.js` only mounts the shell). One copy of each
pane, in polaris's order: binaries table (Platform / Size / Built / Present) → Build button +
toolchain line → fleet line (`n on v… · n out-of-date · n failed`) with **Upgrade all** →
**Installed agents** slide-in (per-host Upgrade / Reinstall / Remove / Force, over
`/agent-deployments/:id/*`) → old versions + **Clean up** → **Server URL stamped into
agent.conf** → the **auto-upgrade** switch → the auto-build switch (Charon only) → **Cert pin
rotation** (enrollment-pinning.md) → **Code signing (internal CA)**. Each control is hidden or
disabled by the key its own route checks (the `_can*` helpers at the top of the file);
`tests/unit/agentCardWiring.test.ts` renders the card in a vm and pins the order, the wording
polaris uses and the gates. Not carried over from polaris: the host link into an asset panel
(Charon has none) and the Linux privilege-tier column (Charon installs one tier).

1. Preconditions, each a 409 with a full sentence: the agent source is present
   (`getAgentSourceDir()`; `CHARON_AGENT_SRC_DIR` when set is the only place looked), Go is
   installed and at least `GO_MINIMUM` (= the `go` line of `agent/go.mod`; `check:versions`
   and a unit test hold them together), the queue (depth 3) is not full.
2. `go mod download`, then six serial `go build -trimpath -ldflags="-s -w -X main.version=<v>"
   ./cmd/charon-agent` (linux / darwin / windows × amd64 / arm64), into a private
   `data/agents/.build-<id>/`.
3. Optional Windows code signing (`agentSigningService`, jsign; off by default, fail-open —
   a signing failure ships unsigned binaries and raises a warning Event + alert). The keystore
   is either a path the operator typed or one **uploaded** on the card
   (`POST /server-settings/agents/signing/keystore`, multipart, 256 KB cap →
   `agentSigningService → installKeystore()`): written owner-only under
   `src/utils/paths.ts → SIGNING_DIR` (`data/signing/codesign.pfx`, never web-served), opened
   with the supplied password and required to hold a private key BEFORE it replaces the
   installed keystore, then the config is pointed at it with the password sealed. The card
   shows the installed certificate (subject, issuer, expiry, SHA-256) via `keystoreCertInfo()`.
4. SHA-256 per file, files renamed into `data/agents/<version>/`, then `manifest.json` swapped
   atomically. A failed or cancelled build publishes nothing and leaves the previous manifest.
5. Old versions are pruned: kept are the manifest version, every version a live
   `AgentDeployment` reports, and the newest `CHARON_AGENT_KEEP_VERSIONS` (default 3).

Build state is in memory and per process (one active build, finished builds kept an hour).
A host with no Go toolchain degrades to a "Go is not installed" state on the card — never a
boot failure.

**Auto-build** (`src/jobs/autoBuildAgents.ts`, leader-only, one shot 60 s after acquiring the
lock): skipped when there is no source, the manifest is already at `agent/VERSION`, or Setting
`agent.autoBuildOnVersionMismatch` is off; a missing / too-old Go writes a warning Event.

**Auto-upgrade** (ported from polaris; Setting `agent.autoUpgradeOnNewBuild`, **default off**):
after a build has swapped the manifest — never after a failed or cancelled one —
`agentBuildService → runBuild()` starts `agentDeployService → upgradeAllOutdated()` as
`system:auto-upgrade-on-new-build` and writes Event `agent.upgrade_all_auto_kickoff` naming how
many agents started. It is fire-and-forget and inherits upgrade-all's bounds (one `updateMany`,
then `BULK_POOL` = 5 hosts at a time — 2000 agents is hours, never 2000 sessions). Turning it
on is a standing upgrade-all, so `PUT /server-settings/agents/auto-upgrade-setting` carries
upgrade-all's chained gate (`serverSettingsSystem` write + `endpoints` fullwrite). With
auto-build also on, an in-app update that moves `agent/VERSION` rebuilds AND upgrades the fleet
with no further click — that is what the switch means; leave it off for human-initiated
upgrades.

**Toolchain:** the production `Dockerfile` copies Go from a `golang:1.26-trixie` stage and
ships the `agent/` source (and pre-downloads the modules); `deploy/install-rhel.sh` installs
`go-toolset` and warns when it is older than 1.26. Java / jsign are not shipped — signing is
opt-in and the operator provides them.

## Manifest and distribution (`src/services/agentDistService.ts`)

`data/agents/manifest.json`:

```json
{ "version": "0.2.0", "builtAt": "<ISO>", "signed": true,
  "files": [ { "platform": "linux", "arch": "amd64",
               "filename": "charon-agent-linux-amd64", "sha256": "<hex>" } ] }
```

`arch` uses Go's names (`amd64` / `arm64`) and so does `AgentDeployment.arch`. Only files named
in the manifest are served (`GET /agents/binary/:file`, public, rate-limited; the Charon Agent
card lists them) — no path traversal. Only a file WITH a `sha256` is eligible to deploy.

## Push deployment

`src/services/agentDeployService.ts` + `src/services/agentInstallScripts.ts` (pure script
text) + `src/utils/agentUnit.ts` (the systemd unit). Business rule 12. Per host it probes OS /
arch over the pinned SSH or WinRM transport (rule 11), picks the manifest binary
(`selectAgentBinary()`), re-checks its bytes against the manifest digest, mints a single-use
10-minute invitation code, and renders `agent.conf`:

```
server_url        = <script-safe allowlisted URL>
cert_fingerprint  = sha256:<canonical pin>
cert_fingerprints = sha256:<canonical>,sha256:<staged…>
enrollment_token  = <the invitation code>
```

| OS | How it lands |
|---|---|
| Linux | SFTP `agent.bin`, `install.sh`, `agent.conf` (0600) into a private `mktemp -d` dir; `sudo -n bash install.sh <dir> <sha256>` verifies the digest, installs `/usr/local/bin/charon-agent`, creates `/var/lib/charon-agent` 0700 root (refusing a symlink), writes `agent.conf` 0600, writes the unit, `systemctl enable --now` |
| macOS | the same flow; config `/etc/charon-agent/agent.conf`; LaunchDaemon `com.charon.agent` (telemetry + CLI only — no firewall reader) |
| Windows | one PowerShell script (`-EncodedCommand` over WinRM, a staged `-File` over SSH): locks `%ProgramData%\Charon\agent` to SYSTEM + Administrators, downloads the binary over a pinned `SslStream` (any agent pin), checks its SHA-256 against the manifest, installs `%ProgramFiles%\Charon\Agent\charon-agent.exe`, writes `agent.conf`, `New-Service charon-agent` (LocalSystem, Automatic) with `sc.exe failure` restart actions and `failureflag 1` |

**The Linux unit** (`agentUnit.ts → linuxServiceBlock()`), the one deliberate difference from
Polaris's `DynamicUser` unit: `User=root` with `CapabilityBoundingSet=CAP_NET_ADMIN` (nftables
over netlink — reading now, the Charon table later) and nothing else, `NoNewPrivileges`,
`ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `StateDirectory=charon-agent` (0700),
`RuntimeDirectory=charon-agent` (0755 — the CLI sockets set their own modes), no
`RestrictAddressFamilies` (the agent needs INET, UNIX and NETLINK), and **`Restart=always`** —
load-bearing: the agent exits 0 on purpose after saving a rotated pin set (rule 4a), which is
also why the Windows service gets failure actions. The unit text is written only at install /
reinstall; an upgrade swaps the binary.

- **Upgrade** (`unixUpgradeScript()` / `windowsUpgradePs()`): digest verified, binary swapped,
  service restarted, `agent.conf` untouched; refused when the agent is not installed.
- **Uninstall**: removes the service, the binary and the config / state directories, and
  revokes the endpoint's bearer and the unused code.
- **Reinstall** deletes a stale `state.json` so cached tags from a previous enrollment do not
  survive.
- Bulk runs go `BULK_POOL` = 5 hosts at a time.

## Reaching hosts: SSH Deployment, Intune

The SSH Deployment card (Integrations → Agents) generates the ed25519 deployment keypair
(private half sealed in a managed Credential) and the onboarding scripts that make a host
reachable; `src/services/sshOffboardingScript.ts` generates the matching offboarding scripts
(`GET /server-settings/agents/windows-ssh/script?kind=offboarding`), which remove only what
carries the onboarding marker. Intune publishing ships the Windows onboarding pair as an
UNASSIGNED Remediation. These deliver the onboarding script, never the agent — the agent is
always installed by the push above. Azure Arc is the second vehicle (`arcPublishService`, opt-in per Azure Arc integration through
`allowRunCommand`): the card's Azure Arc block lists the integration's machines, the operator
ticks the ones to onboard (nothing is preselected; at most 200 a run), and Charon sends each
the script for its own OS through Arc Run Command. Unlike an Intune Remediation a run command
executes as root / SYSTEM the moment it is created, so the selection is the review step. It
delivers the onboarding script only — the agent is still installed by the push above. The
Azure side needs a role carrying `Microsoft.HybridCompute/machines/runCommands/write` (and
`/read` to see the outcome) on top of Reader.

## Not verified

No install has been run against a real Linux, macOS or Windows host, the Docker image with the
Go stage has not been built, and the pin-rotation restart has not been observed under the
Windows SCM. Human review is required before any of this is deployed.
