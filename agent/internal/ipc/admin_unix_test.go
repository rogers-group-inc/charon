//go:build !windows

package ipc

// On Unix the test process owns the socket it just created, so mode 0600
// admits it whatever its uid.
func canUseAdminEndpoint() bool { return true }
