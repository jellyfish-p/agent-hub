package main

import (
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
		kind := "computer"
		if name == "web" {
			kind = "remote"
		}
		devices[name] = device{Kind: kind, Digest: fmt.Sprintf("%x", sha256.Sum256([]byte("secret-"+name)))}
	}
	return devices
}

func testServer(t *testing.T) string {
	t.Helper()
	lib, err := openLibrary(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(newHub(testDevices(), lib))
	t.Cleanup(func() { srv.Close(); lib.root.Close() })
	return "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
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

func login(t *testing.T, url string, who hello, expected websocket.StatusCode) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, url, nil)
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
	url := testServer(t)
	c, resp, err := websocket.Dial(t.Context(), url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"https://other.example"}}})
	if err == nil || resp == nil || resp.StatusCode != 403 {
		if c != nil {
			c.CloseNow()
		}
		t.Fatalf("wrong Origin not refused, got %v, %v", resp, err)
	}
	login(t, url, hello{protocolVersion, "web", "incorrect", false}, 4003)
	login(t, url, hello{protocolVersion, "web", "secret-web", true}, 4009)
	login(t, url, hello{protocolVersion, "mac-a", "secret-mac-a", true}, 0)
	login(t, url, hello{protocolVersion, "mac-a", "secret-mac-a", true}, 4009)
	// A device may host jobs and simultaneously open a separate MCP controller.
	control := login(t, url, hello{protocolVersion, "mac-a", "secret-mac-a", false}, 0)
	send(t, control, message{Op: "devices", ID: strings.Repeat("a", 32)})
	list := recv(t, control)["data"].([]any)
	if len(list) != 2 || list[0].(map[string]any)["online"] != true || list[1].(map[string]any)["online"] != false {
		t.Fatalf("unexpected device status: %v", list)
	}
}

func TestForwardAndDisconnect(t *testing.T) {
	url := testServer(t)
	src := login(t, url, hello{protocolVersion, "web", "secret-web", false}, 0)
	dst := login(t, url, hello{protocolVersion, "mac-a", "secret-mac-a", true}, 0)
	other := login(t, url, hello{protocolVersion, "mac-b", "secret-mac-b", true}, 0)
	first := strings.Repeat("a", 32)
	second := strings.Repeat("b", 32)
	for _, id := range []string{first, second} {
		send(t, src, message{Op: "peer", ID: id, To: "mac-a", Data: "opaque"})
		if call := recv(t, dst); call["op"] != "call" || call["sender"] != "web" || call["data"] != "opaque" || call["id"] != id {
			t.Fatal(call)
		}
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
	login(t, url, hello{protocolVersion, "mac-a", "secret-mac-a", true}, 0)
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
	for _, path := range []string{"/web", "/assets/", "/placeholder", "/../go.mod", "/%2e%2e/go.mod", "/vault/server.secret.json"} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest(http.MethodGet, path, nil))
		if r.Code != http.StatusNotFound {
			t.Fatalf("unexpected public path %s: %d", path, r.Code)
		}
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
	url := testServer(t)
	web := login(t, url, hello{protocolVersion, "web", "secret-web", false}, 0)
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
	url := testServer(t)
	for _, version := range []string{"", "unknown"} {
		cfg := profile{Version: version, URL: "wss://relay.example/ws", Devices: testDevices()}
		if _, err := cfg.validate(); err == nil {
			t.Errorf("accepted server profile with version %q", version)
		}
		login(t, url, hello{version, "web", "secret-web", false}, 4003)
		login(t, url, hello{version, "mac-a", "secret-mac-a", true}, 4003)
	}
	login(t, url, hello{"a2", "mac-a", "secret-mac-a", true}, 0)
}
