//go:build !linux && !windows

package devicefacts

import "runtime"

// macOS is a workstation OS; the other probes have no reader here.
func kind() string {
	if runtime.GOOS == "darwin" {
		return "workstation"
	}
	return ""
}

func domain() string      { return "" }
func managedBy() []string { return nil }
