package main

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

type reviewRequest struct {
	ActionDigest string          `json:"action_digest,omitempty"`
	Fingerprint  string          `json:"fingerprint,omitempty"`
	RemainingMS  int64           `json:"remaining_ms,omitempty"`
	Material     json.RawMessage `json:"material,omitempty"`
}

var reviewDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Only the worker can determine whether the material includes sensitive
// details. Also enforce the size and top-level disclosure boundary here.
func validReviewMaterial(data []byte) bool {
	if len(data) > 16<<10 {
		return false
	}
	obj := reviewObject(data)
	mode := reviewString(obj["control_mode"])
	return len(obj) == 5 && (mode == "workspace" || mode == "full") &&
		strings.TrimSpace(reviewString(obj["goal"])) != "" &&
		strings.TrimSpace(reviewString(obj["workspace"])) != "" &&
		strings.TrimSpace(reviewString(obj["action"])) != "" &&
		len(reviewObject(obj["parameters"])) > 0
}

func (s *session) reviewed(m message, result reviewDecision) {
	s.send(map[string]any{
		"op": "review.result", "id": m.ID, "action_digest": m.ActionDigest,
		"fingerprint": m.Fingerprint, "outcome": result.outcome, "reason": result.reason,
	})
}

func (h *hub) review(s *session, m message) {
	h.mu.Lock()
	if h.hosts[s.name] != s || h.reviewer == nil {
		h.mu.Unlock()
		s.fail(m.ID, "Server review unavailable")
		return
	}
	cancel, seen := s.reviews[m.ID]
	if m.Op == "review.cancel" {
		if cancel != nil {
			s.reviews[m.ID] = nil
			cancel()
		}
		h.mu.Unlock()
		return
	}
	if seen {
		h.mu.Unlock()
		// A concurrent duplicate gets the original result. Retain the ID
		// after completion or cancellation, but no evidence or decision.
		if cancel == nil {
			s.reviewed(m, reviewFailure("duplicate"))
		}
		return
	}
	h.mu.Unlock()

	if !reviewDigest.MatchString(m.ActionDigest) || !reviewDigest.MatchString(m.Fingerprint) {
		s.fail(m.ID, "Invalid review metadata")
		return
	}
	r := h.reviewer
	if m.Fingerprint != r.capability.Fingerprint || m.RemainingMS <= 0 || !validReviewMaterial(m.Material) {
		s.reviewed(m, reviewFailure("invalid_request"))
		return
	}

	// The single read loop serializes registration and cancellation for
	// this connection. Global capacity stays reserved until HTTP exits.
	h.mu.Lock()
	if s.reviews == nil {
		s.reviews = make(map[string]context.CancelFunc)
	}
	if h.reviewing >= r.maxInflight {
		s.reviews[m.ID] = nil
		h.mu.Unlock()
		s.reviewed(m, reviewFailure("busy"))
		return
	}
	h.reviewing++
	timeout := time.Duration(min(m.RemainingMS, r.timeout.Milliseconds())) * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	s.reviews[m.ID] = cancel
	h.mu.Unlock()
	go func() {
		defer cancel()
		result := r.evaluate(ctx, m.Material)
		h.mu.Lock()
		defer h.mu.Unlock()
		h.reviewing--
		if h.hosts[s.name] != s || s.reviews[m.ID] == nil {
			return
		}
		s.reviews[m.ID] = nil
		if ctx.Err() != nil {
			result = reviewFailure("timeout")
		}
		s.reviewed(m, result)
	}()
}
