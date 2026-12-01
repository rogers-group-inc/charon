// Charon Agent — the endpoint side of Charon ZTNA.
//
// One generic binary across deployments; per-install identity (server URL,
// cert pins, bearer) lives entirely in agent.conf. It runs as a privileged
// service and doubles as the admin CLI:
//
//	charon-agent [-conf <path>]      run the service (systemd / SCM / launchd)
//	charon-agent status              is this host enrolled and connected
//	charon-agent tags                ZTNA tags on this host, and why      (admin)
//	charon-agent policies            segmentation policies for this host  (admin)
//	charon-agent firewall show       the host firewall, read-only         (admin)
//	charon-agent login | logout      bind / unbind a user to this device
//
// Service lifecycle:
//
//  1. Load agent.conf. If no bearer is present, run /enroll using the
//     one-time enrollment_token. On success, persist the bearer and remove
//     the token.
//  2. Fetch /config (pins, auth mode, cadence) and /state (tags, policies).
//  3. Heartbeat + posture loops; an outbound WebSocket for server pushes
//     (refresh-config, refresh-state); the local IPC endpoints for the CLI.
//  4. Run until SIGTERM / SCM Stop.
//
// The service core — config, pinned TLS, transport, the Windows SCM handler,
// the enroll → poll → WebSocket cycle and pin-rotation restart — is ported
// from the Polaris agent. Tags, policies, posture, the firewall view and the
// CLI are Charon's.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"math/rand"
	"os"
	"os/signal"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/charon/agent/internal/collectors"
	"github.com/charon/agent/internal/config"
	"github.com/charon/agent/internal/devicefacts"
	"github.com/charon/agent/internal/enforce"
	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/ipc"
	"github.com/charon/agent/internal/osuser"
	"github.com/charon/agent/internal/posture"
	"github.com/charon/agent/internal/state"
	"github.com/charon/agent/internal/transport"
)

// version is stamped at build time via -ldflags='-X main.version=<x>' from
// agent/VERSION — by `make` and by the server's in-app build alike.
// `charon-agent -version` reports it; /heartbeat carries it to the server.
var version = "0.0.0-unstamped"

const (
	defaultHeartbeatIntervalSec = 60
	defaultPostureIntervalSec   = 300
	// Pins, auth mode and this endpoint's state change rarely and a change is
	// pushed over the WebSocket; this poll is the safety net for an agent
	// whose socket was down at the time (business rule 4a — a rotation must
	// not strand it).
	configPollIntervalSec = 600
	// maxStartJitter spreads a fleet that was deployed (or restarted by a pin
	// rotation) in the same few seconds, so 2000 agents do not heartbeat on
	// the same wall-clock second forever.
	maxStartJitter = 20 * time.Second
)

// agent is the running service's shared state.
type agent struct {
	cfg     *config.Config
	cfgMu   sync.Mutex // guards cfg mutation + Save (pins)
	stateMu sync.Mutex // serializes state fetches

	// Device facts change rarely and reading them spawns a command or two, so
	// they are re-read every factsMaxAge rather than on every heartbeat.
	factsMu sync.Mutex
	facts   *transport.DeviceFacts
	factsAt time.Time

	// enf owns every decision about the agent's own firewall table
	// (monitor / apply / roll back / hold) — business rule 17.
	enf    *enforce.Controller
	client *transport.Client
	store  *state.Store
	fw     firewall.Backend

	authMode       atomic.Value // string
	heartbeatSec   atomic.Int64
	wsConnected    atomic.Bool
	lastHeartbeat  atomic.Value // time.Time of the last accepted heartbeat
	lastHeartbeatE atomic.Value // string: last heartbeat error, "" when healthy
	verbose        bool
}

func main() {
	// A first argument that is not a flag selects a CLI command.
	if len(os.Args) > 1 && len(os.Args[1]) > 0 && os.Args[1][0] != '-' {
		os.Exit(runCLI(os.Args[1], os.Args[2:]))
	}

	confPath := flag.String("conf", config.DefaultPath(), "path to agent.conf")
	showVersion := flag.Bool("version", false, "print the agent version and exit")
	flag.Usage = usage
	flag.Parse()

	if *showVersion {
		fmt.Println(version)
		return
	}

	// On Windows the binary is normally launched by the Service Control
	// Manager; tryRunAsWindowsService detects that and runs the SCM
	// dispatcher (which calls runAgent). From a console it returns false and
	// we fall through to the signal-driven path. See service_windows.go.
	if tryRunAsWindowsService(*confPath) {
		return
	}

	ctx, cancel := signalContext()
	defer cancel()
	runAgent(ctx, *confPath)
}

