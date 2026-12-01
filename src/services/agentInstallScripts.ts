/**
 * src/services/agentInstallScripts.ts — what a push deployment runs on a host.
 *
 * Ported from polaris's agentInstallService script bodies: Charon installs the
 * same thing polaris does — ONE bare Go binary, an `agent.conf` and a service
 * definition — so the scripts are polaris's, renamed, with Charon's unit
 * (utils/agentUnit.ts) and Charon's stricter digest rule on Windows.
 *
 *   Linux    /usr/local/bin/charon-agent  + /var/lib/charon-agent/agent.conf
 *            + /etc/systemd/system/charon-agent.service (root, bounded caps)
 *   macOS    /usr/local/bin/charon-agent  + /etc/charon-agent/agent.conf
 *            + /Library/LaunchDaemons/com.charon.agent.plist
 *   Windows  %ProgramFiles%\Charon\Agent\charon-agent.exe
 *            + %ProgramData%\Charon\agent\agent.conf
 *            + the `charon-agent` service (LocalSystem), restart-on-failure
 *
 * The enrollment credential rides in `agent.conf` as `enrollment_token`: a
 * single-use, 10-minute invitation code minted for this run. The file is
 * written root / SYSTEM + Administrators only (business rule 12); the agent
 * swaps the code for its bearer on first start and rewrites the file without
 * it. An UPGRADE swaps the binary only — agent.conf (bearer + pins) is never
 * touched, so the agent reconnects with the same identity.
 *
 * Unix scripts run from this run's private staging directory
 * (utils/remoteStaging.ts): $1 is the directory, $2 the binary's SHA-256,
 * checked before anything is installed. Windows downloads the binary from this
 * server over HTTPS, accepting ONLY a certificate whose leaf SHA-256 is one of
 * the agent pins (never the system roots), and then — stricter than polaris,
 * which trusts the pinned channel alone — checks the file's SHA-256 against
 * the manifest before it is installed.
 *
 * Every value substituted into a script is allowlisted here (URL, pins, file
 * name, digest, base64) — a script is never built from an unchecked string.
 * Pure: no I/O.
 */

import { AppError } from "../utils/errors.js";
import { STAGED_SCRIPT_PRELUDE } from "../utils/remoteStaging.js";
import { assertScriptSafeServerUrl } from "../utils/agentServerUrl.js";
import { AGENT_BINARY_PATH, AGENT_CONF_PATH, AGENT_STATE_DIR, AGENT_UNIT_NAME, linuxUnitFile } from "../utils/agentUnit.js";

export type AgentOsPlatform = "windows" | "linux" | "darwin";
export type AgentTransport = "ssh" | "winrm";
/** The Go architectures the server builds the agent for. */
export type AgentArch = "amd64" | "arm64";

export const AGENT_OS_PLATFORMS: readonly AgentOsPlatform[] = ["windows", "linux", "darwin"];
export const AGENT_ARCHES: readonly AgentArch[] = ["amd64", "arm64"];

export const AGENT_PRODUCT_NAME = "Charon Agent";
/** The Windows service name — agent/cmd/charon-agent/service_windows.go registers under it. */
export const AGENT_SERVICE_NAME = AGENT_UNIT_NAME;

/** Where agent.conf lives, per OS (agent/internal/config/config.go DefaultPath). */
export const AGENT_CONF_PATHS: Record<AgentOsPlatform, string> = {
  linux: AGENT_CONF_PATH,
  darwin: "/etc/charon-agent/agent.conf",
  windows: "%ProgramData%\\Charon\\agent\\agent.conf",
};

/** The file the server builds for a platform: `charon-agent-<os>-<arch>[.exe]`. */
export function agentBinaryFilename(os: AgentOsPlatform, arch: AgentArch): string {
  return `charon-agent-${os}-${arch}${os === "windows" ? ".exe" : ""}`;
}

