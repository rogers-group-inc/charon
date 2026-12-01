//go:build windows

package osuser

import (
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/charon/agent/internal/transport"
)

var (
	wtsapi32                       = windows.NewLazySystemDLL("wtsapi32.dll")
	procWTSQuerySessionInformation = wtsapi32.NewProc("WTSQuerySessionInformationW")
)

// WTS_INFO_CLASS values.
const (
	wtsUserName   = 5
	wtsDomainName = 7
)

// sessions enumerates Terminal Services sessions (console + RDP) and reads
// the user of each active or disconnected one. LocalSystem may query every
// session; a hand-run agent sees only its own.
func sessions() []transport.OSUser {
	var info *windows.WTS_SESSION_INFO
	var count uint32
	if err := windows.WTSEnumerateSessions(0, 0, 1, &info, &count); err != nil {
		return nil
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(info)))

	var users []transport.OSUser
	for _, s := range unsafe.Slice(info, count) {
		// Only sessions a person owns: active, or disconnected-but-logged-on.
		if s.State != windows.WTSActive && s.State != windows.WTSDisconnected {
			continue
		}
		name := querySessionString(s.SessionID, wtsUserName)
		if name == "" {
			continue // the services session, or a logon screen
		}
		users = append(users, transport.OSUser{Name: name, Domain: querySessionString(s.SessionID, wtsDomainName)})
	}
	return users
}

func querySessionString(sessionID uint32, class uintptr) string {
	var buf *uint16
	var n uint32
	r, _, _ := procWTSQuerySessionInformation.Call(
		0, // WTS_CURRENT_SERVER_HANDLE
		uintptr(sessionID),
		class,
		uintptr(unsafe.Pointer(&buf)),
		uintptr(unsafe.Pointer(&n)),
	)
	if r == 0 || buf == nil {
		return ""
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(buf)))
	return windows.UTF16PtrToString(buf)
}
