package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func reviewRelay(t *testing.T, r *reviewer) *httptest.Server {
	t.Helper()
	lib, err := openLibrary(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := newHub(testDevices(), lib)
	h.reviewer = r
	srv := httptest.NewTLSServer(h)
	t.Cleanup(func() { srv.Close(); lib.root.Close() })
	return srv
}

func reviewWorker(t *testing.T, srv *httptest.Server, name string, r *reviewer) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, srv.URL+"/ws", &websocket.DialOptions{HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	send(t, c, hello{Version: protocolVersion, Name: name, Password: "secret-" + name, Serve: true})
	ready := recv(t, c)
	if ready["ready"] != name {
		t.Fatal(ready)
	}
	if r == nil {
		if _, ok := ready["review_v1"]; ok {
			t.Fatal("unexpected review advertisement")
		}
	} else {
		capability, _ := ready["review_v1"].(map[string]any)
		if len(capability) != 3 || capability["model"] != r.capability.Model ||
			capability["provider"] != r.capability.Provider || capability["fingerprint"] != r.capability.Fingerprint {
			t.Fatal("incorrect review advertisement")
		}
	}
	return c
}

func reviewSubmit(id string, r *reviewer) message {
	return message{Op: "review.submit", ID: strings.Repeat(id, 32), reviewRequest: reviewRequest{
		Fingerprint: r.capability.Fingerprint, ActionDigest: hashString(id), RemainingMS: 10000, Material: json.RawMessage(testMaterial),
	}}
}

func reviewExpect(t *testing.T, c *websocket.Conn, m message, outcome, reason string) {
	t.Helper()
	result := recv(t, c)
	if len(result) != 6 || result["op"] != "review.result" || result["id"] != m.ID ||
		result["action_digest"] != m.ActionDigest || result["fingerprint"] != m.Fingerprint ||
		result["outcome"] != outcome || result["reason"] != reason {
		t.Fatalf("incorrect review result %v, want %s/%s", result, outcome, reason)
	}
}

func TestReviewChannel(t *testing.T) {
	var calls atomic.Int32
	r := mockReviewer(t, func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		io.WriteString(w, reviewResponse(validAssessment))
	})
	srv := reviewRelay(t, r)
	first := reviewWorker(t, srv, "mac-a", r)
	second := reviewWorker(t, srv, "mac-b", r)
	m := reviewSubmit("a", r)
	// Neither a browser nor an MCP controller authenticated as the host can submit.
	for _, name := range []string{"mac-a", "web"} {
		controller := login(t, srv, hello{Version: protocolVersion, Name: name, Password: "secret-" + name}, 0)
		send(t, controller, m)
		if result := recv(t, controller); result["error"] == nil {
			t.Fatal("accepted a non-serving socket")
		}
	}
	for i, change := range []func(*message){
		func(m *message) { m.Fingerprint = hashString("previous model") },
		func(m *message) { m.RemainingMS = 0 },
		func(m *message) { m.Material = json.RawMessage(`{"goal":"run"}`) },
		func(m *message) { m.Material = json.RawMessage(strings.Replace(testMaterial, "full", "yolo", 1)) },
		func(m *message) {
			m.Material = json.RawMessage(strings.Replace(testMaterial, "npm test", strings.Repeat("界", 6000), 1))
		},
	} {
		bad := reviewSubmit(string("bcdef"[i]), r)
		change(&bad)
		send(t, first, bad)
		reviewExpect(t, first, bad, "failed", "invalid_request")
	}
	send(t, first, m)
	reviewExpect(t, first, m, "allow", "authorized")
	send(t, first, m)
	reviewExpect(t, first, m, "failed", "duplicate")
	// Identical IDs on another serving connection are distinct requests.
	send(t, second, m)
	reviewExpect(t, second, m, "allow", "authorized")
	if calls.Load() != 2 {
		t.Fatalf("expected two model calls, got %d", calls.Load())
	}
}

func TestDisabledReview(t *testing.T) {
	srv := reviewRelay(t, nil)
	worker := reviewWorker(t, srv, "mac-a", nil)
	send(t, worker, message{Op: "review.submit", ID: strings.Repeat("a", 32)})
	if result := recv(t, worker); result["error"] == nil {
		t.Fatal(result)
	}
	send(t, worker, message{Op: "devices", ID: strings.Repeat("b", 32)})
	if result := recv(t, worker); result["data"] == nil {
		t.Fatal(result)
	}
}

func TestReviewInflight(t *testing.T) {
	started := make(chan struct{}, 2)
	stopped := make(chan struct{}, 2)
	wait := func(ch chan struct{}) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatal("upstream did not receive the expected event")
		}
	}
	r := mockReviewer(t, func(w http.ResponseWriter, req *http.Request) {
		io.Copy(io.Discard, req.Body)
		started <- struct{}{}
		<-req.Context().Done()
		stopped <- struct{}{}
	})
	r.maxInflight = 1
	srv := reviewRelay(t, r)
	first := reviewWorker(t, srv, "mac-a", r)
	second := reviewWorker(t, srv, "mac-b", r)
	m := reviewSubmit("a", r)
	send(t, first, m)
	wait(started)
	send(t, first, m)
	cancel := message{Op: "review.cancel", ID: m.ID}
	send(t, second, cancel)
	send(t, second, m)
	reviewExpect(t, second, m, "failed", "busy")
	// The reader is still routing ordinary opaque calls during model I/O.
	peer := message{Op: "peer", ID: strings.Repeat("b", 32), To: "mac-b", Data: "opaque"}
	send(t, first, peer)
	if call := recv(t, second); call["data"] != peer.Data {
		t.Fatal(call)
	}
	send(t, second, message{Op: "reply", ID: peer.ID, Data: "done"})
	if result := recv(t, first); result["data"] != "done" {
		t.Fatal(result)
	}
	send(t, first, cancel)
	wait(stopped)
	send(t, first, m)
	reviewExpect(t, first, m, "failed", "duplicate")
	// The HTTP server may notice cancellation just before the local
	// transport unwinds. Wait for the slot to be released.
	h := srv.Config.Handler.(*hub)
	deadline := time.Now().Add(5 * time.Second)
	for {
		h.mu.Lock()
		n := h.reviewing
		h.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("review slot leaked")
		}
		time.Sleep(time.Millisecond)
	}
	send(t, first, reviewSubmit("c", r))
	wait(started)
	first.CloseNow()
	wait(stopped)
}

func TestReviewDeadlines(t *testing.T) {
	for _, mode := range []string{"worker", "relay"} {
		t.Run(mode, func(t *testing.T) {
			r := mockReviewer(t, func(w http.ResponseWriter, req *http.Request) {
				io.Copy(io.Discard, req.Body)
				<-req.Context().Done()
			})
			m := reviewSubmit("d", r)
			if mode == "worker" {
				m.RemainingMS = 100
			} else {
				r.timeout = 100 * time.Millisecond
			}
			srv := reviewRelay(t, r)
			worker := reviewWorker(t, srv, "mac-a", r)
			send(t, worker, m)
			reviewExpect(t, worker, m, "failed", "timeout")
		})
	}
}
