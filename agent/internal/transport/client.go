// Package transport carries the HTTP endpoints the agent talks to:
//
//	POST /api/v1/agents/enroll      — public; one-time invitation code → bearer
//	POST /api/v1/agents/heartbeat   — bearer; liveness + current IP/MAC/OS users
//	POST /api/v1/agents/posture     — bearer; posture blob → PostureState
//	GET  /api/v1/agents/config      — bearer; cert pins + auth mode + cadence
//	GET  /api/v1/agents/state       — bearer; this endpoint's tags + policies (ETag)
//	POST /api/v1/agents/login       — bearer; local credentials → user binding
//	POST /api/v1/agents/login/start — bearer; begin the browser (SAML/OIDC) flow
//	POST /api/v1/agents/login/poll  — bearer; has the browser flow bound a user yet
//	POST /api/v1/agents/logout      — bearer; clear the user binding
//	POST /api/v1/agents/enforcement — bearer; what the agent did with its state
//
// One *http.Client with a pinned TLS transport is reused across all calls.
// The bearer is stamped into the Authorization header for everything except
// /enroll (which is authenticated by the invitation code in the body).
//
// Ported from the Polaris agent's transport; the request plumbing is the
// same, the endpoints and payloads are Charon's.
package transport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/charon/agent/internal/pinned"
)

// Client wraps the Charon agent HTTP surface. Construct one via NewClient and
// reuse it for the life of the agent process.
type Client struct {
	baseURL string
	httpc   *http.Client

	// mu guards bearer and ctx: SetBearer and BindContext may run while loop
	// goroutines are mid-request, so reads go through token() and
	// requestContext() rather than the fields.
	mu     sync.RWMutex
	bearer string
	// ctx is the parent of every request, so cancelling it (agent shutdown,
	// an SCM Stop) aborts requests in flight instead of letting each run out
	// its 30 s client timeout. Background until BindContext is called.
	ctx context.Context

	// AgentVersion is reported on /enroll and /heartbeat.
	AgentVersion string
}

// NewClient builds a Client that pins TLS to ANY fingerprint in certPins.
// The bearer can be empty at construction time — callers Enroll() first,
// then set the returned bearer via SetBearer().
func NewClient(baseURL string, certPins []string, bearer string) *Client {
	tr := &http.Transport{
		TLSClientConfig:       pinned.TLSConfig(certPins),
		ResponseHeaderTimeout: 15 * time.Second,
		IdleConnTimeout:       90 * time.Second,
	}
	return &Client{
		baseURL: strings.TrimRight(baseURL, "/"),
		bearer:  bearer,
		ctx:     context.Background(),
		// Filled in by main.go from the ldflag-stamped `version` before any
		// call that emits it. The fallback is what shows up if main forgets.
		AgentVersion: "0.0.0-unstamped",
		httpc:        &http.Client{Transport: tr, Timeout: 30 * time.Second},
	}
}

// SetBearer swaps the token the client uses for Authorization headers.
// Called once after /enroll returns the long-lived bearer.
func (c *Client) SetBearer(b string) {
	c.mu.Lock()
	c.bearer = b
	c.mu.Unlock()
}

// BindContext makes ctx the parent of every request this client sends, so
// cancelling it cancels whatever is in flight. main binds the agent's
// shutdown context once, before any loop starts.
func (c *Client) BindContext(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	c.mu.Lock()
	c.ctx = ctx
	c.mu.Unlock()
}

func (c *Client) token() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.bearer
}

func (c *Client) requestContext() context.Context {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.ctx
}

// BaseURL returns the normalized server base URL (no trailing slash).
func (c *Client) BaseURL() string { return c.baseURL }

// ─── Enroll ───────────────────────────────────────────────────────────

// EnrollRequest mirrors enrollSchema in src/api/routes/agents.ts.
type EnrollRequest struct {
	Code         string `json:"code"`
	Hostname     string `json:"hostname,omitempty"`
	OsPlatform   string `json:"osPlatform,omitempty"`
	OsVersion    string `json:"osVersion,omitempty"`
	Arch         string `json:"arch,omitempty"`
	AgentVersion string `json:"agentVersion,omitempty"`
	// Bare lowercase SHA-256 hex of the leaf certificate this agent is pinned
	// to. The server refuses the enrollment (and burns the code) when it is
	// not one of its agent pins.
	ObservedFingerprint string `json:"observedFingerprint,omitempty"`
}