// runAgent is the shared service runtime — callable from main() (console /
// Unix daemon) and the Windows Service handler's Execute() (under SCM).
func runAgent(ctx context.Context, confPath string) {
	cfg, err := config.Load(confPath)
	if err != nil {
		log.Fatalf("load config: %v", err)
	}
	if err := cfg.Validate(); err != nil {
		log.Fatalf("invalid config: %v", err)
	}

	client := transport.NewClient(cfg.ServerURL, cfg.Pins(), cfg.BearerToken)
	// Every request inherits the agent's lifetime: shutdown cancels what is
	// in flight rather than waiting out the client timeout.
	client.BindContext(ctx)
	client.AgentVersion = version

	a := &agent{
		cfg:     cfg,
		client:  client,
		store:   state.Open(cfg.Dir()),
		fw:      firewall.New(),
		verbose: cfg.Verbose,
	}
	a.enf = enforce.New(firewall.NewApplier(), cfg.Dir(), a.heartbeat, client.ReportEnforcement)
	a.authMode.Store("")
	a.lastHeartbeatE.Store("")
	a.heartbeatSec.Store(int64(intervalOr(cfg.HeartbeatIntervalSec, defaultHeartbeatIntervalSec)))

	if cfg.BearerToken == "" {
		if err := a.enroll(); err != nil {
			log.Fatalf("enrollment failed: %v", err)
		}
	}

	// The CLI endpoints come up before the first network call so `status`
	// answers even while the server is unreachable.
	a.startIPC(ctx)

	// Not paced: the first heartbeat is how the UI learns the host is alive
	// within seconds of install, and /config + /state are what the CLI shows.
	a.heartbeatOnce()
	a.refreshConfig()
	// Bring the host firewall in line with the last state we were given
	// BEFORE asking for a newer one: after a reboot the kernel table is gone,
	// and an endpoint in enforce must not sit open until the server answers.
	// (A plan this host already verified is re-applied without a new trial.)
	a.enforceNow()
	a.refreshState()

	jitter := time.Duration(rand.Int63n(int64(maxStartJitter)))
	go a.heartbeatLoop(ctx, jitter)
	go a.postureLoop(ctx, jitter)
	go a.configLoop(ctx, jitter)
	go a.wsLoop(ctx)

	<-ctx.Done()
	log.Println("Charon Agent: shutting down")
}

// enroll swaps the one-time code for a bearer and persists it.
func (a *agent) enroll() error {
	cfg := a.cfg
	if cfg.EnrollmentToken == "" {
		return fmt.Errorf("no enrollment_token in agent.conf — has /enroll already succeeded?")
	}
	info := collectors.SystemInfoOnce(version)
	resp, err := a.client.Enroll(&transport.EnrollRequest{
		Code:                cfg.EnrollmentToken,
		Hostname:            info.Hostname,
		OsVersion:           info.OS,
		ObservedFingerprint: config.BarePin(cfg.CertFingerprint),
	})
	if err != nil {
		return err
	}
	log.Printf("enrolled — endpointId=%s", resp.EndpointID)

	cfg.BearerToken = resp.BearerToken
	cfg.EnrollmentToken = "" // one-time code is now consumed
	cfg.AgentID = resp.EndpointID
	// Adopt the server's full pin set (canonical + staged) from the start.
	if pins := config.NormalizePins(resp.ServerCertPins); len(pins) > 0 {
		cfg.SetPins(pins)
	}
	if err := cfg.Save(); err != nil {
		return fmt.Errorf("enrollment succeeded but persisting agent.conf failed: %w", err)
	}
	a.client.SetBearer(resp.BearerToken)
	return nil
}

// ─── Loops ─────────────────────────────────────────────────────────────

