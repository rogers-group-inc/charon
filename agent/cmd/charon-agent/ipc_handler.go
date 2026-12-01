package main

import (
	"context"
	"errors"
	"fmt"
	"time"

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
	if snap := a.store.Get(); snap != nil {
		r.BoundUser = snap.BoundUser
		r.HostEnforcementMode = snap.HostEnforcementMode
		r.StateFetchedAt = snap.FetchedAt.Format(time.RFC3339)
		r.TagCount = len(snap.Tags)
		r.PolicyCount = len(snap.Policies)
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
