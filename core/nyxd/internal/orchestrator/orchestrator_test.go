package orchestrator

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/cairn"
	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestPlanExecuteOrchestratorPreservesActiveTurnAndStreamsLive(t *testing.T) {
	home := t.TempDir()
	vault, _ := pqcrypto.OpenVault(home)
	st, _ := store.Open(home, nil)
	gw := llm.NewGateway(vault)
	rt, _ := router.New(st, gw)
	_ = rt.UpdateConfig(map[router.Role]string{
		router.RolePlanner:  "mock/planner",
		router.RoleExecutor: "mock/executor",
	}, 0)

	gw.RegisterDriver("mock", func(ctx context.Context, req llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
		// Invariant check: NEVER inject a synthetic trailing user message after tool results!
		if len(req.Messages) >= 2 && req.Messages[len(req.Messages)-2].Role == "tool" && req.Messages[len(req.Messages)-1].Role == "user" {
			t.Errorf("CACHE-BUSTER REGRESSION: synthetic trailing user message found after tool result!")
		}
		if req.Route == "mock/planner" {
			args, _ := json.Marshal(map[string]any{
				"goal":  "Audit memory and save summary",
				"steps": []string{"Save finding to memory", "Report summary"},
			})
			return llm.CompleteResult{
				RouteUsed: "mock/planner",
				ToolCalls: []llm.ToolCall{{ID: "p1", Name: "submit_plan", Arguments: args}},
			}, nil
		}
		// Executor step 1: save memory; step 2: stream final reply live!
		hasMemSave := false
		for _, m := range req.Messages {
			if m.Role == "tool" && m.ToolName == "memory_save" {
				hasMemSave = true
			}
		}
		if !hasMemSave {
			args, _ := json.Marshal(map[string]string{"title": "Audit", "content": "Zero PQC gaps"})
			return llm.CompleteResult{
				RouteUsed: "mock/executor",
				ToolCalls: []llm.ToolCall{{ID: "e1", Name: "memory_save", Arguments: args}},
			}, nil
		}
		onEvent(llm.StreamEvent{Type: "text-delta", Delta: "Plan completed cleanly."})
		return llm.CompleteResult{RouteUsed: "mock/executor", Text: "Plan completed cleanly."}, nil
	})

	board, _ := cairn.NewBoard(st)
	gate := sentinel.New(st, nil, "", home)
	orch, err := New(st, vault, rt, gate, board, nil, "", home)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var events []RunEvent
	doneCh := make(chan struct{})
	orch.SetEventSink(func(ev RunEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
		if ev.Type == "done" || ev.Type == "error" {
			select {
			case <-doneCh:
			default:
				close(doneCh)
			}
		}
	})

	if _, err := orch.RunChat("main", "Audit and save findings", "plan"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("orchestrator timed out")
	}

	sawPlan, sawStream, sawDone := false, false, false
	mu.Lock()
	for _, ev := range events {
		if ev.Type == "plan-updated" && ev.Plan != nil {
			sawPlan = true
		}
		if ev.Type == "text-delta" && ev.Delta == "Plan completed cleanly." {
			sawStream = true
		}
		if ev.Type == "done" {
			sawDone = true
		}
	}
	mu.Unlock()
	if !sawPlan || !sawStream || !sawDone {
		t.Fatalf("missing expected orchestrator events: plan=%v stream=%v done=%v", sawPlan, sawStream, sawDone)
	}
}

func TestProgressiveToolDisclosureAndToolSearch(t *testing.T) {
	home := t.TempDir()
	vault, _ := pqcrypto.OpenVault(home)
	st, _ := store.Open(home, nil)
	gw := llm.NewGateway(vault)
	rt, _ := router.New(st, gw)
	board, _ := cairn.NewBoard(st)
	gate := sentinel.New(st, nil, "", home)
	orch, err := New(st, vault, rt, gate, board, nil, "", home)
	if err != nil {
		t.Fatal(err)
	}

	// Default core set stays lean (<= 15 tools) for P3 prompt-cache efficiency.
	base := orch.sessionTools("main", false)
	if len(base) > 15 {
		t.Fatalf("expected lean default tool set <= 15, got %d", len(base))
	}
	hasMailBefore := false
	for _, sc := range base {
		if sc.Name == "mail_inbox" {
			hasMailBefore = true
		}
	}
	if hasMailBefore {
		t.Fatal("mail_inbox should not be loaded before intent or tool_search")
	}

	// Calling tool_search unlocks specialist pack dynamically.
	out, _, ok := orch.invokeTool(context.Background(), "main", llm.ToolCall{
		ID:        "ts1",
		Name:      "tool_search",
		Arguments: json.RawMessage(`{"pack":"mail"}`),
	})
	if !ok || out == "" {
		t.Fatalf("tool_search failed: ok=%v out=%s", ok, out)
	}
	after := orch.sessionTools("main", false)
	hasMailAfter := false
	for _, sc := range after {
		if sc.Name == "mail_inbox" {
			hasMailAfter = true
		}
	}
	if !hasMailAfter {
		t.Fatalf("mail_inbox was not unlocked after tool_search")
	}
}
