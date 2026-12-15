package main

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	protocolVersion = "a2"
	wireSize        = 1 << 20
	disconnected    = "Device disconnected. Check the job list before retrying"
)

var validID = regexp.MustCompile(`^[a-f0-9]{32}$`)

type hello struct {
	Session  string `json:"session,omitempty"`
	Version  string `json:"v,omitempty"`
	Name     string `json:"name"`
	Password string `json:"password"`
	Serve    bool   `json:"serve"`
	OS       string `json:"os,omitempty"`
}

type message struct {
	ID    string      `json:"id"`
	Op    string      `json:"op"`
	To    string      `json:"to"`
	Alias *string     `json:"alias,omitempty"`
	Data  string      `json:"data"`
	Args  libraryArgs `json:"args"`
	reviewRequest
}

type hub struct {
	origin   string
	devices  map[string]device
	library  *library
	reviewer *reviewer

	mu        sync.Mutex // Guards hosts, pending calls and reviews. Never wait on network or disk while holding it.
	hosts     map[string]*session
	pending   map[string]*call
	reviewing int
}

type call struct {
	from, to *session
	timer    *time.Timer
}

type session struct {
	name    string
	conn    *websocket.Conn
	out     chan []byte
	cancel  context.CancelFunc
	reviews map[string]context.CancelFunc
}

func newHub(devices map[string]device, lib *library) *hub {
	h := &hub{devices: devices, library: lib, hosts: make(map[string]*session), pending: make(map[string]*call)}
	if lib != nil {
		h.pruneLogins()
	}
	return h
}

// Bound memory per connection. A stalled reader must not stop another device
// from processing cancellation, output or its own disconnect.
func (s *session) send(obj map[string]any) {
	data, err := json.Marshal(obj)
	if err != nil || len(data) > wireSize {
		data, _ = json.Marshal(map[string]any{"id": obj["id"], "error": "Response too large"})
	}
	s.enqueue(data)
}

func (s *session) enqueue(data []byte) {
	select {
	case s.out <- data:
	default:
		s.cancel()
	}
}

func (s *session) fail(id, reason string) {
	s.send(map[string]any{"id": id, "error": reason})
}

func (s *session) writeLoop(ctx context.Context) {
	defer s.cancel()
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		var err error
		select {
		case <-ctx.Done():
			return
		case data := <-s.out:
			deadline, cancel := context.WithTimeout(ctx, 15*time.Second)
			err = s.conn.Write(deadline, websocket.MessageText, data)
			cancel()
		case <-ticker.C:
			deadline, cancel := context.WithTimeout(ctx, 10*time.Second)
			err = s.conn.Ping(deadline)
			cancel()
		}
		if err != nil {
			return
		}
	}
}

func read(ctx context.Context, conn *websocket.Conn, v any) bool {
	kind, data, err := conn.Read(ctx)
	return err == nil && kind == websocket.MessageText && json.Unmarshal(data, v) == nil
}

func (h *hub) socket(w http.ResponseWriter, r *http.Request) {
	// Accept enforces same-host Origin for browsers and disables compression.
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(wireSize)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	first, stop := context.WithTimeout(ctx, 8*time.Second)
	var login hello
	ok := read(first, conn, &login)
	stop()
	if !ok {
		conn.Close(4000, "Invalid session")
		return
	}
	if login.Version != protocolVersion {
		conn.Close(4003, "Unsupported protocol version")
		return
	}
	var digest string
	if login.Session != "" {
		if login.Serve || login.Name != "" || login.Password != "" || r.Header.Get("Origin") != h.browserOrigin(r) {
			conn.Close(4003, "Invalid browser session")
			return
		}
		digest = hashString(h.cookieToken(r))
		record, err := h.useLogin(digest, login.Session, conn)
		if err != nil {
			conn.Close(websocket.StatusInternalError, "Session storage unavailable")
			return
		}
		if record == nil {
			conn.Close(4003, "Login required")
			return
		}
		defer h.library.detachLogin(digest, conn)
		login.Name = record.Name
	} else {
		d := h.devices[login.Name]
		if d.Kind != "computer" || !d.accepts(login.Password) {
			conn.Close(4003, "Pairing failed")
			return
		}
	}
	s := &session{name: login.Name, conn: conn, out: make(chan []byte, 32), cancel: cancel}
	// Always queue the handshake before advertising a new execution host.
	ready := map[string]any{"ready": login.Name}
	if login.Serve && h.reviewer != nil {
		ready["review_v1"] = h.reviewer.capability
	}
	s.send(ready)
	if login.Serve {
		if !validLabel(login.OS, 48) {
			conn.Close(4009, "Unauthorized or invalid device")
			return
		}
		if err := h.register(s, strings.TrimSpace(login.OS)); err != nil {
			if err == unavailable {
				// A storage error can recover. Let the client reconnect.
				conn.Close(websocket.StatusInternalError, "Cannot save device metadata")
			} else {
				conn.Close(4009, err.Error())
			}
			return
		}
	}
	defer h.disconnect(s)
	go s.writeLoop(ctx)
	for {
		var m message
		if !read(ctx, conn, &m) || !validID.MatchString(m.ID) || m.Op == "" {
			conn.Close(4000, "Invalid session")
			return
		}
		if digest != "" {
			current, err := h.useLogin(digest, login.Session, nil)
			if err != nil {
				conn.Close(websocket.StatusInternalError, "Session storage unavailable")
				return
			}
			if current == nil {
				conn.Close(4003, "Login required")
				return
			}
		}
		h.route(s, m)
	}
}

