// Package enforce decides what to do with the host firewall each time the
// server's state changes, and does it: monitor, apply, roll back, or hold.
//
// The rules it keeps (business rule 17):
//
//   - monitor (the default) writes NOTHING and removes the agent's table if
//     one is there — switching an endpoint back to monitor restores the host.
//   - enforce applies the planned ruleset atomically, then proves the host
//     can still reach the server; if it cannot, or the apply failed, the
//     table is removed again and that revision is not retried.
//   - a local administrator can always get out: `charon-agent firewall
//     disable` removes the table and writes a hold marker that keeps
//     enforcement off across restarts and new revisions, with or without the
//     server.
//   - a plan that cannot be built in full (a cap, an unparsable service) is
//     not applied in part.
//   - nothing here ever takes the service down.
package enforce

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/transport"
)

// Statuses, as the server spells them.
const (
	StatusMonitoring  = "monitoring"
	StatusApplied     = "applied"
	StatusRolledBack  = "rolled_back"
	StatusError       = "error"
	StatusUnsupported = "unsupported"
	StatusHeld        = "held"
)

const (
	holdFile     = "enforcement.hold"
	verifiedFile = "enforcement.json"
	// VerifyWindow is how long the host has to reach the server after a new
	// ruleset is applied before it is rolled back.
	VerifyWindow = 30 * time.Second
	verifyEvery  = 3 * time.Second
	maxDetail    = 500
)

// Result is what one reconcile concluded — also what `firewall diff` shows.
type Result struct {
	Revision string            `json:"revision"`
	Mode     string            `json:"mode"`
	Status   string            `json:"status"`
	Backend  string            `json:"backend"`
	Held     bool              `json:"held"`
	Detail   string            `json:"detail,omitempty"`
	Plan     *firewall.Ruleset `json:"-"`
}

// Controller serializes every decision about the agent's table.
type Controller struct {
	applier firewall.Applier
	dir     string
	// verify proves the server is still reachable (one heartbeat). It is
	// retried for VerifyWindow.
	verify func() error
	// report posts a result to the server; nil in tests that do not care.
	report func(*transport.EnforcementReport) error

	// Overridable for tests.
	verifyWindow time.Duration
	verifyEvery  time.Duration

	mu         sync.Mutex
	last       *Result
	rolledBack string // revision whose apply was rolled back this run
	reported   string // "revision|mode|status" of the last successful report
	warned404  bool
}

// New builds a controller. dir is the directory holding agent.conf, where
// the hold marker and the verified-plan record live.
func New(applier firewall.Applier, dir string, verify func() error, report func(*transport.EnforcementReport) error) *Controller {
	return &Controller{applier: applier, dir: dir, verify: verify, report: report, verifyWindow: VerifyWindow, verifyEvery: verifyEvery}
}

func (c *Controller) holdPath() string     { return filepath.Join(c.dir, holdFile) }
func (c *Controller) verifiedPath() string { return filepath.Join(c.dir, verifiedFile) }

// Held reports whether the local hold marker is present.
func (c *Controller) Held() bool {
	_, err := os.Stat(c.holdPath())
	return err == nil
}

// Last returns the most recent result (nil before the first reconcile).
func (c *Controller) Last() *Result {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.last
}

// planInput picks what the planner reads out of the state.
func planInput(st *transport.StateResponse) firewall.PlanInput {
	return firewall.PlanInput{Policies: st.Policies, Peers: st.Peers, AlwaysAllow: st.AlwaysAllow}
}

// Reconcile brings the host firewall in line with the state and reports the
// outcome. Safe to call from several goroutines; calls are serialized.
func (c *Controller) Reconcile(st *transport.StateResponse) *Result {
	if st == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	res := c.reconcileLocked(st)
	c.last = res
	c.reportLocked(res)
	return res
}

func (c *Controller) reconcileLocked(st *transport.StateResponse) *Result {
	mode := st.HostEnforcementMode
	if mode != "enforce" {
		mode = "monitor" // anything unrecognised is the safe mode
	}
	res := &Result{Revision: st.Revision, Mode: mode, Backend: c.applier.BackendName(), Held: c.Held()}

	plan, planErr := firewall.Plan(planInput(st))
	res.Plan = plan

	// A local hold wins over everything the server says.
	if res.Held {
		c.removeQuietly()
		res.Status = StatusHeld
		res.Detail = "enforcement is held on this host (charon-agent firewall disable); run `charon-agent firewall enable` to resume"
		return res
	}

	if mode == "monitor" {
		// Never write in monitor — and take down a table left from enforce.
		c.removeQuietly()
		res.Status = StatusMonitoring
		switch {
		case planErr != nil:
			res.Detail = "plan could not be built: " + planErr.Error()
		default:
			res.Detail = "would apply " + plan.Summary()
		}
		return res
	}

	// ── enforce ────────────────────────────────────────────────────────
	if !c.applier.Supported() {
		res.Status = StatusUnsupported
		res.Detail = firewall.ErrUnsupported.Error()
		return res
	}
	if planErr != nil {
		// Not applied in part. Whatever was installed before stays as it is.
		res.Status = StatusError
		res.Detail = "plan could not be built: " + planErr.Error()
		return res
	}
	if st.Revision != "" && st.Revision == c.rolledBack {
		res.Status = StatusRolledBack
		res.Detail = "this revision was rolled back earlier and is not retried until the state changes or the agent restarts"
		return res
	}

	hash := plan.Hash()
	if inst, err := c.applier.Installed(); err == nil && inst.Present && inst.Hash == hash {
		res.Status = StatusApplied
		res.Detail = plan.Summary()
		return res
	}

	if err := c.applier.Apply(plan); err != nil {
		c.removeQuietly()
		c.rolledBack = st.Revision
		res.Status = StatusError
		res.Detail = "apply failed and was rolled back: " + err.Error()
		return res
	}

	// A plan this host already proved it can live with (same content, e.g.
	// after a reboot with the server down) is not put on trial again.
	if c.verifiedHash() != hash {
		if err := c.verifyReachable(); err != nil {
			c.removeQuietly()
			c.rolledBack = st.Revision
			res.Status = StatusRolledBack
			res.Detail = fmt.Sprintf("the server was unreachable for %s after applying — rolled back: %v", c.verifyWindow, err)
			return res
		}
		c.saveVerified(hash)
	}
	res.Status = StatusApplied
	res.Detail = plan.Summary()
	return res
}

