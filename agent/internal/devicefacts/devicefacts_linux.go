//go:build linux

package devicefacts

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"strings"
	"time"
)

// displayManagerUnit is the alias every display manager (gdm, sddm, lightdm)
// installs when it is enabled.
const displayManagerUnit = "/etc/systemd/system/display-manager.service"

// kind: a workstation boots to a graphical target AND has a display manager
// enabled. The target alone is not enough — Debian and Ubuntu default to
// graphical.target on servers with no desktop at all (found on the first
// live deployment, where a headless Debian server reported "workstation").
func kind() string {
	out, ok := run("systemctl", "get-default")
	if !ok {
		return ""
	}
	return kindFrom(out, exists(displayManagerUnit))
}

func kindFrom(target string, hasDisplayManager bool) string {
	switch strings.TrimSpace(target) {
	case "":
		return ""
	case "graphical.target":
		if hasDisplayManager {
			return "workstation"
		}
	}
	return "server"
}

// domain: the realm this host is joined to (sssd / winbind through realmd).
func domain() string {
	if out, ok := run("realm", "list", "--name-only"); ok {
		if first := strings.TrimSpace(strings.SplitN(out, "\n", 2)[0]); first != "" {
			return first
		}
	}
	return ""
}

func managedBy() []string {
	var by []string
	// Azure Arc: the Connected Machine agent.
	if exists("/opt/azcmagent/bin/azcmagent") || exists("/var/opt/azcmagent/agentconfig.json") {
		by = append(by, Arc)
	}
	// Red Hat Satellite / Katello: the host was registered with a Satellite's
	// CA, or rhsm.conf points somewhere other than Red Hat's hosted service.
	if exists("/etc/rhsm/ca/katello-server-ca.pem") || rhsmPointsAtSatellite("/etc/rhsm/rhsm.conf") {
		by = append(by, Satellite)
	}
	return by
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func rhsmPointsAtSatellite(path string) bool {
	f, err := os.Open(path) //nolint:gosec // fixed system path
	if err != nil {
		return false
	}
	defer f.Close()
	return rhsmHostIsSatellite(f)
}

// rhsmHostIsSatellite reads the [server] hostname from rhsm.conf. Red Hat's
// own subscription service is not a Satellite.
func rhsmHostIsSatellite(r interface{ Read([]byte) (int, error) }) bool {
	sc := bufio.NewScanner(r)
	section := ""
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.ToLower(strings.Trim(line, "[]"))
			continue
		}
		if section != "server" || strings.HasPrefix(line, "#") {
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok && strings.TrimSpace(k) == "hostname" {
			host := strings.ToLower(strings.TrimSpace(v))
			return host != "" && host != "subscription.rhsm.redhat.com"
		}
	}
	return false
}

// run executes a fixed command (no shell) with a short timeout.
func run(name string, args ...string) (string, bool) {
	path, err := exec.LookPath(name)
	if err != nil {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, args...).Output() //nolint:gosec // fixed argv from this package
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(string(out)), true
}
