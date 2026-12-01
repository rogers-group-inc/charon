//go:build windows

package ipc

import (
	"net"
	"os"
	"time"

	"github.com/Microsoft/go-winio"
)

// Windows endpoints are named pipes; the access rule is each pipe's DACL.
//
//	user  pipe — SYSTEM + Administrators full; Authenticated Users read/write
//	admin pipe — SYSTEM + Administrators only
//
// Under UAC an administrator's un-elevated token carries the Administrators
// SID as deny-only, so the admin pipe needs an elevated prompt — which is the
// intent: `charon-agent tags` is an administrative read.
//
// Both descriptors are protected ("D:P"), so nothing is inherited. The pipe
// name override exists for tests.
const (
	defaultPipeBase = `\\.\pipe\charon-agent`

	userPipeSDDL  = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;AU)"
	adminPipeSDDL = "D:P(A;;GA;;;SY)(A;;GA;;;BA)"
)

func pipePath(level Level) string {
	base := os.Getenv("CHARON_AGENT_PIPE")
	if base == "" {
		base = defaultPipeBase
	}
	if level == Admin {
		return base + "-admin"
	}
	return base
}

// Listen opens the endpoint for level.
func Listen(level Level) (net.Listener, error) {
	sddl := userPipeSDDL
	if level == Admin {
		sddl = adminPipeSDDL
	}
	return winio.ListenPipe(pipePath(level), &winio.PipeConfig{
		SecurityDescriptor: sddl,
		// Byte mode: the protocol is newline-delimited, not message-framed.
		MessageMode:      false,
		InputBufferSize:  64 << 10,
		OutputBufferSize: 64 << 10,
	})
}

func dial(level Level) (net.Conn, error) {
	t := 5 * time.Second
	return winio.DialPipe(pipePath(level), &t)
}
