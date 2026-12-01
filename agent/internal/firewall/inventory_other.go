//go:build !linux && !windows

package firewall

import "runtime"

type noBackend struct{}

// New returns the platform's reader. There is none here (macOS and others):
// the agent reports telemetry and answers the CLI, but has no firewall view.
func New() Backend { return noBackend{} }

func (noBackend) Inventory() (*Inventory, error) {
	return &Inventory{
		Platform: runtime.GOOS,
		Backend:  "none",
		Notes:    []string{"no firewall reader for this platform"},
	}, nil
}
