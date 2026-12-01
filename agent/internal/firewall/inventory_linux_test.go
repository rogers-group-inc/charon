//go:build linux

package firewall

import (
	"bytes"
	"strings"
	"testing"

	"github.com/google/nftables"
)

func TestFiltersInbound(t *testing.T) {
	cases := []struct {
		name   string
		tables []Table
		want   bool
	}{
		{"no tables", nil, false},
		{"empty accept-all input chain", []Table{{Chains: []Chain{{Hook: "input", Policy: "accept"}}}}, false},
		{"input chain with rules", []Table{{Chains: []Chain{{Hook: "input", Policy: "accept", Rules: 3}}}}, true},
		{"drop-by-default input chain", []Table{{Chains: []Chain{{Hook: "input", Policy: "drop"}}}}, true},
		{"rules only on output", []Table{{Chains: []Chain{{Hook: "output", Policy: "accept", Rules: 9}}}}, false},
		{"rules only in a regular chain", []Table{{Chains: []Chain{{Name: "helper", Rules: 9}}}}, false},
	}
	for _, c := range cases {
		if got := filtersInbound(c.tables); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

// An unreadable ruleset is "unknown" — never "no firewall".
func TestFinishLinuxLeavesUnknownWhenNothingCouldBeRead(t *testing.T) {
	inv := finishLinux(&Inventory{}, false)
	if inv.Enabled != nil {
		t.Fatalf("Enabled = %v, want nil", *inv.Enabled)
	}
	inv = finishLinux(&Inventory{Frontend: "firewalld"}, false)
	if inv.Enabled == nil || !*inv.Enabled {
		t.Fatal("an active firewalld must read as enabled even when the ruleset is unreadable")
	}
	inv = finishLinux(&Inventory{}, true)
	if inv.Enabled == nil || *inv.Enabled {
		t.Fatal("a readable, empty ruleset must read as not filtering")
	}
}

func TestParseUfwEnabled(t *testing.T) {
	for in, want := range map[string]bool{
		"ENABLED=yes\n":                    true,
		"# comment\nENABLED=\"yes\"\n":     true,
		"ENABLED=no\n":                     false,
		"#ENABLED=yes\nLOGLEVEL=low\n":     false,
		"":                                 false,
		"LOGLEVEL=low\n  ENABLED = YES \n": true,
	} {
		if got := parseUfwEnabled(strings.NewReader(in)); got != want {
			t.Errorf("parseUfwEnabled(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestHookAndFamilyNames(t *testing.T) {
	if got := hookName(nftables.TableFamilyINet, 1); got != "input" {
		t.Errorf("inet hook 1 = %q", got)
	}
	if got := hookName(nftables.TableFamilyNetdev, 0); got != "ingress" {
		t.Errorf("netdev hook 0 = %q", got)
	}
	if got := hookName(nftables.TableFamilyIPv4, 99); got != "hook-99" {
		t.Errorf("unknown hook = %q", got)
	}
	if got := familyName(nftables.TableFamilyINet); got != "inet" {
		t.Errorf("family = %q", got)
	}
}

func TestLimitedWriterCapsOutput(t *testing.T) {
	var buf bytes.Buffer
	lw := &limitedWriter{w: &buf, left: 10}
	for i := 0; i < 5; i++ {
		// It must keep accepting writes (so the child process never blocks on
		// a full pipe) while keeping only the first `left` bytes.
		if n, err := lw.Write([]byte("abcdef")); n != 6 || err != nil {
			t.Fatalf("write %d: n=%d err=%v", i, n, err)
		}
	}
	if buf.String() != "abcdefabcd" {
		t.Fatalf("kept %q", buf.String())
	}
}
