//go:build !windows

package ipc

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// Unix endpoints are sockets in the service's runtime directory. The
// directory itself is world-searchable; the access rule is each socket's
// mode — connecting to a Unix socket needs write permission on it:
//
//	agent.sock  0666  any local user
//	admin.sock  0600  root only (the service runs as root)
//
// On Linux the systemd unit creates /run/charon-agent via RuntimeDirectory=.
// macOS has no /run (and a read-only root volume), so the daemon uses
// /var/run/charon-agent there and creates it itself. The CHARON_AGENT_RUNDIR
// override exists for tests and hand-run debugging.
func defaultRunDir() string {
	if runtime.GOOS == "linux" {
		return "/run/charon-agent"
	}
	return "/var/run/charon-agent"
}

func runDir() string {
	if v := os.Getenv("CHARON_AGENT_RUNDIR"); v != "" {
		return v
	}
	return defaultRunDir()
}

func socketPath(level Level) string {
	if level == Admin {
		return filepath.Join(runDir(), "admin.sock")
	}
	return filepath.Join(runDir(), "agent.sock")
}

func socketMode(level Level) os.FileMode {
	if level == Admin {
		return 0o600
	}
	return 0o666
}

// Listen opens the endpoint for level. A stale socket left by a crashed
// service is replaced.
func Listen(level Level) (net.Listener, error) {
	dir := runDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create %s: %w", dir, err)
	}
	path := socketPath(level)
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return nil, fmt.Errorf("remove stale socket %s: %w", path, err)
	}
	// Create the socket with no access at all, then widen it to its real
	// mode — so the admin socket is never, even briefly, connectable by
	// someone the mode excludes (bind applies the process umask, which a
	// hand-run agent might have set loosely).
	old := umask(0o177)
	l, err := net.Listen("unix", path)
	umask(old)
	if err != nil {
		return nil, fmt.Errorf("listen %s: %w", path, err)
	}
	if err := os.Chmod(path, socketMode(level)); err != nil {
		l.Close()
		return nil, fmt.Errorf("chmod %s: %w", path, err)
	}
	return l, nil
}

func dial(level Level) (net.Conn, error) {
	return net.DialTimeout("unix", socketPath(level), 5*time.Second)
}
