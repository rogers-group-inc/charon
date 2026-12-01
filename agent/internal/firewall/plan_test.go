package firewall

import (
	"fmt"
	"strings"
	"testing"

	"github.com/charon/agent/internal/transport"
)

func svc(name, proto, ports string) transport.StateService {
	return transport.StateService{Name: name, Protocol: proto, Ports: ports}
}

func pol(name, action, src string, services ...transport.StateService) transport.StatePolicy {
	return transport.StatePolicy{Name: name, Action: action, SrcTag: src, DstTag: "db", Services: services, Targets: "host", Role: "destination", Priority: 10}
}

func mustPlan(t *testing.T, in PlanInput) *Ruleset {
	t.Helper()
	rs, err := Plan(in)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	return rs
}

func lines(rs *Ruleset) []string {
	out := make([]string, len(rs.Rules))
	for i, r := range rs.Rules {
		out[i] = r.String()
	}
	return out
}

func setByTag(rs *Ruleset, tag string, f Family) *Set {
	for i := range rs.Sets {
		if rs.Sets[i].Tag == tag && rs.Sets[i].Family == f {
			return &rs.Sets[i]
		}
	}
	return nil
}

// The five rules that exist whatever the policies say — and they come first.
func TestAlwaysRulesExistAndComeFirst(t *testing.T) {
	rs := mustPlan(t, PlanInput{})
	got := lines(rs)
	want := []string{
		`iifname "lo" accept  # always: loopback`,
		`ct state established,related accept  # always: established connections`,
		`icmpv6 type 133-136 accept  # always: IPv6 neighbour discovery`,
		`ip saddr @always4 accept  # always: allowed sources`,
		`ip6 saddr @always6 accept  # always: allowed sources`,
	}
	if len(got) != len(want) {
		t.Fatalf("got %d rules:\n%s", len(got), strings.Join(got, "\n"))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("rule %d = %q, want %q", i, got[i], want[i])
		}
	}
	// With no policies there is not a single drop: an empty plan filters nothing.
	for _, r := range rs.Rules {
		if r.Verdict == Drop {
			t.Errorf("an empty plan contains a drop: %s", r)
		}
	}
	// Both always-allow sets exist even when the list is empty.
	if len(rs.Sets) != 2 || rs.Sets[0].Name != "always4" || rs.Sets[1].Name != "always6" {
		t.Fatalf("sets = %+v", rs.Sets)
	}
}

func TestAllowFromTagGovernsThePort(t *testing.T) {
	rs := mustPlan(t, PlanInput{
		Policies: []transport.StatePolicy{pol("web-to-db", "allow", "web", svc("pg", "tcp", "5432"))},
		Peers:    map[string][]string{"web": {"10.0.0.6", "fd00::6", "10.0.0.5"}},
	})
	got := lines(rs)[5:]
	want := []string{
		`ip saddr @p0_4 tcp dport 5432 accept  # policy web-to-db`,
		`ip6 saddr @p0_6 tcp dport 5432 accept  # policy web-to-db`,
		`tcp dport 5432 drop  # governed tcp/5432`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	v4, v6 := setByTag(rs, "web", IPv4), setByTag(rs, "web", IPv6)
	if v4 == nil || v6 == nil {
		t.Fatalf("peer sets missing: %+v", rs.Sets)
	}
	// Split by family, sorted, single addresses (not ranges).
	if fmt.Sprint(v4.Addrs) != "[10.0.0.5 10.0.0.6]" || fmt.Sprint(v6.Addrs) != "[fd00::6]" || v4.Interval() {
		t.Fatalf("v4=%v v6=%v interval=%v", v4.Addrs, v6.Addrs, v4.Interval())
	}
	if rs.Policies != 1 || rs.Ignored != 0 {
		t.Fatalf("policies=%d ignored=%d", rs.Policies, rs.Ignored)
	}
}

func TestAllowFromAnyoneStillGovernsNothingElse(t *testing.T) {
	rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{pol("open-https", "allow", "", svc("https", "tcp", "443"))}})
	got := lines(rs)[5:]
	want := []string{`tcp dport 443 accept  # policy open-https`, `tcp dport 443 drop  # governed tcp/443`}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %v", got)
	}
	// No peer set is created for a source-less policy.
	if len(rs.Sets) != 2 {
		t.Fatalf("sets = %+v", rs.Sets)
	}
}

