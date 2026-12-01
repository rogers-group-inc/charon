package enforce

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/transport"
)

// fakeApplier stands in for the kernel: it records what was applied and
// removed, and holds "the installed table".
type fakeApplier struct {
	supported bool
	applyErr  error
	installed *firewall.Ruleset
	applies   int
	removes   int
}

func (f *fakeApplier) Supported() bool     { return f.supported }
func (f *fakeApplier) BackendName() string { return "nftables" }
func (f *fakeApplier) Apply(rs *firewall.Ruleset) error {
	f.applies++
	if f.applyErr != nil {
		return f.applyErr
	}
	f.installed = rs
	return nil
}
func (f *fakeApplier) Remove() error {
	f.removes++
	f.installed = nil
	return nil
}
func (f *fakeApplier) Installed() (*firewall.Installed, error) {
	if f.installed == nil {
		return &firewall.Installed{}, nil
	}
	return &firewall.Installed{Present: true, Rules: len(f.installed.Rules), Sets: len(f.installed.Sets), Hash: f.installed.Hash()}, nil
}

type harness struct {
	c         *Controller
	ap        *fakeApplier
	reports   []*transport.EnforcementReport
	verifyErr error
	verifies  int
	reportErr error
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{ap: &fakeApplier{supported: true}}
	h.c = New(h.ap, t.TempDir(),
		func() error { h.verifies++; return h.verifyErr },
		func(r *transport.EnforcementReport) error {
			if h.reportErr != nil {
				return h.reportErr
			}
			h.reports = append(h.reports, r)
			return nil
		})
	h.c.verifyWindow, h.c.verifyEvery = 30*time.Millisecond, 5*time.Millisecond
	return h
}

func state(rev, mode string) *transport.StateResponse {
	return &transport.StateResponse{
		Revision:            rev,
		HostEnforcementMode: mode,
		Policies: []transport.StatePolicy{{
			Name: "web-to-db", Action: "allow", SrcTag: "web", DstTag: "db", Targets: "host", Role: "destination",
			Services: []transport.StateService{{Name: "pg", Protocol: "tcp", Ports: "5432"}},
		}},
		Peers: map[string][]string{"web": {"10.0.0.6"}},
	}
}

// Monitor is the default and writes nothing — but it does take down a table
// left over from enforce, so switching back restores the host.
func TestMonitorWritesNothingAndRemovesALeftoverTable(t *testing.T) {
	h := newHarness(t)
	res := h.c.Reconcile(state("r1", "monitor"))
	if res.Status != StatusMonitoring || h.ap.applies != 0 {
		t.Fatalf("status=%s applies=%d", res.Status, h.ap.applies)
	}
	if !strings.HasPrefix(res.Detail, "would apply ") {
		t.Fatalf("detail = %q", res.Detail)
	}

	h.c.Reconcile(state("r2", "enforce"))
	if h.ap.installed == nil {
		t.Fatal("enforce did not install")
	}
	res = h.c.Reconcile(state("r3", "monitor"))
	if res.Status != StatusMonitoring || h.ap.installed != nil {
		t.Fatalf("status=%s, table still installed=%v", res.Status, h.ap.installed != nil)
	}
}

// Anything that is not exactly "enforce" is monitor.
func TestUnknownModeIsMonitor(t *testing.T) {
	h := newHarness(t)
	for _, mode := range []string{"", "ENFORCE", "enforcing", "on"} {
		if res := h.c.Reconcile(state("r-"+mode, mode)); res.Mode != "monitor" || h.ap.applies != 0 {
			t.Fatalf("mode %q → %s, applies=%d", mode, res.Mode, h.ap.applies)
		}
	}
}

func TestEnforceAppliesVerifiesAndReports(t *testing.T) {
	h := newHarness(t)
	res := h.c.Reconcile(state("r1", "enforce"))
	if res.Status != StatusApplied || h.ap.applies != 1 || h.verifies != 1 {
		t.Fatalf("status=%s applies=%d verifies=%d (%s)", res.Status, h.ap.applies, h.verifies, res.Detail)
	}
	if len(h.reports) != 1 {
		t.Fatalf("%d reports", len(h.reports))
	}
	r := h.reports[0]
	if r.Revision != "r1" || r.Mode != "enforce" || r.Status != "applied" || r.Backend != "nftables" || r.Rules != 8 || r.Sets != 4 || r.Elements != 1 {
		t.Fatalf("report = %+v", r)
	}

	// The same state again: already installed, nothing re-applied, nothing
	// re-reported.
	h.c.Reconcile(state("r1", "enforce"))
	if h.ap.applies != 1 || len(h.reports) != 1 {
		t.Fatalf("applies=%d reports=%d after an identical reconcile", h.ap.applies, len(h.reports))
	}
}

