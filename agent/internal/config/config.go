// Package config reads the agent's runtime configuration from a single
// INI-style file: /var/lib/charon-agent/agent.conf on Linux (systemd's
// StateDirectory= keeps it writable under ProtectSystem=strict so the agent
// can persist its bearer after /enroll), /etc/charon-agent/agent.conf on
// macOS, %ProgramData%\Charon\agent\agent.conf on Windows.
//
// The file is generated server-side at install time and is unique per
// install — the binary itself is generic across all Charon deployments;
// per-install identity lives entirely here.
//
// Wire shape (intentionally tiny — no nested sections, no quoting rules):
//
//	server_url        = https://charon.example.com
//	cert_fingerprint  = sha256:ab12cd34...                       (canonical pin)
//	cert_fingerprints = sha256:ab12cd34...,sha256:ef56ab78...    (full dual-pin set)
//	bearer_token      = charon_...
//	agent_id          = 7f2e9a1c-... (the Endpoint id, filled in by /enroll)
//	enrollment_token  = <one-time invitation code; removed once /enroll succeeds>
//
// Pin set parsing: if `cert_fingerprints` is present, parse the
// comma-separated list and that's the pin set. Otherwise fall back to
// `cert_fingerprint`. On Save() both keys are written.
//
// On a fresh install only `enrollment_token` is present; on first run the
// agent posts it to /api/v1/agents/enroll, receives a bearer, and rewrites
// the file with bearer_token populated and enrollment_token removed.
//
// Ported from the Polaris agent's config package.
package config

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// PinPrefix is how a pin is spelled in agent.conf. The server's API speaks
// bare hex; NormalizePins bridges the two.
const PinPrefix = "sha256:"

// Config carries the values loaded from agent.conf. Mutated in-place when
// the agent enrolls (bearer fills in; enrollment empties); persisted via
// Save() to the same path the file was loaded from.
type Config struct {
	path string // absolute path; not stored in the file itself

	ServerURL       string
	CertFingerprint string // "sha256:<lowercase-hex>" — canonical pin
	// Dual-pin set. If non-empty, this REPLACES CertFingerprint for pin
	// verification. Always contains CertFingerprint as the first element
	// (canonical pin) plus any staged additional pins.
	CertFingerprints []string
	AgentID          string
	BearerToken      string
	EnrollmentToken  string

	// Optional knobs — leave empty for defaults.
	HeartbeatIntervalSec int
	PostureIntervalSec   int

	// Verbose turns on per-request lifecycle logging. Diagnostic only — set
	// `verbose = true` in agent.conf.
	Verbose bool
}

// DefaultPath returns the canonical agent.conf path for the running OS.
// Operators with non-standard layouts override via the CHARON_AGENT_CONF env.
func DefaultPath() string {
	if v := os.Getenv("CHARON_AGENT_CONF"); v != "" {
		return v
	}
	switch runtime.GOOS {
	case "windows":
		base := os.Getenv("ProgramData")
		if base == "" {
			base = `C:\ProgramData`
		}
		return filepath.Join(base, "Charon", "agent", "agent.conf")
	case "linux":
		// /var/lib/ rather than /etc/ — the unit's StateDirectory is the one
		// path left writable under ProtectSystem=strict, and cfg.Save() after
		// /enroll must succeed or the agent loops on a consumed code.
		return "/var/lib/charon-agent/agent.conf"
	default: // darwin, others — launchd plist doesn't use ProtectSystem
		return "/etc/charon-agent/agent.conf"
	}
}

// Dir returns the directory holding agent.conf — also where the agent keeps
// its state cache.
func (c *Config) Dir() string { return filepath.Dir(c.path) }

