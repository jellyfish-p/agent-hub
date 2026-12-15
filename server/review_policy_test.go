package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

const validAssessment = `{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"本人已要求测试"}`

func reviewResponse(text string) string {
	escaped, _ := json.Marshal(text)
	return `{"status":"completed","error":null,"output":[{"type":"reasoning"},{"type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":` + string(escaped) + `}]}]}`
}

func TestReviewPolicy(t *testing.T) {
	want := map[string][]string{
		"low":      {"needs_user", "needs_user", "allow", "allow"},
		"medium":   {"needs_user", "needs_user", "needs_user", "allow"},
		"high":     {"needs_user", "needs_user", "needs_user", "needs_user"},
		"critical": {"deny", "deny", "deny", "deny"},
	}
	for risk, row := range want {
		for i, access := range []string{"unknown", "low", "medium", "high"} {
			for _, outcome := range []string{"allow", "deny"} {
				text := fmt.Sprintf(`{"risk_level":%q,"user_authorization":%q,"outcome":%q,"rationale":"ok"}`, risk, access, outcome)
				expected := row[i]
				if outcome == "deny" {
					expected = "deny"
				}
				if got := parseReview([]byte(reviewResponse(text))); got.outcome != expected {
					t.Errorf("%s: %v, want %s", text, got, expected)
				}
			}
		}
	}
}

func TestReviewPolicyMalformed(t *testing.T) {
	for _, pair := range [][2]string{
		{"low", "minimal"}, {"high", "higher"}, {"allow", "yes"}, {"risk_level", "Risk_level"},
		{`"low"`, "null"}, {`"allow"`, "true"}, {`"rationale":`, `"rationale":null,"rationale":`},
		{`"outcome":`, `"outcome":"deny","out\u0063ome":`}, {`"risk_level":"low",`, ""},
		{"本人已要求测试", " "}, {"本人已要求测试", strings.Repeat("x", 513)}, {"}", `,"extra":"ignored"}`},
		{"}", ""}, {"}", "} {}"}, {"}", "} skip"},
	} {
		text := strings.Replace(validAssessment, pair[0], pair[1], 1)
		if got := parseReview([]byte(reviewResponse(text))); got.outcome != "failed" {
			t.Errorf("accepted %q: %v", text, got)
		}
	}
	body := reviewResponse(validAssessment)
	for _, pair := range [][2]string{
		{"completed", "incomplete"}, {"null", `{"code":"timeout"}`},
		{`"status"`, `"status":"incomplete","status"`}, {"reasoning", "function_call"}, {"message", "web_search_call"},
		{"assistant", "user"}, {"output_text", "refusal"}, {`"content":[`, `"content":[{"type":"refusal"},`},
		{`"text":`, `"text":"deny","text":`}, {`"output":[`, `"output":[{"type":"message"},`},
	} {
		response := strings.Replace(body, pair[0], pair[1], 1)
		if got := parseReview([]byte(response)); got.outcome != "failed" {
			t.Errorf("accepted %q: %v", response, got)
		}
	}
}
