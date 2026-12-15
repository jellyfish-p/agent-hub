package main

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Run from the repository root:
// pnpm run build:node && (cd server && go test -count=1 -run TestNodeWorkerReview)
func TestNodeWorkerReview(t *testing.T) {
	if testing.Short() || runtime.GOOS == "windows" {
		t.Skip("requires the POSIX Node worker and runner")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("requires Node to run the worker integration")
	}
	if _, err := os.Stat("../dist/apps/client/worker.js"); os.IsNotExist(err) {
		t.Skip("run pnpm build:node first to exercise the compiled worker")
	} else if err != nil {
		t.Fatal(err)
	}

	var calls atomic.Int32
	model := mockReviewer(t, func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		var body struct{ Input string }
		var evidence struct {
			Action     string
			Parameters struct{ Argv []string }
		}
		if json.NewDecoder(req.Body).Decode(&body) != nil ||
			json.Unmarshal([]byte(body.Input), &evidence) != nil ||
			evidence.Action != "remote.exec" || len(evidence.Parameters.Argv) != 3 ||
			evidence.Parameters.Argv[2] != "echo approved >> marker" {
			t.Error("unexpected review material")
			http.Error(w, "invalid evidence", http.StatusBadRequest)
			return
		}
		io.WriteString(w, reviewResponse(validAssessment))
	})
	srv := reviewRelay(t, model)
	cookie, binding := issueBrowserSession(t, srv, nil, false)
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "testdata/review-worker.mjs")
	// Keep credentials and CLI discovery isolated from the developer's machine.
	home := filepath.Join(t.TempDir(), "worker-home")
	cmd.Env = []string{
		"HOME=" + home, "PATH=" + home,
		"HUB_TEST_URL=" + strings.Replace(srv.URL, "https://", "wss://", 1) + "/ws",
		"HUB_TEST_CERT=" + string(cert),
		"HUB_TEST_COOKIE=" + cookie.Name + "=" + cookie.Value,
		"HUB_TEST_SESSION=" + binding,
	}
	if data, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("worker review failed: %v\n%s", err, data)
	}
	if calls.Load() != 1 {
		t.Fatalf("duplicate operation made %d model calls, want one", calls.Load())
	}
}
