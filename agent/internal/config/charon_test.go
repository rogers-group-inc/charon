package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The server's API speaks bare hex; agent.conf and the TLS verifier speak
// "sha256:<hex>". A pin that crossed that boundary unprefixed would be
// silently skipped by the verifier — and an agent with no valid pin trusts
// nothing — so the bridge is tested in both directions.
func TestNormalizePinsBridgesServerAndConfSpellings(t *testing.T) {
	hexA := strings.Repeat("a", 64)
	hexB := strings.Repeat("B", 64)
	got := NormalizePins([]string{hexA, " " + hexB + " ", "", "SHA256:" + hexA})
	want := []string{"sha256:" + hexA, "sha256:" + strings.ToLower(hexB), "sha256:" + hexA}
	if len(got) != len(want) {
		t.Fatalf("got %v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("pin %d = %q, want %q", i, got[i], want[i])
		}
	}
	if BarePin("SHA256:"+hexB) != strings.ToLower(hexB) || BarePin(hexA) != hexA {
		t.Errorf("BarePin did not strip to bare lowercase hex")
	}
}

func TestNormalizePinsOfNothingIsEmpty(t *testing.T) {
	if got := NormalizePins(nil); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
	if got := NormalizePins([]string{"", "  "}); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}

// Enrollment rewrites the file: the one-time code must be gone and the
// bearer present afterwards, or a restart would replay a spent code.
func TestSaveAfterEnrollmentDropsTheOneTimeCode(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.conf")
	pin := "sha256:" + strings.Repeat("c", 64)
	pre := "server_url = https://charon.example.test\ncert_fingerprint = " + pin + "\nenrollment_token = one-time-code\n"
	if err := os.WriteFile(p, []byte(pre), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("pre-enroll config invalid: %v", err)
	}
	cfg.BearerToken, cfg.EnrollmentToken, cfg.AgentID = "charon_bearer", "", "ep-1"
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	body, _ := os.ReadFile(p)
	if strings.Contains(string(body), "one-time-code") || strings.Contains(string(body), "enrollment_token") {
		t.Errorf("the spent code survived the save:\n%s", body)
	}
	again, err := Load(p)
	if err != nil || again.BearerToken != "charon_bearer" || again.AgentID != "ep-1" || again.Validate() != nil {
		t.Fatalf("reloaded = %+v, %v", again, err)
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(p)
		if st.Mode().Perm() != 0o600 {
			t.Errorf("agent.conf mode = %o, want 600", st.Mode().Perm())
		}
	}
}

func TestCadenceKnobsRoundTrip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.conf")
	pin := "sha256:" + strings.Repeat("d", 64)
	conf := "server_url = https://charon.example.test\ncert_fingerprint = " + pin +
		"\nbearer_token = b\nheartbeat_interval_sec = 30\nposture_interval_sec = 120\nverbose = yes\nfuture_key = ignored\n"
	if err := os.WriteFile(p, []byte(conf), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HeartbeatIntervalSec != 30 || cfg.PostureIntervalSec != 120 || !cfg.Verbose {
		t.Fatalf("loaded = %+v", cfg)
	}
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	again, _ := Load(p)
	if again.HeartbeatIntervalSec != 30 || again.PostureIntervalSec != 120 || !again.Verbose {
		t.Fatalf("after save = %+v", again)
	}
	if cfg.Dir() != filepath.Dir(p) {
		t.Errorf("Dir() = %q", cfg.Dir())
	}
}

// Without TLS there is no handshake to check the pin in, so a plain-http
// server_url must not validate unless a developer explicitly opted in.
func TestValidateRefusesPlainHTTPUnlessOptedIn(t *testing.T) {
	cfg := &Config{CertFingerprint: "sha256:" + strings.Repeat("e", 64), BearerToken: "b"}
	t.Setenv(AllowInsecureEnv, "")
	for url, wantOK := range map[string]bool{
		"https://charon.example.test":     true,
		"HTTPS://charon.example.test:443": true,
		"http://charon.example.test":      false,
		"ftp://charon.example.test":       false,
		"charon.example.test":             false,
	} {
		cfg.ServerURL = url
		if err := cfg.Validate(); (err == nil) != wantOK {
			t.Errorf("Validate(%q) = %v, want ok=%v", url, err, wantOK)
		}
	}
	t.Setenv(AllowInsecureEnv, "1")
	cfg.ServerURL = "http://127.0.0.1:3000"
	if err := cfg.Validate(); err != nil {
		t.Errorf("opted-in http refused: %v", err)
	}
	cfg.ServerURL = "ftp://charon.example.test"
	if err := cfg.Validate(); err == nil {
		t.Error("the opt-in must not admit a non-http scheme")
	}
}

func TestDefaultPathHonoursTheOverride(t *testing.T) {
	t.Setenv("CHARON_AGENT_CONF", filepath.Join("x", "agent.conf"))
	if got := DefaultPath(); got != filepath.Join("x", "agent.conf") {
		t.Fatalf("DefaultPath() = %q", got)
	}
	t.Setenv("CHARON_AGENT_CONF", "")
	if got := DefaultPath(); !strings.Contains(strings.ToLower(got), "charon") {
		t.Fatalf("DefaultPath() = %q, want a charon path", got)
	}
}
