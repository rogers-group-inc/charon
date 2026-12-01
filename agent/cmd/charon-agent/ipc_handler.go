package main

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/charon/agent/internal/enforce"
	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/ipc"
	"github.com/charon/agent/internal/state"
	"github.com/charon/agent/internal/transport"
)

// The IPC commands. Shared by the service (this file) and the CLI (cli.go).
const (
	cmdStatus     = "status"
	cmdTags       = "tags"
	cmdPolicies   = "policies"
	cmdFirewall   = "firewall"
	cmdFwDiff     = "firewall-diff"
	cmdFwDisable  = "firewall-disable"
	cmdFwEnable   = "firewall-enable"
	cmdLoginMode  = "login-mode"
	cmdLogin      = "login"
	cmdLoginStart = "login-start"
	cmdLoginPoll  = "login-poll"
	cmdLogout     = "logout"
)

// adminCommands need the admin endpoint: they reveal how this host is
// segmented, which a local unprivileged user has no business reading.
var adminCommands = map[string]bool{
	cmdTags:     true,
	cmdPolicies: true,
	cmdFirewall: true,
	// What would be / is enforced names peers and policies; holding or
	// releasing enforcement changes what this host accepts.
	cmdFwDiff:    true,
	cmdFwDisable: true,
	cmdFwEnable:  true,
}

// statusReply answers `charon-agent status`. It deliberately carries no tag
// or policy names — it is readable by any local user.
type statusReply struct {
	Version             string `json:"version"`
	ServerURL           string `json:"serverUrl"`
	EndpointID          string `json:"endpointId"`
	Connected           bool   `json:"connected"`
	LastHeartbeat       string `json:"lastHeartbeat,omitempty"` // RFC 3339
	LastHeartbeatError  string `json:"lastHeartbeatError,omitempty"`
	AuthMode            string `json:"authMode,omitempty"`
	BoundUser           string `json:"boundUser,omitempty"`
	HostEnforcementMode string `json:"hostEnforcementMode,omitempty"`
	StateFetchedAt      string `json:"stateFetchedAt,omitempty"`
	TagCount            int    `json:"tagCount"`
	PolicyCount         int    `json:"policyCount"`
	PinCount            int    `json:"pinCount"`
	// What the agent did with its state: monitoring | applied | rolled_back |
	// error | unsupported | held. A status only — no rule, peer or policy.
	EnforcementStatus string `json:"enforcementStatus,omitempty"`
	// What this host reports about itself (the device_* tag sources).
	DeviceKind string   `json:"deviceKind,omitempty"`
	Domain     string   `json:"domain,omitempty"`
	ManagedBy  []string `json:"managedBy"`
}

// stateReply answers `tags` and `policies`.
type stateReply struct {
	FetchedAt           string                  `json:"fetchedAt,omitempty"`
	Stale               bool                    `json:"stale"` // the server could not be asked just now
	HostEnforcementMode string                  `json:"hostEnforcementMode,omitempty"`
	Tags                []transport.StateTag    `json:"tags"`
	Policies            []transport.StatePolicy `json:"policies"`
}

type loginModeReply struct {
	AuthMode string `json:"authMode"`
}

func (a *agent) handleIPC(_ context.Context, level ipc.Level, req *ipc.Request) (any, error) {
	if adminCommands[req.Cmd] && level != ipc.Admin {
		return nil, errors.New("this command needs administrator rights")
	}
	switch req.Cmd {
	case cmdStatus:
		return a.statusReply(), nil

	case cmdTags, cmdPolicies:
		// Ask the server first so the answer is current; fall back to the
		// cache (marked stale) when it cannot be reached.
		stale := a.refreshState() != nil
		return stateReplyFrom(a.store.Get(), stale), nil

	case cmdFirewall:
		inv, err := a.fw.Inventory()
		if err != nil {
			return nil, fmt.Errorf("read the host firewall: %w", err)
		}
		return inv, nil

	case cmdFwDiff:
		return a.diffReply(), nil

	case cmdFwDisable:
		// The lockout escape: works with the server unreachable.
		res, err := a.enf.Hold(a.currentState())
		if err != nil {
			return nil, err
		}
		return enforcementReplyFrom(res), nil

	case cmdFwEnable:
		res, err := a.enf.Release(a.currentState())
		if err != nil {
			return nil, err
		}
		return enforcementReplyFrom(res), nil

	case cmdLoginMode:
		// Fresh from the server: the operator may have changed the mode since
		// the last poll, and a login must follow the mode in force now.
		a.refreshConfig()
		mode, _ := a.authMode.Load().(string)
		if mode == "" {
			return nil, errors.New("could not reach the Charon server to learn how to sign in")
		}
		return loginModeReply{AuthMode: mode}, nil

	case cmdLogin:
		resp, err := a.client.Login(&transport.LoginRequest{
			Username: req.Args["username"],
			Password: req.Args["password"],
			TOTP:     req.Args["totp"],
		})
		if err != nil {
			return nil, userFacing(err)
		}
		if resp.OK {
			a.refreshState()
		}
		return resp, nil

	case cmdLoginStart:
		resp, err := a.client.LoginStart()
		if err != nil {
			return nil, userFacing(err)
		}
		return resp, nil

	case cmdLoginPoll:
		resp, err := a.client.LoginPoll(req.Args["code"])
		if err != nil {
			return nil, userFacing(err)
		}
		if resp.Status == "bound" {
			a.refreshState()
		}
		return resp, nil

	case cmdLogout:
		if err := a.client.Logout(); err != nil {
			return nil, userFacing(err)
		}
		a.refreshState()
		return map[string]bool{"ok": true}, nil
	}
	return nil, fmt.Errorf("unknown command %q", req.Cmd)
}