func TestDenyDropsFromTheSetAndGovernsNothing(t *testing.T) {
	rs := mustPlan(t, PlanInput{
		Policies: []transport.StatePolicy{pol("no-ssh-from-guests", "deny", "guests", svc("ssh", "tcp", "22"))},
		Peers:    map[string][]string{"guests": {"192.0.2.9"}},
	})
	got := lines(rs)[5:]
	want := []string{`ip saddr @p0_4 tcp dport 22 drop  # policy no-ssh-from-guests`, `ip6 saddr @p0_6 tcp dport 22 drop  # policy no-ssh-from-guests`}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %v", got)
	}
}

func TestDenyFromAnyone(t *testing.T) {
	rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{pol("no-telnet", "deny", "", svc("telnet", "tcp", "23"))}})
	if got := lines(rs)[5:]; len(got) != 1 || got[0] != `tcp dport 23 drop  # policy no-telnet` {
		t.Fatalf("got %v", got)
	}
}

// Policies keep the order the server sent (priority, then name): a deny
// placed before an allow must be evaluated first.
func TestPolicyOrderIsPreservedAndGovernedDropsComeLast(t *testing.T) {
	rs := mustPlan(t, PlanInput{
		Policies: []transport.StatePolicy{
			pol("a-deny-guests", "deny", "guests", svc("pg", "tcp", "5432")),
			pol("b-allow-web", "allow", "web", svc("pg", "tcp", "5432")),
			pol("c-allow-dns", "allow", "", svc("dns", "udp", "53")),
		},
	})
	var order []string
	for _, r := range rs.Rules[5:] {
		order = append(order, r.Comment)
	}
	want := "policy a-deny-guests,policy a-deny-guests,policy b-allow-web,policy b-allow-web,policy c-allow-dns,governed tcp/5432,governed udp/53"
	if strings.Join(order, ",") != want {
		t.Fatalf("order = %s", strings.Join(order, ","))
	}
	// Every governed drop is after every policy rule.
	lastPolicy, firstGoverned := -1, len(rs.Rules)
	for i, r := range rs.Rules {
		if strings.HasPrefix(r.Comment, "policy ") {
			lastPolicy = i
		}
		if strings.HasPrefix(r.Comment, "governed ") && i < firstGoverned {
			firstGoverned = i
		}
	}
	if firstGoverned < lastPolicy {
		t.Fatalf("a governed drop (%d) precedes a policy rule (%d)", firstGoverned, lastPolicy)
	}
}

func TestPortListsAndRanges(t *testing.T) {
	rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{
		pol("web", "allow", "", svc("web", "tcp", "80,443,8000-8100")),
		pol("more", "allow", "", svc("more", "tcp", "8050-8200,444")),
	}})
	got := lines(rs)[5:]
	want := []string{
		`tcp dport 80 accept  # policy web`,
		`tcp dport 443 accept  # policy web`,
		`tcp dport 8000-8100 accept  # policy web`,
		`tcp dport 8050-8200 accept  # policy more`,
		`tcp dport 444 accept  # policy more`,
		// Governed ranges are merged: 443+444 adjacent, 8000-8100 ∪ 8050-8200.
		`tcp dport 80 drop  # governed tcp/80`,
		`tcp dport 443-444 drop  # governed tcp/443-444`,
		`tcp dport 8000-8200 drop  # governed tcp/8000-8200`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got:\n%s", strings.Join(got, "\n"))
	}
}

func TestICMPIsBothFamiliesAndGoverned(t *testing.T) {
	rs := mustPlan(t, PlanInput{
		Policies: []transport.StatePolicy{pol("ping-from-mon", "allow", "mon", svc("icmp", "icmp", ""))},
		Peers:    map[string][]string{"mon": {"10.0.0.9"}},
	})
	got := lines(rs)[5:]
	want := []string{
		`ip saddr @p0_4 meta l4proto icmp accept  # policy ping-from-mon`,
		`ip6 saddr @p0_6 meta l4proto ipv6-icmp accept  # policy ping-from-mon`,
		`meta l4proto icmp drop  # governed icmp`,
		`meta l4proto ipv6-icmp drop  # governed icmp`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got:\n%s", strings.Join(got, "\n"))
	}
	// The neighbour-discovery accept is BEFORE the icmp drop, or governing
	// icmp would take IPv6 down with it.
	ndp, drop := -1, -1
	for i, r := range rs.Rules {
		if r.Special == MatchNDP {
			ndp = i
		}
		if r.Comment == "governed icmp" && r.Family == IPv6 {
			drop = i
		}
	}
	if ndp < 0 || drop < 0 || ndp > drop {
		t.Fatalf("ndp=%d drop=%d", ndp, drop)
	}
}

