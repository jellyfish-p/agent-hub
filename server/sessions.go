package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const idleLimit = 30 * 24 * time.Hour
const sessionDir = "sessions/"

// Only the token hash is persisted, as the filename. Binding is a public ID for
// tying a browser's local CryptoKey and its WebSockets to this particular login.
type browserLogin struct {
	Name     string `json:"name"`
	Binding  string `json:"binding"`
	Remember bool   `json:"remember"`
	Revision string `json:"revision"`
	last     time.Time
	sockets  map[*websocket.Conn]struct{}
}

type loginStore struct {
	mu      sync.Mutex
	records map[string]*browserLogin
	now     func() time.Time
}

func hashString(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func (d device) accepts(password string) bool {
	return password != "" && subtle.ConstantTimeCompare([]byte(d.Digest), []byte(hashString(password))) == 1
}

func (d device) revision() string { return hashString(d.Digest + "|" + d.Box) }

func (l *library) loadLogins() error {
	l.logins.records = make(map[string]*browserLogin)
	l.logins.now = time.Now
	if err := l.root.MkdirAll(sessionDir, 0700); err != nil {
		return err
	}
	files, err := fs.ReadDir(l.root.FS(), strings.TrimSuffix(sessionDir, "/"))
	if err != nil {
		return err
	}
	for _, f := range files {
		digest := f.Name()
		if len(digest) != 64 {
			continue
		}
		if _, err := hex.DecodeString(digest); err != nil {
			continue
		}
		info, err := f.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() > 2048 {
			return errors.New("invalid session record")
		}
		data, err := l.root.ReadFile(sessionDir + digest)
		if err != nil {
			return err
		}
		var record browserLogin
		if json.Unmarshal(data, &record) != nil || !validID.MatchString(record.Binding) {
			return errors.New("invalid session metadata")
		}
		record.last = info.ModTime()
		record.sockets = make(map[*websocket.Conn]struct{})
		l.logins.records[digest] = &record
	}
	return nil
}

// Each method ending in Locked runs under logins.mu. Never wait for a peer
// while holding this lock. Removing one login leaves other browsers connected.
func (l *library) revokeLocked(digest string) error {
	record := l.logins.records[digest]
	if record == nil {
		return nil
	}
	err := l.root.Remove(sessionDir + digest)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	delete(l.logins.records, digest)
	for socket := range record.sockets {
		go socket.Close(4003, "Session revoked")
	}
	return nil
}

// The file mtime is the last authenticated request, including WebSocket RPCs.
// Pings and outgoing replies never extend the lifetime.
func (l *library) touchLocked(digest string, login *browserLogin, now time.Time) error {
	if err := l.root.Chtimes(sessionDir+digest, now, now); err != nil {
		return err
	}
	login.last = now
	return nil
}

func (h *hub) pruneLogins() {
	l := h.library
	l.logins.mu.Lock()
	defer l.logins.mu.Unlock()
	now := l.logins.now()
	for digest, record := range l.logins.records {
		d := h.devices[record.Name]
		if d.Kind != "remote" || d.revision() != record.Revision || now.Sub(record.last) >= idleLimit {
			_ = l.revokeLocked(digest)
		}
	}
}

func (l *library) createLogin(old, name string, d device, remember bool) (string, *browserLogin, error) {
	token := base64.RawURLEncoding.EncodeToString(randomBytes(32))
	digest := hashString(token)
	login := &browserLogin{
		Name: name, Binding: hex.EncodeToString(randomBytes(16)), Remember: remember,
		Revision: d.revision(), sockets: make(map[*websocket.Conn]struct{}),
	}
	data, err := json.Marshal(login)
	if err != nil {
		return "", nil, err
	}
	l.logins.mu.Lock()
	defer l.logins.mu.Unlock()
	if err := l.store(sessionDir+digest, data); err != nil {
		return "", nil, err
	}
	if err := l.touchLocked(digest, login, l.logins.now()); err != nil {
		l.root.Remove(sessionDir + digest)
		return "", nil, err
	}
	if err := l.revokeLocked(old); err != nil {
		l.root.Remove(sessionDir + digest)
		return "", nil, err
	}
	l.logins.records[digest] = login
	return token, login, nil
}

func randomBytes(n int) []byte {
	buf := make([]byte, n)
	rand.Read(buf)
	return buf
}

// A request from an old tab cannot extend or delete a different browser login.
func (h *hub) useLogin(digest, binding string, socket *websocket.Conn) (*browserLogin, error) {
	l := h.library
	l.logins.mu.Lock()
	defer l.logins.mu.Unlock()
	login := l.logins.records[digest]
	if login == nil {
		return nil, nil
	}
	now := l.logins.now()
	d := h.devices[login.Name]
	if d.Kind != "remote" || d.revision() != login.Revision || now.Sub(login.last) >= idleLimit {
		return nil, l.revokeLocked(digest)
	}
	if binding != "" && binding != login.Binding {
		return nil, nil
	}
	if err := l.touchLocked(digest, login, now); err != nil {
		return nil, err
	}
	if socket != nil {
		login.sockets[socket] = struct{}{}
	}
	return login, nil
}

func (l *library) detachLogin(digest string, conn *websocket.Conn) {
	l.logins.mu.Lock()
	defer l.logins.mu.Unlock()
	if login := l.logins.records[digest]; login != nil {
		delete(login.sockets, conn)
	}
}

func (l *library) logout(digest, binding string) error {
	l.logins.mu.Lock()
	defer l.logins.mu.Unlock()
	login := l.logins.records[digest]
	if login != nil && login.Binding != binding {
		return unavailable
	}
	return l.revokeLocked(digest)
}

// Use the configured public address for TLS-terminating reverse proxies.
// Never infer cookie security from client-supplied forwarding headers.
func (h *hub) browserOrigin(r *http.Request) string {
	if h.origin != "" {
		return h.origin
	}
	if r.TLS != nil {
		return "https://" + r.Host
	}
	return "http://" + r.Host
}

func (h *hub) browserCookie(r *http.Request) *http.Cookie {
	secure := strings.HasPrefix(h.browserOrigin(r), "https://")
	name := "__Host-agent-hub"
	if !secure {
		name = "agent-hub-local"
	}
	return &http.Cookie{Name: name, HttpOnly: true, Secure: secure, Path: "/", SameSite: http.SameSiteStrictMode}
}

func (h *hub) cookieToken(r *http.Request) string {
	c, err := r.Cookie(h.browserCookie(r).Name)
	if err != nil || len(c.Value) != 43 {
		return ""
	}
	return c.Value
}

func (h *hub) webSession(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	origin := r.Header.Get("Origin")
	if r.Header.Get("X-Agent-Hub") != "1" ||
		(origin != "" || r.Method != http.MethodGet) && origin != h.browserOrigin(r) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	token := h.cookieToken(r)
	digest := hashString(token)
	cookie := h.browserCookie(r)
	var login *browserLogin
	var err error
	switch r.Method {
	case http.MethodPost:
		var body struct {
			Name     string `json:"name"`
			Password string `json:"password"`
			Remember bool   `json:"remember"`
		}
		data, readErr := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
		if media, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";"); media != "application/json" || readErr != nil || json.Unmarshal(data, &body) != nil {
			http.Error(w, "Invalid request", http.StatusBadRequest)
			return
		}
		d := h.devices[body.Name]
		if d.Kind == "remote" && d.accepts(body.Password) {
			token, login, err = h.library.createLogin(digest, body.Name, d, body.Remember)
		}
	case http.MethodGet:
		login, err = h.useLogin(digest, r.Header.Get("X-Session-Binding"), nil)
	case http.MethodDelete:
		err = h.library.logout(digest, r.Header.Get("X-Session-Binding"))
		if err == unavailable {
			http.Error(w, "Session changed", http.StatusConflict)
			return
		}
		if err == nil {
			cookie.MaxAge = -1
			http.SetCookie(w, cookie)
			w.WriteHeader(http.StatusNoContent)
			return
		}
	default:
		w.Header().Set("Allow", "GET, POST, DELETE")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if err != nil {
		http.Error(w, "Session storage unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if login == nil {
		json.NewEncoder(w).Encode(map[string]bool{"authenticated": false})
		return
	}
	if r.Method == http.MethodPost || login.Remember {
		cookie.Value = token
		if login.Remember {
			cookie.MaxAge = int(idleLimit / time.Second)
		}
		http.SetCookie(w, cookie)
	}
	json.NewEncoder(w).Encode(map[string]any{
		"authenticated": true, "binding": login.Binding, "name": login.Name,
		"box": h.devices[login.Name].Box, "remember": login.Remember,
	})
}