// userFacing reduces a transport error to the server's own message, which is
// what a person at a prompt can act on ("Invalid credentials").
func userFacing(err error) error {
	var se *transport.StatusError
	if errors.As(err, &se) && se.Message != "" {
		return errors.New(se.Message)
	}
	return errors.New("could not reach the Charon server")
}

func (a *agent) statusReply() *statusReply {
	r := &statusReply{
		Version:    version,
		ServerURL:  a.cfg.ServerURL,
		EndpointID: a.cfg.AgentID,
		Connected:  a.wsConnected.Load(),
		PinCount:   len(a.cfg.Pins()),
		ManagedBy:  []string{},
	}
	if f := a.deviceFacts(); f != nil {
		r.DeviceKind, r.Domain = f.Kind, f.Domain
		if f.ManagedBy != nil {
			r.ManagedBy = f.ManagedBy
		}
	}
	if t, ok := a.lastHeartbeat.Load().(time.Time); ok && !t.IsZero() {
		r.LastHeartbeat = t.UTC().Format(time.RFC3339)
	}
	r.LastHeartbeatError, _ = a.lastHeartbeatE.Load().(string)
	r.AuthMode, _ = a.authMode.Load().(string)
	if last := a.enf.Last(); last != nil {
		r.EnforcementStatus = last.Status
	}
	if snap := a.store.Get(); snap != nil {
		r.BoundUser = snap.BoundUser
		r.HostEnforcementMode = snap.HostEnforcementMode
		r.StateFetchedAt = snap.FetchedAt.Format(time.RFC3339)
		r.TagCount = len(snap.Tags)
		r.PolicyCount = len(snap.Policies)
	}
	return r
}

// enforcementReply answers `firewall disable` / `enable`.
type enforcementReply struct {
	Mode   string `json:"mode"`
	Status string `json:"status"`
	Held   bool   `json:"held"`
	Detail string `json:"detail,omitempty"`
}

func enforcementReplyFrom(res *enforce.Result) *enforcementReply {
	if res == nil {
		return &enforcementReply{}
	}
	return &enforcementReply{Mode: res.Mode, Status: res.Status, Held: res.Held, Detail: res.Detail}
}

// diffReply answers `firewall diff`: what the policies compile to, and what
// is actually in the kernel.
type diffReply struct {
	Revision  string              `json:"revision,omitempty"`
	Mode      string              `json:"mode"`
	Status    string              `json:"status,omitempty"`
	Detail    string              `json:"detail,omitempty"`
	Backend   string              `json:"backend"`
	Supported bool                `json:"supported"`
	Held      bool                `json:"held"`
	Planned   *firewall.Ruleset   `json:"planned,omitempty"`
	PlanError string              `json:"planError,omitempty"`
	PlanHash  string              `json:"planHash,omitempty"`
	Rules     []string            `json:"rules"`
	Installed *firewall.Installed `json:"installed,omitempty"`
	// InSync: the table in the kernel is exactly the planned one.
	InSync bool `json:"inSync"`
}

func (a *agent) currentState() *transport.StateResponse {
	if snap := a.store.Get(); snap != nil {
		return &snap.StateResponse
	}
	return nil
}

func (a *agent) diffReply() *diffReply {
	applier := firewall.NewApplier()
	r := &diffReply{Mode: "monitor", Backend: applier.BackendName(), Supported: applier.Supported(), Held: a.enf.Held(), Rules: []string{}}
	if last := a.enf.Last(); last != nil {
		r.Status, r.Detail = last.Status, last.Detail
	}
	st := a.currentState()
	if st == nil {
		r.Detail = "no state received from the Charon server yet"
		return r
	}
	r.Revision = st.Revision
	if st.HostEnforcementMode == "enforce" {
		r.Mode = "enforce"
	}
	plan, err := firewall.Plan(firewall.PlanInput{Policies: st.Policies, Peers: st.Peers, AlwaysAllow: st.AlwaysAllow})
	if err != nil {
		r.PlanError = err.Error()
	} else {
		r.Planned, r.PlanHash = plan, plan.Hash()
		for _, rule := range plan.Rules {
			r.Rules = append(r.Rules, rule.String())
		}
	}
	if inst, ierr := applier.Installed(); ierr == nil {
		r.Installed = inst
		r.InSync = plan != nil && inst.Present && inst.Hash == r.PlanHash
	}
	return r
}

func stateReplyFrom(snap *state.Snapshot, stale bool) *stateReply {
	r := &stateReply{Stale: stale, Tags: []transport.StateTag{}, Policies: []transport.StatePolicy{}}
	if snap == nil {
		return r
	}
	r.FetchedAt = snap.FetchedAt.Format(time.RFC3339)
	r.HostEnforcementMode = snap.HostEnforcementMode
	r.Tags = snap.Tags
	r.Policies = snap.Policies
	return r
}