// An allow of ANY service — or of a whole protocol — adds its accept but no
// default drop: it would otherwise default-deny the whole host.
func TestAnyServiceAllowCreatesNoDefaultDrop(t *testing.T) {
	for name, p := range map[string]transport.StatePolicy{
		"no services":    pol("admins-everything", "allow", "admins"),
		"protocol any":   pol("admins-everything", "allow", "admins", svc("any", "any", "")),
		"tcp, all ports": pol("admins-everything", "allow", "admins", svc("all-tcp", "tcp", "")),
	} {
		rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{p}, Peers: map[string][]string{"admins": {"10.0.0.2"}}})
		for _, r := range rs.Rules {
			if r.Verdict == Drop {
				t.Errorf("%s: produced a drop: %s", name, r)
			}
		}
		if n := len(rs.Rules); n != 7 {
			t.Errorf("%s: %d rules, want the 5 always-rules + 2 accepts:\n%s", name, n, strings.Join(lines(rs), "\n"))
		}
	}
	rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{pol("admins-everything", "allow", "admins")}})
	if got := lines(rs)[5:]; got[0] != `ip saddr @p0_4 accept  # policy admins-everything` || got[1] != `ip6 saddr @p0_6 accept  # policy admins-everything` {
		t.Fatalf("got %v", got)
	}
}

func TestDenyAnyFromAnyoneIsASingleDrop(t *testing.T) {
	rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{pol("isolate", "deny", "")}})
	if got := lines(rs)[5:]; len(got) != 1 || got[0] != `drop  # policy isolate` {
		t.Fatalf("got %v", got)
	}
}

// An allow from a tag nobody holds allows nobody — and still governs the
// port. That closes the service, which is what the policy says; rollback and
// the local hold are the safety net, not a silent "allow all".
func TestEmptyPeerSetAllowsNobodyAndStillGoverns(t *testing.T) {
	for _, peers := range []map[string][]string{nil, {"web": nil}, {"web": {}}, {"other": {"10.0.0.1"}}} {
		rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{pol("web-to-db", "allow", "web", svc("pg", "tcp", "5432"))}, Peers: peers})
		v4 := setByTag(rs, "web", IPv4)
		if v4 == nil || v4.Elements() != 0 {
			t.Fatalf("peers=%v: set = %+v", peers, v4)
		}
		last := rs.Rules[len(rs.Rules)-1]
		if last.Verdict != Drop || last.Comment != "governed tcp/5432" {
			t.Fatalf("peers=%v: last rule = %s", peers, last)
		}
	}
}

func TestInvalidAddressesAreSkippedAndCounted(t *testing.T) {
	rs := mustPlan(t, PlanInput{
		Policies:    []transport.StatePolicy{pol("web-to-db", "allow", "web", svc("pg", "tcp", "5432"))},
		Peers:       map[string][]string{"web": {"10.0.0.6", "not-an-ip", "", "10.0.0.6", "10.0.0.0/24", "fe80::1%eth0", "0.0.0.0", "::ffff:10.0.0.7", "999.1.1.1"}},
		AlwaysAllow: []string{"10.1.0.0/16", "bogus", "10.1.2.3", "fd00::/64", "10.0.0.0/33"},
	})
	v4 := setByTag(rs, "web", IPv4)
	// The v4-mapped IPv6 address is a v4 address; the duplicate collapses.
	if fmt.Sprint(v4.Addrs) != "[10.0.0.6 10.0.0.7]" {
		t.Fatalf("v4 = %v", v4.Addrs)
	}
	if setByTag(rs, "web", IPv6).Elements() != 0 {
		t.Fatalf("v6 = %v", setByTag(rs, "web", IPv6).Addrs)
	}
	// peers: not-an-ip, "", a CIDR (peers are single addresses), a zoned
	// address, the unspecified address, 999.1.1.1 = 6; alwaysAllow: bogus,
	// /33 = 2.
	if rs.Skipped != 8 {
		t.Fatalf("skipped = %d, want 8", rs.Skipped)
	}
	if !strings.Contains(rs.Summary(), "8 invalid address(es) skipped") {
		t.Fatalf("summary = %q", rs.Summary())
	}
}

