//go:build linux

package firewall

import (
	"bufio"
	"bytes"
	"context"
	"os"
	"os/exec"
	"sort"
	"strings"
	"time"

	"github.com/google/nftables"
)

// nftBackend reads nftables over netlink (github.com/google/nftables, pure
// Go) — so the inventory works on a host with no `nft` binary installed, and
// on every distribution family the agent targets (RHEL / CentOS / Fedora /
// Debian / Ubuntu all filter through nftables, including when the admin
// drives it with firewalld, ufw or the iptables-nft shim).
type nftBackend struct{}

// New returns the Linux reader.
func New() Backend { return nftBackend{} }

const (
	rawTimeout  = 10 * time.Second
	rawMaxBytes = 1 << 20
)

func (nftBackend) Inventory() (*Inventory, error) {
	inv := &Inventory{Platform: "linux", Backend: "nftables", Frontend: detectFrontend()}

	conn, err := nftables.New()
	if err != nil {
		inv.Notes = append(inv.Notes, "could not open netlink: "+err.Error())
		return finishLinux(inv, false), nil
	}
	tables, err := conn.ListTables()
	if err != nil {
		// Listing needs CAP_NET_ADMIN. Without it the answer is "unknown",
		// never "no firewall".
		inv.Notes = append(inv.Notes, "could not list nftables tables (needs CAP_NET_ADMIN): "+err.Error())
		return finishLinux(inv, false), nil
	}
	chains, err := conn.ListChains()
	if err != nil {
		inv.Notes = append(inv.Notes, "could not list nftables chains: "+err.Error())
		return finishLinux(inv, false), nil
	}

	byTable := map[string]*Table{}
	order := make([]string, 0, len(tables))
	for _, t := range tables {
		key := familyName(t.Family) + "/" + t.Name
		byTable[key] = &Table{Family: familyName(t.Family), Name: t.Name, Owned: IsOwnedName(t.Name), Chains: []Chain{}}
		order = append(order, key)
	}
	for _, c := range chains {
		if c.Table == nil {
			continue
		}
		key := familyName(c.Table.Family) + "/" + c.Table.Name
		tbl := byTable[key]
		if tbl == nil {
			continue
		}
		ch := Chain{Name: c.Name, Type: string(c.Type)}
		if c.Hooknum != nil {
			ch.Hook = hookName(c.Table.Family, uint32(*c.Hooknum))
			if c.Priority != nil {
				p := int(*c.Priority)
				ch.Priority = &p
			}
			if c.Policy != nil {
				if *c.Policy == nftables.ChainPolicyDrop {
					ch.Policy = "drop"
				} else {
					ch.Policy = "accept"
				}
			}
		}
		if rules, rerr := conn.GetRules(c.Table, c); rerr == nil {
			ch.Rules = len(rules)
		}
		tbl.Chains = append(tbl.Chains, ch)
		inv.RuleCount += ch.Rules
		if tbl.Owned {
			inv.OwnedRuleCount += ch.Rules
		}
	}
	sort.Strings(order)
	for _, key := range order {
		inv.Tables = append(inv.Tables, *byTable[key])
	}
	inv.Raw = rawRuleset()
	return finishLinux(inv, true), nil
}

// finishLinux derives the posture answer. listed=false means the ruleset
// could not be read, so only a positive frontend signal can answer.
func finishLinux(inv *Inventory, listed bool) *Inventory {
	if inv.Tables == nil {
		inv.Tables = []Table{}
	}
	switch {
	case inv.Frontend != "":
		inv.Enabled = boolPtr(true)
	case listed:
		inv.Enabled = boolPtr(filtersInbound(inv.Tables))
	}
	return inv
}

// filtersInbound: a base chain on the input hook that either drops by
// default or carries at least one rule is a firewall doing something. An
// empty accept-all input chain is not.
func filtersInbound(tables []Table) bool {
	for _, t := range tables {
		for _, c := range t.Chains {
			if c.Hook != "input" {
				continue
			}
			if c.Policy == "drop" || c.Rules > 0 {
				return true
			}
		}
	}
	return false
}

func familyName(f nftables.TableFamily) string {
	switch f {
	case nftables.TableFamilyINet:
		return "inet"
	case nftables.TableFamilyIPv4:
		return "ip"
	case nftables.TableFamilyIPv6:
		return "ip6"
	case nftables.TableFamilyARP:
		return "arp"
	case nftables.TableFamilyBridge:
		return "bridge"
	case nftables.TableFamilyNetdev:
		return "netdev"
	}
	return "family-" + itoa(int(f))
}

// hookName maps a netfilter hook number to its name. The numbering is shared
// by the inet / ip / ip6 / bridge families; netdev and arp have their own.
func hookName(f nftables.TableFamily, n uint32) string {
	switch f {
	case nftables.TableFamilyNetdev:
		if n == 0 {
			return "ingress"
		}
		if n == 1 {
			return "egress"
		}
	case nftables.TableFamilyARP:
		switch n {
		case 0:
			return "input"
		case 1:
			return "output"
		case 2:
			return "forward"
		}
	default:
		switch n {
		case 0:
			return "prerouting"
		case 1:
			return "input"
		case 2:
			return "forward"
		case 3:
			return "output"
		case 4:
			return "postrouting"
		case 5:
			return "ingress"
		}
	}
	return "hook-" + itoa(int(n))
}

// detectFrontend names the management layer the admin drives, if any.
func detectFrontend() string {
	if unitActive("firewalld") {
		return "firewalld"
	}
	if ufwEnabled("/etc/ufw/ufw.conf") {
		return "ufw"
	}
	return ""
}

func unitActive(unit string) bool {
	path, err := exec.LookPath("systemctl")
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Fixed argv, no shell. Exit 0 = active.
	return exec.CommandContext(ctx, path, "is-active", "--quiet", unit).Run() == nil //nolint:gosec
}

// ufwEnabled reads ufw's own switch. ufw writes ENABLED=yes when the admin
// ran `ufw enable`; the rules it then loads show up in the nftables listing.
func ufwEnabled(path string) bool {
	f, err := os.Open(path) //nolint:gosec // fixed system path
	if err != nil {
		return false
	}
	defer f.Close()
	return parseUfwEnabled(f)
}

func parseUfwEnabled(r interface{ Read([]byte) (int, error) }) bool {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if strings.HasPrefix(line, "#") {
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok && strings.TrimSpace(k) == "ENABLED" {
			return strings.EqualFold(strings.Trim(strings.TrimSpace(v), `"'`), "yes")
		}
	}
	return false
}

// rawRuleset returns `nft list ruleset` when the tool is installed. It is a
// convenience for the admin reading `firewall show`; the structured listing
// above never depends on it.
func rawRuleset() string {
	path, err := exec.LookPath("nft")
	if err != nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), rawTimeout)
	defer cancel()
	var out bytes.Buffer
	cmd := exec.CommandContext(ctx, path, "list", "ruleset") //nolint:gosec // fixed argv, no shell
	cmd.Stdout = &limitedWriter{w: &out, left: rawMaxBytes}
	if err := cmd.Run(); err != nil {
		return ""
	}
	return out.String()
}

// limitedWriter keeps the first `left` bytes and silently drops the rest, so
// a host with an enormous ruleset cannot balloon the agent's memory.
type limitedWriter struct {
	w    *bytes.Buffer
	left int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	n := len(p)
	if l.left > 0 {
		if len(p) > l.left {
			p = p[:l.left]
		}
		l.w.Write(p)
		l.left -= len(p)
	}
	return n, nil
}
