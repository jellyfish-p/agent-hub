package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func testDevices() map[string]device {
	devices := make(map[string]device)
	for _, name := range []string{"mac-a", "mac-b", "web"} {
		kind, box := "computer", ""
		if name == "web" {
			kind, box = "remote", strings.Repeat("A", 48)
		}
		devices[name] = device{Kind: kind, Box: box, Digest: fmt.Sprintf("%x", sha256.Sum256([]byte("secret-"+name)))}
	}
	return devices
}

func testServer(t *testing.T) *httptest.Server {
	t.Helper()
	return browserRelay(t, t.TempDir(), testDevices())
}

func send(t *testing.T, c *websocket.Conn, obj any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, c, obj); err != nil {
		t.Fatal(err)
	}
}

func recv(t *testing.T, c *websocket.Conn) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var msg map[string]any
	if err := wsjson.Read(ctx, c, &msg); err != nil {
		t.Fatal(err)
	}
	return msg
}

func login(t *testing.T, srv *httptest.Server, who hello, expected websocket.StatusCode) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if who.Name == "web" && expected == 0 {
		cookie, binding := issueBrowserSession(t, srv, nil, false)
		return browserSocket(t, srv, cookie, binding)
	}
	c, _, err := websocket.Dial(ctx, srv.URL+"/ws", &websocket.DialOptions{HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	send(t, c, who)
	if expected != 0 {
		_, _, err := c.Read(ctx)
		if websocket.CloseStatus(err) != expected {
			t.Fatalf("expected close %d, got %v", expected, err)
		}
	} else if m := recv(t, c); m["ready"] != who.Name {
		t.Fatalf("bad handshake %v", m)
	}
	return c
}

func TestPairing(t *testing.T) {
	srv := testServer(t)
	c, resp, err := websocket.Dial(t.Context(), srv.URL+"/ws", &websocket.DialOptions{HTTPClient: srv.Client(), HTTPHeader: http.Header{"Origin": {"https://other.example"}}})
	if err == nil || resp == nil || resp.StatusCode != 403 {
		if c != nil {
			c.CloseNow()
		}
		t.Fatalf("wrong Origin not refused, got %v, %v", resp, err)
	}
	login(t, srv, hello{Version: protocolVersion, Name: "web", Password: "incorrect", Serve: false}, 4003)
	login(t, srv, hello{Version: protocolVersion, Name: "web", Password: "secret-web", Serve: true}, 4003)
	login(t, srv, hello{Version: protocolVersion, Name: "mac-a", Password: "secret-mac-a", Serve: true}, 0)
	login(t, srv, hello{Version: protocolVersion, Name: "mac-a", Password: "secret-mac-a", Serve: true}, 4009)
	// A device may host jobs and simultaneously open a separate MCP controller.
	control := login(t, srv, hello{Version: protocolVersion, Name: "mac-a", Password: "secret-mac-a", Serve: false}, 0)
	send(t, control, message{Op: "devices", ID: strings.Repeat("a", 32)})
	list := recv(t, control)["data"].([]any)
	if len(list) != 2 || list[0].(map[string]any)["online"] != true || list[1].(map[string]any)["online"] != false {
		t.Fatalf("unexpected device status: %v", list)
	}
}

func TestForwardAndDisconnect(t *testing.T) {
	srv := testServer(t)
	src := login(t, srv, hello{Version: protocolVersion, Name: "web", Password: "secret-web", Serve: false}, 0)
	dst := login(t, srv, hello{Version: protocolVersion, Name: "mac-a", Password: "secret-mac-a", Serve: true}, 0)
	other := login(t, srv, hello{Version: protocolVersion, Name: "mac-b", Password: "secret-mac-b", Serve: true}, 0)
	first := strings.Repeat("a", 32)
	second := strings.Repeat("b", 32)
	for _, id := range []string{first, second} {
		send(t, src, message{Op: "peer", ID: id, To: "mac-a", Data: "opaque"})
		if call := recv(t, dst); call["op"] != "call" || call["web"] != true || call["sender"] != "web" || call["data"] != "opaque" || call["id"] != id {
			t.Fatal(call)
		}
	}
	id := strings.Repeat("d", 32)
	send(t, other, map[string]any{"op": "peer", "id": id, "to": "mac-a", "web": true, "data": "opaque"})
	if call := recv(t, dst); call["web"] != false || call["sender"] != "mac-b" {
		t.Fatal(call)
	}
	// A different socket cannot answer a request or steal its ID.
	send(t, other, message{Op: "reply", ID: first, Data: "wrong"})
	send(t, other, message{Op: "peer", ID: first, To: "mac-a", Data: "collision"})
	if resp := recv(t, other); resp["error"] != "Busy" {
		t.Fatal(resp)
	}
	send(t, dst, message{Op: "reply", ID: second, Data: "from mac-a"})
	if resp := recv(t, src); resp["id"] != second || resp["data"] != "from mac-a" {
		t.Fatal(resp)
	}
	dst.CloseNow()
	if resp := recv(t, src); resp["id"] != first || resp["error"] != disconnected {
		t.Fatal(resp)
	}
	send(t, src, message{Op: "peer", ID: first, To: "mac-a", Data: "offline"})
	if resp := recv(t, src); resp["error"] != "Device offline" {
		t.Fatal(resp)
	}
	login(t, srv, hello{Version: protocolVersion, Name: "mac-a", Password: "secret-mac-a", Serve: true}, 0)
}

func TestProfile(t *testing.T) {
	for url, port := range map[string]int{
		"wss://relay.example/ws": 8765, "wss://relay.example:443/ws": 8765, "ws://localhost:9999/ws": 9999,
		"ws://relay.example/ws": 0, "ws://127.0.0.1/wrong": 0, "wss://user@relay.example/ws": 0,
	} {
		cfg := profile{Version: protocolVersion, URL: url, Devices: testDevices()}
		n, err := cfg.validate()
		if n != port || (port == 0) != (err != nil) {
			t.Errorf("validate(%s) = %d, %v", url, n, err)
		}
	}
}

func TestStaticPaths(t *testing.T) {
	h := newHub(testDevices(), nil)
	for _, path := range []string{
		"/web", "/assets/", "/placeholder", "/../go.mod", "/%2e%2e/go.mod", "/vault/server.secret.json",
		"/assets/missing.js", "/api/unknown", "/devices", "/devices/", "/devices//files",
		"/devices/INVALID", "/devices/mac-a//", "/devices/mac-a%2ffiles", "/devices/mac-a/missing.js",
		"/devices/mac-a/tasks", "/devices/mac-a/tasks/bad", "/devices/mac-a/files/child",
		"/devices/mac-a/terminal/" + strings.Repeat("A", 32),
		"/devices/mac-a/terminal/" + strings.Repeat("a", 32) + "/extra",
	} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest(http.MethodGet, path, nil))
		if r.Code != http.StatusNotFound {
			t.Fatalf("unexpected public path %s: %d", path, r.Code)
		}
	}
}

