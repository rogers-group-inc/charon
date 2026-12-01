//go:build windows

package devicefacts

import "testing"

func TestKindFromProductType(t *testing.T) {
	for in, want := range map[string]string{
		"WinNT":    "workstation",
		"ServerNT": "server",
		"LanmanNT": "server", // a domain controller
		"":         "",
		"Other":    "",
	} {
		if got := kindFromProductType(in); got != want {
			t.Errorf("kindFromProductType(%q) = %q, want %q", in, got, want)
		}
	}
}