func TestAlwaysAllowCIDRsAreMergedIntoNonOverlappingRanges(t *testing.T) {
	rs := mustPlan(t, PlanInput{AlwaysAllow: []string{"10.0.1.0/24", "10.0.0.0/24", "10.0.0.128/25", "192.0.2.7", "fd00::/64", "0.0.0.0/0"}})
	// 0.0.0.0/0 swallows every other v4 entry.
	a4 := rs.Sets[0]
	if !a4.Interval() || len(a4.Ranges) != 1 || a4.Ranges[0].From.String() != "0.0.0.0" || a4.Ranges[0].To.String() != "255.255.255.255" {
		t.Fatalf("always4 = %+v", a4.Ranges)
	}
	if a6 := rs.Sets[1]; len(a6.Ranges) != 1 || a6.Ranges[0].From.String() != "fd00::" || a6.Ranges[0].To.String() != "fd00::ffff:ffff:ffff:ffff" {
		t.Fatalf("always6 = %+v", a6.Ranges)
	}

	rs = mustPlan(t, PlanInput{AlwaysAllow: []string{"10.0.1.0/24", "10.0.0.0/24", "10.0.0.128/25", "192.0.2.7"}})
	got := fmt.Sprint(rs.Sets[0].Ranges)
	// Adjacent /24s merge; the /25 is inside; the host stands alone.
	if got != "[{10.0.0.0 10.0.1.255} {192.0.2.7 192.0.2.7}]" {
		t.Fatalf("ranges = %s", got)
	}
}

// Only what this host must enforce inbound is compiled.
func TestPoliciesThatAreNotThisHostsAreIgnored(t *testing.T) {
	mk := func(targets, role string) transport.StatePolicy {
		p := pol("p-"+targets+"-"+role, "allow", "", svc("pg", "tcp", "5432"))
		p.Targets, p.Role = targets, role
		return p
	}
	rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{
		mk("fortinet", "destination"), mk("host", "source"), mk("both", "source"), mk("", "destination"), mk("host", ""),
		mk("host", "destination"), mk("both", "both"), mk("both", "destination"), mk("host", "both"),
	}})
	if rs.Policies != 4 || rs.Ignored != 5 {
		t.Fatalf("policies=%d ignored=%d", rs.Policies, rs.Ignored)
	}
	for _, r := range rs.Rules {
		if strings.Contains(r.Comment, "fortinet") || strings.HasSuffix(r.Comment, "-source") {
			t.Errorf("compiled a policy that is not this host's: %s", r)
		}
	}
}

// Two policies naming the same tag share its sets; set names are generated,
// never the tag name.
func TestSetsAreSharedAndNamedSafely(t *testing.T) {
	long := strings.Repeat("x", 200) + `"; drop`
	rs := mustPlan(t, PlanInput{Policies: []transport.StatePolicy{
		pol("one", "allow", long, svc("pg", "tcp", "5432")),
		pol("two", "allow", long, svc("ssh", "tcp", "22")),
		pol("three", "allow", "other", svc("ssh", "tcp", "22")),
	}})
	if len(rs.Sets) != 6 {
		t.Fatalf("%d sets", len(rs.Sets))
	}
	for _, s := range rs.Sets {
		if len(s.Name) > 16 || strings.ContainsAny(s.Name, `"; `) {
			t.Errorf("unsafe set name %q", s.Name)
		}
	}
}