// Load reads + parses the file at path. Missing keys are returned as empty
// strings; Validate() decides what's required for a given lifecycle stage.
func Load(path string) (*Config, error) {
	f, err := os.Open(path) //nolint:gosec // operator-controlled file path
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	defer f.Close()

	cfg := &Config{path: path}
	sc := bufio.NewScanner(f)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq < 0 {
			return nil, fmt.Errorf("%s:%d: missing '='", path, lineNo)
		}
		key := strings.TrimSpace(line[:eq])
		val := strings.TrimSpace(line[eq+1:])
		switch key {
		case "server_url":
			cfg.ServerURL = val
		case "cert_fingerprint":
			cfg.CertFingerprint = strings.ToLower(val)
		case "cert_fingerprints":
			// Comma-separated list. Lowercased + de-spaced per element.
			// Empty elements skipped (trailing comma or "a,,b").
			for _, p := range strings.Split(val, ",") {
				p = strings.ToLower(strings.TrimSpace(p))
				if p != "" {
					cfg.CertFingerprints = append(cfg.CertFingerprints, p)
				}
			}
		case "agent_id":
			cfg.AgentID = val
		case "bearer_token":
			cfg.BearerToken = val
		case "enrollment_token":
			cfg.EnrollmentToken = val
		case "heartbeat_interval_sec":
			fmt.Sscanf(val, "%d", &cfg.HeartbeatIntervalSec)
		case "posture_interval_sec":
			fmt.Sscanf(val, "%d", &cfg.PostureIntervalSec)
		case "verbose":
			v := strings.ToLower(val)
			cfg.Verbose = v == "true" || v == "1" || v == "yes" || v == "on"
		default:
			// Unknown key — ignored to stay forward-compatible with newer
			// installer scripts writing keys this agent version doesn't read.
		}
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	// Pin-set normalization. If the file had `cert_fingerprints` we already
	// populated the slice; if it only had `cert_fingerprint`, project that
	// into the slice so callers always read CertFingerprints. Also guarantee
	// CertFingerprint is filled (= the canonical / first pin).
	if len(cfg.CertFingerprints) == 0 && cfg.CertFingerprint != "" {
		cfg.CertFingerprints = []string{cfg.CertFingerprint}
	} else if len(cfg.CertFingerprints) > 0 && cfg.CertFingerprint == "" {
		cfg.CertFingerprint = cfg.CertFingerprints[0]
	}
	return cfg, nil
}

// Pins returns the active set of acceptable leaf-cert SHA-256 fingerprints.
// Always non-empty after Load() succeeds (Validate() rejects an empty set).
// Use this from TLS verification and config-diff checks.
func (c *Config) Pins() []string {
	if len(c.CertFingerprints) > 0 {
		return c.CertFingerprints
	}
	if c.CertFingerprint != "" {
		return []string{c.CertFingerprint}
	}
	return nil
}

// NormalizePins turns the server's bare-hex pins into agent.conf's
// "sha256:<hex>" spelling. Already-prefixed, upper-case and padded entries are
// accepted; empties are dropped.
func NormalizePins(pins []string) []string {
	out := make([]string, 0, len(pins))
	for _, p := range pins {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == "" {
			continue
		}
		if !strings.HasPrefix(p, PinPrefix) {
			p = PinPrefix + p
		}
		out = append(out, p)
	}
	return out
}

// BarePin strips the "sha256:" prefix — the form the server's API expects.
func BarePin(pin string) string {
	return strings.TrimPrefix(strings.ToLower(strings.TrimSpace(pin)), PinPrefix)
}

// SetPins replaces the pin set. Keeps CertFingerprint synced to the first
// element (canonical). A no-op when the new set is identical to the current
// set — the caller uses this to detect "config push didn't change pins" and
// skip the Save().
func (c *Config) SetPins(pins []string) bool {
	if equalLowerSlice(c.CertFingerprints, pins) {
		return false
	}
	normalized := make([]string, 0, len(pins))
	for _, p := range pins {
		p = strings.ToLower(strings.TrimSpace(p))
		if p != "" {
			normalized = append(normalized, p)
		}
	}
	c.CertFingerprints = normalized
	if len(normalized) > 0 {
		c.CertFingerprint = normalized[0]
	}
	return true
}

func equalLowerSlice(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if strings.ToLower(strings.TrimSpace(a[i])) != strings.ToLower(strings.TrimSpace(b[i])) {
			return false
		}
	}
	return true
}

