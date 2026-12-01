package main

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/charon/agent/internal/config"
	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/ipc"
	"github.com/charon/agent/internal/state"
	"github.com/charon/agent/internal/transport"
)

type stubFW struct{ inv *firewall.Inventory }

func (s stubFW) Inventory() (*firewall.Inventory, error) { return s.inv, nil }

// testAgent builds an agent whose server is unreachable (nothing listens on
// the URL), which is exactly the offline case the CLI must still answer in.
func testAgent(t *testing.T) *agent {
	t.Helper()
	dir := t.TempDir()
	confPath := dir + "/agent.conf"
	conf := "server_url = https://127.0.0.1:1\n" +
		"cert_fingerprint = sha256:" + strings.Repeat("a", 64) + "\n" +
		"agent_id = ep-1\n" +
		"bearer_token = charon_test\n"
	if err := writeFile(confPath, conf); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(confPath)
	if err != nil {
		t.Fatal(err)
	}
	a := &agent{
		cfg:    cfg,
		client: transport.NewClient(cfg.ServerURL, cfg.Pins(), cfg.BearerToken),
		store:  state.Open(dir),
		fw:     stubFW{inv: &firewall.Inventory{Platform: "test", Backend: "stub", RuleCount: 3}},
	}
	a.authMode.Store("local")
	a.lastHeartbeatE.Store("")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	t.Cleanup(cancel)
	a.client.BindContext(ctx)
	return a
}

// The boundary the whole CLI design rests on: tags, policies and the firewall
// view are refused on the user endpoint no matter what the request says.
func TestAdminCommandsAreRefusedOnTheUserEndpoint(t *testing.T) {
	a := testAgent(t)
	for cmd := range adminCommands {
		if _, err := a.handleIPC(context.Background(), ipc.User, &ipc.Request{Cmd: cmd, Args: map[string]string{"admin": "true"}}); err == nil {
			t.Errorf("%q was answered on the user endpoint", cmd)
		}
	}
	if _, err := a.handleIPC(context.Background(), ipc.Admin, &ipc.Request{Cmd: cmdFirewall}); err != nil {
		t.Errorf("firewall on the admin endpoint: %v", err)
	}
}

func TestEveryAdminCommandIsOneTheHandlerKnows(t *testing.T) {
	a := testAgent(t)
	for cmd := range adminCommands {
		_, err := a.handleIPC(context.Background(), ipc.Admin, &ipc.Request{Cmd: cmd})
		if err != nil && strings.Contains(err.Error(), "unknown command") {
			t.Errorf("adminCommands lists %q but the handler does not implement it", cmd)
		}
	}
}

// status is readable by any local user, so it must not leak how the host is
// segmented — counts only, never tag or policy names.
func TestStatusCarriesNoTagOrPolicyNames(t *testing.T) {
	a := testAgent(t)
	_ = a.store.Replace(&transport.StateResponse{
		Revision:  "r1",
		BoundUser: "alice",
		Tags:      []transport.StateTag{{Name: "pci-cardholder-zone", Reasons: []string{"Directory group PCI Admins"}}},
		Policies:  []transport.StatePolicy{{Name: "pci-to-vault", Action: "allow"}},
	}, time.Now())

	out, err := a.handleIPC(context.Background(), ipc.User, &ipc.Request{Cmd: cmdStatus})
	if err != nil {
		t.Fatal(err)
	}
	buf, _ := json.Marshal(out)
	for _, secret := range []string{"pci-cardholder-zone", "PCI Admins", "pci-to-vault", "charon_test"} {
		if strings.Contains(string(buf), secret) {
			t.Errorf("status leaked %q: %s", secret, buf)
		}
	}
	var st statusReply
	_ = json.Unmarshal(buf, &st)
	if st.TagCount != 1 || st.PolicyCount != 1 || st.BoundUser != "alice" || st.EndpointID != "ep-1" {
		t.Fatalf("status = %+v", st)
	}
}

