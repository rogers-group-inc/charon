package firewall

import "errors"

// ErrUnsupported is what Apply / Remove / Installed return on a platform
// with no enforcement backend (everything but Linux in this version).
var ErrUnsupported = errors.New("host firewall enforcement is not supported on this platform")

// Installed describes the agent's own table as it is in the kernel right now.
type Installed struct {
	Present bool `json:"present"`
	Rules   int  `json:"rules"`
	Sets    int  `json:"sets"`
	// Hash is the plan hash stamped into the table when it was applied; ""
	// when the table is absent or was not written by this code.
	Hash string `json:"hash,omitempty"`
}

// Applier installs and removes the agent's own table — and nothing else
// (business rule 17: the host-side twin of rule 1's `charon-*` boundary).
type Applier interface {
	// Supported reports whether this platform can enforce at all.
	Supported() bool
	// BackendName is "nftables", "windows-firewall" or "none".
	BackendName() string
	// Apply replaces the agent's table with the ruleset in ONE atomic
	// transaction: the host is never left half-configured, and never
	// momentarily without the previous rules.
	Apply(rs *Ruleset) error
	// Remove deletes the agent's table. Removing an absent table succeeds.
	Remove() error
	// Installed reports what is in the kernel.
	Installed() (*Installed, error)
}

// hashCommentPrefix marks the first rule's comment with the plan hash, so
// Installed() can tell whether the table in the kernel is the planned one.
const hashCommentPrefix = "charon plan "
