package state

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/charon/agent/internal/transport"
)

func TestOpenWithNoCacheHasNoState(t *testing.T) {
	s := Open(t.TempDir())
	if s.Get() != nil || s.Revision() != "" {
		t.Fatalf("fresh store has state: %+v", s.Get())
	}
}

func TestReplacePersistsAndReloads(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	err := s.Replace(&transport.StateResponse{
		Revision:            "r1",
		HostEnforcementMode: "monitor",
		BoundUser:           "alice",
		Tags:                []transport.StateTag{{Name: "web", Reasons: []string{"Directory group Web"}}},
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	if s.Revision() != "r1" {
		t.Fatalf("revision = %q", s.Revision())
	}

	reloaded := Open(dir).Get()
	if reloaded == nil || reloaded.Revision != "r1" || reloaded.BoundUser != "alice" || len(reloaded.Tags) != 1 {
		t.Fatalf("reloaded = %+v", reloaded)
	}
	if !reloaded.FetchedAt.Equal(now) {
		t.Fatalf("fetchedAt = %v", reloaded.FetchedAt)
	}
	// nil slices are stored as [] so the CLI's JSON output is stable.
	if reloaded.Policies == nil {
		t.Fatal("policies reloaded as null")
	}
}

func TestCacheFileIsPrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows protects the cache through the config directory's ACL")
	}
	dir := t.TempDir()
	if err := Open(dir).Replace(&transport.StateResponse{Revision: "r1"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(filepath.Join(dir, fileName))
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("cache mode = %o, want 600", st.Mode().Perm())
	}
}

func TestCorruptCacheIsIgnored(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, fileName), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if Open(dir).Get() != nil {
		t.Fatal("a corrupt cache produced state")
	}
}

// An unwritable directory must not lose the answer the server just gave.
func TestReplaceKeepsMemoryWhenTheWriteFails(t *testing.T) {
	s := Open(filepath.Join(t.TempDir(), "does-not-exist"))
	if err := s.Replace(&transport.StateResponse{Revision: "r9"}, time.Now()); err == nil {
		t.Fatal("expected a write error")
	}
	if s.Revision() != "r9" {
		t.Fatalf("revision = %q, want the in-memory copy kept", s.Revision())
	}
}