// With the server unreachable, `tags` answers from the cache and says so.
func TestTagsFallBackToTheCacheWhenOffline(t *testing.T) {
	a := testAgent(t)
	_ = a.store.Replace(&transport.StateResponse{
		Revision: "r1",
		Tags:     []transport.StateTag{{Name: "web", Reasons: []string{"Posture compliant"}}},
	}, time.Now())

	out, err := a.handleIPC(context.Background(), ipc.Admin, &ipc.Request{Cmd: cmdTags})
	if err != nil {
		t.Fatal(err)
	}
	reply := out.(*stateReply)
	if !reply.Stale || len(reply.Tags) != 1 || reply.Tags[0].Name != "web" {
		t.Fatalf("reply = %+v", reply)
	}
}

func TestUnknownCommandIsRefused(t *testing.T) {
	a := testAgent(t)
	if _, err := a.handleIPC(context.Background(), ipc.Admin, &ipc.Request{Cmd: "run-script"}); err == nil {
		t.Fatal("an unknown command was accepted")
	}
}

// A person at a prompt sees the server's message, never transport noise or
// the URL of the server.
func TestUserFacingErrors(t *testing.T) {
	if got := userFacing(&transport.StatusError{Status: 401, Message: "Invalid credentials"}).Error(); got != "Invalid credentials" {
		t.Errorf("got %q", got)
	}
	a := testAgent(t)
	_, err := a.handleIPC(context.Background(), ipc.User, &ipc.Request{Cmd: cmdLogout})
	if err == nil || strings.Contains(err.Error(), "127.0.0.1") {
		t.Errorf("got %v", err)
	}
}

func TestPrintFirewallRendersBothPlatformsShapes(t *testing.T) {
	on := true
	var buf bytes.Buffer
	printFirewall(&buf, &firewall.Inventory{
		Backend: "nftables", Frontend: "firewalld", Enabled: &on, RuleCount: 12, OwnedRuleCount: 2,
		Tables: []firewall.Table{
			{Family: "inet", Name: "firewalld", Chains: []firewall.Chain{{Name: "filter_INPUT", Hook: "input", Policy: "accept", Rules: 10}}},
			{Family: "inet", Name: "charon", Owned: true, Chains: []firewall.Chain{{Name: "input", Hook: "input", Policy: "accept", Rules: 2}}},
		},
		Raw: "table inet firewalld {\n}\n",
	}, false, false)
	out := buf.String()
	for _, want := range []string{"managed by firewalld", "Filtering inbound traffic: on", "12 total, 2 owned by Charon", "inet charon", "Add -raw"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in:\n%s", want, out)
		}
	}
	if strings.Contains(out, "table inet firewalld {") {
		t.Error("raw ruleset printed without -raw")
	}

	buf.Reset()
	printFirewall(&buf, &firewall.Inventory{
		Backend: "windows-firewall", RuleCount: 2,
		Profiles: []firewall.Profile{{Name: "domain", Enabled: true, Active: true, DefaultInbound: "block", DefaultOutbound: "allow"}},
		Rules: []firewall.Rule{
			{Name: "Remote Desktop", Direction: "in", Action: "allow", Enabled: true, Protocol: "tcp", LocalPorts: "3389"},
			{Name: "Old rule", Direction: "in", Action: "allow", Enabled: false},
		},
	}, false, false)
	out = buf.String()
	if !strings.Contains(out, "Filtering inbound traffic: unknown") || !strings.Contains(out, "Remote Desktop") {
		t.Errorf("windows shape:\n%s", out)
	}
	if strings.Contains(out, "Old rule") || !strings.Contains(out, "1 disabled rule(s) hidden") {
		t.Errorf("disabled rule handling:\n%s", out)
	}
}

func TestRunCLIRejectsAnUnknownCommand(t *testing.T) {
	if code := runCLI("frobnicate", nil); code != 2 {
		t.Fatalf("exit code = %d, want 2", code)
	}
}
