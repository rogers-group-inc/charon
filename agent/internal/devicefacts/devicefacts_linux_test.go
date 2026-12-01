//go:build linux

package devicefacts

import (
	"strings"
	"testing"
)

func TestKindFrom(t *testing.T) {
	cases := []struct {
		target string
		dm     bool
		want   string
	}{
		{"graphical.target\n", true, "workstation"},
		// Debian / Ubuntu servers default to graphical.target with no desktop.
		{"graphical.target\n", false, "server"},
		{"multi-user.target", false, "server"},
		// A display manager installed on a host that does not boot to it.
		{"multi-user.target", true, "server"},
		{"rescue.target", false, "server"},
		{"", true, ""},
	}
	for _, c := range cases {
		if got := kindFrom(c.target, c.dm); got != c.want {
			t.Errorf("kindFrom(%q, %v) = %q, want %q", c.target, c.dm, got, c.want)
		}
	}
}

func TestRhsmHostIsSatellite(t *testing.T) {
	for in, want := range map[string]bool{
		"[server]\nhostname = satellite.corp.example.test\n":                          true,
		"[server]\nhostname = subscription.rhsm.redhat.com\n":                         false,
		"[server]\n# hostname = satellite.corp.example.test\nhostname =\n":            false,
		"[rhsm]\nhostname = cdn.example.test\n[server]\nport = 443\n":                 false,
		"[rhsm]\nbaseurl = x\n[server]\nhostname=SAT.corp.example.test\nport = 443\n": true,
		"": false,
	} {
		if got := rhsmHostIsSatellite(strings.NewReader(in)); got != want {
			t.Errorf("rhsmHostIsSatellite(%q) = %v, want %v", in, got, want)
		}
	}
}
