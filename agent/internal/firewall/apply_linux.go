//go:build linux

package firewall

import (
	"encoding/binary"
	"fmt"
	"net/netip"
	"strings"

	"github.com/google/nftables"
	"github.com/google/nftables/binaryutil"
	"github.com/google/nftables/expr"
	"github.com/google/nftables/userdata"
	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

// nftApplier writes the agent's own table, `inet charon`, over netlink. It is
// a mechanical translation of a Ruleset — every decision about WHAT to filter
// is the planner's (plan.go).
//
// It touches exactly one kernel object tree: the table named TableName in the
// inet family. No other table, chain or rule is ever read for writing,
// flushed or deleted (business rule 17).
type nftApplier struct{}

// NewApplier returns the Linux applier.
func NewApplier() Applier { return nftApplier{} }

func (nftApplier) Supported() bool     { return true }
func (nftApplier) BackendName() string { return "nftables" }

// elementChunk is how many set elements travel in one netlink message. A
// netlink attribute's length field is 16 bits, so a large set cannot be one
// message; the chunks still belong to the same atomic batch.
const elementChunk = 512

// open dials netfilter netlink with send / receive buffers big enough for a
// batch of the given size. A batch is ONE sendmsg, and the kernel refuses it
// ("message too long") when it does not fit the socket's send buffer; the
// default is a few hundred kilobytes, a full-size set is over a megabyte.
// Raising it needs CAP_NET_ADMIN, which every write here needs anyway; where
// it is refused the default stays and only an oversized batch fails.
func open(elements, rules int) (*nftables.Conn, error) {
	size := 4<<20 + elements*64 + rules*1024
	if size > 256<<20 {
		size = 256 << 20
	}
	return nftables.New(nftables.WithSockOptions(func(c *netlink.Conn) error {
		rc, err := c.SyscallConn()
		if err != nil {
			return nil
		}
		_ = rc.Control(func(fd uintptr) {
			// The FORCE variants ignore net.core.{w,r}mem_max but need the
			// capability in the initial user namespace; inside a container
			// the plain ones still raise the buffer as far as the sysctl allows.
			if unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_SNDBUFFORCE, size) != nil {
				_ = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_SNDBUF, size)
			}
			if unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RCVBUFFORCE, size) != nil {
				_ = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RCVBUF, size)
			}
		})
		return nil
	}))
}

func ownTable() *nftables.Table {
	return &nftables.Table{Family: nftables.TableFamilyINet, Name: TableName}
}

// Apply installs the ruleset as ONE netlink batch: (create-if-missing,
// delete, create, sets, chain, rules) → Flush. The kernel commits a batch
// atomically, so packets see either the old table or the new one — never
// neither and never half of one. The create-if-missing in front is what makes
// the delete safe when no table exists yet.
func (nftApplier) Apply(rs *Ruleset) error {
	if rs == nil {
		return fmt.Errorf("no ruleset to apply")
	}
	c, err := open(rs.Elements()*2, len(rs.Rules))
	if err != nil {
		return fmt.Errorf("open netlink: %w", err)
	}
	c.AddTable(ownTable())
	c.DelTable(ownTable())
	t := c.AddTable(ownTable())

	sets := map[string]*nftables.Set{}
	for i := range rs.Sets {
		s := &rs.Sets[i]
		set := &nftables.Set{Table: t, Name: s.Name, Interval: s.Interval()}
		if s.Family == IPv6 {
			set.KeyType = nftables.TypeIP6Addr
		} else {
			set.KeyType = nftables.TypeIPAddr
		}
		if err := c.AddSet(set, nil); err != nil {
			return fmt.Errorf("set %s: %w", s.Name, err)
		}
		elems := setElements(s)
		for len(elems) > 0 {
			n := min(len(elems), elementChunk)
			if err := c.SetAddElements(set, elems[:n]); err != nil {
				return fmt.Errorf("set %s: %w", s.Name, err)
			}
			elems = elems[n:]
		}
		sets[s.Name] = set
	}

	policy := nftables.ChainPolicyAccept
	chain := c.AddChain(&nftables.Chain{
		Name:     ChainName,
		Table:    t,
		Type:     nftables.ChainTypeFilter,
		Hooknum:  nftables.ChainHookInput,
		Priority: nftables.ChainPriorityRef(nftables.ChainPriority(ChainPriority)),
		Policy:   &policy,
	})

	hash := rs.Hash()
	for i, r := range rs.Rules {
		exprs, err := ruleExprs(r, sets)
		if err != nil {
			return fmt.Errorf("rule %d (%s): %w", i, r.Comment, err)
		}
		comment := r.Comment
		if i == 0 {
			comment = hashCommentPrefix + hash + " · " + comment
		}
		c.AddRule(&nftables.Rule{
			Table:    t,
			Chain:    chain,
			Exprs:    exprs,
			UserData: userdata.AppendString(nil, userdata.TypeComment, comment),
		})
	}
	if err := c.Flush(); err != nil {
		return fmt.Errorf("commit the %s table: %w", TableName, err)
	}
	return nil
}