// sleep waits d or until ctx is done; false means "stop".
func sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func intervalOr(configuredSec, defaultSec int) int {
	if configuredSec > 0 {
		return configuredSec
	}
	return defaultSec
}

func (a *agent) heartbeatLoop(ctx context.Context, jitter time.Duration) {
	if !sleep(ctx, jitter) {
		return
	}
	for {
		// Re-read each round: the server's /config may have changed the cadence.
		if !sleep(ctx, time.Duration(a.heartbeatSec.Load())*time.Second) {
			return
		}
		a.heartbeatOnce()
	}
}

// enforceNow reconciles the host firewall with the cached state. It can take
// up to enforce.VerifyWindow (the post-apply reachability trial), so callers
// on a hot path run it in a goroutine; the controller serializes them.
func (a *agent) enforceNow() {
	snap := a.store.Get()
	if snap == nil {
		return
	}
	res := a.enf.Reconcile(&snap.StateResponse)
	if res != nil && (a.verbose || res.Status != enforce.StatusMonitoring) {
		log.Printf("enforcement: mode %s → %s (%s)", res.Mode, res.Status, res.Detail)
	}
}

// heartbeat sends one heartbeat and says whether the server took it. It is
// also the reachability proof the enforcement controller asks for after it
// applies a new ruleset.
func (a *agent) heartbeat() error {
	_, err := a.sendHeartbeat()
	return err
}

func (a *agent) heartbeatOnce() {
	resp, err := a.sendHeartbeat()
	if err != nil {
		log.Printf("heartbeat: %v", err)
		return
	}
	if a.verbose {
		log.Printf("heartbeat ok (stateRevision=%s)", resp.StateRevision)
	}
	// The WebSocket push is the fast path; this catches a push that was
	// missed while the socket was down.
	if resp.StateRevision != "" && resp.StateRevision != a.store.Revision() {
		a.refreshState()
	}
}

func (a *agent) sendHeartbeat() (*transport.HeartbeatResponse, error) {
	info := collectors.SystemInfoOnce(version)
	resp, err := a.client.Heartbeat(&transport.HeartbeatBody{
		IP:        info.PrimaryIP,
		MAC:       info.PrimaryMAC,
		Hostname:  info.Hostname,
		OsVersion: info.OS,
		OSUsers:   osuser.Sessions(),
		Facts:     a.deviceFacts(),
	})
	if err != nil {
		a.lastHeartbeatE.Store(err.Error())
		return nil, err
	}
	a.lastHeartbeat.Store(time.Now())
	a.lastHeartbeatE.Store("")
	return resp, nil
}

// factsMaxAge bounds how stale the device facts may be. A host that joins a
// domain or is enrolled in Intune shows up within this long.
const factsMaxAge = 10 * time.Minute

func (a *agent) deviceFacts() *transport.DeviceFacts {
	a.factsMu.Lock()
	defer a.factsMu.Unlock()
	if a.facts == nil || time.Since(a.factsAt) > factsMaxAge {
		a.facts = devicefacts.Collect()
		a.factsAt = time.Now()
	}
	return a.facts
}

func (a *agent) postureLoop(ctx context.Context, jitter time.Duration) {
	// Offset from the heartbeat so the two never share a tick.
	if !sleep(ctx, jitter/2+5*time.Second) {
		return
	}
	every := time.Duration(intervalOr(a.cfg.PostureIntervalSec, defaultPostureIntervalSec)) * time.Second
	for {
		a.postureOnce()
		if !sleep(ctx, every) {
			return
		}
	}
}

func (a *agent) postureOnce() {
	p := posture.Collect(a.fw, version)
	resp, err := a.client.PushPosture(p)
	if err != nil {
		log.Printf("posture: %v", err)
		return
	}
	if a.verbose {
		log.Printf("posture sent -> %s", resp.PostureState)
	}
}

func (a *agent) configLoop(ctx context.Context, jitter time.Duration) {
	for {
		if !sleep(ctx, configPollIntervalSec*time.Second+jitter) {
			return
		}
		a.refreshConfig()
		// The same safety net for state: a refresh-state push that arrived
		// while the socket was down is caught here. Unchanged state is a 304.
		_ = a.refreshState()
	}
}

