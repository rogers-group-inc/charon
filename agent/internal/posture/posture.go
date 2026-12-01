// Package posture collects the device signals the server's posture policy
// evaluates (src/services/postureService.ts): disk encryption, host firewall,
// antivirus and the OS version.
//
// Every signal is three-valued. A collector that cannot tell returns nil and
// the field is omitted from the report — it must never be sent as false, and
// never guessed as true. The server decides what an absent signal means.
//
// The firewall signal comes from the firewall package's inventory on every
// platform that has a reader, so posture and `charon-agent firewall show`
// can never disagree.
package posture

import (
	"context"
	"os/exec"
	"strings"
	"time"

	"github.com/charon/agent/internal/collectors"
	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/transport"
)

// probeTimeout bounds each OS command. PowerShell start-up alone can take
// seconds on a busy host; a hung probe must not stall the posture loop.
const probeTimeout = 30 * time.Second

// probes are the per-OS readers. A struct so tests can substitute them —
// the real ones spawn OS commands that take seconds.
type probes struct {
	diskEncryption   func() *bool
	antivirus        func() *bool
	firewallFallback func() *bool
}

var osProbes = probes{diskEncryption: diskEncryption, antivirus: antivirus, firewallFallback: firewallFallback}

// Collect snapshots the host's posture.
func Collect(fw firewall.Backend, agentVersion string) *transport.Posture {
	return collect(fw, agentVersion, osProbes)
}

func collect(fw firewall.Backend, agentVersion string, pr probes) *transport.Posture {
	p := &transport.Posture{
		DiskEncryption: pr.diskEncryption(),
		Antivirus:      pr.antivirus(),
	}
	if fw != nil {
		if inv, err := fw.Inventory(); err == nil && inv != nil {
			p.Firewall = inv.Enabled
		}
	}
	if p.Firewall == nil {
		p.Firewall = pr.firewallFallback()
	}
	if info := collectors.SystemInfoOnce(agentVersion); info != nil {
		p.OsVersion = info.OS
	}
	return p
}

// run executes a fixed command (no shell) and returns its trimmed stdout.
// ok is false when the command is missing, fails or times out.
func run(name string, args ...string) (string, bool) {
	path, err := exec.LookPath(name)
	if err != nil {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, args...).Output() //nolint:gosec // fixed argv from this package
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(string(out)), true
}

func boolPtr(b bool) *bool { return &b }
