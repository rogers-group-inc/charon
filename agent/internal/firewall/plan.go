package firewall

// The planner: segmentation policies in, an ordered ruleset out.
//
// This file is where ALL the policy semantics live. It is pure — no kernel,
// no OS — so it is tested everywhere, and the Linux applier (apply_linux.go)
// is a mechanical translation of what Plan returns.
//
// What a policy means on the host (business rule 17):
//
//   - Only the DESTINATION enforces, and only inbound. A policy is considered
//     when targets ∈ {host, both} and this endpoint's role ∈ {destination,
//     both}. Nothing is filtered outbound.
//   - allow  src → service : accept the service from the src tag's members
//     (no src tag = from anyone).
//   - deny   src → service : drop it from the src tag's members (no src tag =
//     from anyone).
//   - Governed services are allow-listed: every tcp/udp port (and icmp) named
//     by at least one ALLOW policy gets a final drop, so "this service on this
//     host is reachable only by what the policies allow". A port no allow
//     policy names is not touched at all. An allow of ANY service (or of a
//     whole protocol with no ports) adds its accept but creates no drop — it
//     would otherwise default-deny the whole host.
//   - Always first, whatever the policies say: loopback, established /
//     related, IPv6 neighbour discovery (without which IPv6 stops working the
//     moment icmp is governed), and the operator's alwaysAllow CIDRs.
//
// The ruleset is installed as a base chain in the agent's own table
// (`inet charon`, hook input, priority -10, policy accept). A drop there is
// final; an accept only hands the packet on to the host's own chains. So
// Charon can only RESTRICT — it can never open what the host firewall blocks.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"sort"
	"strconv"
	"strings"

	"github.com/charon/agent/internal/transport"
)

// The agent's own namespace. It never writes anything else.
const (
	TableName = "charon"
	ChainName = "input"
	// ChainPriority places the chain just before the conventional filter
	// priority (0), so its drops apply before the host's own input chains.
	ChainPriority = -10
)

// Defensive caps. Hitting one FAILS the plan — a truncated security policy
// is never applied.
const (
	MaxRules       = 4096
	MaxSetElements = 65536
)

// Verdict of a rule.
type Verdict string

const (
	Accept Verdict = "accept"
	Drop   Verdict = "drop"
)

// Family restricts a rule to one address family; "" matches both.
type Family string

const (
	AnyFamily Family = ""
	IPv4      Family = "ip"
	IPv6      Family = "ip6"
)

// Match kinds beyond the plain protocol / port / source match.
const (
	MatchLoopback    = "loopback"    // iifname "lo"
	MatchEstablished = "established" // ct state established,related
	MatchNDP         = "ndp"         // icmpv6 types 133-136
)

// PortRange is an inclusive destination-port range; Lo == Hi is one port.
type PortRange struct {
	Lo uint16 `json:"lo"`
	Hi uint16 `json:"hi"`
}

func (p PortRange) String() string {
	if p.Lo == p.Hi {
		return strconv.Itoa(int(p.Lo))
	}
	return strconv.Itoa(int(p.Lo)) + "-" + strconv.Itoa(int(p.Hi))
}

// PlannedRule is ONE kernel rule. The planner expands families and port ranges, so
// the model is 1:1 with what the applier installs and what `firewall diff`
// prints.
type PlannedRule struct {
	// Special is one of the Match* constants, or "" for an ordinary rule.
	Special string `json:"special,omitempty"`
	Family  Family `json:"family,omitempty"`
	// Proto is "tcp", "udp", "icmp" or "" (any protocol).
	Proto string `json:"proto,omitempty"`
	// Port is the destination port range for tcp / udp; nil = every port.
	Port *PortRange `json:"port,omitempty"`
	// SrcSet names the set the source address must be in; "" = any source.
	SrcSet  string  `json:"srcSet,omitempty"`
	Verdict Verdict `json:"verdict"`
	// Comment says why the rule exists ("policy web-to-db", "governed tcp/5432").
	Comment string `json:"comment"`
}

