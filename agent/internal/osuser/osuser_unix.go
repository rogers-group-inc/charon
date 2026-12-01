//go:build !windows

package osuser

import (
	"context"
	"os/exec"
	"strings"
	"time"

	"github.com/charon/agent/internal/transport"
)

// sessions asks `who`, which reads utmp on Linux and macOS alike and covers
// console, graphical and SSH logins. Domain-joined hosts (sssd / winbind)
// show the account as user@domain or DOMAIN\user, which splitAccount parses.
func sessions() []transport.OSUser {
	path, err := exec.LookPath("who")
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, path).Output() //nolint:gosec // fixed argv, no shell
	if err != nil {
		return nil
	}
	return parseWho(string(out))
}

func parseWho(out string) []transport.OSUser {
	var users []transport.OSUser
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		users = append(users, splitAccount(fields[0]))
	}
	return users
}