func (h *hub) disconnect(s *session) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.hosts[s.name] == s {
		delete(h.hosts, s.name)
	}
	for _, cancel := range s.reviews {
		if cancel != nil {
			cancel()
		}
	}
	s.reviews = nil
	for id, c := range h.pending {
		if c.from == s || c.to == s {
			delete(h.pending, id)
			c.timer.Stop()
			if c.from != s {
				c.from.fail(id, disconnected)
			}
		}
	}
}

func (h *hub) forward(s *session, m message) {
	// The relay adds the sender, so even an accepted input can exceed the
	// receiver's frame limit. Fail at the source without reserving a route.
	id := m.ID
	// Only a verified browser session can authenticate a remote account. This
	// flag belongs to the relay envelope, never to the caller's payload.
	frame, err := json.Marshal(map[string]any{
		"op": "call", "id": id, "sender": s.name, "data": m.Data,
		"web": h.devices[s.name].Kind == "remote",
	})
	if err != nil || len(frame) > wireSize {
		s.fail(id, "Request too large")
		return
	}
	h.mu.Lock()
	to := h.hosts[m.To]
	if to == nil {
		h.mu.Unlock()
		s.fail(id, "Device offline")
		return
	}
	if h.pending[id] != nil || len(h.pending) >= 1024 {
		h.mu.Unlock()
		s.fail(id, "Busy")
		return
	}
	c := &call{from: s, to: to}
	h.pending[id] = c
	c.timer = time.AfterFunc(90*time.Second, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.pending[id] == c {
			delete(h.pending, id)
			s.fail(id, "Timed out. Check the job list before retrying")
		}
	})
	h.mu.Unlock()
	to.enqueue(frame)
}

func (h *hub) route(s *session, m message) {
	switch {
	case m.Op == "reply":
		h.mu.Lock()
		c := h.pending[m.ID]
		if c == nil || c.to != s {
			h.mu.Unlock()
			return
		}
		delete(h.pending, m.ID)
		c.timer.Stop()
		h.mu.Unlock()
		c.from.send(map[string]any{"id": m.ID, "data": m.Data})
	case m.Op == "devices":
		s.send(map[string]any{"id": m.ID, "data": h.devicesList()})
	case m.Op == "device.rename":
		if err := h.rename(s.name, m.To, m.Alias); err != nil {
			s.fail(m.ID, err.Error())
			return
		}
		s.send(map[string]any{"id": m.ID, "data": h.devicesList()})
	case m.Op == "review.submit" || m.Op == "review.cancel":
		h.review(s, m)
	case m.Op == "peer":
		h.forward(s, m)
	case strings.HasPrefix(m.Op, "library."):
		result, err := h.library.request(s.name, m.Op, m.Args)
		if err != nil {
			s.fail(m.ID, err.Error())
			return
		}
		s.send(map[string]any{"id": m.ID, "data": result})
	default:
		s.fail(m.ID, "Unknown operation")
	}
}