/** Normalize a `uname -m` / PROCESSOR_ARCHITECTURE answer to the Go arch names the manifest uses. */
export function normalizeArch(raw: string | null | undefined): string | null {
  const a = String(raw ?? "").trim().toLowerCase();
  if (!a) return null;
  if (a === "x86_64" || a === "amd64" || a === "x64") return "amd64";
  if (a === "aarch64" || a === "arm64") return "arm64";
  if (a === "i386" || a === "i686" || a === "x86") return "386";
  return a.replace(/[^a-z0-9_]/g, "") || null;
}

export interface ManifestFile {
  platform: string;
  arch: string;
  filename: string;
  sha256?: string;
}

/**
 * Pick the agent binary for a host. Push deploy REQUIRES a SHA-256 in the
 * manifest — a binary without one is never selected — and the file name must
 * be exactly the one the build produces for that platform, so a hand-edited
 * manifest cannot make a deployment install some other file. A host whose
 * architecture could not be probed gets nothing rather than a guess.
 */
export function selectAgentBinary(
  files: readonly ManifestFile[],
  host: { os: AgentOsPlatform; arch: string | null },
): ManifestFile | null {
  const arch = normalizeArch(host.arch);
  if (!arch || !(AGENT_ARCHES as readonly string[]).includes(arch)) return null;
  const want = agentBinaryFilename(host.os, arch as AgentArch);
  return files.find((f) =>
    f.filename === want && f.platform === host.os && normalizeArch(f.arch) === arch &&
    typeof f.sha256 === "string" && SHA256_RE.test(f.sha256.toLowerCase())) ?? null;
}

// ─── Allowlists for script substitutions ────────────────────────────────────