func TestWorkspaceLinks(t *testing.T) {
	h := newHub(testDevices(), nil)
	index, err := clientFiles.ReadFile("web/index.html")
	if err != nil {
		t.Skip("run pnpm build:server to include the Vite assets")
	}
	const id = "0123456789abcdef0123456789abcdef"
	for _, path := range []string{
		"/devices/mac-a", "/devices/mac-b/files", "/devices/mac-a/tasks/" + id,
		"/devices/mac-b/terminal", "/devices/mac-b/terminal/" + id,
	} {
		for _, suffix := range []string{"", "/?from=bookmark"} {
			for _, method := range []string{http.MethodGet, http.MethodHead} {
				r := httptest.NewRecorder()
				h.ServeHTTP(r, httptest.NewRequest(method, path+suffix, nil))
				if r.Code != http.StatusOK || !strings.HasPrefix(r.Header().Get("Content-Type"), "text/html") ||
					r.Header().Get("Cache-Control") != "no-store" || r.Header().Get("Content-Security-Policy") == "" ||
					r.Header().Get("X-Content-Type-Options") != "nosniff" {
					t.Fatalf("%s %s: response %d, %v", method, path+suffix, r.Code, r.Header())
				}
				if method == http.MethodGet && !bytes.Equal(r.Body.Bytes(), index) || method == http.MethodHead && r.Body.Len() != 0 {
					t.Fatalf("%s %s: unexpected body", method, path+suffix)
				}
			}
		}
	}
	r := httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest(http.MethodPost, "/devices/mac-a/terminal", nil))
	if r.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST to Web route returned %d", r.Code)
	}
}

func TestEmbeddedWeb(t *testing.T) {
	entries, err := clientFiles.ReadDir("web")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) == 1 && entries[0].Name() == "placeholder" {
		t.Skip("run pnpm build:server to include the Vite assets")
	}
	assets, err := clientFiles.ReadDir("web/assets")
	if err != nil || len(assets) == 0 {
		t.Fatalf("expected bundled JS and styles, got %v: %v", assets, err)
	}
	paths := []string{"/", "/index.html", "/icon.svg"}
	for _, file := range assets {
		if !file.IsDir() {
			paths = append(paths, "/assets/"+file.Name())
		}
	}
	h := newHub(testDevices(), nil)
	for _, path := range paths {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest(http.MethodGet, path, nil))
		if r.Code != http.StatusOK || r.Body.Len() == 0 || r.Header().Get("Content-Security-Policy") == "" || r.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%s: response %d, %v", path, r.Code, r.Header())
		}
	}
}

func TestLibraryOverSocket(t *testing.T) {
	srv := testServer(t)
	web := login(t, srv, hello{Version: protocolVersion, Name: "web", Password: "secret-web", Serve: false}, 0)
	fileID := strings.Repeat("c", 32)
	clientID := strings.Repeat("d", 32)
	zero := 0
	for _, op := range []string{"begin", "put", "finish", "get", "delete"} {
		send(t, web, message{Op: "library." + op, ID: clientID, Args: libraryArgs{ID: fileID, Count: 1, Index: &zero, Data: "opaque"}})
		m := recv(t, web)
		if m["id"] != clientID || m["error"] != nil {
			t.Fatalf("%s: %v", op, m)
		}
		if op == "get" && m["data"].(map[string]any)["data"] != "opaque" {
			t.Fatalf("storage changed payload: %v", m)
		}
	}
}

func TestVersionRequired(t *testing.T) {
	srv := testServer(t)
	for _, version := range []string{"", "unknown"} {
		cfg := profile{Version: version, URL: "wss://relay.example/ws", Devices: testDevices()}
		if _, err := cfg.validate(); err == nil {
			t.Errorf("accepted server profile with version %q", version)
		}
		login(t, srv, hello{Version: version, Name: "web", Password: "secret-web", Serve: false}, 4003)
		login(t, srv, hello{Version: version, Name: "mac-a", Password: "secret-mac-a", Serve: true}, 4003)
	}
	login(t, srv, hello{Version: "a2", Name: "mac-a", Password: "secret-mac-a", Serve: true}, 0)
}