// Remove deletes the agent's table. The create-if-missing in the same batch
// makes it succeed when the table is not there.
func (nftApplier) Remove() error {
	c, err := open(0, 0)
	if err != nil {
		return fmt.Errorf("open netlink: %w", err)
	}
	c.AddTable(ownTable())
	c.DelTable(ownTable())
	if err := c.Flush(); err != nil {
		return fmt.Errorf("remove the %s table: %w", TableName, err)
	}
	return nil
}

// Installed reads the agent's own table back.
func (nftApplier) Installed() (*Installed, error) {
	c, err := nftables.New()
	if err != nil {
		return nil, fmt.Errorf("open netlink: %w", err)
	}
	tables, err := c.ListTables()
	if err != nil {
		return nil, fmt.Errorf("list tables: %w", err)
	}
	var own *nftables.Table
	for _, t := range tables {
		if t.Family == nftables.TableFamilyINet && t.Name == TableName {
			own = t
		}
	}
	out := &Installed{}
	if own == nil {
		return out, nil
	}
	out.Present = true
	if sets, err := c.GetSets(own); err == nil {
		out.Sets = len(sets)
	}
	rules, err := c.GetRules(own, &nftables.Chain{Name: ChainName, Table: own})
	if err != nil {
		// The table exists without our chain: present, but not ours as planned.
		return out, nil
	}
	out.Rules = len(rules)
	if len(rules) > 0 {
		if comment, ok := userdata.GetString(rules[0].UserData, userdata.TypeComment); ok && strings.HasPrefix(comment, hashCommentPrefix) {
			rest := strings.TrimPrefix(comment, hashCommentPrefix)
			out.Hash, _, _ = strings.Cut(rest, " ")
		}
	}
	return out, nil
}

// setElements renders a set's content. An interval set stores each range as
// a start element and an "interval end" element one past its last address;
// a range that runs to the top of the address space has no end element.
func setElements(s *Set) []nftables.SetElement {
	var out []nftables.SetElement
	for _, a := range s.Addrs {
		out = append(out, nftables.SetElement{Key: a.AsSlice()})
	}
	for _, r := range s.Ranges {
		out = append(out, nftables.SetElement{Key: r.From.AsSlice()})
		if next := r.To.Next(); next.IsValid() {
			out = append(out, nftables.SetElement{Key: next.AsSlice(), IntervalEnd: true})
		}
	}
	return out
}

func ifname(n string) []byte {
	b := make([]byte, 16)
	copy(b, n+"\x00")
	return b
}

