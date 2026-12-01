//go:build linux

package enforce

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"testing"

	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/transport"
)

// TestFwtestHarness is not a test of its own: it is how the packet-level
// end-to-end check drives the REAL controller + nftables applier inside a
// throwaway container, where there is no server to hand the agent its state.
//
//	CHARON_FWTEST_ACTION   reconcile | hold | release   (unset → skipped)
//	CHARON_FWTEST_STATE    path of a JSON StateResponse
//	CHARON_FWTEST_DIR      the agent's config directory (hold marker, verified plan)
//	CHARON_FWTEST_VERIFY   ok (default) | fail — what the post-apply heartbeat does
//
// It prints the controller's result and the report it would send as JSON.
func TestFwtestHarness(t *testing.T) {
	action := os.Getenv("CHARON_FWTEST_ACTION")
	if action == "" {
		t.Skip("e2e harness: driven by CHARON_FWTEST_ACTION inside a throwaway container")
	}
	raw, err := os.ReadFile(os.Getenv("CHARON_FWTEST_STATE"))
	if err != nil {
		t.Fatal(err)
	}
	var st transport.StateResponse
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatal(err)
	}
	dir := os.Getenv("CHARON_FWTEST_DIR")
	if dir == "" {
		dir = t.TempDir()
	}
	verify := func() error { return nil }
	if os.Getenv("CHARON_FWTEST_VERIFY") == "fail" {
		verify = func() error { return errors.New("server unreachable (simulated)") }
	}
	report := func(r *transport.EnforcementReport) error {
		buf, _ := json.Marshal(r)
		fmt.Printf("REPORT %s\n", buf)
		return nil
	}
	c := New(firewall.NewApplier(), dir, verify, report)

	var res *Result
	switch action {
	case "reconcile":
		res = c.Reconcile(&st)
	case "hold":
		res, err = c.Hold(&st)
	case "release":
		res, err = c.Release(&st)
	default:
		t.Fatalf("unknown action %q", action)
	}
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("RESULT status=%s mode=%s backend=%s held=%v detail=%q\n", res.Status, res.Mode, res.Backend, res.Held, res.Detail)
}
