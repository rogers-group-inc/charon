//go:build linux

package firewall

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/charon/agent/internal/transport"
)

// These tests drive the applier against a REAL kernel. They delete and
// rewrite the `inet charon` table, so they never run by accident:
//
//   - CHARON_FWTEST_KERNEL=1 must be set (a plain `sudo go test` on a host the
//     agent is enforcing on must not clear its rules), and
//   - the process must be root with CAP_NET_ADMIN in its network namespace.
//
// The intended home is a throwaway container:
//
//	podman run --rm --cap-add NET_ADMIN -e CHARON_FWTEST_KERNEL=1 … go test ./internal/firewall/
func requireKernel(t *testing.T) Applier {
	t.Helper()
	if os.Getenv("CHARON_FWTEST_KERNEL") != "1" {
		t.Skip("real-kernel test: set CHARON_FWTEST_KERNEL=1 inside a throwaway container to run it")
	}
	if os.Geteuid() != 0 {
		t.Skip("real-kernel test: needs root")
	}
	a := NewApplier()
	if err := a.Remove(); err != nil {
		t.Skipf("real-kernel test: no CAP_NET_ADMIN / nf_tables here (%v)", err)
	}
	t.Cleanup(func() { _ = a.Remove() })
	return a
}

// nft runs the nft binary; tests that need the kernel's own rendering skip
// when it is not installed.
func nft(t *testing.T, args ...string) string {
	t.Helper()
	if _, err := exec.LookPath("nft"); err != nil {
		t.Skip("the nft binary is not installed")
	}
	out, err := exec.Command("nft", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("nft %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

func representative(t *testing.T) *Ruleset {
	t.Helper()
	rs, err := Plan(PlanInput{
		Policies: []transport.StatePolicy{
			{Name: "web-to-db", Action: "allow", SrcTag: "web-servers", Targets: "host", Role: "destination",
				Services: []transport.StateService{{Name: "postgresql", Protocol: "tcp", Ports: "5432"}}},
			{Name: "block-legacy", Action: "deny", SrcTag: "legacy", Targets: "both", Role: "destination",
				Services: []transport.StateService{{Name: "smb", Protocol: "tcp", Ports: "139,445"}}},
			{Name: "admins-ssh", Action: "allow", SrcTag: "admins", Targets: "host", Role: "both",
				Services: []transport.StateService{
					{Name: "ssh", Protocol: "tcp", Ports: "22"},
					{Name: "dns", Protocol: "udp", Ports: "53"},
					{Name: "high", Protocol: "tcp", Ports: "8000-8100"},
					{Name: "ping", Protocol: "icmp"},
				}},
			{Name: "fortinet-only", Action: "allow", SrcTag: "web-servers", Targets: "fortinet", Role: "destination",
				Services: []transport.StateService{{Name: "https", Protocol: "tcp", Ports: "443"}}},
		},
		Peers: map[string][]string{
			"web-servers": {"10.89.0.6", "10.89.0.7", "fd00:89::6"},
			"legacy":      {},
			"admins":      {"10.20.0.15", "fd00:20::15"},
		},
		AlwaysAllow: []string{"10.20.0.0/24", "192.0.2.0/25", "192.0.2.128/25", "fd00:20::/64"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return rs
}

func TestKernelApplyInstallsExactlyThePlan(t *testing.T) {
	a := requireKernel(t)
	rs := representative(t)
	if err := a.Apply(rs); err != nil {
		t.Fatalf("apply: %v", err)
	}
	in, err := a.Installed()
	if err != nil {
		t.Fatal(err)
	}
	if !in.Present || in.Rules != len(rs.Rules) || in.Sets != len(rs.Sets) || in.Hash != rs.Hash() {
		t.Fatalf("installed = %+v, want %d rules, %d sets, hash %s", in, len(rs.Rules), len(rs.Sets), rs.Hash())
	}

	out := nft(t, "list", "table", "inet", "charon")
	t.Logf("nft list table inet charon:\n%s", out)
	for _, want := range []string{
		"type filter hook input priority", "policy accept;",
		`iifname "lo"`, "ct state established,related",
		"icmpv6 type", "ip saddr @always4", "ip6 saddr @always6",
		"ip saddr @p0_4 tcp dport 5432", "ip6 saddr @p0_6 tcp dport 5432",
		"ip saddr @p1_4 tcp dport 139", "tcp dport 8000-8100",
		"udp dport 53", "flags interval",
		"10.20.0.0/24", "192.0.2.0/24", "fd00:20::/64",
		"10.89.0.6", "fd00:89::6",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("kernel listing is missing %q", want)
		}
	}
	// The fortinet-only policy must not have reached the kernel.
	if strings.Contains(out, "443") {
		t.Error("a fortinet-only policy produced a kernel rule")
	}
	// The kernel must render every planned rule the way the planner says it:
	// same count of accepts and drops, drops for governed services last.
	var accepts, drops int
	for _, r := range rs.Rules {
		if r.Verdict == Accept {
			accepts++
		} else {
			drops++
		}
	}
	if got := strings.Count(out, " accept"); got != accepts+1 { // +1: "policy accept"
		t.Errorf("kernel has %d accepts, the plan has %d", got-1, accepts)
	}
	if got := strings.Count(out, " drop"); got != drops {
		t.Errorf("kernel has %d drops, the plan has %d", got, drops)
	}
}

func TestKernelApplyReplacesAtomicallyAndIsIdempotent(t *testing.T) {
	a := requireKernel(t)
	first := representative(t)
	if err := a.Apply(first); err != nil {
		t.Fatal(err)
	}
	if err := a.Apply(first); err != nil {
		t.Fatalf("second apply of the same plan: %v", err)
	}
	in, _ := a.Installed()
	if in.Rules != len(first.Rules) || in.Sets != len(first.Sets) || in.Hash != first.Hash() {
		t.Fatalf("re-apply changed the table: %+v", in)
	}

	second, err := Plan(PlanInput{
		Policies: []transport.StatePolicy{{Name: "only-ssh", Action: "allow", SrcTag: "admins", Targets: "host", Role: "destination",
			Services: []transport.StateService{{Name: "ssh", Protocol: "tcp", Ports: "22"}}}},
		Peers: map[string][]string{"admins": {"10.20.0.15"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Apply(second); err != nil {
		t.Fatal(err)
	}
	in, _ = a.Installed()
	if in.Rules != len(second.Rules) || in.Sets != len(second.Sets) || in.Hash != second.Hash() {
		t.Fatalf("replace left %+v, want %d rules / %d sets", in, len(second.Rules), len(second.Sets))
	}
	out := nft(t, "list", "table", "inet", "charon")
	for _, gone := range []string{"5432", "8000-8100", "10.89.0.6", "p1_4"} {
		if strings.Contains(out, gone) {
			t.Errorf("the replaced table still contains %q:\n%s", gone, out)
		}
	}
}

func TestKernelRemoveIsIdempotentAndLeavesNoTable(t *testing.T) {
	a := requireKernel(t)
	if err := a.Remove(); err != nil {
		t.Fatalf("remove with no table: %v", err)
	}
	if err := a.Apply(representative(t)); err != nil {
		t.Fatal(err)
	}
	if err := a.Remove(); err != nil {
		t.Fatal(err)
	}
	if err := a.Remove(); err != nil {
		t.Fatalf("second remove: %v", err)
	}
	in, err := a.Installed()
	if err != nil || in.Present {
		t.Fatalf("after remove: %+v, %v", in, err)
	}
	if out := nft(t, "list", "tables"); strings.Contains(out, "inet charon\n") {
		t.Fatalf("the table is still listed:\n%s", out)
	}
}

// The agent owns `inet charon` and nothing else: an unrelated table — the
// distribution's own firewall, say — must come through apply, replace and
// remove byte-for-byte unchanged.
func TestKernelNeverTouchesAnotherTable(t *testing.T) {
	a := requireKernel(t)
	const other = "charon_fwtest_other"
	_ = exec.Command("nft", "delete", "table", "inet", other).Run()
	nft(t, "add", "table", "inet", other)
	t.Cleanup(func() { _ = exec.Command("nft", "delete", "table", "inet", other).Run() })
	nft(t, "add", "set", "inet", other, "trusted", "{ type ipv4_addr; flags interval; elements = { 198.51.100.0/24 } }")
	nft(t, "add", "chain", "inet", other, "input", "{ type filter hook input priority 0; policy accept; }")
	nft(t, "add", "rule", "inet", other, "input", "ip", "saddr", "@trusted", "tcp", "dport", "22", "accept", "comment", `"site rule"`)
	nft(t, "add", "rule", "inet", other, "input", "tcp", "dport", "23", "drop")
	// A same-named table in ANOTHER family is not ours either.
	_ = exec.Command("nft", "delete", "table", "ip", TableName).Run()
	nft(t, "add", "table", "ip", TableName)
	t.Cleanup(func() { _ = exec.Command("nft", "delete", "table", "ip", TableName).Run() })
	nft(t, "add", "chain", "ip", TableName, "keep", "{ type filter hook input priority 5; policy accept; }")

	snapshot := func() string {
		// -a adds handles, so even a delete-and-recreate would show.
		return nft(t, "-a", "list", "table", "inet", other) + nft(t, "-a", "list", "table", "ip", TableName)
	}
	before := snapshot()

	if err := a.Apply(representative(t)); err != nil {
		t.Fatal(err)
	}
	if got := snapshot(); got != before {
		t.Fatalf("apply changed a table that is not ours:\n--- before\n%s--- after\n%s", before, got)
	}
	if err := a.Apply(representative(t)); err != nil {
		t.Fatal(err)
	}
	if err := a.Remove(); err != nil {
		t.Fatal(err)
	}
	if got := snapshot(); got != before {
		t.Fatalf("replace/remove changed a table that is not ours:\n--- before\n%s--- after\n%s", before, got)
	}
	if in, _ := a.Installed(); in.Present {
		t.Fatal("inet charon survived the remove")
	}
}

// A rule the kernel refuses must fail the whole batch: the previous table
// stays exactly as it was (never a partial one).
func TestKernelFailedApplyKeepsThePreviousTable(t *testing.T) {
	a := requireKernel(t)
	good := representative(t)
	if err := a.Apply(good); err != nil {
		t.Fatal(err)
	}
	before := nft(t, "list", "table", "inet", "charon")

	bad := &Ruleset{
		Sets: []Set{{Name: "p0_4", Family: IPv4, Tag: "x"}},
		Rules: []PlannedRule{
			{Special: MatchLoopback, Verdict: Accept, Comment: "loopback"},
			{Family: IPv4, SrcSet: "missing", Proto: "tcp", Port: &PortRange{Lo: 22, Hi: 22}, Verdict: Accept, Comment: "broken"},
		},
	}
	if err := a.Apply(bad); err == nil {
		t.Fatal("a rule referencing an unknown set was applied")
	}
	if after := nft(t, "list", "table", "inet", "charon"); after != before {
		t.Fatalf("a failed apply changed the table:\n--- before\n%s--- after\n%s", before, after)
	}
	if in, _ := a.Installed(); in.Hash != good.Hash() {
		t.Fatalf("installed hash = %q, want the previous plan's %q", in.Hash, good.Hash())
	}
}

// The per-set cap is 65 536 elements: prove the kernel takes a set that big
// in one atomic batch.
func TestKernelAppliesAFullSizeSet(t *testing.T) {
	a := requireKernel(t)
	peers := make([]string, 0, MaxSetElements)
	for i := 0; i < MaxSetElements; i++ {
		peers = append(peers, fmt.Sprintf("10.%d.%d.%d", 100+i>>16, (i>>8)&0xff, i&0xff))
	}
	rs, err := Plan(PlanInput{
		Policies: []transport.StatePolicy{{Name: "big", Action: "allow", SrcTag: "everyone", Targets: "host", Role: "destination",
			Services: []transport.StateService{{Name: "https", Protocol: "tcp", Ports: "443"}}}},
		Peers: map[string][]string{"everyone": peers},
	})
	if err != nil {
		t.Fatal(err)
	}
	if rs.Elements() != MaxSetElements {
		t.Fatalf("planned %d elements", rs.Elements())
	}
	if err := a.Apply(rs); err != nil {
		t.Fatalf("apply %d elements: %v", MaxSetElements, err)
	}
	in, _ := a.Installed()
	if !in.Present || in.Hash != rs.Hash() {
		t.Fatalf("installed = %+v", in)
	}
	out := nft(t, "-j", "list", "set", "inet", "charon", "p0_4")
	if got := strings.Count(out, `"10.`); got != MaxSetElements {
		t.Fatalf("the kernel set holds %d elements, want %d", got, MaxSetElements)
	}
}