// The lockout guard: no server after a new ruleset → the table comes off,
// and that revision is not tried again.
func TestUnreachableServerAfterApplyRollsBackAndDoesNotRetry(t *testing.T) {
	h := newHarness(t)
	h.verifyErr = errors.New("dial tcp: i/o timeout")
	res := h.c.Reconcile(state("r1", "enforce"))
	if res.Status != StatusRolledBack || h.ap.installed != nil {
		t.Fatalf("status=%s installed=%v", res.Status, h.ap.installed != nil)
	}
	if h.verifies < 2 {
		t.Fatalf("verify was tried %d time(s); it should retry through the window", h.verifies)
	}
	if !strings.Contains(res.Detail, "i/o timeout") {
		t.Fatalf("detail = %q", res.Detail)
	}

	h.verifyErr = nil
	res = h.c.Reconcile(state("r1", "enforce"))
	if res.Status != StatusRolledBack || h.ap.applies != 1 {
		t.Fatalf("same revision retried: status=%s applies=%d", res.Status, h.ap.applies)
	}
	// A NEW revision is a new attempt.
	res = h.c.Reconcile(state("r2", "enforce"))
	if res.Status != StatusApplied || h.ap.applies != 2 {
		t.Fatalf("new revision: status=%s applies=%d", res.Status, h.ap.applies)
	}
}

func TestApplyErrorRollsBack(t *testing.T) {
	h := newHarness(t)
	h.ap.applyErr = errors.New("netlink: operation not permitted")
	res := h.c.Reconcile(state("r1", "enforce"))
	if res.Status != StatusError || h.ap.removes == 0 || !strings.Contains(res.Detail, "operation not permitted") {
		t.Fatalf("status=%s removes=%d detail=%q", res.Status, h.ap.removes, res.Detail)
	}
	if h.verifies != 0 {
		t.Fatal("verified a ruleset that was never installed")
	}
}

// A plan this host already proved it can live with is re-applied without a
// new trial — after a reboot with the server down, an enforcing host must
// come back closed, not roll itself open.
func TestAVerifiedPlanIsReappliedWithoutANewTrial(t *testing.T) {
	h := newHarness(t)
	h.c.Reconcile(state("r1", "enforce"))
	if h.verifies != 1 {
		t.Fatalf("verifies = %d", h.verifies)
	}

	// "Reboot": the kernel table is gone, the agent restarts, the server is down.
	ap2 := &fakeApplier{supported: true}
	c2 := New(ap2, h.c.dir, func() error { return errors.New("server down") }, nil)
	c2.verifyWindow, c2.verifyEvery = 20*time.Millisecond, 5*time.Millisecond
	res := c2.Reconcile(state("r1", "enforce"))
	if res.Status != StatusApplied || ap2.installed == nil {
		t.Fatalf("status=%s installed=%v (%s)", res.Status, ap2.installed != nil, res.Detail)
	}

	// Different CONTENT under the same conditions is on trial again.
	st := state("r2", "enforce")
	st.Peers["web"] = []string{"10.0.0.6", "10.0.0.7"}
	if res := c2.Reconcile(st); res.Status != StatusRolledBack {
		t.Fatalf("an unverified plan with the server down: status=%s", res.Status)
	}
}

// A plan that cannot be built in full is not applied in part, and what was
// installed before is left alone.
func TestAnUnbuildablePlanAppliesNothing(t *testing.T) {
	h := newHarness(t)
	h.c.Reconcile(state("r1", "enforce"))
	before := h.ap.installed

	bad := state("r2", "enforce")
	bad.Policies[0].Services[0].Ports = "80; rm -rf /"
	res := h.c.Reconcile(bad)
	if res.Status != StatusError || h.ap.applies != 1 || h.ap.installed != before {
		t.Fatalf("status=%s applies=%d", res.Status, h.ap.applies)
	}
	if !strings.Contains(res.Detail, "plan could not be built") {
		t.Fatalf("detail = %q", res.Detail)
	}
}

func TestUnsupportedPlatformNeverWrites(t *testing.T) {
	h := newHarness(t)
	h.ap.supported = false
	if res := h.c.Reconcile(state("r1", "enforce")); res.Status != StatusUnsupported {
		t.Fatalf("enforce: status=%s", res.Status)
	}
	if res := h.c.Reconcile(state("r2", "monitor")); res.Status != StatusMonitoring {
		t.Fatalf("monitor: status=%s", res.Status)
	}
	if h.ap.applies != 0 || h.ap.removes != 0 {
		t.Fatalf("applies=%d removes=%d on an unsupported platform", h.ap.applies, h.ap.removes)
	}
}

