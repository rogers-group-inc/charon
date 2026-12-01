//go:build linux

package posture

import "strings"

// diskEncryption: a dm-crypt mapping anywhere in the block-device tree
// (`lsblk` TYPE "crypt") means LUKS or plain dm-crypt is in use.
func diskEncryption() *bool {
	out, ok := run("lsblk", "-rno", "TYPE")
	if !ok {
		return nil
	}
	return boolPtr(hasCryptDevice(out))
}

func hasCryptDevice(lsblkTypes string) bool {
	for _, line := range strings.Split(lsblkTypes, "\n") {
		if strings.TrimSpace(line) == "crypt" {
			return true
		}
	}
	return false
}

// antivirus: Linux has no common registry of endpoint-protection products to
// ask, so the honest answer is "unknown". An operator who requires antivirus
// for compliance scopes that requirement in the posture policy.
func antivirus() *bool { return nil }

// firewallFallback: the nftables inventory is the only reader on Linux.
func firewallFallback() *bool { return nil }