// verifyReachable retries the heartbeat until it succeeds or the window ends.
func (c *Controller) verifyReachable() error {
	if c.verify == nil {
		return nil
	}
	deadline := time.Now().Add(c.verifyWindow)
	var err error
	for {
		if err = c.verify(); err == nil {
			return nil
		}
		if !time.Now().Add(c.verifyEvery).Before(deadline) {
			return err
		}
		time.Sleep(c.verifyEvery)
	}
}

func (c *Controller) removeQuietly() {
	if !c.applier.Supported() {
		return
	}
	if err := c.applier.Remove(); err != nil {
		log.Printf("enforce: could not remove the %s table: %v", firewall.TableName, err)
	}
}

// Hold removes the table and writes the marker that keeps enforcement off.
// It needs no server.
func (c *Controller) Hold(st *transport.StateResponse) (*Result, error) {
	if err := os.WriteFile(c.holdPath(), []byte(time.Now().UTC().Format(time.RFC3339)+" held by a local administrator\n"), 0o600); err != nil {
		// Still take the table down: getting the host reachable matters more
		// than remembering to keep it that way.
		c.mu.Lock()
		c.removeQuietly()
		c.mu.Unlock()
		return nil, fmt.Errorf("the firewall table was removed, but the hold marker could not be written (%v) — enforcement may resume on the next change", err)
	}
	return c.Reconcile(orEmpty(st)), nil
}

// Release removes the hold marker and reconciles again.
func (c *Controller) Release(st *transport.StateResponse) (*Result, error) {
	if err := os.Remove(c.holdPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("remove the hold marker: %w", err)
	}
	c.mu.Lock()
	c.rolledBack = "" // an explicit enable is a request to try again
	c.mu.Unlock()
	return c.Reconcile(orEmpty(st)), nil
}

func orEmpty(st *transport.StateResponse) *transport.StateResponse {
	if st == nil {
		return &transport.StateResponse{HostEnforcementMode: "monitor"}
	}
	return st
}

// ── the verified-plan record ────────────────────────────────────────────

type verifiedRecord struct {
	Hash string `json:"hash"`
}

func (c *Controller) verifiedHash() string {
	buf, err := os.ReadFile(c.verifiedPath()) //nolint:gosec // path derives from agent.conf's directory
	if err != nil {
		return ""
	}
	var r verifiedRecord
	if json.Unmarshal(buf, &r) != nil {
		return ""
	}
	return r.Hash
}

func (c *Controller) saveVerified(hash string) {
	buf, _ := json.Marshal(verifiedRecord{Hash: hash})
	if err := os.WriteFile(c.verifiedPath(), buf, 0o600); err != nil {
		log.Printf("enforce: could not record the verified plan: %v", err)
	}
}

// ── reporting ───────────────────────────────────────────────────────────

func (c *Controller) reportLocked(res *Result) {
	if c.report == nil || res == nil {
		return
	}
	key := res.Revision + "|" + res.Mode + "|" + res.Status
	if key == c.reported {
		return // nothing new to say
	}
	rep := &transport.EnforcementReport{
		Revision: res.Revision, Mode: res.Mode, Status: res.Status, Backend: res.Backend, Detail: clip(res.Detail, maxDetail),
	}
	if res.Plan != nil {
		rep.Rules, rep.Sets, rep.Elements = len(res.Plan.Rules), len(res.Plan.Sets), res.Plan.Elements()
	}
	if err := c.report(rep); err != nil {
		var se *transport.StatusError
		if errors.As(err, &se) && se.Status == 404 {
			if !c.warned404 {
				log.Printf("enforce: this server does not take enforcement reports (404) — carrying on without them")
				c.warned404 = true
			}
			c.reported = key
			return
		}
		log.Printf("enforce: report not delivered: %v", err)
		return
	}
	c.reported = key
}

func clip(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max-1]) + "…"
}
