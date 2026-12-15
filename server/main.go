// Command agent-hub-server serves the controller and routes encrypted messages.
// The server profile contains password digests, never the keys used by peers.
package main

import (
	"bytes"
	"crypto/tls"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

//go:embed web
var clientFiles embed.FS

type device struct {
	Kind   string `json:"kind"`
	Digest string `json:"digest"`
	Box    string `json:"box,omitempty"`
}

type profile struct {
	Version string            `json:"v"`
	URL     string            `json:"url"`
	Devices map[string]device `json:"devices"`
	TLS     *struct {
		Cert    string `json:"cert"`
		Private string `json:"private"`
	} `json:"tls"`
}

var deviceName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}$`)

func (p *profile) validate() (int, error) {
	if p.Version != protocolVersion {
		return 0, fmt.Errorf("expected an Agent Hub %s server profile", protocolVersion)
	}
	u, err := url.Parse(p.URL)
	if err != nil || u.Hostname() == "" || u.Path != "/ws" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" ||
		(u.Scheme != "wss" && !(u.Scheme == "ws" && (u.Hostname() == "localhost" ||
			u.Hostname() == "127.0.0.1" || u.Hostname() == "::1") && p.TLS == nil)) {
		return 0, errors.New("invalid relay URL, use wss://your-host/ws")
	}
	if len(p.Devices) == 0 {
		return 0, errors.New("expected a server profile with paired devices")
	}
	for name, d := range p.Devices {
		digest, err := hex.DecodeString(d.Digest)
		if !deviceName.MatchString(name) || (d.Kind != "computer" && d.Kind != "remote") ||
			err != nil || len(digest) != 32 {
			return 0, errors.New("invalid device entry in server profile")
		}
		// Only Web accounts have a sealed key bundle. The server never opens it.
		if d.Kind == "remote" {
			if len(d.Box) > wireSize/2 || strings.ContainsAny(d.Box, "\r\n") {
				return 0, errors.New("invalid account box")
			}
			frame, err := base64.StdEncoding.Strict().DecodeString(d.Box)
			if err != nil || len(frame) <= 12+16 { // nonce, GCM tag and a non-empty payload
				return 0, errors.New("invalid account box")
			}
		} else if d.Box != "" {
			return 0, errors.New("unexpected account box on computer")
		}
	}
	// A public wss URL without a local certificate uses a reverse proxy.
	if p.TLS == nil && u.Scheme == "wss" {
		return 8765, nil
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		return int(n), err
	}
	if p.TLS != nil {
		return 443, nil
	}
	return 8765, nil
}

// Direct links boot the same Web app as /. Match only known page shapes so
// missing assets and API endpoints still return a real 404.
func isWorkspacePath(path string) bool {
	rest, ok := strings.CutPrefix(path, "/devices/")
	if !ok {
		return false
	}
	parts := strings.SplitN(strings.TrimSuffix(rest, "/"), "/", 4)
	if !deviceName.MatchString(parts[0]) {
		return false
	}
	switch len(parts) {
	case 1:
		return true
	case 2:
		return parts[1] == "terminal" || parts[1] == "files"
	case 3:
		return (parts[1] == "tasks" || parts[1] == "terminal") && validID.MatchString(parts[2])
	}
	return false
}

func (h *hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/session" {
		h.webSession(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.URL.Path == "/ws" {
		h.socket(w, r)
		return
	}
	// No directory listings, local filesystem access or HTML fallbacks for missing scripts.
	name := strings.TrimPrefix(r.URL.Path, "/")
	if name == "" || isWorkspacePath(r.URL.EscapedPath()) {
		name = "index.html"
	}
	if !fs.ValidPath(name) || !(name == "index.html" || name == "icon.svg" || strings.HasPrefix(name, "assets/")) {
		http.NotFound(w, r)
		return
	}
	body, err := clientFiles.ReadFile("web/" + name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// Radix and Sonner inject style elements for overlays and notifications.
	// Keep scripts restricted to this origin and disallow inline style attributes.
	w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'none'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* wss:; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(body))
}

// The browser omits the default port from Origin, even if present in the configured URL.
func publicOrigin(endpoint string) string {
	u, _ := url.Parse(endpoint) // Already validated by profile.validate.
	scheme := strings.Replace(u.Scheme, "ws", "http", 1)
	host := strings.ToLower(u.Host)
	if scheme == "https" {
		host = strings.TrimSuffix(host, ":443")
	} else {
		host = strings.TrimSuffix(host, ":80")
	}
	return scheme + "://" + host
}

func run(args []string) error {
	if len(args) > 0 && args[0] == "server" {
		args = args[1:]
	}
	cmd := flag.NewFlagSet("agent-hub-server", flag.ContinueOnError)
	bind := cmd.String("bind", "127.0.0.1", "local IP address")
	port := cmd.Int("port", -1, "override the listening port (0 for an available port)")
	reviewConfig := cmd.String("review-config", "", "optional JSON configuration for server-side action review")
	dir := cmd.String("library", "library-v2", "encrypted file storage directory")
	cmd.Usage = func() {
		fmt.Fprintln(cmd.Output(), "Usage: agent-hub-server [server] PROFILE [options]")
		cmd.PrintDefaults()
	}
	var path string
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		path, args = args[0], args[1:]
	}
	if err := cmd.Parse(args); err != nil {
		return err
	}
	if path == "" || cmd.NArg() > 0 || *port < -1 || *port > 65535 {
		cmd.Usage()
		return errors.New("invalid arguments")
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var cfg profile
	if err := json.Unmarshal(data, &cfg); err != nil {
		return err
	}
	defaultPort, err := cfg.validate()
	if err != nil {
		return err
	}
	if *port == -1 {
		*port = defaultPort
	}
	protocol := "http"
	srv := &http.Server{ReadHeaderTimeout: 8 * time.Second, IdleTimeout: 60 * time.Second}
	if cfg.TLS != nil {
		cert, err := tls.X509KeyPair([]byte(cfg.TLS.Cert), []byte(cfg.TLS.Private))
		if err != nil {
			return err
		}
		protocol = "https"
		srv.TLSConfig = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	} else if !net.ParseIP(*bind).IsLoopback() {
		return errors.New("use TLS for a non-loopback listener")
	}
	lib, err := openLibrary(*dir)
	if err != nil {
		return err
	}
	defer lib.root.Close()
	h := newHub(cfg.Devices, lib)
	h.origin = publicOrigin(cfg.URL)
	if *reviewConfig != "" {
		h.reviewer = loadReviewer(*reviewConfig)
		if h.reviewer == nil {
			fmt.Fprintln(os.Stderr, "Server review disabled. Check --review-config and its API key environment variable.")
		}
	}
	srv.Handler = h
	maintenance := time.NewTicker(time.Minute)
	defer maintenance.Stop()
	done := make(chan struct{})
	defer close(done)
	go func() {
		for {
			select {
			case <-maintenance.C:
				h.pruneLogins()
			case <-done:
				return
			}
		}
	}()
	listener, err := net.Listen("tcp", net.JoinHostPort(*bind, strconv.Itoa(*port)))
	if err != nil {
		return err
	}
	fmt.Printf("Listening on %s://%s\n", protocol, listener.Addr())
	if srv.TLSConfig != nil {
		return srv.ServeTLS(listener, "", "")
	}
	return srv.Serve(listener)
}

func main() {
	if err := run(os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