// String renders the rule the way nft would print it.
func (r PlannedRule) String() string {
	var b []string
	switch r.Special {
	case MatchLoopback:
		b = append(b, `iifname "lo"`)
	case MatchEstablished:
		b = append(b, "ct state established,related")
	case MatchNDP:
		b = append(b, "icmpv6 type 133-136")
	}
	if r.SrcSet != "" {
		b = append(b, string(r.Family)+" saddr @"+r.SrcSet)
	} else if r.Family != AnyFamily && r.Special == "" && r.Proto != "icmp" {
		b = append(b, "meta nfproto "+map[Family]string{IPv4: "ipv4", IPv6: "ipv6"}[r.Family])
	}
	proto := r.Proto
	if r.Special == MatchNDP {
		proto = "" // already said by the icmpv6 type match
	}
	switch proto {
	case "tcp", "udp":
		if r.Port != nil {
			b = append(b, r.Proto+" dport "+r.Port.String())
		} else {
			b = append(b, "meta l4proto "+r.Proto)
		}
	case "icmp":
		if r.Family == IPv6 {
			b = append(b, "meta l4proto ipv6-icmp")
		} else {
			b = append(b, "meta l4proto icmp")
		}
	}
	b = append(b, string(r.Verdict))
	return strings.Join(b, " ") + `  # ` + r.Comment
}

// AddrRange is an inclusive address range (one CIDR, or several merged).
type AddrRange struct {
	From netip.Addr `json:"from"`
	To   netip.Addr `json:"to"`
}

// Set is one named nftables set. A peer set holds single addresses; the
// always-allow sets hold ranges (CIDRs, merged so they never overlap).
type Set struct {
	Name   string `json:"name"`
	Family Family `json:"family"`
	// Tag is the ZTNA tag the set holds the members of; "" for always-allow.
	Tag    string       `json:"tag,omitempty"`
	Addrs  []netip.Addr `json:"addrs,omitempty"`
	Ranges []AddrRange  `json:"ranges,omitempty"`
}

// Interval reports whether the set holds ranges rather than single addresses.
func (s Set) Interval() bool { return s.Tag == "" }

// Elements is how many entries the set holds.
func (s Set) Elements() int { return len(s.Addrs) + len(s.Ranges) }

// Ruleset is the complete content of the `inet charon` table.
type Ruleset struct {
	Rules []PlannedRule `json:"rules"`
	Sets  []Set         `json:"sets"`
	// Policies is how many policies were enforced; Ignored how many were not
	// this host's to enforce (role source, targets fortinet).
	Policies int `json:"policies"`
	Ignored  int `json:"ignored"`
	// Skipped counts invalid addresses / CIDRs the server sent. They are left
	// out (an unparsable address is never handed to the kernel) and reported.
	Skipped int `json:"skipped"`
}

// Elements is the total number of set elements.
func (rs *Ruleset) Elements() int {
	n := 0
	for _, s := range rs.Sets {
		n += s.Elements()
	}
	return n
}

