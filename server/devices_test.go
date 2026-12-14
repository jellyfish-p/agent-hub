package main

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/coder/websocket"
)

func TestAccountBox(t *testing.T) {
	cfg := profile{Version: protocolVersion, URL: "wss://example.org/ws", Devices: testDevices()}
	web := cfg.Devices["web"]
	for _, box := range []string{"", "not a box", base64.StdEncoding.EncodeToString(make([]byte, 28)), web.Box + "\n", strings.Repeat("a", wireSize)} {
		account := web
		account.Box = box
		cfg.Devices["web"] = account
		if _, err := cfg.validate(); err == nil {
			t.Fatalf("accepted invalid box (%d bytes)", len(box))
		}
	}
	cfg.Devices["web"] = web
	computer := cfg.Devices["mac-a"]
	computer.Box = web.Box
	cfg.Devices["mac-a"] = computer
	if _, err := cfg.validate(); err == nil {
		t.Fatal("accepted computer with account box")
	}

	devices := testDevices()
	second := web
	second.Digest = fmt.Sprintf("%x", sha256.Sum256([]byte("secret-second")))
	second.Box = strings.Repeat("B", 48)
	devices["second"] = second
	srv := browserRelay(t, t.TempDir(), devices)
	for _, name := range []string{"web", "second", "mac-a"} {
		body := fmt.Sprintf(`{"name":"%s","password":"secret-%s"}`, name, name)
		resp, _ := browserRequest(t, srv, "POST", body, nil, nil, 200)
		if name == "mac-a" {
			expectAnonymous(t, resp)
		} else if resp["box"] != devices[name].Box || resp["name"] != name {
			t.Fatalf("unexpected account response for %s: %v", name, resp)
		}
	}
}

func TestDeviceMetadata(t *testing.T) {
	srv := testServer(t)
	web := login(t, srv, hello{Version: protocolVersion, Name: "web", Password: "secret-web"}, 0)
	host := hello{Version: protocolVersion, Name: "mac-a", Password: "secret-mac-a", Serve: true}
	for _, label := range []string{"\n", "hidden\u202e", strings.Repeat("x", 49)} {
		host.OS = label
		login(t, srv, host, 4009)
	}
	host.OS = "macOS 26"
	client := login(t, srv, host, 0)
	host.OS = "Windows 10"
	login(t, srv, host, 4009) // Rejected hosts cannot overwrite the connected computer's OS.
	rename := func(c *websocket.Conn, to string, alias *string, success bool) []any {
		t.Helper()
		send(t, c, message{Op: "device.rename", To: to, Alias: alias, ID: strings.Repeat("a", 32)})
		msg := recv(t, c)
		if (msg["error"] == nil) != success {
			t.Fatalf("unexpected rename result: %v", msg)
		}
		if success {
			return msg["data"].([]any)
		}
		return nil
	}
	alias := "  工作电脑  "
	rename(client, "mac-b", &alias, false)
	rename(web, "unknown", &alias, false)
	rename(web, "web", &alias, false)
	rename(web, "mac-a", nil, false)
	for _, invalid := range []string{"   ", "\nfoo", "hidden\u202e", "line\x00break", strings.Repeat("💻", 41)} {
		rename(web, "mac-a", &invalid, false)
	}
	first := rename(web, "mac-a", &alias, true)[0].(map[string]any)
	if first["name"] != "mac-a" || first["os"] != "macOS 26" || first["alias"] != "工作电脑" || first["online"] != true {
		t.Fatal(first)
	}
	offlineLabel := strings.Repeat("💻", 40)
	second := rename(web, "mac-b", &offlineLabel, true)[1].(map[string]any)
	if second["online"] != false || second["os"] != "" || second["alias"] != offlineLabel {
		t.Fatal(second)
	}
	reset := ""
	rename(web, "mac-a", &reset, true)
	send(t, client, message{Op: "devices", ID: strings.Repeat("b", 32)})
	first = recv(t, client)["data"].([]any)[0].(map[string]any)
	if first["alias"] != "" || first["os"] != "macOS 26" {
		t.Fatal(first)
	}
}

func TestDeviceMetadataRestart(t *testing.T) {
	dir := t.TempDir()
	open := func() *hub {
		t.Helper()
		l, err := openLibrary(dir)
		if err != nil {
			t.Fatal(err)
		}
		return newHub(testDevices(), l)
	}
	h := open()
	host := &session{name: "mac-a"}
	alias := "Development"
	if err := h.register(host, "Ubuntu 24.04"); err != nil {
		t.Fatal(err)
	}
	h.disconnect(host)
	if err := h.rename("web", host.name, &alias); err != nil {
		t.Fatal(err)
	}
	h.library.root.Close()
	if err := os.WriteFile(filepath.Join(dir, labelsFile+".tmp"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}

	h = open()
	offline := h.devicesList()[0]
	if offline.Online || offline.Alias != alias || offline.OS != "Ubuntu 24.04" {
		t.Fatal(offline)
	}
	if err := h.register(host, "Ubuntu 26.04"); err != nil {
		t.Fatal(err)
	}
	h.library.root.Close()
	newName := "uncommitted"
	if err := h.rename("web", host.name, &newName); err == nil {
		t.Fatal("reported success after storage failure")
	}
	online := h.devicesList()[0]
	if !online.Online || online.Alias != alias || online.OS != "Ubuntu 26.04" {
		t.Fatal(online)
	}
}
