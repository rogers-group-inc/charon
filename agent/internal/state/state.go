// Package state holds what the server last told this endpoint about itself —
// its ZTNA tags, the segmentation policies it takes part in, the host
// enforcement mode and the bound user — and caches it beside agent.conf so
// `charon-agent tags` / `policies` still answer when the server is
// unreachable.
//
// The server is authoritative: the cache is only ever replaced wholesale by a
// GET /agents/state response, never edited locally.
package state

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/charon/agent/internal/transport"
)

const fileName = "state.json"

// Snapshot is the cached state plus when it was fetched.
type Snapshot struct {
	transport.StateResponse
	FetchedAt time.Time `json:"fetchedAt"`
}

// Store is the in-memory copy, safe for the loops and the IPC server to share.
type Store struct {
	mu   sync.RWMutex
	path string
	snap *Snapshot
}

// Open loads the cache from dir. A missing or unreadable cache is not an
// error — the agent simply has no state until its first fetch.
func Open(dir string) *Store {
	s := &Store{path: filepath.Join(dir, fileName)}
	buf, err := os.ReadFile(s.path) //nolint:gosec // path derives from agent.conf's directory
	if err != nil {
		return s
	}
	var snap Snapshot
	if json.Unmarshal(buf, &snap) == nil && snap.Revision != "" {
		s.snap = &snap
	}
	return s
}

// Get returns the current snapshot, or nil when nothing has been fetched yet.
// The returned value is shared — callers must not modify it.
func (s *Store) Get() *Snapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.snap
}

// Revision is the cached revision, "" when there is none.
func (s *Store) Revision() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.snap == nil {
		return ""
	}
	return s.snap.Revision
}

// Replace swaps in a fresh server response and persists it (0600, atomic).
// The in-memory copy is updated even when the write fails, so a read-only
// state directory degrades to "no offline cache" rather than stale answers.
func (s *Store) Replace(resp *transport.StateResponse, now time.Time) error {
	if resp == nil {
		return nil
	}
	snap := &Snapshot{StateResponse: *resp, FetchedAt: now.UTC()}
	if snap.Tags == nil {
		snap.Tags = []transport.StateTag{}
	}
	if snap.Policies == nil {
		snap.Policies = []transport.StatePolicy{}
	}
	s.mu.Lock()
	s.snap = snap
	s.mu.Unlock()

	buf, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal state: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), fileName+".*.tmp")
	if err != nil {
		return fmt.Errorf("create state tempfile: %w", err)
	}
	defer os.Remove(tmp.Name()) // no-op once renamed
	if _, err := tmp.Write(buf); err != nil {
		tmp.Close()
		return fmt.Errorf("write state: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close state tempfile: %w", err)
	}
	if err := os.Chmod(tmp.Name(), 0o600); err != nil {
		return fmt.Errorf("chmod state tempfile: %w", err)
	}
	if err := os.Rename(tmp.Name(), s.path); err != nil {
		return fmt.Errorf("rename state: %w", err)
	}
	return nil
}
