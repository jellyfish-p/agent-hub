package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"sort"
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
	Version  string `json:"v,omitempty"`
	Name     string `json:"name"`
	Password string `json:"password"`
	Serve    bool   `json:"serve"`
}

type message struct {
	ID   string      `json:"id"`
	Op   string      `json:"op"`
	To   string      `json:"to"`
	Data string      `json:"data"`
	Args libraryArgs `json:"args"`
}

type hub struct {
	devices map[string]device
	library *library

	mu      sync.Mutex // Guards both maps. Never wait on network or disk while holding it.
	hosts   map[string]*session
	pending map[string]*call
}

type call struct {
	from, to *session
	timer    *time.Timer
}

type session struct {
	name   string
	conn   *websocket.Conn
	out    chan []byte
	cancel context.CancelFunc
}

func newHub(devices map[string]device, lib *library) *hub {
	return &hub{devices: devices, library: lib, hosts: make(map[string]*session), pending: make(map[string]*call)}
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
	d, exists := h.devices[login.Name]
	digest := sha256.Sum256([]byte(login.Password))
	if !exists || subtle.ConstantTimeCompare([]byte(d.Digest), []byte(hex.EncodeToString(digest[:]))) != 1 {
		conn.Close(4003, "Pairing failed")
		return
	}
	s := &session{name: login.Name, conn: conn, out: make(chan []byte, 32), cancel: cancel}
	// Always queue the handshake before advertising a new execution host.
	s.send(map[string]any{"ready": login.Name})
	if login.Serve {
		h.mu.Lock()
		if d.Kind != "computer" || h.hosts[s.name] != nil {
			h.mu.Unlock()
			conn.Close(4009, "Duplicate or unauthorized device")
			return
		}
		h.hosts[s.name] = s
		h.mu.Unlock()
	}
	defer h.disconnect(s)
	go s.writeLoop(ctx)
	for {
		var m message
		if !read(ctx, conn, &m) || !validID.MatchString(m.ID) || m.Op == "" {
			conn.Close(4000, "Invalid session")
			return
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

type availability struct {
	Name   string `json:"name"`
	Online bool   `json:"online"`
}

func (h *hub) devicesList() []availability {
	list := make([]availability, 0)
	h.mu.Lock()
	for name, d := range h.devices {
		if d.Kind == "computer" {
			list = append(list, availability{name, h.hosts[name] != nil})
		}
	}
	h.mu.Unlock()
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	return list
}

func (h *hub) forward(s *session, m message) {
	// The relay adds the sender, so even an accepted input can exceed the
	// receiver's frame limit. Fail at the source without reserving a route.
	id := m.ID
	frame, err := json.Marshal(map[string]any{"op": "call", "id": id, "sender": s.name, "data": m.Data})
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
