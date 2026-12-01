//go:build windows

package posture

import (
	"os"
	"path/filepath"
	"strings"
)

// The Windows probes shell out to PowerShell with a fixed script each, as the
// previous agent did. The service runs as LocalSystem, which these cmdlets
// need. Each script prints exactly "True" or "False"; anything else (cmdlet
// missing on a Server Core / stripped image, access denied) is "unknown".

func psBool(script string) *bool {
	// Absolute path: the service must not resolve PowerShell through PATH.
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	ps := filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	out, ok := run(ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	if !ok {
		return nil
	}
	return parsePSBool(out)
}

func parsePSBool(out string) *bool {
	switch strings.ToLower(strings.TrimSpace(out)) {
	case "true":
		return boolPtr(true)
	case "false":
		return boolPtr(false)
	}
	return nil
}

// diskEncryption: the OS volume is BitLocker-protected and fully encrypted.
func diskEncryption() *bool {
	return psBool(`$ErrorActionPreference='Stop'; $v = Get-BitLockerVolume -MountPoint $env:SystemDrive; [bool]($v.ProtectionStatus -eq 'On' -and $v.VolumeStatus -eq 'FullyEncrypted')`)
}

// antivirus: Microsoft Defender's real-time protection. A third-party product
// that registers with Security Center disables Defender's own engine, so that
// case reads as "unknown" here rather than false — Security Center is not
// queryable on Windows Server, and guessing would be worse.
func antivirus() *bool {
	return psBool(`$ErrorActionPreference='Stop'; $s = Get-MpComputerStatus; if ($s.AMRunningMode -eq 'Passive Mode' -or $s.AMRunningMode -eq 'Not running') { '' } else { [bool]($s.AntivirusEnabled -and $s.RealTimeProtectionEnabled) }`)
}

// firewallFallback: used only when the COM inventory could not answer.
func firewallFallback() *bool {
	return psBool(`$ErrorActionPreference='Stop'; [bool](@(Get-NetFirewallProfile | Where-Object { -not $_.Enabled }).Count -eq 0)`)
}
