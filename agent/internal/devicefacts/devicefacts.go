// Package devicefacts reports what kind of machine this is and who manages
// it, so the server can tag the DEVICE — a server nobody signs in to has no
// user to derive tags from.
//
//	kind       server | workstation
//	domain     the directory domain the host is joined to, if any
//	managedBy  intune | ad | satellite | arc — the systems that own this host
//
// These are assertions by the device, exactly like its hostname: anyone with
// administrator rights on an enrolled host can change them. The server treats
// them that way (business rule 16). Every probe is a fixed read — a registry
// value, a file's existence, one fixed command — and a probe that cannot tell
// reports nothing rather than guessing.
//
// managedBy also tells the host-enforcement phase whose firewall policy the
// agent will be sharing the host with (Intune / Group Policy / firewalld
// driven by Satellite).
package devicefacts

import (
	"sort"
	"strings"

	"github.com/charon/agent/internal/transport"
)

// Management systems, as the server spells them (tagService MANAGED_BY_VALUES).
const (
	Intune    = "intune"
	AD        = "ad"
	Satellite = "satellite"
	Arc       = "arc"
)

// probes are the per-OS readers; a struct so tests can substitute them.
type probes struct {
	kind      func() string
	domain    func() string
	managedBy func() []string
}

var osProbes = probes{kind: kind, domain: domain, managedBy: managedBy}

// Collect snapshots the device facts. Never nil.
func Collect() *transport.DeviceFacts { return collect(osProbes) }

func collect(p probes) *transport.DeviceFacts {
	f := &transport.DeviceFacts{}
	if k := p.kind(); k == "server" || k == "workstation" {
		f.Kind = k
	}
	f.Domain = strings.ToLower(strings.TrimSpace(p.domain()))
	by := map[string]bool{}
	for _, m := range p.managedBy() {
		switch m {
		case Intune, AD, Satellite, Arc:
			by[m] = true
		}
	}
	// A host joined to a directory domain is under that directory's policy.
	if f.Domain != "" {
		by[AD] = true
	}
	f.ManagedBy = make([]string, 0, len(by))
	for m := range by {
		f.ManagedBy = append(f.ManagedBy, m)
	}
	sort.Strings(f.ManagedBy)
	return f
}
