package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func browserRelay(t *testing.T, dir string, devices map[string]device) *httptest.Server {
	t.Helper()
	lib, err := openLibrary(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewTLSServer(newHub(devices, lib))
	t.Cleanup(func() { srv.Close(); lib.root.Close() })
	return srv
}

// Keep the cookie explicit so tests can replay an old cookie after logout.
func browserRequest(t *testing.T, srv *httptest.Server, method, body string, cookie *http.Cookie, headers map[string]string, want int) (map[string]any, *http.Cookie) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, srv.URL+"/api/session", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", srv.URL)
	req.Header.Set("X-Agent-Hub", "1")
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for name, value := range headers {
		if value == "" {
			req.Header.Del(name)
		} else {
			req.Header.Set(name, value)
		}
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != want {
		t.Fatalf("%s /api/session returned %d, want %d", method, res.StatusCode, want)
	}
	var reply map[string]any
	if res.StatusCode == http.StatusOK {
		if !strings.Contains(res.Header.Get("Cache-Control"), "no-store") {
			t.Fatal("session response permits caching")
		}
		if err := json.NewDecoder(res.Body).Decode(&reply); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range res.Cookies() {
		if c.Name == "__Host-agent-hub" {
			return reply, c
		}
	}
	return reply, nil
}

func issueBrowserSession(t *testing.T, srv *httptest.Server, previous *http.Cookie, remember bool) (*http.Cookie, string) {
	t.Helper()
	body := fmt.Sprintf(`{"name":"web","password":"secret-web","remember":%t}`, remember)
	reply, cookie := browserRequest(t, srv, "POST", body, previous, nil, 200)
	if cookie == nil || cookie.Value == "" || !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.Path != "/" || cookie.Domain != "" {
		t.Fatal("expected a host-only Secure HttpOnly SameSite=Strict session cookie")
	}
	if remember && cookie.MaxAge != 30*24*60*60 || !remember && (cookie.MaxAge != 0 || !cookie.Expires.IsZero()) {
		t.Fatalf("unexpected cookie lifetime for remember=%t", remember)
	}
	binding, _ := reply["binding"].(string)
	if reply["authenticated"] != true || reply["name"] != "web" || reply["box"] != testDevices()["web"].Box || reply["remember"] != remember || binding == "" {
		t.Fatal("missing or incorrect Web account envelope")
	}
	data, _ := json.Marshal(reply)
	if strings.Contains(string(data), cookie.Value) || strings.Contains(string(data), "secret-web") {
		t.Fatal("session credential leaked into JSON")
	}
	return cookie, binding
}

func dialBrowser(t *testing.T, srv *httptest.Server, cookie *http.Cookie, hello any) *websocket.Conn {
	t.Helper()
	headers := http.Header{"Origin": {srv.URL}}
	if cookie != nil {
		headers.Set("Cookie", cookie.Name+"="+cookie.Value)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, srv.URL+"/ws", &websocket.DialOptions{HTTPClient: srv.Client(), HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	send(t, c, hello)
	return c
}

func browserSocket(t *testing.T, srv *httptest.Server, cookie *http.Cookie, binding string) *websocket.Conn {
	t.Helper()
	c := dialBrowser(t, srv, cookie, map[string]string{"v": protocolVersion, "session": binding})
	if recv(t, c)["ready"] != "web" {
		t.Fatal("missing Web account handshake")
	}
	return c
}

func expectAnonymous(t *testing.T, reply map[string]any) {
	t.Helper()
	if reply["authenticated"] != false || reply["binding"] != nil || reply["box"] != nil || reply["name"] != nil {
		t.Fatal("expected anonymous response with no account details")
	}
}

func TestBrowserSessionLogin(t *testing.T) {
	srv := browserRelay(t, t.TempDir(), testDevices())
	const body = `{"name":"web","password":"secret-web"}`
	for _, headers := range []map[string]string{{"Origin": "https://other.example"}, {"Origin": ""}, {"X-Agent-Hub": ""}} {
		browserRequest(t, srv, "POST", body, nil, headers, 403)
	}
	browserRequest(t, srv, "POST", body, nil, map[string]string{"Content-Type": "text/plain"}, 400)
	for _, body := range []string{
		`{"name":"web","password":"wrong"}`,
		`{"name":"mac-a","password":"secret-mac-a"}`,
	} {
		reply, cookie := browserRequest(t, srv, "POST", body, nil, nil, 200)
		expectAnonymous(t, reply)
		if cookie != nil && cookie.Value != "" {
			t.Fatal("issued cookie for invalid credentials or computer")
		}
	}
	reply, _ := browserRequest(t, srv, "GET", "", nil, nil, 200)
	expectAnonymous(t, reply)
	first, binding := issueBrowserSession(t, srv, nil, false)
	// Same-origin GET may lack an Origin header in a real browser.
	reply, _ = browserRequest(t, srv, "GET", "", first, map[string]string{"Origin": ""}, 200)
	if reply["binding"] != binding || reply["remember"] != false {
		t.Fatal("failed to restore session cookie")
	}
	next, newBinding := issueBrowserSession(t, srv, first, true)
	if first.Value == next.Value || newBinding == binding {
		t.Fatal("login reused an earlier session")
	}
	reply, _ = browserRequest(t, srv, "GET", "", first, nil, 200)
	expectAnonymous(t, reply)
	// Another tab may have logged in since this tab's last request.
	oldTab := map[string]string{"X-Session-Binding": binding}
	anonymous, renewal := browserRequest(t, srv, "GET", "", next, oldTab, 200)
	expectAnonymous(t, anonymous)
	_, deletion := browserRequest(t, srv, "DELETE", "", next, oldTab, 409)
	if renewal != nil || deletion != nil {
		t.Fatal("stale tab renewed or replaced a newer browser cookie")
	}
	reply, renewed := browserRequest(t, srv, "GET", "", next, nil, 200)
	if reply["binding"] != newBinding || reply["remember"] != true || renewed == nil || renewed.MaxAge != 30*24*60*60 {
		t.Fatal("failed to renew remembered session")
	}
}

func TestBrowserSocketLogout(t *testing.T) {
	srv := browserRelay(t, t.TempDir(), testDevices())
	cookie, binding := issueBrowserSession(t, srv, nil, true)
	other, otherBinding := issueBrowserSession(t, srv, nil, false)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for _, c := range []*websocket.Conn{
		dialBrowser(t, srv, nil, map[string]string{"v": protocolVersion, "session": binding}),
		dialBrowser(t, srv, other, map[string]string{"v": protocolVersion, "session": binding}),
		dialBrowser(t, srv, cookie, map[string]any{"v": protocolVersion, "session": binding, "serve": true}),
		dialBrowser(t, srv, nil, hello{Version: protocolVersion, Name: "web", Password: "secret-web"}),
	} {
		if _, _, err := c.Read(ctx); websocket.CloseStatus(err) != 4003 {
			t.Fatalf("expected denial for invalid Web credentials, got %v", err)
		}
	}
	closed := make(chan error, 2)
	for range 2 {
		c := browserSocket(t, srv, cookie, binding)
		send(t, c, message{Op: "devices", ID: strings.Repeat("a", 32)})
		if recv(t, c)["data"] == nil {
			t.Fatal("authenticated browser cannot list devices")
		}
		go func() {
			_, _, err := c.Read(ctx)
			closed <- err
		}()
	}
	_, clear := browserRequest(t, srv, "DELETE", "", cookie, map[string]string{"X-Session-Binding": binding}, 204)
	if clear == nil || clear.MaxAge >= 0 || clear.Value != "" {
		t.Fatal("logout did not clear the session cookie")
	}
	for range 2 {
		if err := <-closed; websocket.CloseStatus(err) != 4003 {
			t.Fatalf("expected both tabs to be signed out, got %v", err)
		}
	}
	reply, _ := browserRequest(t, srv, "GET", "", cookie, nil, 200)
	expectAnonymous(t, reply)
	browserSocket(t, srv, other, otherBinding)
}

func TestBrowserSessionRestart(t *testing.T) {
	dir := t.TempDir()
	var cookie *http.Cookie
	var binding string
	t.Run("issue", func(t *testing.T) {
		cookie, binding = issueBrowserSession(t, browserRelay(t, dir, testDevices()), nil, true)
	})
	t.Run("restore", func(t *testing.T) {
		srv := browserRelay(t, dir, testDevices())
		reply, _ := browserRequest(t, srv, "GET", "", cookie, nil, 200)
		if reply["authenticated"] != true || reply["binding"] != binding {
			t.Fatal("lost session on restart")
		}
		browserSocket(t, srv, cookie, binding)
	})
	t.Run("rotate", func(t *testing.T) {
		devices := testDevices()
		changed := devices["web"]
		changed.Digest = devices["mac-b"].Digest
		devices["web"] = changed
		srv := browserRelay(t, dir, devices)
		reply, _ := browserRequest(t, srv, "GET", "", cookie, nil, 200)
		expectAnonymous(t, reply)
	})
}
