package transport

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/charon/agent/internal/pinned"
)

// pinnedServer starts a TLS test server and returns a client pinned to its
// leaf certificate, the way agent.conf pins the real server (CQ-G009: the
// transport had no tests at all).
func pinnedServer(t *testing.T, h http.HandlerFunc) (*httptest.Server, *Client) {
	t.Helper()
	srv := httptest.NewTLSServer(h)
	t.Cleanup(srv.Close)
	sum := sha256.Sum256(srv.Certificate().Raw)
	c := NewClient(srv.URL+"/", []string{pinned.Prefix + hex.EncodeToString(sum[:])}, "tok-1")
	c.AgentVersion = "9.9.9"
	return srv, c
}

func TestHeartbeatSendsBearerAndVersion(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/agents/heartbeat" || r.Method != "POST" {
			t.Errorf("got %s %s", r.Method, r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer tok-1" {
			t.Errorf("Authorization = %q", got)
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["agentVersion"] != "9.9.9" {
			t.Errorf("agentVersion = %v", body["agentVersion"])
		}
		// osUsers is always an array — "nobody signed in" is [] and never
		// null, so the server can tell it from a field an old agent omits.
		if users, ok := body["osUsers"].([]any); !ok || len(users) != 1 {
			t.Errorf("osUsers = %v", body["osUsers"])
		}
		_, _ = w.Write([]byte(`{"ok":true,"stateRevision":"r1"}`))
	})
	resp, err := c.Heartbeat(&HeartbeatBody{Hostname: "h1", OSUsers: []OSUser{{Name: "alice", Domain: "CORP"}}})
	if err != nil {
		t.Fatal(err)
	}
	if !resp.OK || resp.StateRevision != "r1" {
		t.Fatalf("got %+v", resp)
	}
}

func TestHeartbeatSendsEmptyOSUsersAsArray(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, r *http.Request) {
		buf, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(buf), `"osUsers":[]`) {
			t.Errorf("body = %s", buf)
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	if _, err := c.Heartbeat(nil); err != nil {
		t.Fatal(err)
	}
}

func TestBaseURLTrailingSlashTrimmed(t *testing.T) {
	srv, c := pinnedServer(t, func(http.ResponseWriter, *http.Request) {})
	if c.BaseURL() != srv.URL {
		t.Fatalf("BaseURL = %q, want %q", c.BaseURL(), srv.URL)
	}
}

func TestBearerMethodsRefuseWithoutToken(t *testing.T) {
	var hits atomic.Int32
	_, c := pinnedServer(t, func(http.ResponseWriter, *http.Request) { hits.Add(1) })
	c.SetBearer("")
	if _, err := c.Heartbeat(nil); err == nil {
		t.Error("Heartbeat must refuse without a bearer")
	}
	if _, err := c.PushPosture(&Posture{}); err == nil {
		t.Error("PushPosture must refuse without a bearer")
	}
	if _, err := c.FetchConfig(); err == nil {
		t.Error("FetchConfig must refuse without a bearer")
	}
	if _, err := c.FetchState(""); err == nil {
		t.Error("FetchState must refuse without a bearer")
	}
	if _, err := c.Login(&LoginRequest{Username: "u", Password: "p"}); err == nil {
		t.Error("Login must refuse without a bearer")
	}
	if err := c.Logout(); err == nil {
		t.Error("Logout must refuse without a bearer")
	}
	if hits.Load() != 0 {
		t.Fatalf("%d requests reached the server without a bearer", hits.Load())
	}
}

