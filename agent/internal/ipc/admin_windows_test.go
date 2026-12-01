//go:build windows

package ipc

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

// The admin pipe's DACL admits only SYSTEM and Administrators — and under UAC
// an un-elevated administrator does not count. So the admin half of the
// round-trip test only runs from an elevated prompt.
func canUseAdminEndpoint() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

// The other half of that statement, checked where it can be: an un-elevated
// caller must NOT be able to reach the admin pipe, even one its own process
// created. This is the privilege boundary for `tags` / `policies` /
// `firewall` on Windows.
func TestAdminPipeRefusesAnUnelevatedCaller(t *testing.T) {
	if canUseAdminEndpoint() {
		t.Skip("running elevated — the admin pipe is reachable by design")
	}
	isolate(t)
	l, err := Listen(Admin)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer l.Close()
	go func() {
		// Not Serve(): one accept is enough, and it must not answer.
		if c, aerr := l.Accept(); aerr == nil {
			c.Close()
		}
	}()
	_, err = Call(Admin, &Request{Cmd: "tags"})
	if !errors.Is(err, ErrDenied) {
		t.Fatalf("got %v, want permission denied on the admin pipe", err)
	}
}