// Hash identifies the ruleset's content — what "is the installed table the
// planned one" compares.
func (rs *Ruleset) Hash() string {
	h := sha256.New()
	for _, r := range rs.Rules {
		fmt.Fprintf(h, "R|%s\n", r.String())
	}
	for _, s := range rs.Sets {
		fmt.Fprintf(h, "S|%s|%s|%s\n", s.Name, s.Family, s.Tag)
		for _, a := range s.Addrs {
			fmt.Fprintf(h, "a|%s\n", a)
		}
		for _, r := range s.Ranges {
			fmt.Fprintf(h, "r|%s|%s\n", r.From, r.To)
		}
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// Summary is the one-line description that goes into the enforcement report.
func (rs *Ruleset) Summary() string {
	s := fmt.Sprintf("%d rule(s), %d set(s), %d address(es) from %d polic", len(rs.Rules), len(rs.Sets), rs.Elements(), rs.Policies)
	if rs.Policies == 1 {
		s += "y"
	} else {
		s += "ies"
	}
	if rs.Skipped > 0 {
		s += fmt.Sprintf("; %d invalid address(es) skipped", rs.Skipped)
	}
	return s
}

// PlanInput is the part of the server's state the planner reads.
type PlanInput struct {
	Policies    []transport.StatePolicy
	Peers       map[string][]string
	AlwaysAllow []string
}

// Enforced reports whether a policy is this host's to enforce inbound.
func Enforced(p transport.StatePolicy) bool {
	if p.Targets != "host" && p.Targets != "both" {
		return false
	}
	return p.Role == "destination" || p.Role == "both"
}

// Plan compiles the policies into the ruleset. It fails — and nothing is
// applied — when a service cannot be parsed or a cap is exceeded: a security
// policy is applied whole or not at all.
func Plan(in PlanInput) (*Ruleset, error) {
	rs := &Ruleset{}
	b := &builder{rs: rs, peerSets: map[string][2]string{}, peers: in.Peers}

	// ── Always first ───────────────────────────────────────────────────
	b.add(PlannedRule{Special: MatchLoopback, Verdict: Accept, Comment: "always: loopback"})
	b.add(PlannedRule{Special: MatchEstablished, Verdict: Accept, Comment: "always: established connections"})
	b.add(PlannedRule{Special: MatchNDP, Family: IPv6, Proto: "icmp", Verdict: Accept, Comment: "always: IPv6 neighbour discovery"})
	a4, a6, skipped := parseCIDRs(in.AlwaysAllow)
	rs.Skipped += skipped
	rs.Sets = append(rs.Sets,
		Set{Name: "always4", Family: IPv4, Ranges: a4},
		Set{Name: "always6", Family: IPv6, Ranges: a6})
	b.add(PlannedRule{Family: IPv4, SrcSet: "always4", Verdict: Accept, Comment: "always: allowed sources"})
	b.add(PlannedRule{Family: IPv6, SrcSet: "always6", Verdict: Accept, Comment: "always: allowed sources"})

	// ── Policies, in the order the server gave them ────────────────────
	gov := governed{}
	for _, p := range in.Policies {
		if !Enforced(p) {
			rs.Ignored++
			continue
		}
		verdict := Accept
		switch p.Action {
		case "allow":
		case "deny":
			verdict = Drop
		default:
			return nil, fmt.Errorf("policy %q has an unknown action %q", p.Name, p.Action)
		}
		rs.Policies++
		services := p.Services
		if len(services) == 0 {
			services = []transport.StateService{{Name: "any", Protocol: "any"}}
		}
		for _, svc := range services {
			if err := b.service(p, svc, verdict, &gov); err != nil {
				return nil, fmt.Errorf("policy %q, service %q: %w", p.Name, svc.Name, err)
			}
		}
	}

	// ── Governed services: reachable only by what was allowed above ────
	for _, proto := range []string{"tcp", "udp"} {
		for _, pr := range mergePorts(gov.ports[proto]) {
			pr := pr
			b.add(PlannedRule{Proto: proto, Port: &pr, Verdict: Drop, Comment: "governed " + proto + "/" + pr.String()})
		}
	}
	if gov.icmp {
		b.add(PlannedRule{Family: IPv4, Proto: "icmp", Verdict: Drop, Comment: "governed icmp"})
		b.add(PlannedRule{Family: IPv6, Proto: "icmp", Verdict: Drop, Comment: "governed icmp"})
	}

	rs.Skipped += b.skipped
	if len(rs.Rules) > MaxRules {
		return nil, fmt.Errorf("the policies compile to %d rules, over the limit of %d — nothing was applied", len(rs.Rules), MaxRules)
	}
	for _, s := range rs.Sets {
		if s.Elements() > MaxSetElements {
			return nil, fmt.Errorf("set %s (tag %q) holds %d addresses, over the limit of %d — nothing was applied", s.Name, s.Tag, s.Elements(), MaxSetElements)
		}
	}
	return rs, nil
}

type governed struct {
	ports map[string][]PortRange
	icmp  bool
}

type builder struct {
	rs       *Ruleset
	peers    map[string][]string
	peerSets map[string][2]string // tag → {v4 set name, v6 set name}
	skipped  int
}

func (b *builder) add(r PlannedRule) { b.rs.Rules = append(b.rs.Rules, r) }

// sets returns the tag's two sets, creating them on first use. Set names are
// generated (p0_4, p0_6, …): a tag name is not safe as a kernel object name
// and may be longer than the kernel allows.
func (b *builder) sets(tag string) [2]string {
	if names, ok := b.peerSets[tag]; ok {
		return names
	}
	idx := len(b.peerSets)
	names := [2]string{fmt.Sprintf("p%d_4", idx), fmt.Sprintf("p%d_6", idx)}
	b.peerSets[tag] = names
	v4, v6, skipped := parseAddrs(b.peers[tag])
	b.skipped += skipped
	b.rs.Sets = append(b.rs.Sets,
		Set{Name: names[0], Family: IPv4, Tag: tag, Addrs: v4},
		Set{Name: names[1], Family: IPv6, Tag: tag, Addrs: v6})
	return names
}

// service emits the rules for one service of one policy.
func (b *builder) service(p transport.StatePolicy, svc transport.StateService, verdict Verdict, gov *governed) error {
	comment := "policy " + p.Name
	// emit adds the rule once per source: both families of the tag's sets,
	// or a single source-less rule.
	emit := func(proto string, port *PortRange) {
		if p.SrcTag == "" {
			b.add(PlannedRule{Proto: proto, Port: port, Verdict: verdict, Comment: comment})
			return
		}
		names := b.sets(p.SrcTag)
		b.add(PlannedRule{Family: IPv4, Proto: proto, Port: port, SrcSet: names[0], Verdict: verdict, Comment: comment})
		b.add(PlannedRule{Family: IPv6, Proto: proto, Port: port, SrcSet: names[1], Verdict: verdict, Comment: comment})
	}

	switch svc.Protocol {
	case "tcp", "udp":
		if strings.TrimSpace(svc.Ports) == "" {
			// A whole protocol: accepted / dropped as asked, but never
			// "governed" — that would default-deny every port of it.
			emit(svc.Protocol, nil)
			return nil
		}
		ports, err := ParsePorts(svc.Ports)
		if err != nil {
			return err
		}
		for i := range ports {
			emit(svc.Protocol, &ports[i])
		}
		if verdict == Accept {
			if gov.ports == nil {
				gov.ports = map[string][]PortRange{}
			}
			gov.ports[svc.Protocol] = append(gov.ports[svc.Protocol], ports...)
		}
	case "icmp":
		if p.SrcTag == "" {
			b.add(PlannedRule{Family: IPv4, Proto: "icmp", Verdict: verdict, Comment: comment})
			b.add(PlannedRule{Family: IPv6, Proto: "icmp", Verdict: verdict, Comment: comment})
		} else {
			names := b.sets(p.SrcTag)
			b.add(PlannedRule{Family: IPv4, Proto: "icmp", SrcSet: names[0], Verdict: verdict, Comment: comment})
			b.add(PlannedRule{Family: IPv6, Proto: "icmp", SrcSet: names[1], Verdict: verdict, Comment: comment})
		}
		if verdict == Accept {
			gov.icmp = true
		}
	case "any":
		emit("", nil)
	default:
		return fmt.Errorf("unknown protocol %q", svc.Protocol)
	}
	return nil
}

// ParsePorts parses a destination-port list — "443", "80,443", "8000-8100"
// or a mix. Strict: digits, commas and hyphens only, 1-65535, no backwards
// range. The server canonicalizes the same way; it is checked again here
// because the result becomes kernel rules.
func ParsePorts(raw string) ([]PortRange, error) {
	var out []PortRange
	for _, entry := range strings.Split(raw, ",") {
		if entry == "" {
			return nil, fmt.Errorf("empty entry in port list %q", raw)
		}
		lo, hi, isRange := strings.Cut(entry, "-")
		l, err := parsePort(lo)
		if err != nil {
			return nil, fmt.Errorf("%q in port list %q: %w", entry, raw, err)
		}
		h := l
		if isRange {
			if h, err = parsePort(hi); err != nil {
				return nil, fmt.Errorf("%q in port list %q: %w", entry, raw, err)
			}
			if h < l {
				return nil, fmt.Errorf("port range %q is backwards", entry)
			}
		}
		out = append(out, PortRange{Lo: l, Hi: h})
	}
	if len(out) == 0 {
		return nil, errors.New("empty port list")
	}
	return out, nil
}

func parsePort(s string) (uint16, error) {
	if s == "" || len(s) > 5 {
		return 0, errors.New("not a port")
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0, errors.New("not a port")
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > 65535 {
		return 0, errors.New("port is outside 1-65535")
	}
	return uint16(n), nil
}

// mergePorts sorts and merges overlapping or adjacent ranges.
func mergePorts(in []PortRange) []PortRange {
	if len(in) == 0 {
		return nil
	}
	rs := append([]PortRange(nil), in...)
	sort.Slice(rs, func(i, j int) bool { return rs[i].Lo < rs[j].Lo })
	out := []PortRange{rs[0]}
	for _, r := range rs[1:] {
		last := &out[len(out)-1]
		if uint32(r.Lo) <= uint32(last.Hi)+1 {
			if r.Hi > last.Hi {
				last.Hi = r.Hi
			}
			continue
		}
		out = append(out, r)
	}
	return out
}

// parseAddrs validates single addresses, splits them by family, sorts and
// de-duplicates. Anything that is not a plain IP address is skipped.
func parseAddrs(raw []string) (v4, v6 []netip.Addr, skipped int) {
	seen := map[netip.Addr]bool{}
	for _, s := range raw {
		a, err := netip.ParseAddr(strings.TrimSpace(s))
		if err != nil || a.Zone() != "" || a.IsUnspecified() {
			skipped++
			continue
		}
		a = a.Unmap()
		if seen[a] {
			continue
		}
		seen[a] = true
		if a.Is4() {
			v4 = append(v4, a)
		} else {
			v6 = append(v6, a)
		}
	}
	sort.Slice(v4, func(i, j int) bool { return v4[i].Less(v4[j]) })
	sort.Slice(v6, func(i, j int) bool { return v6[i].Less(v6[j]) })
	return v4, v6, skipped
}

// parseCIDRs validates CIDRs (a bare address is a /32 or /128), splits them
// by family and merges them into sorted, non-overlapping ranges — an nftables
// interval set refuses overlapping elements.
func parseCIDRs(raw []string) (v4, v6 []AddrRange, skipped int) {
	for _, s := range raw {
		s = strings.TrimSpace(s)
		p, err := netip.ParsePrefix(s)
		if err != nil {
			a, aerr := netip.ParseAddr(s)
			if aerr != nil || a.Zone() != "" {
				skipped++
				continue
			}
			p = netip.PrefixFrom(a.Unmap(), a.Unmap().BitLen())
		}
		if p.Addr().Zone() != "" {
			skipped++
			continue
		}
		p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()).Masked()
		if !p.IsValid() {
			skipped++
			continue
		}
		r := AddrRange{From: p.Addr(), To: lastAddr(p)}
		if p.Addr().Is4() {
			v4 = append(v4, r)
		} else {
			v6 = append(v6, r)
		}
	}
	return mergeRanges(v4), mergeRanges(v6), skipped
}

// lastAddr is the highest address in the prefix.
func lastAddr(p netip.Prefix) netip.Addr {
	b := p.Addr().AsSlice()
	for i := p.Bits(); i < len(b)*8; i++ {
		b[i/8] |= 1 << (7 - uint(i%8))
	}
	a, _ := netip.AddrFromSlice(b)
	return a
}

func mergeRanges(in []AddrRange) []AddrRange {
	if len(in) == 0 {
		return nil
	}
	rs := append([]AddrRange(nil), in...)
	sort.Slice(rs, func(i, j int) bool { return rs[i].From.Less(rs[j].From) })
	out := []AddrRange{rs[0]}
	for _, r := range rs[1:] {
		last := &out[len(out)-1]
		// Overlapping, or starting right after the previous range ends.
		next := last.To.Next()
		if !last.To.Less(r.From) || (next.IsValid() && next == r.From) {
			if last.To.Less(r.To) {
				last.To = r.To
			}
			continue
		}
		out = append(out, r)
	}
	return out
}