// EnrollResponse mirrors EnrollResult in src/services/agentEnrollmentService.ts.
type EnrollResponse struct {
	EndpointID     string   `json:"endpointId"`
	BearerToken    string   `json:"bearerToken"`
	ServerCertPins []string `json:"serverCertPins"`
}

// Enroll posts the one-time invitation code. The server consumes it, mints a
// long-lived bearer and returns it with the current pin set. Caller MUST
// persist the bearer to agent.conf before any other call — losing it means
// re-enrolling.
func (c *Client) Enroll(req *EnrollRequest) (*EnrollResponse, error) {
	req.AgentVersion = c.AgentVersion
	if req.OsPlatform == "" {
		req.OsPlatform = runtime.GOOS // "linux" | "darwin" | "windows"
	}
	if req.Arch == "" {
		req.Arch = runtime.GOARCH // "amd64" | "arm64"
	}
	var out EnrollResponse
	if err := c.do("POST", "/api/v1/agents/enroll", req, &out, false); err != nil {
		return nil, fmt.Errorf("enroll: %w", err)
	}
	return &out, nil
}

// ─── Heartbeat ────────────────────────────────────────────────────────

// OSUser is one interactive OS session on the host, reported so the server
// can bind a directory user to the device when the operator opted in to
// OS-user binding. It is a device assertion, not a login.
type OSUser struct {
	Name   string `json:"name"`
	Domain string `json:"domain,omitempty"`
}

// DeviceFacts is what the device says it is: server or workstation, the
// directory domain it is joined to, and the systems that manage it
// (intune | ad | satellite | arc). Assertions, like the hostname.
type DeviceFacts struct {
	Kind      string   `json:"kind,omitempty"`
	Domain    string   `json:"domain,omitempty"`
	ManagedBy []string `json:"managedBy"`
}

// HeartbeatBody mirrors the heartbeat schema in src/api/routes/agents.ts.
type HeartbeatBody struct {
	IP           string   `json:"ip,omitempty"`
	MAC          string   `json:"mac,omitempty"`
	Hostname     string   `json:"hostname,omitempty"`
	OsVersion    string   `json:"osVersion,omitempty"`
	AgentVersion string   `json:"agentVersion,omitempty"`
	OSUsers      []OSUser `json:"osUsers"`
	// Facts is omitted when nil, which the server reads as "leave what you have".
	Facts *DeviceFacts `json:"facts,omitempty"`
}

// HeartbeatResponse carries the revision of this endpoint's state so an agent
// whose WebSocket missed a refresh-state push still converges.
type HeartbeatResponse struct {
	OK            bool   `json:"ok"`
	StateRevision string `json:"stateRevision,omitempty"`
}

// Heartbeat reports liveness and the host's current network identity.
func (c *Client) Heartbeat(body *HeartbeatBody) (*HeartbeatResponse, error) {
	if c.token() == "" {
		return nil, errors.New("Heartbeat called without a bearer token — enroll first")
	}
	if body == nil {
		body = &HeartbeatBody{}
	}
	body.AgentVersion = c.AgentVersion
	if body.OSUsers == nil {
		body.OSUsers = []OSUser{}
	}
	var out HeartbeatResponse
	if err := c.do("POST", "/api/v1/agents/heartbeat", body, &out, true); err != nil {
		return nil, fmt.Errorf("heartbeat: %w", err)
	}
	return &out, nil
}

// ─── Posture ──────────────────────────────────────────────────────────

// Posture mirrors RawPosture in src/services/postureService.ts. Pointers so
// "could not determine" (omitted) is never sent as false.
type Posture struct {
	DiskEncryption *bool  `json:"diskEncryption,omitempty"`
	Firewall       *bool  `json:"firewall,omitempty"`
	Antivirus      *bool  `json:"antivirus,omitempty"`
	OsVersion      string `json:"osVersion,omitempty"`
}

// PostureResponse is the server's verdict on the blob just reported.
type PostureResponse struct {
	OK           bool   `json:"ok"`
	PostureState string `json:"postureState"`
}