func TestBadServicesFailThePlan(t *testing.T) {
	for name, p := range map[string]transport.StatePolicy{
		"shell in ports":   pol("p", "allow", "", svc("x", "tcp", "80; rm -rf /")),
		"port zero":        pol("p", "allow", "", svc("x", "tcp", "0")),
		"port too high":    pol("p", "allow", "", svc("x", "tcp", "65536")),
		"backwards range":  pol("p", "allow", "", svc("x", "tcp", "90-80")),
		"trailing comma":   pol("p", "allow", "", svc("x", "tcp", "80,")),
		"space":            pol("p", "allow", "", svc("x", "tcp", "80, 443")),
		"unknown protocol": pol("p", "allow", "", svc("x", "sctp", "80")),
		"unknown action":   pol("p", "permit", "", svc("x", "tcp", "80")),
	} {
		if rs, err := Plan(PlanInput{Policies: []transport.StatePolicy{p}}); err == nil {
			t.Errorf("%s: planned %d rules, want an error", name, len(rs.Rules))
		}
	}
}

func TestParsePorts(t *testing.T) {
	got, err := ParsePorts("22,80-81,65535")
	if err != nil || fmt.Sprint(got) != "[22 80-81 65535]" {
		t.Fatalf("got %v, %v", got, err)
	}
	for _, bad := range []string{"", ",", "-", "1-", "-1", "a", "1-2-3", "1,,2", "+80", "0x50", "８０", "123456"} {
		if _, err := ParsePorts(bad); err == nil {
			t.Errorf("ParsePorts(%q) accepted", bad)
		}
	}
}

// A cap is a failure, never a truncation.
func TestCapsFailClosed(t *testing.T) {
	var many []transport.StatePolicy
	for i := 0; i < MaxRules; i++ {
		many = append(many, pol(fmt.Sprintf("p%d", i), "deny", "", svc("x", "tcp", fmt.Sprint(1+i%60000))))
	}
	if rs, err := Plan(PlanInput{Policies: many}); err == nil || !strings.Contains(err.Error(), "nothing was applied") {
		t.Fatalf("rule cap: rs=%v err=%v", rs != nil, err)
	}

	addrs := make([]string, 0, MaxSetElements+1)
	for i := 0; i <= MaxSetElements; i++ {
		addrs = append(addrs, fmt.Sprintf("10.%d.%d.%d", i>>16&255, i>>8&255, i&255))
	}
	_, err := Plan(PlanInput{
		Policies: []transport.StatePolicy{pol("big", "allow", "everyone", svc("pg", "tcp", "5432"))},
		Peers:    map[string][]string{"everyone": addrs},
	})
	if err == nil || !strings.Contains(err.Error(), "over the limit") {
		t.Fatalf("element cap: %v", err)
	}
}

// The hash is the "is the kernel table the planned one" comparison: equal
// for equal content, different for any change that reaches the kernel.
func TestHashFollowsContent(t *testing.T) {
	base := PlanInput{
		Policies: []transport.StatePolicy{pol("web-to-db", "allow", "web", svc("pg", "tcp", "5432"))},
		Peers:    map[string][]string{"web": {"10.0.0.6"}},
	}
	h := mustPlan(t, base).Hash()
	if h != mustPlan(t, base).Hash() || len(h) != 16 {
		t.Fatalf("hash unstable or wrong length: %q", h)
	}
	for name, in := range map[string]PlanInput{
		"a peer joined":     {Policies: base.Policies, Peers: map[string][]string{"web": {"10.0.0.6", "10.0.0.7"}}},
		"the port changed":  {Policies: []transport.StatePolicy{pol("web-to-db", "allow", "web", svc("pg", "tcp", "5433"))}, Peers: base.Peers},
		"allow became deny": {Policies: []transport.StatePolicy{pol("web-to-db", "deny", "web", svc("pg", "tcp", "5432"))}, Peers: base.Peers},
		"always-allow":      {Policies: base.Policies, Peers: base.Peers, AlwaysAllow: []string{"10.9.0.0/16"}},
	} {
		if mustPlan(t, in).Hash() == h {
			t.Errorf("%s: hash did not change", name)
		}
	}
	// Peer order from the server does not matter.
	if mustPlan(t, PlanInput{Policies: base.Policies, Peers: map[string][]string{"web": {"10.0.0.7", "10.0.0.6"}}}).Hash() !=
		mustPlan(t, PlanInput{Policies: base.Policies, Peers: map[string][]string{"web": {"10.0.0.6", "10.0.0.7"}}}).Hash() {
		t.Error("peer order changed the hash")
	}
}
