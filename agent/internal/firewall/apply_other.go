//go:build !linux

package firewall

import "runtime"

// unsupportedApplier is every platform but Linux. Windows needs a Windows
// Filtering Platform layer and macOS a pf anchor; neither is written yet, and
// untested kernel-filter code is not something to ship. Nothing is ever
// written here.
type unsupportedApplier struct{}

// NewApplier returns the platform's applier.
func NewApplier() Applier { return unsupportedApplier{} }

func (unsupportedApplier) Supported() bool { return false }

func (unsupportedApplier) BackendName() string {
	if runtime.GOOS == "windows" {
		return "windows-firewall"
	}
	return "none"
}

func (unsupportedApplier) Apply(*Ruleset) error           { return ErrUnsupported }
func (unsupportedApplier) Remove() error                  { return ErrUnsupported }
func (unsupportedApplier) Installed() (*Installed, error) { return &Installed{}, nil }
