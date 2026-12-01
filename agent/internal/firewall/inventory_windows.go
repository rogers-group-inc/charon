//go:build windows

package firewall

import (
	"fmt"
	"runtime"
	"strings"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
)

// winBackend reads Windows Defender Firewall through its COM API
// (HNetCfg.FwPolicy2 — INetFwPolicy2). In-process COM rather than PowerShell:
// `Get-NetFirewallRule` takes tens of seconds on a host with a few thousand
// rules and spawns a process each time.
type winBackend struct{}

// New returns the Windows reader.
func New() Backend { return winBackend{} }

// NET_FW_PROFILE_TYPE2 bits.
const (
	profileDomain  = 1
	profilePrivate = 2
	profilePublic  = 4
	profileAll     = 0x7fffffff
)

// maxRules bounds the listing. A host past this has a firewall problem the
// inventory cannot usefully render anyway; the count stays exact.
const maxRules = 20000

func (winBackend) Inventory() (inv *Inventory, err error) {
	inv = &Inventory{Platform: "windows", Backend: "windows-firewall", Profiles: []Profile{}, Rules: []Rule{}}

	// COM apartments are per OS thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if cerr := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); cerr != nil {
		// S_FALSE (already initialised on this thread) is fine; go-ole reports
		// it as an OleError with code 1.
		if oe, ok := cerr.(*ole.OleError); !ok || oe.Code() != 1 {
			inv.Notes = append(inv.Notes, "COM initialisation failed: "+cerr.Error())
			return inv, nil
		}
	}
	defer ole.CoUninitialize()

	// go-ole panics on some malformed VARIANTs; an inventory must never take
	// the service down.
	defer func() {
		if r := recover(); r != nil {
			inv.Notes = append(inv.Notes, fmt.Sprintf("firewall read aborted: %v", r))
			err = nil
		}
	}()

	unk, cerr := oleutil.CreateObject("HNetCfg.FwPolicy2")
	if cerr != nil {
		inv.Notes = append(inv.Notes, "Windows Firewall API unavailable: "+cerr.Error())
		return inv, nil
	}
	defer unk.Release()
	policy, cerr := unk.QueryInterface(ole.IID_IDispatch)
	if cerr != nil {
		inv.Notes = append(inv.Notes, "Windows Firewall API unavailable: "+cerr.Error())
		return inv, nil
	}
	defer policy.Release()

	active := intProp(policy, "CurrentProfileTypes")
	anyActiveEnabled := false
	for _, p := range []struct {
		bit  int
		name string
	}{{profileDomain, "domain"}, {profilePrivate, "private"}, {profilePublic, "public"}} {
		prof := Profile{
			Name:            p.name,
			Enabled:         boolProp(policy, "FirewallEnabled", p.bit),
			Active:          active&p.bit != 0,
			DefaultInbound:  actionName(intProp(policy, "DefaultInboundAction", p.bit)),
			DefaultOutbound: actionName(intProp(policy, "DefaultOutboundAction", p.bit)),
		}
		if prof.Active && prof.Enabled {
			anyActiveEnabled = true
		}
		inv.Profiles = append(inv.Profiles, prof)
	}
	// Posture: the firewall is on when every ACTIVE profile is. With no
	// profile reported active (no network), fall back to "any enabled".
	enabled := anyActiveEnabled
	if active&(profileDomain|profilePrivate|profilePublic) != 0 {
		enabled = true
		for _, p := range inv.Profiles {
			if p.Active && !p.Enabled {
				enabled = false
			}
		}
	} else {
		for _, p := range inv.Profiles {
			if p.Enabled {
				enabled = true
			}
		}
	}
	inv.Enabled = boolPtr(enabled)

	rulesVar, cerr := oleutil.GetProperty(policy, "Rules")
	if cerr != nil {
		inv.Notes = append(inv.Notes, "could not list firewall rules: "+cerr.Error())
		return inv, nil
	}
	rules := rulesVar.ToIDispatch()
	defer rules.Release()

	ferr := oleutil.ForEach(rules, func(v *ole.VARIANT) error {
		r := v.ToIDispatch()
		if r == nil {
			return nil
		}
		defer r.Release()
		inv.RuleCount++
		name := strProp(r, "Name")
		group := strProp(r, "Grouping")
		owned := IsOwnedName(name) || IsOwnedName(group)
		if owned {
			inv.OwnedRuleCount++
		}
		if len(inv.Rules) >= maxRules {
			return nil // keep counting, stop collecting
		}
		rule := Rule{
			Name:        name,
			Group:       group,
			Enabled:     boolProp(r, "Enabled"),
			Protocol:    ProtocolName(intProp(r, "Protocol")),
			LocalPorts:  strProp(r, "LocalPorts"),
			RemotePorts: strProp(r, "RemotePorts"),
			RemoteAddrs: strProp(r, "RemoteAddresses"),
			Profiles:    profileNames(intProp(r, "Profiles")),
			Program:     strProp(r, "ApplicationName"),
			Owned:       owned,
		}
		if intProp(r, "Direction") == 2 {
			rule.Direction = "out"
		} else {
			rule.Direction = "in"
		}
		rule.Action = actionName(intProp(r, "Action"))
		inv.Rules = append(inv.Rules, rule)
		return nil
	})
	if ferr != nil {
		inv.Notes = append(inv.Notes, "firewall rule listing stopped early: "+ferr.Error())
	}
	if inv.RuleCount > len(inv.Rules) {
		inv.Notes = append(inv.Notes, fmt.Sprintf("showing the first %d of %d rules", len(inv.Rules), inv.RuleCount))
	}
	return inv, nil
}

// actionName maps NET_FW_ACTION: 0 = block, 1 = allow.
func actionName(n int) string {
	if n == 1 {
		return "allow"
	}
	return "block"
}

func profileNames(bits int) string {
	if bits == profileAll || bits&(profileDomain|profilePrivate|profilePublic) == profileDomain|profilePrivate|profilePublic {
		return "all"
	}
	var out []string
	if bits&profileDomain != 0 {
		out = append(out, "domain")
	}
	if bits&profilePrivate != 0 {
		out = append(out, "private")
	}
	if bits&profilePublic != 0 {
		out = append(out, "public")
	}
	return strings.Join(out, ",")
}

// The property readers below swallow errors on purpose: a rule with one
// unreadable property is still worth listing with that field blank.

func strProp(d *ole.IDispatch, name string) string {
	v, err := oleutil.GetProperty(d, name)
	if err != nil || v == nil {
		return ""
	}
	defer v.Clear() //nolint:errcheck
	if s, ok := v.Value().(string); ok {
		return s
	}
	return ""
}

func intProp(d *ole.IDispatch, name string, params ...interface{}) int {
	v, err := oleutil.GetProperty(d, name, params...)
	if err != nil || v == nil {
		return -1
	}
	defer v.Clear() //nolint:errcheck
	switch n := v.Value().(type) {
	case int:
		return n
	case int8:
		return int(n)
	case int16:
		return int(n)
	case int32:
		return int(n)
	case int64:
		return int(n)
	case uint8:
		return int(n)
	case uint16:
		return int(n)
	case uint32:
		return int(n)
	case uint64:
		return int(n)
	}
	return -1
}

func boolProp(d *ole.IDispatch, name string, params ...interface{}) bool {
	v, err := oleutil.GetProperty(d, name, params...)
	if err != nil || v == nil {
		return false
	}
	defer v.Clear() //nolint:errcheck
	if b, ok := v.Value().(bool); ok {
		return b
	}
	return false
}