func TestEnrollSendsCodeAndNoBearer(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "" {
			t.Errorf("enroll sent Authorization %q", got)
		}
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["code"] != "one-shot" || body["observedFingerprint"] != "abc" || body["agentVersion"] != "9.9.9" {
			t.Errorf("body = %v", body)
		}
		if body["osPlatform"] == "" || body["arch"] == "" {
			t.Errorf("platform not filled in: %v", body)
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"endpointId":"e1","bearerToken":"long","serverCertPins":["aa","bb"]}`))
	})
	c.SetBearer("")
	resp, err := c.Enroll(&EnrollRequest{Code: "one-shot", ObservedFingerprint: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if resp.BearerToken != "long" || resp.EndpointID != "e1" || len(resp.ServerCertPins) != 2 {
		t.Fatalf("got %+v", resp)
	}
}

func TestFetchStateNotModified(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") != `"r1"` {
			t.Errorf("If-None-Match = %q", r.Header.Get("If-None-Match"))
		}
		w.WriteHeader(http.StatusNotModified)
	})
	st, err := c.FetchState("r1")
	if err != nil || st != nil {
		t.Fatalf("got %v %v, want nil nil on 304", st, err)
	}
}

func TestFetchStateDecodesTagsAndPolicies(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") != "" {
			t.Errorf("If-None-Match sent with no cached revision: %q", r.Header.Get("If-None-Match"))
		}
		_, _ = w.Write([]byte(`{"revision":"r2","hostEnforcementMode":"monitor","boundUser":"alice",
			"tags":[{"name":"web","reasons":["Directory group Web Servers"]}],
			"policies":[{"name":"web-to-db","action":"allow","srcTag":"web","dstTag":"db","role":"source",
			  "targets":"host","priority":100,"services":[{"name":"postgres","protocol":"tcp","ports":"5432"}]}]}`))
	})
	st, err := c.FetchState("")
	if err != nil {
		t.Fatal(err)
	}
	if st.Revision != "r2" || st.BoundUser != "alice" || len(st.Tags) != 1 || st.Tags[0].Reasons[0] == "" {
		t.Fatalf("got %+v", st)
	}
	p := st.Policies[0]
	if p.Role != "source" || p.Services[0].Ports != "5432" || p.Priority != 100 {
		t.Fatalf("policy = %+v", p)
	}
}

func TestLoginRelaysMFARequired(t *testing.T) {
	calls := 0
	_, c := pinnedServer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if calls == 1 {
			if _, sent := body["totp"]; sent {
				t.Errorf("first call sent a totp: %v", body)
			}
			_, _ = w.Write([]byte(`{"mfaRequired":true}`))
			return
		}
		if body["totp"] != "123456" {
			t.Errorf("second call totp = %q", body["totp"])
		}
		_, _ = w.Write([]byte(`{"ok":true,"user":"alice"}`))
	})
	first, err := c.Login(&LoginRequest{Username: "alice", Password: "pw"})
	if err != nil || !first.MFARequired || first.OK {
		t.Fatalf("first = %+v %v", first, err)
	}
	second, err := c.Login(&LoginRequest{Username: "alice", Password: "pw", TOTP: "123456"})
	if err != nil || !second.OK || second.User != "alice" {
		t.Fatalf("second = %+v %v", second, err)
	}
}

// The server's {"error": "..."} envelope is unwrapped so the CLI can show a
// person the message itself.
func TestStatusErrorUnwrapsTheServerMessage(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"Invalid credentials"}`))
	})
	_, err := c.Login(&LoginRequest{Username: "u", Password: "p"})
	var se *StatusError
	if !errors.As(err, &se) || se.Status != 401 || se.Message != "Invalid credentials" {
		t.Fatalf("got %v", err)
	}
}

func TestErrorStatusCarriesBody(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "token revoked", http.StatusUnauthorized)
	})
	_, err := c.Heartbeat(nil)
	if err == nil || !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "token revoked") {
		t.Fatalf("got %v, want the status and the body", err)
	}
}

func TestPinMismatchRefusesTheServer(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("a request reached a server whose cert does not match the pin")
	}))
	defer srv.Close()
	c := NewClient(srv.URL, []string{pinned.Prefix + strings.Repeat("0", 64)}, "tok-1")
	if _, err := c.Heartbeat(nil); err == nil || !strings.Contains(err.Error(), "pin mismatch") {
		t.Fatalf("got %v, want a pin mismatch", err)
	}
}

// Cancelling the bound context aborts a request in flight instead of waiting
// out the 30 s client timeout — what an agent shutdown relies on.
func TestBindContextCancelsInFlight(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{})
	_, c := pinnedServer(t, func(http.ResponseWriter, *http.Request) {
		close(entered)
		<-release
	})
	defer close(release)
	ctx, cancel := context.WithCancel(context.Background())
	c.BindContext(ctx)

	done := make(chan error, 1)
	go func() {
		_, err := c.Heartbeat(nil)
		done <- err
	}()
	<-entered
	cancel()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "context canceled") {
			t.Fatalf("got %v, want context canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the request did not stop when its context was cancelled")
	}
}

// SetBearer while requests are running: every request carries one complete
// token. Run with -race to check the lock itself.
func TestSetBearerConcurrentWithRequests(t *testing.T) {
	_, c := pinnedServer(t, func(w http.ResponseWriter, r *http.Request) {
		if a := r.Header.Get("Authorization"); a != "Bearer tok-1" && a != "Bearer tok-2" {
			t.Errorf("Authorization = %q", a)
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 5; j++ {
				if _, err := c.Heartbeat(nil); err != nil {
					t.Error(err)
				}
			}
		}()
	}
	for j := 0; j < 20; j++ {
		c.SetBearer("tok-2")
		c.SetBearer("tok-1")
	}
	wg.Wait()
}