// ruleExprs translates one planned rule into netlink expressions.
func ruleExprs(r PlannedRule, sets map[string]*nftables.Set) ([]expr.Any, error) {
	var e []expr.Any

	nfproto := func(f Family) {
		proto := byte(unix.NFPROTO_IPV4)
		if f == IPv6 {
			proto = unix.NFPROTO_IPV6
		}
		e = append(e,
			&expr.Meta{Key: expr.MetaKeyNFPROTO, Register: 1},
			&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{proto}})
	}
	l4proto := func(p byte) {
		e = append(e,
			&expr.Meta{Key: expr.MetaKeyL4PROTO, Register: 1},
			&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{p}})
	}

	switch r.Special {
	case MatchLoopback:
		e = append(e,
			&expr.Meta{Key: expr.MetaKeyIIFNAME, Register: 1},
			&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: ifname("lo")})
	case MatchEstablished:
		e = append(e,
			&expr.Ct{Register: 1, Key: expr.CtKeySTATE},
			&expr.Bitwise{
				SourceRegister: 1, DestRegister: 1, Len: 4,
				Mask: binaryutil.NativeEndian.PutUint32(expr.CtStateBitESTABLISHED | expr.CtStateBitRELATED),
				Xor:  binaryutil.NativeEndian.PutUint32(0),
			},
			&expr.Cmp{Op: expr.CmpOpNeq, Register: 1, Data: binaryutil.NativeEndian.PutUint32(0)})
	case MatchNDP:
		// Router / neighbour solicitation and advertisement: types 133-136.
		nfproto(IPv6)
		l4proto(unix.IPPROTO_ICMPV6)
		e = append(e,
			&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseTransportHeader, Offset: 0, Len: 1},
			&expr.Range{Op: expr.CmpOpEq, Register: 1, FromData: []byte{133}, ToData: []byte{136}})
	case "":
	default:
		return nil, fmt.Errorf("unknown match %q", r.Special)
	}

	if r.Special == "" {
		// Source set, or a bare family restriction.
		if r.SrcSet != "" {
			set := sets[r.SrcSet]
			if set == nil {
				return nil, fmt.Errorf("references unknown set %q", r.SrcSet)
			}
			if r.Family != IPv4 && r.Family != IPv6 {
				return nil, fmt.Errorf("a source-set rule needs an address family")
			}
			nfproto(r.Family)
			if r.Family == IPv6 {
				e = append(e, &expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: 8, Len: 16})
			} else {
				e = append(e, &expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: 12, Len: 4})
			}
			e = append(e, &expr.Lookup{SourceRegister: 1, SetName: set.Name, SetID: set.ID})
		} else if r.Family != AnyFamily && r.Proto != "icmp" {
			nfproto(r.Family)
		}

		switch r.Proto {
		case "tcp", "udp":
			p := byte(unix.IPPROTO_TCP)
			if r.Proto == "udp" {
				p = unix.IPPROTO_UDP
			}
			l4proto(p)
			if r.Port != nil {
				e = append(e, &expr.Payload{DestRegister: 1, Base: expr.PayloadBaseTransportHeader, Offset: 2, Len: 2})
				lo := binary.BigEndian.AppendUint16(nil, r.Port.Lo)
				if r.Port.Lo == r.Port.Hi {
					e = append(e, &expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: lo})
				} else {
					e = append(e, &expr.Range{Op: expr.CmpOpEq, Register: 1, FromData: lo, ToData: binary.BigEndian.AppendUint16(nil, r.Port.Hi)})
				}
			}
		case "icmp":
			// ICMP is one protocol per family; the planner always says which.
			switch r.Family {
			case IPv4:
				nfprotoIfUnset(&e, r, IPv4)
				l4proto(unix.IPPROTO_ICMP)
			case IPv6:
				nfprotoIfUnset(&e, r, IPv6)
				l4proto(unix.IPPROTO_ICMPV6)
			default:
				return nil, fmt.Errorf("an icmp rule needs an address family")
			}
		case "":
		default:
			return nil, fmt.Errorf("unknown protocol %q", r.Proto)
		}
	}

	e = append(e, &expr.Counter{})
	switch r.Verdict {
	case Accept:
		e = append(e, &expr.Verdict{Kind: expr.VerdictAccept})
	case Drop:
		e = append(e, &expr.Verdict{Kind: expr.VerdictDrop})
	default:
		return nil, fmt.Errorf("unknown verdict %q", r.Verdict)
	}
	return e, nil
}

// nfprotoIfUnset adds the family match for an icmp rule that has no source
// set (a set rule already matched the family before its address lookup).
func nfprotoIfUnset(e *[]expr.Any, r PlannedRule, f Family) {
	if r.SrcSet != "" {
		return
	}
	proto := byte(unix.NFPROTO_IPV4)
	if f == IPv6 {
		proto = unix.NFPROTO_IPV6
	}
	*e = append(*e,
		&expr.Meta{Key: expr.MetaKeyNFPROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{proto}})
}

var _ = netip.Addr{} // netip types flow in through Ruleset
