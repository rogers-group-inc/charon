//go:build !windows

package osuser

import "testing"

func TestParseWho(t *testing.T) {
	out := "alice    tty2         2026-12-01 08:01 (tty2)\n" +
		"alice    pts/0        2026-12-01 08:03 (10.0.0.5)\n" +
		"bob@corp.test pts/1   2026-12-01 09:10 (10.0.0.9)\n" +
		"\n" +
		"root     pts/2        2026-12-01 09:30 (10.0.0.2)\n"
	got := normalize(parseWho(out))
	if len(got) != 2 {
		t.Fatalf("got %+v", got)
	}
	if got[0].Name != "alice" || got[0].Domain != "" {
		t.Errorf("first = %+v", got[0])
	}
	if got[1].Name != "bob" || got[1].Domain != "corp.test" {
		t.Errorf("second = %+v", got[1])
	}
}

func TestParseWhoEmpty(t *testing.T) {
	if got := parseWho(""); len(got) != 0 {
		t.Fatalf("got %+v", got)
	}
}