// PushPosture reports the host's posture signals.
func (c *Client) PushPosture(p *Posture) (*PostureResponse, error) {
	var out PostureResponse
	if err := c.do("POST", "/api/v1/agents/posture", map[string]any{"posture": p}, &out, true); err != nil {
		return nil, fmt.Errorf("posture: %w", err)
	}
	return &out, nil
}

// ─── Config ───────────────────────────────────────────────────────────

// ConfigResponse mirrors GET /agents/config.
type ConfigResponse struct {
	// Bare SHA-256 hex pins (canonical + staged). The agent stores them with
	// the "sha256:" prefix; see config.NormalizePins.
	ServerCertPins       []string `json:"serverCertPins"`
	AuthMode             string   `json:"authMode"` // local | saml | oidc
	HeartbeatIntervalSec int      `json:"heartbeatIntervalSec"`
}

// FetchConfig pulls the pin set, the active auth mode and the cadence.
func (c *Client) FetchConfig() (*ConfigResponse, error) {
	var out ConfigResponse
	if err := c.do("GET", "/api/v1/agents/config", nil, &out, true); err != nil {
		return nil, fmt.Errorf("config: %w", err)
	}
	return &out, nil
}

// ─── State (tags + policies) ──────────────────────────────────────────

// StateTag is one effective ZTNA tag on this endpoint and why it applies.
type StateTag struct {
	Name    string   `json:"name"`
	Reasons []string `json:"reasons"`
}

// StateService is one protocol/port object a policy references.
type StateService struct {
	Name     string `json:"name"`
	Protocol string `json:"protocol"` // tcp | udp | icmp | any
	Ports    string `json:"ports,omitempty"`
}

// StatePolicy is one segmentation policy that involves this endpoint.
// SrcTag / DstTag empty means "any".
type StatePolicy struct {
	Name     string         `json:"name"`
	Action   string         `json:"action"` // allow | deny
	SrcTag   string         `json:"srcTag,omitempty"`
	DstTag   string         `json:"dstTag,omitempty"`
	Services []StateService `json:"services"`
	Targets  string         `json:"targets"` // host | fortinet | both
	Priority int            `json:"priority"`
	// Role is how this endpoint takes part: "source", "destination" or "both".
	Role string `json:"role"`
}

// StateResponse mirrors EndpointState in src/services/agentStateService.ts.
type StateResponse struct {
	Revision            string        `json:"revision"`
	Tags                []StateTag    `json:"tags"`
	Policies            []StatePolicy `json:"policies"`
	HostEnforcementMode string        `json:"hostEnforcementMode"` // monitor | enforce
	BoundUser           string        `json:"boundUser,omitempty"`
	// Peers holds, for every source tag of a host-targeted policy this
	// endpoint is the destination of, the current addresses of that tag's
	// members. Absent from a server that predates host enforcement.
	Peers map[string][]string `json:"peers,omitempty"`
	// AlwaysAllow is the operator's list of CIDRs that are accepted inbound
	// before any policy is consulted (management networks).
	AlwaysAllow []string `json:"alwaysAllow,omitempty"`
}

// FetchState pulls this endpoint's tags and policies. ifNoneMatch is the
// cached revision — when nothing changed the server answers 304 and this
// returns a nil response with a nil error.
func (c *Client) FetchState(ifNoneMatch string) (*StateResponse, error) {
	tok := c.token()
	if tok == "" {
		return nil, errors.New("FetchState called without a bearer token — enroll first")
	}
	req, err := http.NewRequestWithContext(c.requestContext(), "GET", c.baseURL+"/api/v1/agents/state", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	if ifNoneMatch != "" {
		req.Header.Set("If-None-Match", `"`+ifNoneMatch+`"`)
	}
	resp, err := c.httpc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified {
		return nil, nil // unchanged — caller keeps the cached state
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("state: status %d", resp.StatusCode)
	}
	var out StateResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&out); err != nil {
		return nil, fmt.Errorf("state: decode: %w", err)
	}
	return &out, nil
}

// ─── Host enforcement report ──────────────────────────────────────────

// EnforcementReport tells the server what the agent did with the state it
// was given. Mirrors the schema of POST /agents/enforcement.
type EnforcementReport struct {
	Revision string `json:"revision"`
	Mode     string `json:"mode"`    // monitor | enforce
	Status   string `json:"status"`  // monitoring | applied | rolled_back | error | unsupported | held
	Backend  string `json:"backend"` // nftables | windows-firewall | none
	Rules    int    `json:"rules"`
	Sets     int    `json:"sets"`
	Elements int    `json:"elements"`
	Detail   string `json:"detail,omitempty"` // ≤ 500 characters
}