const PIN_RE = /^[0-9a-f]{64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BINARY_FILENAME_RE = /^charon-agent-(?:linux|darwin|windows)-(?:amd64|arm64)(?:\.exe)?$/;
const B64_RE = /^[A-Za-z0-9+/=]+$/;
/** An invitation code as invitationCodeService mints it: URL-safe token characters only. */
const ENROLLMENT_CODE_RE = /^[A-Za-z0-9_.~-]{8,256}$/;

/** Bare lowercase-hex pins, as certPinService.getAgentCertPins() returns them. */
export function assertPins(pins: readonly string[]): string[] {
  const out = pins.map((p) => String(p).trim().toLowerCase());
  if (out.length === 0) throw new AppError(409, "No agent certificate pin is set — set one under Server Settings → Web Server before deploying agents");
  for (const p of out) if (!PIN_RE.test(p)) throw new AppError(500, "Invalid agent certificate pin");
  return out;
}

export function assertBinaryFilename(name: string): string {
  if (!BINARY_FILENAME_RE.test(name)) throw new AppError(500, `"${name}" is not an agent binary name the server builds`);
  return name;
}

export function assertSha256(digest: string): string {
  const d = String(digest).toLowerCase();
  if (!SHA256_RE.test(d)) throw new AppError(500, "Invalid agent binary SHA-256");
  return d;
}

// ─── agent.conf ─────────────────────────────────────────────────────────────

export interface AgentConfInput {
  serverUrl: string;
  /** Server leaf-certificate SHA-256 pins, bare hex (canonical first, then staged). */
  pins: readonly string[];
  /** The single-use invitation code this run minted. */
  enrollmentCode: string;
}

/**
 * The agent.conf a fresh install starts from (agent/internal/config/config.go
 * reads it). The server's API speaks bare-hex pins; the file carries them the
 * way the agent's TLS verifier expects, `sha256:<hex>`. Both pin keys are
 * written: `cert_fingerprint` is the canonical pin, `cert_fingerprints` the
 * whole set (canonical + staged), so an agent installed mid-rotation trusts
 * the incoming certificate from its first handshake. No `agent_id` — the
 * agent fills it in from /enroll.
 */
export function renderAgentConf(input: AgentConfInput): string {
  const serverUrl = assertScriptSafeServerUrl(input.serverUrl);
  const pins = assertPins(input.pins).map((p) => `sha256:${p}`);
  if (!ENROLLMENT_CODE_RE.test(input.enrollmentCode)) throw new AppError(500, "The enrollment code contains characters not allowed in agent.conf");
  return [
    "# Charon Agent configuration. Written by the Charon server at install",
    "# time and rewritten by the agent on enrollment. Do not edit by hand.",
    `server_url        = ${serverUrl}`,
    `cert_fingerprint  = ${pins[0]}`,
    `cert_fingerprints = ${pins.join(",")}`,
    `enrollment_token  = ${input.enrollmentCode}`,
    "",
  ].join("\n");
}

// ─── Linux / macOS (staged, run as root via sudo -n) ────────────────────────

const DARWIN_PLIST = "/Library/LaunchDaemons/com.charon.agent.plist";
const DARWIN_CONF_DIR = "/etc/charon-agent";
const DARWIN_LOG = "/var/log/charon-agent.log";

/**
 * The Linux install script. Staged next to it: `agent.bin` and `agent.conf`.
 *
 * agent.conf lives in the unit's StateDirectory (/var/lib/charon-agent, 0700
 * root) rather than /etc: ProtectSystem=strict makes /etc read-only to the
 * agent, and it must rewrite the file once it has its bearer.
 */
function linuxInstallScript(): string {
  return `#!/usr/bin/env bash
# ${AGENT_PRODUCT_NAME} installer for Linux (systemd). Run as root via sudo -n.
set -euo pipefail

${STAGED_SCRIPT_PRELUDE}
BIN_SRC="\${STAGE_DIR}/agent.bin"
CONF_SRC="\${STAGE_DIR}/agent.conf"
verify_sha256 "\${BIN_SRC}" "\${2:?expected agent binary SHA-256}"
[ -f "\${CONF_SRC}" ] && [ ! -L "\${CONF_SRC}" ] || { echo "agent.conf missing from the staging directory" >&2; exit 1; }
BIN_DST=${AGENT_BINARY_PATH}
CONF_DIR=${AGENT_STATE_DIR}
CONF_DST=\${CONF_DIR}/agent.conf
UNIT=/etc/systemd/system/${AGENT_UNIT_NAME}.service

command -v systemctl >/dev/null 2>&1 || { echo "systemd is required (systemctl not found)" >&2; exit 1; }

# Stop any existing install so a reinstall is idempotent.
systemctl stop ${AGENT_UNIT_NAME} 2>/dev/null || true

install -m 0755 -o root -g root "\${BIN_SRC}" "\${BIN_DST}"

# The config holds the enrollment code now and the bearer later: a root-only
# directory, the file 0600 root. Refuse a symlink where the directory should
# be — a reinstall must not be steered into writing somewhere else.
if [ -L "\${CONF_DIR}" ]; then echo "\${CONF_DIR} is a link — refusing" >&2; exit 1; fi
install -d -m 0700 -o root -g root "\${CONF_DIR}"
# A reinstall starts clean: the old bearer was for the old enrollment, and the
# cached tags / policies belonged to it.
rm -f "\${CONF_DIR}/state.json"
install -m 0600 -o root -g root "\${CONF_SRC}" "\${CONF_DST}"

cat > "\${UNIT}" <<'UNIT'
${linuxUnitFile()}UNIT
chmod 0644 "\${UNIT}"

systemctl daemon-reload
systemctl enable ${AGENT_UNIT_NAME}
systemctl start  ${AGENT_UNIT_NAME}

# The staged copies (one of them holds the enrollment code) are done with.
rm -f "\${BIN_SRC}" "\${CONF_SRC}"

echo "${AGENT_PRODUCT_NAME} installed and started"
`;
}

function darwinInstallScript(): string {
  return `#!/usr/bin/env bash
# ${AGENT_PRODUCT_NAME} installer for macOS (launchd). Run as root via sudo -n.
set -euo pipefail

${STAGED_SCRIPT_PRELUDE}
BIN_SRC="\${STAGE_DIR}/agent.bin"
CONF_SRC="\${STAGE_DIR}/agent.conf"
verify_sha256 "\${BIN_SRC}" "\${2:?expected agent binary SHA-256}"
[ -f "\${CONF_SRC}" ] && [ ! -L "\${CONF_SRC}" ] || { echo "agent.conf missing from the staging directory" >&2; exit 1; }
BIN_DST=${AGENT_BINARY_PATH}
CONF_DIR=${DARWIN_CONF_DIR}
CONF_DST=\${CONF_DIR}/agent.conf
PLIST=${DARWIN_PLIST}

# Stop + unload any existing install so a reinstall is idempotent.
if [ -f "\${PLIST}" ]; then
  launchctl unload "\${PLIST}" 2>/dev/null || true
fi

install -d -m 0755 -o root -g wheel /usr/local/bin
install -m 0755 -o root -g wheel "\${BIN_SRC}" "\${BIN_DST}"
if [ -L "\${CONF_DIR}" ]; then echo "\${CONF_DIR} is a link — refusing" >&2; exit 1; fi
install -d -m 0700 -o root -g wheel "\${CONF_DIR}"
rm -f "\${CONF_DIR}/state.json"
install -m 0600 -o root -g wheel "\${CONF_SRC}" "\${CONF_DST}"

cat > "\${PLIST}" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>           <string>com.charon.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${AGENT_BINARY_PATH}</string>
    <string>-conf</string>
    <string>${DARWIN_CONF_DIR}/agent.conf</string>
  </array>
  <key>RunAtLoad</key>       <true/>
  <key>KeepAlive</key>       <true/>
  <key>StandardOutPath</key> <string>${DARWIN_LOG}</string>
  <key>StandardErrorPath</key> <string>${DARWIN_LOG}</string>
</dict>
</plist>
PLIST

chmod 0644 "\${PLIST}"
launchctl load "\${PLIST}"

rm -f "\${BIN_SRC}" "\${CONF_SRC}"

echo "${AGENT_PRODUCT_NAME} installed and started"
`;
}

/** The Linux / macOS install script. Staged beside it: `agent.bin`, `agent.conf`. */
export function unixInstallScript(os: "linux" | "darwin"): string {
  return os === "linux" ? linuxInstallScript() : darwinInstallScript();
}

/**
 * The Linux / macOS upgrade script. Staged beside it: `agent.new`. Replaces
 * the binary in place and restarts the service; agent.conf is not touched.
 */
export function unixUpgradeScript(os: "linux" | "darwin"): string {
  const head = `#!/usr/bin/env bash
# ${AGENT_PRODUCT_NAME} upgrader. Run as root via sudo -n. Replaces the binary
# in place; leaves agent.conf (the bearer + certificate pins) untouched so the
# agent reconnects with the same identity.
set -euo pipefail

${STAGED_SCRIPT_PRELUDE}
BIN_NEW="\${STAGE_DIR}/agent.new"
verify_sha256 "\${BIN_NEW}" "\${2:?expected agent binary SHA-256}"
BIN_DST=${AGENT_BINARY_PATH}
`;
  if (os === "linux") {
    return `${head}
[ -f /etc/systemd/system/${AGENT_UNIT_NAME}.service ] || { echo "${AGENT_PRODUCT_NAME} is not installed on this host — upgrade refused; install it instead" >&2; exit 1; }
systemctl stop ${AGENT_UNIT_NAME} || true
install -m 0755 -o root -g root "\${BIN_NEW}" "\${BIN_DST}"
systemctl start ${AGENT_UNIT_NAME}
rm -f "\${BIN_NEW}"
echo "${AGENT_PRODUCT_NAME} upgraded"
`;
  }
  return `${head}PLIST=${DARWIN_PLIST}

[ -f "\${PLIST}" ] || { echo "${AGENT_PRODUCT_NAME} is not installed on this host — upgrade refused; install it instead" >&2; exit 1; }
launchctl unload "\${PLIST}" 2>/dev/null || true
install -m 0755 -o root -g wheel "\${BIN_NEW}" "\${BIN_DST}"
launchctl load "\${PLIST}"
rm -f "\${BIN_NEW}"
echo "${AGENT_PRODUCT_NAME} upgraded"
`;
}

/** The Linux / macOS uninstall script (no staged files besides itself). Idempotent. */
export function unixUninstallScript(os: "linux" | "darwin"): string {
  const body = os === "linux"
    ? `systemctl stop    ${AGENT_UNIT_NAME} 2>/dev/null || true
systemctl disable ${AGENT_UNIT_NAME} 2>/dev/null || true
# Remove the agent's own firewall table (host enforcement). The agent leaves it
# in place when it stops, on purpose — a restart must not open the host — so
# an uninstall has to take it out, or the host keeps rules nothing manages.
# Only the "inet charon" table is ever touched.
${AGENT_BINARY_PATH} firewall clear 2>/dev/null || nft delete table inet charon 2>/dev/null || true
rm -f /etc/systemd/system/${AGENT_UNIT_NAME}.service
systemctl daemon-reload || true

# agent.conf (the bearer) and the state cache; the runtime directory holding
# the CLI sockets goes with the unit, but remove it in case it was left.
rm -rf ${AGENT_STATE_DIR} /run/${AGENT_UNIT_NAME}
rm -f  ${AGENT_BINARY_PATH}`
    : `PLIST=${DARWIN_PLIST}
if [ -f "\${PLIST}" ]; then
  launchctl unload "\${PLIST}" 2>/dev/null || true
  rm -f "\${PLIST}"
fi

rm -rf ${DARWIN_CONF_DIR} /var/run/${AGENT_UNIT_NAME}
rm -f  ${AGENT_BINARY_PATH}
rm -f  ${DARWIN_LOG}`;
  return `#!/usr/bin/env bash
# ${AGENT_PRODUCT_NAME} uninstaller. Idempotent — missing files are ignored.
set -euo pipefail
${STAGED_SCRIPT_PRELUDE}
${body}
echo "${AGENT_PRODUCT_NAME} removed"
`;
}

/** The read-only probe run before an install: kernel name and machine architecture. */
export const UNIX_PROBE_COMMAND = "uname -s; uname -m";

export interface UnixProbe {
  os: "linux" | "darwin" | null;
  arch: string | null;
}

export function parseUnixProbe(stdout: string): UnixProbe {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const kernel = (lines[0] ?? "").toLowerCase();
  return {
    os: kernel === "linux" ? "linux" : kernel === "darwin" ? "darwin" : null,
    arch: normalizeArch(lines[1]),
  };
}

// ─── Windows (PowerShell, over WinRM -EncodedCommand or SSH -File) ──────────

/** The probe for a Windows host: machine architecture. */
export const WINDOWS_PROBE_PS = "$a = $env:PROCESSOR_ARCHITEW6432; if (-not $a) { $a = $env:PROCESSOR_ARCHITECTURE }; Write-Output $a";

// Cert-pinned HTTPS download via a raw SslStream + HTTP/1.1, ported from
// polaris's Invoke-PolarisPinnedDownload (Invoke-WebRequest under Windows
// PowerShell 5.1 couples pin validation to a process-global callback and
// misbehaves when launched non-interactively over OpenSSH). Charon: the pin is
// the bare lowercase-hex SHA-256 of the leaf DER, and ANY of the agent pins
// (canonical or staged) is accepted, so a deploy during a rotation works.
const PS_PINNED_DOWNLOAD_FN = `
function Invoke-CharonPinnedDownload {
  param([string]$Url, [string]$OutFile, [string[]]$ExpectedPins)

  $uri = [System.Uri]$Url
  $port = if ($uri.Port -gt 0) { $uri.Port } else { 443 }
  $script:_CharonPinObserved = ''
  $script:_CharonPinMatches  = $false

  $tcp = New-Object System.Net.Sockets.TcpClient
  $tcp.Connect($uri.Host, $port)
  try {
    $callback = {
      param($snd, $cert, $chain, $errors)
      $der = $cert.GetRawCertData()
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        $hash = $sha.ComputeHash($der)
        $hex = -join ($hash | ForEach-Object { $_.ToString('x2') })
        $script:_CharonPinObserved = $hex
        $script:_CharonPinMatches  = ($ExpectedPins -contains $hex)
        return $script:_CharonPinMatches
      } finally { $sha.Dispose() }
    }

    $ssl = New-Object System.Net.Security.SslStream($tcp.GetStream(), $false, $callback)
    try {
      $protocols = [System.Security.Authentication.SslProtocols]::Tls12
      try { $protocols = $protocols -bor [System.Security.Authentication.SslProtocols]::Tls13 } catch {}
      try {
        $ssl.AuthenticateAsClient($uri.Host, $null, $protocols, $false)
      } catch {
        if ($script:_CharonPinObserved -ne '' -and -not $script:_CharonPinMatches) {
          throw "Certificate pin mismatch: the server presented $script:_CharonPinObserved"
        }
        throw
      }
      if (-not $script:_CharonPinMatches) {
        throw "Certificate pin mismatch: the server presented $script:_CharonPinObserved"
      }

      $req = "GET $($uri.PathAndQuery) HTTP/1.1\`r\`nHost: $($uri.Host)\`r\`nUser-Agent: charon-agent-install\`r\`nAccept: */*\`r\`nConnection: close\`r\`n\`r\`n"
      $reqBytes = [System.Text.Encoding]::ASCII.GetBytes($req)
      $ssl.Write($reqBytes, 0, $reqBytes.Length)
      $ssl.Flush()

      # Read headers byte-by-byte until CRLF CRLF — a StreamReader would buffer
      # past the header/body boundary and eat binary body bytes.
      $hdr = New-Object System.Collections.ArrayList
      $state = 0
      while ($true) {
        $b = $ssl.ReadByte()
        if ($b -lt 0) { throw "Connection closed before headers complete" }
        [void]$hdr.Add([byte]$b)
        if     ($state -eq 0 -and $b -eq 13) { $state = 1 }
        elseif ($state -eq 1 -and $b -eq 10) { $state = 2 }
        elseif ($state -eq 2 -and $b -eq 13) { $state = 3 }
        elseif ($state -eq 3 -and $b -eq 10) { break }
        else { $state = 0 }
      }
      $headers = [System.Text.Encoding]::ASCII.GetString($hdr.ToArray())

      if ($headers -notmatch '^HTTP/1\\.\\d\\s+(\\d{3})\\s') {
        $preview = $headers.Substring(0, [Math]::Min(200, $headers.Length))
        throw "Bad HTTP response from $Url : $preview"
      }
      $status = [int]$Matches[1]
      if ($status -ne 200) { throw "HTTP $status fetching $Url" }

      $contentLength = $null
      foreach ($line in ($headers -split "\`r\`n")) {
        if ($line -match '^Content-Length:\\s*(\\d+)\\s*$') {
          $contentLength = [int64]$Matches[1]
        }
      }
      if ($null -eq $contentLength) { throw "Server omitted Content-Length on $Url" }

      $fs = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
      try {
        $buf = New-Object byte[] 65536
        $remaining = $contentLength
        while ($remaining -gt 0) {
          $toRead = [int][Math]::Min($buf.Length, $remaining)
          $n = $ssl.Read($buf, 0, $toRead)
          if ($n -le 0) { throw "Connection closed before body complete ($remaining bytes missing)" }
          $fs.Write($buf, 0, $n)
          $remaining -= $n
        }
      } finally { $fs.Close() }
    } finally { $ssl.Dispose() }
  } finally { $tcp.Close() }
}
`;

// Shared paths. The service runs `charon-agent.exe -conf <confPath>`.
const PS_PATHS = `
$installDir = Join-Path $env:ProgramFiles 'Charon\\Agent'
$confDir    = Join-Path $env:ProgramData  'Charon\\agent'
$binaryPath = Join-Path $installDir '${AGENT_SERVICE_NAME}.exe'
$newPath    = Join-Path $installDir '${AGENT_SERVICE_NAME}.new.exe'
$confPath   = Join-Path $confDir    'agent.conf'
`;

// Lock %ProgramData%\\Charon and \\agent to SYSTEM + Administrators BEFORE
// anything secret lands there: ProgramData lets every local user create
// folders, so a pre-created directory owned by that user — or a window between
// writing the file and fixing its ACL — would hand them the enrollment code
// and, later, the bearer. Ownership goes to Administrators, inherited and
// existing entries are dropped, on the parent too so the folder cannot be
// swapped. SIDs, not names: the names are localized.
const PS_LOCK_CONF_DIR = `
New-Item -ItemType Directory -Force -Path $confDir | Out-Null
foreach ($d in @((Split-Path -Parent $confDir), $confDir)) {
  & icacls.exe $d /setowner '*S-1-5-32-544' /T /C /Q | Out-Null
  & icacls.exe $d /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "could not restrict the ACL on $d" }
  # Whatever was already inside now inherits only that.
  & icacls.exe (Join-Path $d '*') /reset /T /C /Q 2>$null | Out-Null
}
`;

// Download to a .new.exe beside the target, check its SHA-256 against the
// manifest, and only then let the caller move it into place. A mismatch
// deletes the download: nothing unverified is ever left where the service
// could start it.
const PS_DOWNLOAD_VERIFIED = `
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Remove-Item -Force -LiteralPath $newPath -ErrorAction SilentlyContinue
Invoke-CharonPinnedDownload -Url ($serverUrl + '/api/v1/agents/binary/' + $file) -OutFile $newPath -ExpectedPins $pins
$got = (Get-FileHash -Algorithm SHA256 -LiteralPath $newPath).Hash.ToLower()
if ($got -ne $sha) {
  Remove-Item -Force -LiteralPath $newPath -ErrorAction SilentlyContinue
  throw "Agent binary SHA-256 mismatch (expected $sha, got $got) - refusing to install"
}
`;

export interface WindowsBinaryParams {
  serverUrl: string;
  pins: readonly string[];
  filename: string;
  sha256: string;
}

export interface WindowsInstallParams extends WindowsBinaryParams {
  /** The rendered agent.conf (renderAgentConf). */
  agentConf: string;
}

function psHeader(p: WindowsBinaryParams): string {
  const serverUrl = assertScriptSafeServerUrl(p.serverUrl);
  const pins = assertPins(p.pins).join(",");
  const filename = assertBinaryFilename(p.filename);
  if (!filename.includes("-windows-")) throw new AppError(500, `"${filename}" is not a Windows agent binary`);
  const sha = assertSha256(p.sha256);
  return `$ErrorActionPreference = 'Stop'
${PS_PINNED_DOWNLOAD_FN}
$serverUrl = '${serverUrl}'
$pins      = '${pins}'.Split(',')
$file      = '${filename}'
$sha       = '${sha}'
${PS_PATHS}`;
}

/** The Windows install PowerShell. Every substitution is allowlisted. */
export function windowsInstallPs(p: WindowsInstallParams): string {
  const confB64 = Buffer.from(p.agentConf, "utf8").toString("base64");
  if (!B64_RE.test(confB64)) throw new AppError(500, "Invalid agent.conf encoding");
  return `${psHeader(p)}
$confB64   = '${confB64}'
${PS_LOCK_CONF_DIR}
${PS_DOWNLOAD_VERIFIED}
# Stop + remove any existing install so a reinstall is idempotent.
$svc = Get-Service -Name '${AGENT_SERVICE_NAME}' -ErrorAction SilentlyContinue
if ($svc) {
  if ($svc.Status -ne 'Stopped') { Stop-Service -Name '${AGENT_SERVICE_NAME}' -Force -ErrorAction SilentlyContinue }
  & sc.exe delete ${AGENT_SERVICE_NAME} | Out-Null
  # sc.exe is async — give it a moment to release the binary lock.
  Start-Sleep -Seconds 2
}
Move-Item -Force -LiteralPath $newPath -Destination $binaryPath

# Write agent.conf from the embedded base64, into the directory locked above
# (so the temp file is never readable by a plain user), then pin the file's
# own ACL too. A reinstall starts clean: drop the previous enrollment's cache.
Remove-Item -Force -LiteralPath (Join-Path $confDir 'state.json') -ErrorAction SilentlyContinue
$tmpConf = "$confPath.tmp"
Remove-Item -Force -LiteralPath $tmpConf -ErrorAction SilentlyContinue
[IO.File]::WriteAllBytes($tmpConf, [Convert]::FromBase64String($confB64))
Move-Item -Force -LiteralPath $tmpConf -Destination $confPath
& icacls.exe $confPath /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "could not restrict the ACL on $confPath" }

# Register the Windows service (LocalSystem). New-Service rather than WMI,
# which is DCOM-based and deprecated in PowerShell 7+.
New-Service -Name '${AGENT_SERVICE_NAME}' \`
            -DisplayName '${AGENT_PRODUCT_NAME}' \`
            -Description 'Charon ZTNA endpoint agent.' \`
            -BinaryPathName ('"' + $binaryPath + '" -conf "' + $confPath + '"') \`
            -StartupType Automatic | Out-Null

# Recovery actions: restart after any exit the service did not report as a
# clean stop. The agent exits on purpose after saving a rotated certificate-pin
# set and relies on this restart to come back with the new pins.
& sc.exe failure ${AGENT_SERVICE_NAME} reset= 86400 actions= restart/5000/restart/5000/restart/10000 | Out-Null
& sc.exe failureflag ${AGENT_SERVICE_NAME} 1 | Out-Null

Start-Service -Name '${AGENT_SERVICE_NAME}'

Write-Host '${AGENT_PRODUCT_NAME} installed and started'
`;
}

/** The Windows upgrade PowerShell: swap the binary, keep agent.conf. */
export function windowsUpgradePs(p: WindowsBinaryParams): string {
  return `${psHeader(p)}
if (-not (Test-Path -LiteralPath $binaryPath)) {
  throw "${AGENT_PRODUCT_NAME} is not installed at $installDir - upgrade refused. Install it instead."
}
${PS_DOWNLOAD_VERIFIED}
# Stop the service, swap the binary, start it again. agent.conf is untouched,
# so the new binary keeps the same bearer and certificate pins.
$svc = Get-Service -Name '${AGENT_SERVICE_NAME}' -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -ne 'Stopped') { Stop-Service -Name '${AGENT_SERVICE_NAME}' -Force }
# Brief wait so the service truly releases the binary lock.
Start-Sleep -Seconds 1
Move-Item -Force -LiteralPath $newPath -Destination $binaryPath
Start-Service -Name '${AGENT_SERVICE_NAME}'

Write-Host '${AGENT_PRODUCT_NAME} upgraded'
`;
}

/** The Windows uninstall PowerShell: remove the service, the binary and the config. Idempotent. */
export function windowsUninstallPs(): string {
  return `$ErrorActionPreference = 'Continue'
${PS_PATHS}
$svc = Get-Service -Name '${AGENT_SERVICE_NAME}' -ErrorAction SilentlyContinue
if ($svc) {
  if ($svc.Status -ne 'Stopped') { Stop-Service -Name '${AGENT_SERVICE_NAME}' -Force -ErrorAction SilentlyContinue }
  & sc.exe delete ${AGENT_SERVICE_NAME} | Out-Null
  Start-Sleep -Seconds 2
}

if (Test-Path -LiteralPath $installDir) { Remove-Item -Recurse -Force -LiteralPath $installDir }
# agent.conf holds the bearer: the config directory goes too.
if (Test-Path -LiteralPath $confDir)    { Remove-Item -Recurse -Force -LiteralPath $confDir }

Write-Host '${AGENT_PRODUCT_NAME} removed'
exit 0
`;
}
