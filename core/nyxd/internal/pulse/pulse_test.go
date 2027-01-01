package pulse

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

type stubRunner struct {
	mu           sync.Mutex
	calls        int
	costPerCall  float64
	pausedReason string
	err          error
	onRun        func(call int, sessionID, prompt string)
}

func (r *stubRunner) RunPromptSync(_ context.Context, sessionID, prompt, _ string) (string, float64, string, error) {
	r.mu.Lock()
	r.calls++
	n := r.calls
	cost := r.costPerCall
	pr := r.pausedReason
	err := r.err
	cb := r.onRun
	r.mu.Unlock()
	if cb != nil {
		cb(n, sessionID, prompt)
	}
	return "checkpoint completed cleanly", cost, pr, err
}

func TestPulseScheduleGoalReceiptAndSafePause(t *testing.T) {
	dir := t.TempDir()
	ws := filepath.Join(dir, "workspace")
	_ = os.MkdirAll(ws, 0o700)

	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	runner := &stubRunner{costPerCall: 0.05}
	eng, err := New(st, runner, dir, ws)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 6, 1, 8, 0, 0, 0, time.UTC)
	eng.nowFn = func() time.Time { return now }

	// 1. Recurring schedule runs when due
	sched, err := eng.SaveSchedule(Schedule{
		Title: "Morning Briefing", Prompt: "Summarize inbox", IntervalMinutes: 60, Mode: "fast", BudgetUSD: 0.5,
	})
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(65 * time.Minute)
	eng.Tick(context.Background())
	eng.WaitIdle()

	scheds, _ := eng.List()
	if len(scheds) != 1 || scheds[0].LastStatus != "done" || scheds[0].LastCostUSD != 0.05 {
		t.Fatalf("expected schedule done after due tick, got %+v", scheds)
	}

	// 2. P5 Safe Pause: when TAKEOVER_REQUIRED / approval block occurs, schedule suspends instead of blindly retrying
	runner.mu.Lock()
	runner.err = errors.New("TAKEOVER_REQUIRED: captcha present")
	runner.mu.Unlock()
	pausedSched, _ := eng.TriggerNow(context.Background(), sched.ID)
	if pausedSched.LastStatus != "paused_owner" {
		t.Fatalf("expected paused_owner status on TAKEOVER_REQUIRED, got %+v", pausedSched)
	}

	// 3. Long-Horizon Goal executes checkpoint-by-checkpoint, survives Reload(), and computes SHA3-512 receipt!
	runner.mu.Lock()
	runner.err = nil
	runner.onRun = func(call int, _ string, _ string) {
		_ = os.WriteFile(filepath.Join(ws, "report.md"), []byte("# Sovereign Report\nOK\n"), 0o600)
	}
	runner.mu.Unlock()

	goal, err := eng.CreateGoal(
		"Security Audit Report",
		"Audit repository and write report.md",
		[]string{"Scan repo", "Write report.md"},
		0.50,
		"report.md",
	)
	if err != nil {
		t.Fatal(err)
	}
	// Wave 1
	eng.Tick(context.Background())
	eng.WaitIdle()
	// Simulate daemon restart via Reload() mid-goal (P6 crash recovery!)
	if err := eng.Reload(); err != nil {
		t.Fatal(err)
	}
	// Wave 2 finishes goal and computes SHA3-512 receipt
	eng.Tick(context.Background())
	eng.WaitIdle()
	_, goals := eng.List()
	if len(goals) != 1 || goals[0].ID != goal.ID || goals[0].Status != "completed" || goals[0].CompletedWaves != 2 {
		t.Fatalf("expected completed 2-wave goal after reload, got %+v", goals)
	}
	if len(goals[0].DeliverableSHA3) != 128 {
		t.Fatalf("expected 128-hex SHA3-512 deliverable receipt, got %q", goals[0].DeliverableSHA3)
	}

	// 4. Budget cap stops active goal before exceeding budget
	budgetGoal, err := eng.CreateGoal("Capped Goal", "Multi-step", []string{"Step 1", "Step 2"}, 0.05, "")
	if err != nil {
		t.Fatal(err)
	}
	eng.Tick(context.Background()) // spends $0.05 on Step 1
	eng.WaitIdle()
	eng.Tick(context.Background()) // sees $0.05 >= $0.05 cap -> pauses!
	eng.WaitIdle()
	_, goals = eng.List()
	var gotBudget Goal
	for _, g := range goals {
		if g.ID == budgetGoal.ID {
			gotBudget = g
		}
	}
	if gotBudget.Status != "paused_owner" || gotBudget.CompletedWaves != 1 {
		t.Fatalf("expected budget-capped goal paused at wave 1, got %+v", gotBudget)
	}
}