// refreshConfig fetches /config and applies it. Best-effort — a failure just
// means the current values stand until the next poll or push.
//
// Pin rotation: when the server's pin set differs from agent.conf, save the
// new set and exit so the service manager restarts the agent with it. The
// restart is what swaps the pinned TLS config on the HTTP client and the
// WebSocket together. That is what lets an agent follow a certificate
// rotation the operator staged while it was running (business rule 4a).
func (a *agent) refreshConfig() {
	resp, err := a.client.FetchConfig()
	if err != nil {
		if a.verbose {
			log.Printf("config refresh failed: %v", err)
		}
		return
	}
	a.authMode.Store(resp.AuthMode)
	if resp.HeartbeatIntervalSec > 0 && a.cfg.HeartbeatIntervalSec == 0 {
		a.heartbeatSec.Store(int64(resp.HeartbeatIntervalSec))
	}
	pins := config.NormalizePins(resp.ServerCertPins)
	if len(pins) == 0 {
		return // never adopt an empty set — that would trust nothing
	}
	a.cfgMu.Lock()
	defer a.cfgMu.Unlock()
	if !a.cfg.SetPins(pins) {
		return
	}
	if err := a.cfg.Save(); err != nil {
		log.Printf("config: failed to save updated pin set: %v", err)
		return
	}
	log.Printf("config: pin set updated (%d pins) — exiting for service restart", len(pins))
	os.Exit(0)
}

// refreshState pulls this endpoint's tags and policies when they changed.
// The error is only that the server could not be asked; callers that just
// want "best effort" ignore it.
func (a *agent) refreshState() error {
	// One fetch at a time: a posture change produces a reconcile push and a
	// binding push back to back, and two concurrent fetches would both miss
	// the cached revision and download the same state twice.
	a.stateMu.Lock()
	defer a.stateMu.Unlock()
	resp, err := a.client.FetchState(a.store.Revision())
	if err != nil {
		if a.verbose {
			log.Printf("state refresh failed: %v", err)
		}
		return err
	}
	if resp == nil {
		return nil // 304 — unchanged
	}
	if err := a.store.Replace(resp, time.Now()); err != nil {
		log.Printf("state: cache not written: %v", err)
	}
	log.Printf("state: revision %s — %d tag(s), %d policy(ies), mode %s",
		resp.Revision, len(resp.Tags), len(resp.Policies), resp.HostEnforcementMode)
	// New state → reconcile the host firewall. Off this goroutine: an apply
	// is followed by a reachability trial that can last half a minute.
	go a.enforceNow()
	return nil
}

// wsLoop holds the outbound WebSocket to the server open. Server-pushed
// frames are nudges; the data itself is always fetched over HTTP.
func (a *agent) wsLoop(ctx context.Context) {
	dialer, err := transport.NewWSDialer(a.cfg.ServerURL, a.cfg.Pins(), a.cfg.BearerToken)
	if err != nil {
		log.Printf("ws: dialer setup failed: %v", err)
		return
	}
	dialer.OnState = func(connected bool) { a.wsConnected.Store(connected) }
	dialer.RunWithReconnect(ctx, func(_ context.Context, _ *transport.WSConn, f *transport.Frame) error {
		switch f.Type {
		case "hello":
			return nil
		case "refresh-config":
			// Off the frame handler: refreshConfig may exit the process, and
			// a slow fetch must not stall the read pump's ping handling.
			go a.refreshConfig()
		case "refresh-state":
			go a.refreshState()
		default:
			log.Printf("ws: unrecognized frame type %q", f.Type)
		}
		return nil
	})
}

// ─── Local IPC ─────────────────────────────────────────────────────────

func (a *agent) startIPC(ctx context.Context) {
	for _, level := range []ipc.Level{ipc.User, ipc.Admin} {
		l, err := ipc.Listen(level)
		if err != nil {
			// The service is still useful without the CLI; say so and go on.
			log.Printf("ipc: CLI endpoint unavailable: %v", err)
			continue
		}
		go ipc.Serve(ctx, l, level, a.handleIPC)
	}
}

func signalContext() (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	sigc := make(chan os.Signal, 1)
	signal.Notify(sigc, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigc
		cancel()
	}()
	return ctx, cancel
}
