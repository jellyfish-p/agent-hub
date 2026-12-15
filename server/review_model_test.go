package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	testReviewConfig = `{"provider":"responses","endpoint":"https://host.example/v1/responses","model":"review-test","api_key_env":"HUB_TEST_REVIEW_KEY"}`
	testMaterial     = `{"goal":"run tests","control_mode":"full","workspace":"/app","action":"remote.exec","parameters":{"command":"npm test"}}`
)

func configuredReviewer(t *testing.T, config string) *reviewer {
	t.Helper()
	file := filepath.Join(t.TempDir(), "review.json")
	if err := os.WriteFile(file, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	return loadReviewer(file)
}

func TestReviewConfig(t *testing.T) {
	t.Setenv("HUB_TEST_REVIEW_KEY", "test-secret")
	r := configuredReviewer(t, testReviewConfig)
	if r == nil || r.timeout != 25*time.Second || r.maxInflight != 8 ||
		r.capability.Model != "review-test" || r.capability.Provider != "host.example" || len(r.capability.Fingerprint) != 64 {
		t.Fatal("incorrect review defaults")
	}
	overrides := strings.Replace(testReviewConfig, "}", `,"timeout_ms":1500,"max_inflight":1}`, 1)
	fast := configuredReviewer(t, overrides)
	if fast == nil || fast.timeout != 1500*time.Millisecond || fast.maxInflight != 1 {
		t.Fatal("review constraints not applied")
	}
	for _, pair := range [][2]string{
		{"review-test", "another"}, {"host.example", "other.example"}, {"v1", "v2"},
	} {
		changed := configuredReviewer(t, strings.Replace(testReviewConfig, pair[0], pair[1], 1))
		if changed == nil || r.capability.Fingerprint == changed.capability.Fingerprint {
			t.Errorf("consent unchanged for new %q", pair[1])
		}
	}
	for _, pair := range [][2]string{
		{"https", "http"}, {"host.example", "user@host.example"}, {"host.example", ""},
		{"host.example", "host.example:0"}, {"host.example", "host.example:65536"}, {"host.example", "[::1]:"},
		{"responses", "chat"}, {"review-test", " "}, {"api_key_env", "api_key"},
		{"}", `,"model":"duplicate"}`}, {"}", `,"timeout_ms":0}`},
		{"}", `,"max_inflight":null}`}, {"}", `,"instructions":"override"}`},
		{"}", `,"max_inflight":-1}`}, {"}", `,"timeout_ms":"invalid"}`},
	} {
		bad := strings.Replace(testReviewConfig, pair[0], pair[1], 1)
		if configuredReviewer(t, bad) != nil {
			t.Errorf("accepted invalid config %q", bad)
		}
	}
	t.Setenv("HUB_TEST_REVIEW_KEY", "second-secret")
	if other := configuredReviewer(t, testReviewConfig); other.capability != r.capability {
		t.Fatal("key rotation must not affect public metadata")
	}
	t.Setenv("HUB_TEST_REVIEW_KEY", "")
	if configuredReviewer(t, testReviewConfig) != nil || loadReviewer("") != nil {
		t.Fatal("enabled review without key or config")
	}
}

func mockReviewer(t *testing.T, handler http.HandlerFunc) *reviewer {
	t.Helper()
	provider := httptest.NewTLSServer(handler)
	t.Cleanup(provider.Close)
	t.Setenv("HUB_TEST_REVIEW_KEY", "test-secret")
	r := configuredReviewer(t, strings.Replace(testReviewConfig, "https://host.example", provider.URL, 1))
	if r == nil {
		t.Fatal("failed to load mock config")
	}
	r.client.Transport = provider.Client().Transport
	return r
}

func TestReviewRequest(t *testing.T) {
	r := mockReviewer(t, func(w http.ResponseWriter, req *http.Request) {
		if req.Method != "POST" || req.URL.Path != "/v1/responses" || req.Header.Get("Authorization") != "Bearer test-secret" ||
			req.Header.Get("Content-Type") != "application/json" {
			t.Error("incorrect request")
		}
		var data map[string]any
		if err := json.NewDecoder(req.Body).Decode(&data); err != nil {
			t.Error(err)
			return
		}
		text, _ := data["text"].(map[string]any)
		format, _ := text["format"].(map[string]any)
		schema, _ := format["schema"].(map[string]any)
		tools, ok := data["tools"].([]any)
		if data["store"] != false || data["background"] != false || data["tool_choice"] != "none" || !ok || len(tools) > 0 ||
			data["model"] != "review-test" || data["instructions"] != reviewInstructions || data["input"] != testMaterial ||
			format["type"] != "json_schema" || format["strict"] != true || schema["additionalProperties"] != false {
			t.Error("incorrect Responses options or evidence")
		}
		io.WriteString(w, reviewResponse(validAssessment))
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if got := r.evaluate(ctx, json.RawMessage(testMaterial)); got.outcome != "allow" {
		t.Fatal(got)
	}
}

func TestReviewUpstreamErrors(t *testing.T) {
	for _, code := range []int{200, 307, 429, 500} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			var calls atomic.Int32
			r := mockReviewer(t, func(w http.ResponseWriter, req *http.Request) {
				io.Copy(io.Discard, req.Body)
				if calls.Add(1) > 1 {
					t.Error("retried or followed redirect")
					return
				}
				if code == 307 {
					w.Header().Set("Location", "/unexpected")
				}
				w.WriteHeader(code)
				io.WriteString(w, reviewResponse(validAssessment))
				if code == 200 {
					io.WriteString(w, strings.Repeat(" ", 256<<10))
				}
			})
			if got := r.evaluate(t.Context(), json.RawMessage(testMaterial)); got.outcome != "failed" || calls.Load() != 1 {
				t.Fatal(got)
			}
		})
	}
}
