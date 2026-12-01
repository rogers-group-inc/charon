package firewall

import "testing"

// The ownership boundary: the agent will only ever write objects this
// accepts, so it must not match a host object that merely starts the same.
func TestIsOwnedName(t *testing.T) {
	for name, want := range map[string]bool{
		"charon":           true,
		"Charon":           true,
		"charon-web":       true,
		"CHARON-Web-Tier":  true,
		" charon-db ":      true,
		"charonx":          false,
		"charon_web":       false,
		"my-charon-rule":   false,
		"":                 false,
		"firewalld":        false,
		"Remote Desktop":   false,
		"charon.something": false,
	} {
		if got := IsOwnedName(name); got != want {
			t.Errorf("IsOwnedName(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestProtocolName(t *testing.T) {
	for n, want := range map[int]string{6: "tcp", 17: "udp", 1: "icmp", 58: "icmpv6", 256: "any", 89: "proto-89", -1: ""} {
		if got := ProtocolName(n); got != want {
			t.Errorf("ProtocolName(%d) = %q, want %q", n, got, want)
		}
	}
}

// New must always hand back a reader, and reading must never fail the caller
// — on a host where the firewall cannot be read the answer is an inventory
// with notes and Enabled left unknown.
func TestInventoryNeverPanicsOrErrors(t *testing.T) {
	inv, err := New().Inventory()
	if err != nil {
		t.Fatalf("Inventory returned an error: %v", err)
	}
	if inv == nil || inv.Platform == "" || inv.Backend == "" {
		t.Fatalf("got %+v", inv)
	}
	if inv.OwnedRuleCount > inv.RuleCount {
		t.Fatalf("owned %d > total %d", inv.OwnedRuleCount, inv.RuleCount)
	}
}
