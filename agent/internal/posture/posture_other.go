//go:build !linux && !darwin && !windows

package posture

func diskEncryption() *bool   { return nil }
func antivirus() *bool        { return nil }
func firewallFallback() *bool { return nil }