// The local escape hatch: it works with no server, survives a restart and a
// new revision, and only `enable` ends it.
func TestHoldRemovesTheTableAndSurvivesRestartsAndRevisions(t *testing.T) {
	h := newHarness(t)
	h.c.Reconcile(state("r1", "enforce"))
	h.reportErr = errors.New("server unreachable") // hold must not need the server

	res, err := h.c.Hold(state("r1", "enforce"))
	if err != nil || res.Status != StatusHeld || h.ap.installed != nil || !h.c.Held() {
		t.Fatalf("hold: res=%+v err=%v installed=%v", res, err, h.ap.installed != nil)
	}
	st, _ := os.Stat(filepath.Join(h.c.dir, holdFile))
	if st == nil {
		t.Fatal("no hold marker written")
	}

	// A new revision does not resume enforcement.
	if res := h.c.Reconcile(state("r2", "enforce")); res.Status != StatusHeld || h.ap.installed != nil {
		t.Fatalf("new revision while held: %s", res.Status)
	}
	// Neither does a restart (a fresh controller on the same directory).
	c2 := New(h.ap, h.c.dir, nil, nil)
	if res := c2.Reconcile(state("r3", "enforce")); res.Status != StatusHeld || h.ap.installed != nil {
		t.Fatalf("after restart: %s", res.Status)
	}

	res, err = c2.Release(state("r3", "enforce"))
	if err != nil || res.Status != StatusApplied || h.ap.installed == nil || c2.Held() {
		t.Fatalf("release: res=%+v err=%v", res, err)
	}
}

func TestHoldWithNoStateYet(t *testing.T) {
	h := newHarness(t)
	if res, err := h.c.Hold(nil); err != nil || res.Status != StatusHeld {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}

// Releasing a hold is an explicit "try again", even for a rolled-back revision.
func TestReleaseRetriesARolledBackRevision(t *testing.T) {
	h := newHarness(t)
	h.verifyErr = errors.New("down")
	h.c.Reconcile(state("r1", "enforce"))
	h.verifyErr = nil
	if _, err := h.c.Hold(state("r1", "enforce")); err != nil {
		t.Fatal(err)
	}
	if res, _ := h.c.Release(state("r1", "enforce")); res.Status != StatusApplied {
		t.Fatalf("status = %s", res.Status)
	}
}

// Reports go out when revision, mode or status changes — not on every
// reconcile — and a failed report is retried next time.
func TestReportsOnlyOnChangeAndRetriesAFailedOne(t *testing.T) {
	h := newHarness(t)
	h.c.Reconcile(state("r1", "monitor"))
	h.c.Reconcile(state("r1", "monitor"))
	h.c.Reconcile(state("r1", "monitor"))
	if len(h.reports) != 1 {
		t.Fatalf("%d reports for three identical reconciles", len(h.reports))
	}
	h.c.Reconcile(state("r2", "monitor"))
	h.c.Reconcile(state("r2", "enforce"))
	if len(h.reports) != 3 {
		t.Fatalf("%d reports, want 3", len(h.reports))
	}

	h.reportErr = errors.New("503")
	h.c.Reconcile(state("r3", "enforce"))
	h.reportErr = nil
	h.c.Reconcile(state("r3", "enforce"))
	if got := h.reports[len(h.reports)-1]; got.Revision != "r3" || len(h.reports) != 4 {
		t.Fatalf("the failed report was not retried: %d reports, last %+v", len(h.reports), got)
	}
}

// A server that predates host enforcement answers 404: tolerated, and not
// retried on every reconcile.
func TestA404FromAnOlderServerIsTolerated(t *testing.T) {
	h := newHarness(t)
	calls := 0
	h.c.report = func(*transport.EnforcementReport) error {
		calls++
		return &transport.StatusError{Status: 404, Message: "Not found"}
	}
	h.c.Reconcile(state("r1", "monitor"))
	h.c.Reconcile(state("r1", "monitor"))
	if calls != 1 {
		t.Fatalf("report attempted %d time(s) against a server that 404s", calls)
	}
	if res := h.c.Last(); res == nil || res.Status != StatusMonitoring {
		t.Fatalf("last = %+v", res)
	}
}

func TestDetailIsClipped(t *testing.T) {
	if got := clip(strings.Repeat("é", 600), maxDetail); len([]rune(got)) != maxDetail {
		t.Fatalf("clipped to %d runes", len([]rune(got)))
	}
}

func TestNilStateIsANoOp(t *testing.T) {
	h := newHarness(t)
	if res := h.c.Reconcile(nil); res != nil || h.ap.applies+h.ap.removes != 0 {
		t.Fatalf("res=%v", res)
	}
}