// Save rewrites the config file with the current in-memory values.
// Atomic via write-to-tempfile + rename so a crash mid-write doesn't
// leave the agent with a corrupt config.
func (c *Config) Save() error {
	dir := filepath.Dir(c.path)
	restrictConfigDir(dir)
	tmp, err := os.CreateTemp(dir, "agent.conf.*.tmp")
	if err != nil {
		return fmt.Errorf("create tempfile: %w", err)
	}
	defer os.Remove(tmp.Name()) // no-op on success after rename
	// Before a byte of the bearer is written: on Windows the tempfile
	// inherits the folder's ACL, which could let Users read it.
	if err := restrictConfigFile(tmp.Name()); err != nil {
		tmp.Close()
		return fmt.Errorf("restrict tempfile ACL: %w", err)
	}

	w := bufio.NewWriter(tmp)
	fmt.Fprintln(w, "# Charon Agent configuration. Written by the Charon server at install")
	fmt.Fprintln(w, "# time and rewritten by the agent on enrollment. Do not edit by hand.")
	fmt.Fprintf(w, "server_url        = %s\n", c.ServerURL)
	fmt.Fprintf(w, "cert_fingerprint  = %s\n", c.CertFingerprint)
	pins := c.CertFingerprints
	if len(pins) == 0 && c.CertFingerprint != "" {
		pins = []string{c.CertFingerprint}
	}
	fmt.Fprintf(w, "cert_fingerprints = %s\n", strings.Join(pins, ","))
	if c.AgentID != "" {
		fmt.Fprintf(w, "agent_id         = %s\n", c.AgentID)
	}
	if c.BearerToken != "" {
		fmt.Fprintf(w, "bearer_token     = %s\n", c.BearerToken)
	}
	if c.EnrollmentToken != "" {
		fmt.Fprintf(w, "enrollment_token = %s\n", c.EnrollmentToken)
	}
	if c.HeartbeatIntervalSec > 0 {
		fmt.Fprintf(w, "heartbeat_interval_sec = %d\n", c.HeartbeatIntervalSec)
	}
	if c.PostureIntervalSec > 0 {
		fmt.Fprintf(w, "posture_interval_sec   = %d\n", c.PostureIntervalSec)
	}
	if c.Verbose {
		fmt.Fprintln(w, "verbose                = true")
	}
	if err := w.Flush(); err != nil {
		return fmt.Errorf("flush: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close tempfile: %w", err)
	}
	// 0600 — config holds the bearer; only the agent's service user reads it.
	if err := os.Chmod(tmp.Name(), 0o600); err != nil {
		return fmt.Errorf("chmod tempfile: %w", err)
	}
	if err := os.Rename(tmp.Name(), c.path); err != nil {
		return fmt.Errorf("rename: %w", err)
	}
	return nil
}

// Validate checks the minimal set of fields the agent needs for one of two
// lifecycle stages:
//
//	pre-enroll:  ServerURL + CertFingerprint + EnrollmentToken
//	post-enroll: ServerURL + CertFingerprint + BearerToken
//
// At least one of EnrollmentToken / BearerToken must be present.
func (c *Config) Validate() error {
	var missing []string
	if c.ServerURL == "" {
		missing = append(missing, "server_url")
	}
	if c.CertFingerprint == "" {
		missing = append(missing, "cert_fingerprint")
	}
	if c.BearerToken == "" && c.EnrollmentToken == "" {
		missing = append(missing, "bearer_token or enrollment_token")
	}
	if len(missing) > 0 {
		return fmt.Errorf("agent.conf missing required key(s): %s", strings.Join(missing, ", "))
	}
	if !strings.HasPrefix(c.CertFingerprint, PinPrefix) {
		return errors.New("cert_fingerprint must start with sha256:")
	}
	// The pin is checked in the TLS handshake, so a plain-http server_url
	// would silently skip the agent's whole trust model (and send the bearer
	// in clear). Refuse it unless a developer opted in for a local stack.
	lower := strings.ToLower(c.ServerURL)
	if !strings.HasPrefix(lower, "https://") {
		if !strings.HasPrefix(lower, "http://") {
			return errors.New("server_url must be an https:// URL")
		}
		if os.Getenv(AllowInsecureEnv) != "1" {
			return fmt.Errorf("server_url is plain http — the certificate pin cannot be checked; use https (or set %s=1 for a development stack only)", AllowInsecureEnv)
		}
	}
	return nil
}

// AllowInsecureEnv lets a DEVELOPMENT agent talk to a plain-http server.
// Never set it on a real endpoint: without TLS there is no pin and the bearer
// travels in clear.
const AllowInsecureEnv = "CHARON_AGENT_ALLOW_INSECURE_HTTP"

// Path returns the file path the config was loaded from. Useful for Save().
func (c *Config) Path() string { return c.path }
