package devicefacts

import (
	"encoding/json"
	"reflect"
	"testing"
)

func fixed(kind, domain string, by ...string) probes {
	return probes{
		kind:      func() string { return kind },
		domain:    func() string { return domain },
		managedBy: func() []string { return by },
	}
}

func TestCollectNormalizesAndSorts(t *testing.T) {
	f := collect(fixed("server", " Corp.Example.Test ", "satellite", "arc", "arc"))
	if f.Kind != "server" || f.Domain != "corp.example.test" {
		t.Fatalf("got %+v", f)
	}
	// A domain-joined host is under that directory's policy: "ad" is implied.
	if want := []string{"ad", "arc", "satellite"}; !reflect.DeepEqual(f.ManagedBy, want) {
		t.Fatalf("managedBy = %v, want %v", f.ManagedBy, want)
	}
}

// Only the values the server knows are ever sent, and an unknown kind is
// reported as nothing rather than passed through.
func TestCollectDropsWhatItDoesNotRecognise(t *testing.T) {
	f := collect(fixed("mainframe", "", "intune", "puppet", ""))
	if f.Kind != "" {
		t.Errorf("kind = %q", f.Kind)
	}
	if want := []string{"intune"}; !reflect.DeepEqual(f.ManagedBy, want) {
		t.Errorf("managedBy = %v, want %v", f.ManagedBy, want)
	}
}

// "Managed by nothing" is an empty ARRAY on the wire — the server tells it
// apart from an agent too old to report at all.
func TestUnmanagedHostSendsAnEmptyArray(t *testing.T) {
	buf, err := json.Marshal(collect(fixed("workstation", "")))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(buf); got != `{"kind":"workstation","managedBy":[]}` {
		t.Fatalf("got %s", got)
	}
}

// The real probes must run on every platform without panicking.
func TestCollectRunsOnThisHost(t *testing.T) {
	f := Collect()
	if f == nil || f.ManagedBy == nil {
		t.Fatalf("got %+v", f)
	}
	if f.Kind != "" && f.Kind != "server" && f.Kind != "workstation" {
		t.Fatalf("kind = %q", f.Kind)
	}
}
