//go:build darwin

package posture

import "strings"

// diskEncryption: FileVault state from fdesetup.
func diskEncryption() *bool {
	out, ok := run("fdesetup", "status")
	if !ok {
		return nil
	}
	return boolPtr(strings.Contains(out, "FileVault is On"))
}

func antivirus() *bool { return nil }

// firewallFallback: macOS has no firewall inventory reader, so ask the
// application firewall directly.
func firewallFallback() *bool {
	out, ok := run("/usr/libexec/ApplicationFirewall/socketfilterfw", "--getglobalstate")
	if !ok {
		return nil
	}
	return boolPtr(strings.Contains(strings.ToLower(out), "enabled"))
}
