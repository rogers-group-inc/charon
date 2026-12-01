// Package osuser lists the people interactively signed in to the host.
//
// The heartbeat reports them so that, when the operator has opted in to
// OS-user binding (Setting agentUserBinding = "os-user"), the server can bind
// a directory user to the device without anyone running `charon-agent login`.
// This is a device ASSERTION — the host says who is logged on — so the
// server only honours it for accounts it already knows from the directory.
package osuser

import (
	"sort"
	"strings"

	"github.com/charon/agent/internal/transport"
)

// maxUsers bounds the report. A terminal server can have hundreds of
// sessions; the server binds one user per device, so a long list is noise.
const maxUsers = 32

// Sessions returns the distinct interactive users, sorted for a stable
// report. Never nil. System and service accounts are excluded.
func Sessions() []transport.OSUser {
	return normalize(sessions())
}

func normalize(in []transport.OSUser) []transport.OSUser {
	seen := map[string]bool{}
	out := make([]transport.OSUser, 0, len(in))
	for _, u := range in {
		u.Name = strings.TrimSpace(u.Name)
		u.Domain = strings.TrimSpace(u.Domain)
		if u.Name == "" || isSystemAccount(u.Name) {
			continue
		}
		key := strings.ToLower(u.Domain) + `\` + strings.ToLower(u.Name)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, u)
	}
	sort.Slice(out, func(i, j int) bool {
		if !strings.EqualFold(out[i].Domain, out[j].Domain) {
			return strings.ToLower(out[i].Domain) < strings.ToLower(out[j].Domain)
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	if len(out) > maxUsers {
		out = out[:maxUsers]
	}
	return out
}

// isSystemAccount filters accounts that are never a person.
func isSystemAccount(name string) bool {
	n := strings.ToLower(name)
	switch n {
	case "root", "system", "local service", "network service", "_mbsetupuser", "gdm", "sddm", "lightdm":
		return true
	}
	// Windows machine accounts and the DWM / UMFD session accounts.
	return strings.HasSuffix(n, "$") || strings.HasPrefix(n, "dwm-") || strings.HasPrefix(n, "umfd-")
}

// splitAccount separates "DOMAIN\user" and "user@domain" spellings.
func splitAccount(s string) transport.OSUser {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\\'); i >= 0 {
		return transport.OSUser{Domain: s[:i], Name: s[i+1:]}
	}
	if i := strings.LastIndexByte(s, '@'); i > 0 {
		return transport.OSUser{Name: s[:i], Domain: s[i+1:]}
	}
	return transport.OSUser{Name: s}
}
