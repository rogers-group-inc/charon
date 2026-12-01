package posture

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/charon/agent/internal/firewall"
)

type fakeFW struct {
	inv *firewall.Inventory
	err error
}

func (f fakeFW) Inventory() (*firewall.Inventory, error) { return f.inv, f.err }

func unknown() *bool { return nil }

// stub answers every OS probe with "unknown" unless a test overrides one, and
// counts how often the firewall fallback was consulted.
func stub(fallbackCalls *int, fallback *bool) probes {
	return probes{
		diskEncryption: unknown,
		antivirus:      unknown,
		firewallFallback: func() *bool {
			if fallbackCalls != nil {
				*fallbackCalls++
			}
			return fallback
		},
	}
}

func TestCollectTakesTheFirewallSignalFromTheInventory(t *testing.T) {
	on, off := true, false
	calls := 0
	if p := collect(fakeFW{inv: &firewall.Inventory{Enabled: &on}}, "1.2.3", stub(&calls, &off)); p.Firewall == nil || !*p.Firewall {
		t.Fatalf("firewall = %v, want true", p.Firewall)
	}
	if p := collect(fakeFW{inv: &firewall.Inventory{Enabled: &off}}, "1.2.3", stub(&calls, &on)); p.Firewall == nil || *p.Firewall {
		t.Fatalf("firewall = %v, want false", p.Firewall)
	}
	// The inventory answered both times, so the fallback must not have run:
	// posture and `firewall show` can never disagree.
	if calls != 0 {
		t.Fatalf("fallback consulted %d time(s) although the inventory answered", calls)
	}
}

func TestCollectFallsBackOnlyWhenTheInventoryCannotAnswer(t *testing.T) {
	on := true
	calls := 0
	for _, fw := range []firewall.Backend{
		fakeFW{err: errors.New("no access")},
		fakeFW{inv: &firewall.Inventory{}}, // read, but Enabled unknown
		nil,
	} {
		p := collect(fw, "1.2.3", stub(&calls, &on))
		if p.Firewall == nil || !*p.Firewall {
			t.Fatalf("firewall = %v, want the fallback's answer", p.Firewall)
		}
	}
	if calls != 3 {
		t.Fatalf("fallback consulted %d time(s), want 3", calls)
	}
}

// A signal that could not be determined is OMITTED from the report, never
// sent as false: the server reads a missing field as "unknown".
func TestUnknownSignalsAreOmittedFromTheWire(t *testing.T) {
	p := collect(fakeFW{err: errors.New("no access")}, "1.2.3", stub(nil, nil))
	buf, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"firewall", "diskEncryption", "antivirus"} {
		if strings.Contains(string(buf), key) {
			t.Errorf("unknown %s was serialized: %s", key, buf)
		}
	}
}

func TestKnownSignalsAreSentIncludingFalse(t *testing.T) {
	yes, no := true, false
	pr := probes{
		diskEncryption:   func() *bool { return &no },
		antivirus:        func() *bool { return &yes },
		firewallFallback: unknown,
	}
	buf, _ := json.Marshal(collect(nil, "1.2.3", pr))
	if !strings.Contains(string(buf), `"diskEncryption":false`) || !strings.Contains(string(buf), `"antivirus":true`) {
		t.Fatalf("got %s", buf)
	}
}

func TestRunReportsAMissingCommand(t *testing.T) {
	if out, ok := run("charon-agent-no-such-command-xyz"); ok || out != "" {
		t.Fatalf("got %q %v", out, ok)
	}
}
