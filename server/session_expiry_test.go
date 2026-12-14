package main

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Advance only the relay clock. Real browser cookies are covered by the HTTP tests.
func clockForTest(t *testing.T, srv *httptest.Server) (*hub, func(time.Duration)) {
	t.Helper()
	h := srv.Config.Handler.(*hub)
	start := time.Now().UTC().Truncate(time.Second)
	var offset atomic.Int64
	h.library.logins.now = func() time.Time { return start.Add(time.Duration(offset.Load())) }
	return h, func(elapsed time.Duration) { offset.Store(int64(elapsed)) }
}

func TestRollingLoginDeadline(t *testing.T) {
	for _, remember := range []bool{true, false} {
		srv := browserRelay(t, t.TempDir(), testDevices())
		h, advance := clockForTest(t, srv)
		cookie, binding := issueBrowserSession(t, srv, nil, remember)
		other, _ := issueBrowserSession(t, srv, nil, remember)
		path := sessionDir + hashString(cookie.Value)
		contents, err := h.library.root.ReadFile(path)
		if err != nil || bytes.Contains(contents, []byte(cookie.Value)) || bytes.Contains(contents, []byte("secret-web")) {
			t.Fatal("missing or unsafe session record")
		}
		c := browserSocket(t, srv, cookie, binding)
		advance(idleLimit - time.Second)
		send(t, c, message{Op: "devices", ID: strings.Repeat("1", 32)})
		if recv(t, c)["data"] == nil {
			t.Fatal("last-minute WebSocket request was rejected")
		}
		// Another session's activity and a mismatched tab must never renew this one.
		browserRequest(t, srv, "GET", "", other, map[string]string{"X-Session-Binding": binding}, 200)
		advance(idleLimit)
		denied, _ := browserRequest(t, srv, "GET", "", other, nil, 200)
		expectAnonymous(t, denied)
		advance(2*idleLimit - 2*time.Second)
		h.pruneLogins()
		reply, _ := browserRequest(t, srv, "GET", "", cookie, nil, 200)
		if reply["binding"] != binding {
			t.Fatal("WebSocket activity did not extend login")
		}
		advance(3*idleLimit - 3*time.Second)
		h.pruneLogins()
		if _, err := h.library.root.Stat(path); err != nil {
			t.Fatal("HTTP restore did not extend login")
		}
		advance(3*idleLimit - 2*time.Second)
		h.pruneLogins()
		if _, err := h.library.root.Stat(path); !errors.Is(err, fs.ErrNotExist) {
			t.Fatal("idle login remains on disk")
		}
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		_, _, err = c.Read(ctx)
		cancel()
		if websocket.CloseStatus(err) != 4003 {
			t.Fatalf("idle WebSocket was not revoked: %v", err)
		}
		reply, _ = browserRequest(t, srv, "GET", "", cookie, nil, 200)
		expectAnonymous(t, reply)
	}
}

func TestLoginActivitySurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	var cookie *http.Cookie
	t.Run("last request", func(t *testing.T) {
		srv := browserRelay(t, dir, testDevices())
		_, advance := clockForTest(t, srv)
		advance(-2 * idleLimit)
		var binding string
		cookie, binding = issueBrowserSession(t, srv, nil, true)
		c := browserSocket(t, srv, cookie, binding)
		advance(-idleLimit - time.Hour)
		send(t, c, message{Op: "devices", ID: strings.Repeat("2", 32)})
		recv(t, c)
		advance(-2 * time.Hour)
		send(t, c, message{Op: "devices", ID: strings.Repeat("3", 32)})
		recv(t, c)
	})
	srv := browserRelay(t, dir, testDevices())
	h, advance := clockForTest(t, srv)
	advance(idleLimit - 3*time.Hour)
	h.pruneLogins()
	if _, err := h.library.root.Stat(sessionDir + hashString(cookie.Value)); err != nil {
		t.Fatal("last WebSocket request not retained after restart")
	}
	advance(idleLimit - time.Hour)
	denied, _ := browserRequest(t, srv, "GET", "", cookie, nil, 200)
	expectAnonymous(t, denied)
}

func TestPublicOrigin(t *testing.T) {
	for endpoint, want := range map[string]string{
		"wss://RELAY.example:443/ws":  "https://relay.example",
		"wss://relay.example:8443/ws": "https://relay.example:8443",
		"ws://[::1]:80/ws":            "http://[::1]",
		"ws://localhost:8765/ws":      "http://localhost:8765",
	} {
		if got := publicOrigin(endpoint); got != want {
			t.Fatalf("origin %s, want %s", got, want)
		}
	}
}
