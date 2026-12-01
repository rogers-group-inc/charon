// Package firewall reads the host's packet-filter configuration.
//
// Phase 1 is READ-ONLY: Inventory() reports what is there so an administrator
// (`charon-agent firewall show`) and the posture collector can see it. Nothing
// in this package writes a rule. Host enforcement — a dedicated `inet charon`
// nftables table on Linux, Charon-owned rules on Windows — arrives with the
// micro-segmentation phase and will add to the Backend interface below.
//
// The ownership rule that phase will follow is already reflected here: the
// inventory marks which objects are Charon's (`charon` table / `charon-*`
// rule group) and which belong to the host, because the agent will only ever
// write the former.
package firewall

import "strings"

// OwnedPrefix marks firewall objects the agent owns. Everything else belongs
// to the host's administrator and is only ever read.
const OwnedPrefix = "charon"

// Backend is what a platform implements. Phase 1 has one method.
type Backend interface {
	Inventory() (*Inventory, error)
}

// Inventory is a point-in-time picture of the host firewall.
type Inventory struct {
	// Platform is runtime.GOOS. Backend names the mechanism read:
	// "nftables", "windows-firewall", or "none" when the platform has no reader.
	Platform string `json:"platform"`
	Backend  string `json:"backend"`
	// Frontend is the management layer in front of the backend on Linux:
	// "firewalld", "ufw" or "" (none detected / not applicable).
	Frontend string `json:"frontend,omitempty"`
	// Enabled is the posture answer: is a firewall actually filtering inbound
	// traffic. nil = could not be determined (never reported as false).
	Enabled *bool `json:"enabled,omitempty"`

	// Linux.
	Tables []Table `json:"tables,omitempty"`
	// Windows.
	Profiles []Profile `json:"profiles,omitempty"`
	Rules    []Rule    `json:"rules,omitempty"`

	// RuleCount is every rule found; OwnedRuleCount the subset Charon owns.
	RuleCount      int `json:"ruleCount"`
	OwnedRuleCount int `json:"ownedRuleCount"`

	// Raw is the backend's own text rendering when one is cheaply available
	// (`nft list ruleset`). Shown by `firewall show`; never sent to the server.
	Raw string `json:"raw,omitempty"`
	// Notes are things the reader could not see or wants the admin to know
	// (missing privilege, legacy iptables in use, …).
	Notes []string `json:"notes,omitempty"`
}

// Table is one nftables table.
type Table struct {
	Family string  `json:"family"` // inet | ip | ip6 | arp | bridge | netdev
	Name   string  `json:"name"`
	Owned  bool    `json:"owned"`
	Chains []Chain `json:"chains"`
}

// Chain is one nftables chain. Hook/Policy are empty for a regular
// (non-base) chain, which only runs when jumped to.
type Chain struct {
	Name     string `json:"name"`
	Type     string `json:"type,omitempty"`   // filter | nat | route
	Hook     string `json:"hook,omitempty"`   // input | output | forward | …
	Policy   string `json:"policy,omitempty"` // accept | drop
	Priority *int   `json:"priority,omitempty"`
	Rules    int    `json:"rules"`
}

// Profile is one Windows Firewall profile.
type Profile struct {
	Name            string `json:"name"` // domain | private | public
	Enabled         bool   `json:"enabled"`
	Active          bool   `json:"active"`
	DefaultInbound  string `json:"defaultInbound"`  // allow | block
	DefaultOutbound string `json:"defaultOutbound"` // allow | block
}

// Rule is one Windows Firewall rule.
type Rule struct {
	Name        string `json:"name"`
	Group       string `json:"group,omitempty"`
	Direction   string `json:"direction"` // in | out
	Action      string `json:"action"`    // allow | block
	Enabled     bool   `json:"enabled"`
	Protocol    string `json:"protocol,omitempty"`
	LocalPorts  string `json:"localPorts,omitempty"`
	RemotePorts string `json:"remotePorts,omitempty"`
	RemoteAddrs string `json:"remoteAddrs,omitempty"`
	Profiles    string `json:"profiles,omitempty"`
	Program     string `json:"program,omitempty"`
	Owned       bool   `json:"owned"`
}

// IsOwnedName reports whether a table / rule / group name is Charon's:
// exactly "charon" or starting "charon-", case-insensitively. "charonX" is
// NOT owned — the boundary must not swallow a host object that merely starts
// with the same letters.
func IsOwnedName(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	return n == OwnedPrefix || strings.HasPrefix(n, OwnedPrefix+"-")
}

// ProtocolName renders an IP protocol number the way firewall tools do.
func ProtocolName(n int) string {
	switch n {
	case 1:
		return "icmp"
	case 6:
		return "tcp"
	case 17:
		return "udp"
	case 47:
		return "gre"
	case 58:
		return "icmpv6"
	case 256:
		return "any"
	}
	if n < 0 {
		return ""
	}
	return "proto-" + itoa(n)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

func boolPtr(b bool) *bool { return &b }
