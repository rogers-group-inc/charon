//go:build windows

package devicefacts

import (
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// kind: ProductType is "WinNT" on client editions and "ServerNT" /
// "LanmanNT" (a domain controller) on Windows Server.
func kind() string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\ProductOptions`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, err := k.GetStringValue("ProductType")
	if err != nil {
		return ""
	}
	return kindFromProductType(v)
}

func kindFromProductType(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "winnt":
		return "workstation"
	case "servernt", "lanmannt":
		return "server"
	}
	return ""
}

// domain: the Active Directory domain this computer is joined to. A
// workgroup machine reports nothing.
func domain() string {
	var name *uint16
	var status uint32
	if err := windows.NetGetJoinInformation(nil, &name, &status); err != nil || name == nil {
		return ""
	}
	defer windows.NetApiBufferFree((*byte)(unsafe.Pointer(name))) //nolint:errcheck
	if status != windows.NetSetupDomainName {
		return ""
	}
	return windows.UTF16PtrToString(name)
}

func managedBy() []string {
	var by []string
	if intuneEnrolled() {
		by = append(by, Intune)
	}
	// Azure Arc: the Connected Machine agent's install directory.
	pf := os.Getenv("ProgramFiles")
	if pf == "" {
		pf = `C:\Program Files`
	}
	if _, err := os.Stat(filepath.Join(pf, "AzureConnectedMachineAgent", "azcmagent.exe")); err == nil {
		by = append(by, Arc)
	}
	return by
}

// intuneEnrolled: an MDM enrollment whose provider is Intune's
// ("MS DM Server") under HKLM\SOFTWARE\Microsoft\Enrollments.
func intuneEnrolled() bool {
	root, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Enrollments`, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return false
	}
	defer root.Close()
	names, err := root.ReadSubKeyNames(-1)
	if err != nil {
		return false
	}
	for _, n := range names {
		k, err := registry.OpenKey(root, n, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		v, _, err := k.GetStringValue("ProviderID")
		k.Close()
		if err == nil && strings.EqualFold(strings.TrimSpace(v), "MS DM Server") {
			return true
		}
	}
	return false
}
