package osuser

import (
	"testing"

	"github.com/charon/agent/internal/transport"
)

func TestNormalizeDropsSystemAccountsAndDuplicates(t *testing.T) {
	got := normalize([]transport.OSUser{
		{Name: "root"},
		{Name: "alice", Domain: "CORP"},
		{Name: "ALICE", Domain: "corp"}, // same person, second session
		{Name: "WEB01$", Domain: "CORP"},
		{Name: "DWM-1", Domain: "Window Manager"},
		{Name: "  "},
		{Name: "bob"},
		{Name: "SYSTEM", Domain: "NT AUTHORITY"},
	})
	if len(got) != 2 {
		t.Fatalf("got %+v", got)
	}
	// Sorted by domain then name: the local account (no domain) first.
	if got[0].Name != "bob" || got[1].Name != "alice" || got[1].Domain != "CORP" {
		t.Fatalf("got %+v", got)
	}
}

func TestNormalizeNeverReturnsNil(t *testing.T) {
	if got := normalize(nil); got == nil || len(got) != 0 {
		t.Fatalf("got %#v, want an empty non-nil slice", got)
	}
}

func TestNormalizeCapsTheReport(t *testing.T) {
	in := make([]transport.OSUser, 0, 200)
	for i := 0; i < 200; i++ {
		in = append(in, transport.OSUser{Name: "user" + string(rune('a'+i%26)) + string(rune('a'+i/26))})
	}
	if got := normalize(in); len(got) != maxUsers {
		t.Fatalf("got %d users, want the cap %d", len(got), maxUsers)
	}
}

func TestSplitAccount(t *testing.T) {
	for in, want := range map[string]transport.OSUser{
		`CORP\alice`:        {Name: "alice", Domain: "CORP"},
		"alice@corp.test":   {Name: "alice", Domain: "corp.test"},
		"alice":             {Name: "alice"},
		" bob ":             {Name: "bob"},
		"@weird":            {Name: "@weird"},
		`CORP\al@ice`:       {Name: "al@ice", Domain: "CORP"},
		"a@b@corp.test":     {Name: "a@b", Domain: "corp.test"},
		`WORKGROUP\svc$`:    {Name: "svc$", Domain: "WORKGROUP"},
		`corp.test\carol.d`: {Name: "carol.d", Domain: "corp.test"},
	} {
		if got := splitAccount(in); got != want {
			t.Errorf("splitAccount(%q) = %+v, want %+v", in, got, want)
		}
	}
}

// Sessions must be callable on every platform and never hand back nil — the
// heartbeat sends it as a JSON array.
func TestSessionsIsNeverNil(t *testing.T) {
	if got := Sessions(); got == nil {
		t.Fatal("Sessions() returned nil")
	}
}
