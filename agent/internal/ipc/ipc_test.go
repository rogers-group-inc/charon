package ipc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
)

// isolate points both endpoints at a location only this test uses.
func isolate(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Setenv("CHARON_AGENT_PIPE", fmt.Sprintf(`\\.\pipe\charon-agent-test-%d-%d`, os.Getpid(), time.Now().UnixNano()))
		return
	}
	// A short path: Unix socket paths are limited to ~104 bytes and
	// t.TempDir() can exceed that on macOS.
	dir, err := os.MkdirTemp("", "ca")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	t.Setenv("CHARON_AGENT_RUNDIR", dir)
}

func serve(t *testing.T, level Level, h Handler) {
	t.Helper()
	l, err := Listen(level)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go Serve(ctx, l, level, h)
}

func TestCallRoundTripCarriesArgsAndLevel(t *testing.T) {
	isolate(t)
	h := func(_ context.Context, level Level, req *Request) (any, error) {
		return map[string]any{"cmd": req.Cmd, "who": req.Args["who"], "admin": level == Admin}, nil
	}
	levels := []Level{User}
	if canUseAdminEndpoint() {
		levels = append(levels, Admin)
	}
	for _, level := range levels {
		serve(t, level, h)
	}

	for _, level := range levels {
		resp, err := Call(level, &Request{Cmd: "ping", Args: map[string]string{"who": "me"}})
		if err != nil {
			t.Fatalf("level %d: %v", level, err)
		}
		var got struct {
			Cmd   string `json:"cmd"`
			Who   string `json:"who"`
			Admin bool   `json:"admin"`
		}
		if err := json.Unmarshal(resp.Data, &got); err != nil {
			t.Fatal(err)
		}
		if got.Cmd != "ping" || got.Who != "me" || got.Admin != (level == Admin) {
			t.Fatalf("level %d: got %+v", level, got)
		}
	}
}

// The level a handler sees comes from the endpoint, never from the request:
// a client cannot claim admin by saying so.
func TestLevelCannotBeClaimedByTheClient(t *testing.T) {
	isolate(t)
	serve(t, User, func(_ context.Context, level Level, _ *Request) (any, error) {
		if level != User {
			t.Errorf("user endpoint delivered level %d", level)
		}
		return nil, nil
	})
	if _, err := Call(User, &Request{Cmd: "tags", Args: map[string]string{"level": "admin", "admin": "true"}}); err != nil {
		t.Fatal(err)
	}
}

func TestHandlerErrorReachesTheCaller(t *testing.T) {
	isolate(t)
	serve(t, User, func(context.Context, Level, *Request) (any, error) {
		return nil, errors.New("Invalid credentials")
	})
	_, err := Call(User, &Request{Cmd: "login"})
	if err == nil || err.Error() != "Invalid credentials" {
		t.Fatalf("got %v", err)
	}
}

func TestCallWithoutAServiceSaysSo(t *testing.T) {
	isolate(t)
	_, err := Call(Admin, &Request{Cmd: "tags"})
	if !errors.Is(err, ErrNotRunning) {
		t.Fatalf("got %v, want ErrNotRunning", err)
	}
}

func TestMalformedAndOversizedRequestsAreRefused(t *testing.T) {
	isolate(t)
	called := false
	serve(t, User, func(context.Context, Level, *Request) (any, error) {
		called = true
		return nil, nil
	})

	conn, err := dial(User)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = conn.Write([]byte("this is not json\n"))
	var resp Response
	if err := json.NewDecoder(conn).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	conn.Close()
	if resp.OK || resp.Error == "" {
		t.Fatalf("malformed request answered %+v", resp)
	}

	conn, err = dial(User)
	if err != nil {
		t.Fatal(err)
	}
	// No newline, past the cap: the server must hang up rather than buffer.
	_, _ = conn.Write([]byte(strings.Repeat("x", maxRequestBytes+4096)))
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 16)
	if n, _ := conn.Read(buf); n != 0 {
		t.Fatalf("oversized request got an answer: %q", buf[:n])
	}
	conn.Close()

	if called {
		t.Fatal("the handler ran for a request that should have been refused")
	}
}
