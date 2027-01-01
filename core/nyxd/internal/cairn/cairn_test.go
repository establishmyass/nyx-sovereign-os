package cairn

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestCairnBootstrapReasonExploreOODALoop(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()
	_ = os.WriteFile(filepath.Join(repo, "handler.py"), []byte("import os\ndef ping(h): os.system('ping ' + h)\n"), 0o644)

	vault, _ := pqcrypto.OpenVault(home)
	st, _ := store.Open(home, nil)
	gw := llm.NewGateway(vault)
	rt, _ := router.New(st, gw)
	_ = rt.UpdateConfig(map[router.Role]string{
		router.RolePlanner:     "mock/planner",
		router.RoleCairnWorker: "mock/worker",
	}, 0)

	gw.RegisterDriver("mock", func(ctx context.Context, req llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
		userText := req.Messages[len(req.Messages)-1].Content
		if strings.Contains(req.SystemPrompt, "Reasoner") {
			// If f002 exists, complete the project! Otherwise spawn parallel Explore intent i002 from f001.
			if strings.Contains(userText, "- f002") {
				return llm.CompleteResult{
					Text: `{"completed":true,"provingFacts":["f001","f002"],"summary":"Confirmed command injection in handler.py:2"}`,
				}, nil
			}
			return llm.CompleteResult{
				Text: `{"completed":false,"intents":[{"from":["f001"],"description":"Verify exploitability of os.system sink in handler.py"}]}`,
			}, nil
		}
		// Bootstrap vs Explore worker
		if strings.Contains(userText, "ASSIGNED INTENT (i001)") {
			out, _ := json.Marshal(map[string]any{
				"fact":         "Static audit flagged os.system sink at handler.py:2",
				"severity":     "high",
				"goalComplete": false,
			})
			return llm.CompleteResult{Text: string(out)}, nil
		}
		out, _ := json.Marshal(map[string]any{
			"fact":         "Confirmed unsanitized user parameter flows directly into os.system('ping ' + h) at handler.py:2",
			"severity":     "critical",
			"goalComplete": false,
		})
		return llm.CompleteResult{Text: string(out)}, nil
	})

	eg, err := egress.New("localhost:0", st)
	if err != nil {
		t.Fatal(err)
	}
	defer eg.Close()

	sbBin := "/tmp/nyx-build-cache/cargo/release/nyx-sandbox"
	if _, err := os.Stat(sbBin); err != nil {
		sbBin = ""
	}
	gate := sentinel.New(st, nil, sbBin, repo)
	board, err := NewBoard(st)
	if err != nil {
		t.Fatal(err)
	}
	disp := NewDispatcher(board, rt, eg, gate, sbBin, repo)

	proj, err := board.CreateProject(CreateProjectRequest{
		Title:    "Audit handler.py",
		Origin:   "Local Python service handler.py",
		Goal:     "Identify and verify command injection vulnerabilities",
		RepoPath: repo,
		Hints:    []string{"Check shell invocations"},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Tick 1: Bootstrap (creates i001 -> f001)
	disp.Tick(context.Background())
	disp.WaitIdle()
	// Tick 2: Reason (reads f001 -> proposes i002)
	disp.Tick(context.Background())
	disp.WaitIdle()
	// Tick 3: Explore (claims i002 -> f002)
	disp.Tick(context.Background())
	disp.WaitIdle()
	// Tick 4: Reason (reads f001 + f002 -> completes project with hyperedge -> goal!)
	disp.Tick(context.Background())
	disp.WaitIdle()

	final, ok := board.GetProject(proj.ID)
	if !ok {
		t.Fatal("project missing")
	}
	if final.Status != StatusCompleted {
		t.Fatalf("expected StatusCompleted, got %s (facts=%d intents=%d)", final.Status, len(final.Facts), len(final.Intents))
	}
	if len(final.Facts) != 4 { // origin, goal, f001, f002
		t.Fatalf("expected 4 facts (origin, goal, f001, f002), got %d: %+v", len(final.Facts), final.Facts)
	}
}
