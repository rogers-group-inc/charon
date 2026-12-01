// Package ipc is the local channel between the `charon-agent` CLI and the
// running agent service.
//
// The service owns the bearer and the pinned connection; the CLI is a thin
// client that asks it questions. The bearer never crosses this channel.
//
// Privilege is enforced by the operating system, not by the agent: the
// service listens on TWO endpoints with different access rules.
//
//	user  endpoint — any local user may connect: status, login, logout.
//	admin endpoint — root (Unix: socket mode 0600) or SYSTEM/Administrators
//	                 (Windows: pipe ACL) only: tags, policies, firewall.
//
// A command is admitted by the endpoint it arrived on, so there is no
// credential parsing to get wrong: a caller that cannot open the admin
// endpoint cannot send an admin command. See listen_unix.go and
// listen_windows.go for the per-OS access rules.
//
// Wire: one JSON request line, one JSON response line, then close.
package ipc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"time"
)

// Level is the privilege an endpoint grants.
type Level int

const (
	// User commands are available to any local account.
	User Level = iota
	// Admin commands need root / Administrators.
	Admin
)

// Request is one CLI → service call.
type Request struct {
	Cmd  string            `json:"cmd"`
	Args map[string]string `json:"args,omitempty"`
}

// Response is the service's answer. Data is command-specific JSON.
type Response struct {
	OK    bool            `json:"ok"`
	Error string          `json:"error,omitempty"`
	Data  json.RawMessage `json:"data,omitempty"`
}

// Handler answers one request. level is the privilege of the endpoint the
// request arrived on. Return a value to marshal into Response.Data.
type Handler func(ctx context.Context, level Level, req *Request) (any, error)

const (
	// maxRequestBytes bounds one request line. Requests are tiny; anything
	// larger is a broken or hostile client.
	maxRequestBytes = 64 << 10
	// ioTimeout bounds how long a client may hold a connection without
	// completing its request, so an idle local process cannot pin a goroutine.
	ioTimeout = 15 * time.Second
	// callTimeout is the CLI side's patience. Longer than ioTimeout: a login
	// crosses the network to the server before the service can answer.
	callTimeout = 60 * time.Second
)

// ErrNotRunning means the endpoint is not there: the service is stopped.
var ErrNotRunning = errors.New("the charon-agent service is not running")

// ErrDenied means the endpoint exists but this caller may not open it — the
// operating system's answer to an unprivileged caller on the admin endpoint.
var ErrDenied = errors.New("permission denied")

// Serve accepts connections on l until ctx is done, answering each with h.
// Every request on this listener carries the given level.
func Serve(ctx context.Context, l net.Listener, level Level, h Handler) {
	go func() {
		<-ctx.Done()
		_ = l.Close()
	}()
	for {
		conn, err := l.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("ipc: accept: %v", err)
			// A listener that keeps failing must not spin a core.
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
			continue
		}
		go serveConn(ctx, conn, level, h)
	}
}

func serveConn(ctx context.Context, conn net.Conn, level Level, h Handler) {
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(ioTimeout))

	line, err := readLine(conn)
	if err != nil {
		return // client vanished or sent nothing useful — nobody to answer
	}
	var req Request
	resp := Response{}
	if err := json.Unmarshal(line, &req); err != nil || req.Cmd == "" {
		resp.Error = "malformed request"
	} else {
		data, err := h(ctx, level, &req)
		switch {
		case err != nil:
			resp.Error = err.Error()
		default:
			resp.OK = true
			if data != nil {
				buf, merr := json.Marshal(data)
				if merr != nil {
					resp.OK = false
					resp.Error = "internal: could not encode the answer"
				} else {
					resp.Data = buf
				}
			}
		}
	}
	buf, err := json.Marshal(&resp)
	if err != nil {
		return
	}
	_ = conn.SetWriteDeadline(time.Now().Add(ioTimeout))
	_, _ = conn.Write(append(buf, '\n'))
}

// readLine reads up to the first newline, refusing an oversized request.
func readLine(conn net.Conn) ([]byte, error) {
	r := bufio.NewReaderSize(conn, 4096)
	var out []byte
	for {
		chunk, err := r.ReadSlice('\n')
		out = append(out, chunk...)
		if len(out) > maxRequestBytes {
			return nil, errors.New("request too large")
		}
		if err == nil {
			return out, nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, err
		}
	}
}

// Call sends one request to the service's endpoint for level and returns the
// decoded response. A response with OK=false is returned as an error.
func Call(level Level, req *Request) (*Response, error) {
	conn, err := dial(level)
	if err != nil {
		if errors.Is(err, fs.ErrPermission) {
			return nil, ErrDenied
		}
		return nil, ErrNotRunning
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(callTimeout))

	buf, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	if _, err := conn.Write(append(buf, '\n')); err != nil {
		return nil, fmt.Errorf("send request: %w", err)
	}
	var resp Response
	if err := json.NewDecoder(bufio.NewReader(conn)).Decode(&resp); err != nil {
		return nil, fmt.Errorf("read answer: %w", err)
	}
	if !resp.OK {
		if resp.Error == "" {
			resp.Error = "the service refused the request"
		}
		return nil, errors.New(resp.Error)
	}
	return &resp, nil
}