// ReportEnforcement posts the report. A server that predates host
// enforcement answers 404; the caller treats that as "nobody to tell".
func (c *Client) ReportEnforcement(r *EnforcementReport) error {
	if err := c.do("POST", "/api/v1/agents/enforcement", r, nil, true); err != nil {
		return fmt.Errorf("enforcement report: %w", err)
	}
	return nil
}

// ─── User login / logout ──────────────────────────────────────────────

// LoginRequest carries local credentials. TOTP is sent on the second call
// when the first answered mfaRequired.
type LoginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
	TOTP     string `json:"totp,omitempty"`
}

// LoginResponse: exactly one of OK / MFARequired is set.
type LoginResponse struct {
	OK          bool   `json:"ok"`
	User        string `json:"user,omitempty"`
	MFARequired bool   `json:"mfaRequired,omitempty"`
}

// Login binds a user to this device with local credentials.
func (c *Client) Login(req *LoginRequest) (*LoginResponse, error) {
	var out LoginResponse
	if err := c.do("POST", "/api/v1/agents/login", req, &out, true); err != nil {
		return nil, fmt.Errorf("login: %w", err)
	}
	return &out, nil
}

// LoginStartResponse is the browser flow's hand-off: the user opens URL and
// signs in; the agent polls with Code until the server reports the binding.
// Code is the agent's secret and is never shown; UserCode is the short code
// the sign-in page displays so the person can tell the page belongs to the
// request this device made.
type LoginStartResponse struct {
	URL             string `json:"url"`
	Code            string `json:"code"`
	UserCode        string `json:"userCode"`
	ExpiresInSec    int    `json:"expiresInSec"`
	PollIntervalSec int    `json:"pollIntervalSec"`
}

// LoginStart begins the browser (SAML / OIDC) sign-in for this device.
func (c *Client) LoginStart() (*LoginStartResponse, error) {
	var out LoginStartResponse
	if err := c.do("POST", "/api/v1/agents/login/start", map[string]string{}, &out, true); err != nil {
		return nil, fmt.Errorf("login start: %w", err)
	}
	return &out, nil
}

// LoginPollResponse.Status is "pending", "bound" or "expired".
type LoginPollResponse struct {
	Status string `json:"status"`
	User   string `json:"user,omitempty"`
}

// LoginPoll asks whether the browser flow started with code has finished.
func (c *Client) LoginPoll(code string) (*LoginPollResponse, error) {
	var out LoginPollResponse
	if err := c.do("POST", "/api/v1/agents/login/poll", map[string]string{"code": code}, &out, true); err != nil {
		return nil, fmt.Errorf("login poll: %w", err)
	}
	return &out, nil
}

// Logout clears the user binding on this device.
func (c *Client) Logout() error {
	if err := c.do("POST", "/api/v1/agents/logout", map[string]string{}, nil, true); err != nil {
		return fmt.Errorf("logout: %w", err)
	}
	return nil
}

// ─── Internal HTTP helper ─────────────────────────────────────────────

// StatusError is a non-2xx answer. Callers that relay the server's message
// to a person (the CLI login) read Message; everything else just logs it.
type StatusError struct {
	Status  int
	Message string
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("status %d: %s", e.Status, e.Message)
}

func (c *Client) do(method, path string, body, out any, withBearer bool) error {
	var rdr io.Reader
	if body != nil {
		buf, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("marshal: %w", err)
		}
		rdr = bytes.NewReader(buf)
	}
	req, err := http.NewRequestWithContext(c.requestContext(), method, c.baseURL+path, rdr)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if withBearer {
		tok := c.token()
		if tok == "" {
			return errors.New("bearer required but unset")
		}
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := c.httpc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		buf, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		msg := strings.TrimSpace(string(buf))
		// The server's error envelope is {"error": "..."}; surface just the text.
		var env struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(buf, &env) == nil && env.Error != "" {
			msg = env.Error
		}
		return &StatusError{Status: resp.StatusCode, Message: msg}
	}
	if out != nil {
		if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(out); err != nil {
			return fmt.Errorf("decode: %w", err)
		}
	}
	return nil
}
