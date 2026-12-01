//go:build !windows

package ipc

import (
	"os"
	"testing"
)

// The socket modes ARE the privilege boundary on Unix: connecting needs write
// permission, so 0600 on the admin socket is what keeps `tags` / `policies` /
// `firewall` to root.
func TestSocketModesAreThePrivilegeBoundary(t *testing.T) {
	isolate(t)
	for level, want := range map[Level]os.FileMode{User: 0o666, Admin: 0o600} {
		l, err := Listen(level)
		if err != nil {
			t.Fatal(err)
		}
		st, err := os.Stat(socketPath(level))
		if err != nil {
			t.Fatal(err)
		}
		if got := st.Mode().Perm(); got != want {
			t.Errorf("level %d socket mode = %o, want %o", level, got, want)
		}
		l.Close()
	}
}

// A socket file left behind by a crashed service must not stop the next start.
func TestListenReplacesAStaleSocket(t *testing.T) {
	isolate(t)
	if err := os.WriteFile(socketPath(Admin), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	l, err := Listen(Admin)
	if err != nil {
		t.Fatalf("listen over a stale socket: %v", err)
	}
	l.Close()
}
