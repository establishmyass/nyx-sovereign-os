package pulse

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/store"
)

type fnRunner struct {
	calls atomic.Int32
	f     func(n int, ctx context.Context, sid, prompt string, budget float64) (string, float64, string, error)
}

func (r *fnRunner) RunPromptSync(c context.Context, s, p, m string) (string, float64, string, error) {
	return r.RunPromptSyncWithBudget(c, s, p, m, 0)
}
func (r *fnRunner) RunPromptSyncWithBudget(c context.Context, s, p, _ string, b float64) (string, float64, string, error) {
	return r.f(int(r.calls.Add(1)), c, s, p, b)
}

func okRun(int, context.Context, string, string, float64) (string, float64, string, error) {
	return "ok", 0, "", nil
}

func newEngine(t *testing.T, f func(int, context.Context, string, string, float64) (string, float64, string, error)) (*Engine, *fnRunner, *store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	r := &fnRunner{f: f}
	e, err := New(st, r, dir, dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Stop)
	return e, r, st, dir
}

func (e *Engine) tickWait() { e.Tick(context.Background()); e.WaitIdle() }

func theGoal(t *testing.T, e *Engine) Goal {
	t.Helper()
	_, gs := e.List()
	if len(gs) != 1 {
		t.Fatalf("want one goal, got %d", len(gs))
	}
	return gs[0]
}

func theSchedule(t *testing.T, e *Engine) Schedule {
	t.Helper()
	ss, _ := e.List()
	if len(ss) != 1 {
		t.Fatalf("want one schedule, got %d", len(ss))
	}
	return ss[0]
}

func TestResumeReRunsUnfinishedCheckpoints(t *testing.T) {
	for _, tc := range []struct {
		name, paused string
		err          error
		want         string
	}{
		{"failed", "", errors.New("HTTP 503"), "failed"},
		{"paused", "captcha", nil, "paused_owner"},
		{"budget", "", errors.New("PROJECT_BUDGET_EXCEEDED: cap"), "paused_owner"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e, r, _, _ := newEngine(t, func(n int, _ context.Context, _, _ string, _ float64) (string, float64, string, error) {
				if n == 1 {
					return "", 0, tc.paused, tc.err
				}
				return "ok", 0, "", nil
			})
			g, err := e.CreateGoal("g", "o", []string{"Only step"}, 0, "")
			if err != nil {
				t.Fatal(err)
			}
			e.tickWait()
			if got := theGoal(t, e); got.Status != tc.want || got.Checkpoints[0].Status != tc.want {
				t.Fatalf("after first wave: %+v", got)
			}
			if g, err = e.ControlGoal(g.ID, "resume"); err != nil || g.Checkpoints[0].Status != "pending" {
				t.Fatalf("resume must re-queue the checkpoint: %+v %v", g, err)
			}
			e.tickWait()
			got := theGoal(t, e)
			if r.calls.Load() != 2 || got.Status != "completed" || got.Checkpoints[0].Status != "done" || got.CompletedWaves != 1 {
				t.Fatalf("resumed goal: calls=%d %+v", r.calls.Load(), got)
			}
		})
	}
}

// Older versions could persist "active" together with a failed checkpoint and then complete it unrun.
func TestActiveGoalWithFailedCheckpointIsNotCompletedUnrun(t *testing.T) {
	e, r, st, _ := newEngine(t, okRun)
	if err := st.SaveJSON(pulseStateFile, map[string]any{"goals": []any{map[string]any{
		"id": "goal_old", "title": "t", "objective": "o", "status": "active", "sessionId": "goal:goal_old",
		"checkpoints": []any{map[string]any{"index": 1, "title": "a", "status": "failed"}},
	}}}); err != nil {
		t.Fatal(err)
	}
	if err := e.Reload(); err != nil {
		t.Fatal(err)
	}
	e.tickWait()
	if g := theGoal(t, e); r.calls.Load() != 1 || g.Status != "completed" {
		t.Fatalf("calls=%d goal=%+v", r.calls.Load(), g)
	}
}

func TestShutdownLeavesGoalPendingAndStopWaits(t *testing.T) {
	started := make(chan struct{}, 2)
	e, r, st, dir := newEngine(t, func(_ int, c context.Context, _, _ string, _ float64) (string, float64, string, error) {
		started <- struct{}{}
		<-c.Done()
		return "", 0.25, "", fmt.Errorf("stream: %w", c.Err())
	})
	now := time.Now()
	e.nowFn = func() time.Time { return now }
	if _, err := e.CreateGoal("g", "o", []string{"A"}, 0, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := e.SaveSchedule(Schedule{Title: "s", Prompt: "p", IntervalMinutes: 1}); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Hour)
	e.Start()
	e.Tick(context.Background()) // as the HTTP handlers call it: with a context that never ends
	<-started
	<-started
	e.Stop()

	e2, err := New(st, r, dir, dir)
	if err != nil {
		t.Fatal(err)
	}
	g := theGoal(t, e2)
	if g.Status != "active" || g.Checkpoints[0].Status != "pending" || g.SpentUSD != 0.25 {
		t.Fatalf("clean shutdown must leave the goal ready to continue: %+v", g)
	}
	if s := theSchedule(t, e2); s.LastStatus != "paused_owner" || s.LastNote == "" {
		t.Fatalf("interrupted schedule must be surfaced to the owner: %+v", s)
	}
	e.Tick(context.Background())
	if _, err := e.StartNow(theSchedule(t, e).ID); err == nil {
		t.Fatal("no job may start after Stop")
	}
}

func TestOwnerStopCancelsWaveWithoutFailingIt(t *testing.T) {
	started := make(chan struct{})
	e, _, _, _ := newEngine(t, func(_ int, c context.Context, _, _ string, _ float64) (string, float64, string, error) {
		close(started)
		<-c.Done()
		return "", 0, "", c.Err()
	})
	g, _ := e.CreateGoal("g", "o", []string{"A"}, 0, "")
	e.Tick(context.Background())
	<-started
	if _, err := e.ControlGoal(g.ID, "stop"); err != nil {
		t.Fatal(err)
	}
	e.WaitIdle()
	if g := theGoal(t, e); g.Status != "paused" || g.Checkpoints[0].Status != "pending" {
		t.Fatalf("owner stop: %+v", g)
	}
}

func TestOwnerStoppingOnlyTheRunPausesTheGoal(t *testing.T) {
	e, r, _, _ := newEngine(t, func(int, context.Context, string, string, float64) (string, float64, string, error) {
		return "", 0, "", context.Canceled
	})
	_, _ = e.CreateGoal("g", "o", []string{"A"}, 0, "")
	e.tickWait()
	e.tickWait()
	if g := theGoal(t, e); g.Status != "paused" || g.Checkpoints[0].Status != "pending" || r.calls.Load() != 1 {
		t.Fatalf("calls=%d goal=%+v", r.calls.Load(), g)
	}
}

func TestDeliverableMustBeChangedByTheGoal(t *testing.T) {
	write := false
	var prompt string
	var dir string
	e, r, _, dir := newEngine(t, func(_ int, _ context.Context, _, p string, _ float64) (string, float64, string, error) {
		prompt = p
		if write {
			_ = os.WriteFile(filepath.Join(dir, "report.md"), []byte("new"), 0o600)
		}
		return "ok", 0, "", nil
	})
	if err := os.WriteFile(filepath.Join(dir, "report.md"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	g, err := e.CreateGoal("g", "o", []string{"A", "B"}, 0, "report.md")
	if err != nil {
		t.Fatal(err)
	}
	e.tickWait()
	e.tickWait()
	got := theGoal(t, e)
	if got.Status != "paused_owner" || !strings.Contains(got.LastNote, "did not change") {
		t.Fatalf("a file from before the goal is no proof: %+v", got)
	}
	if !strings.Contains(prompt, "existed before this goal") {
		t.Fatalf("the worker was not told: %q", prompt)
	}
	// Resume repeats the last checkpoint; a real change completes the goal.
	write = true
	if _, err := e.ControlGoal(g.ID, "resume"); err != nil {
		t.Fatal(err)
	}
	e.tickWait()
	if got = theGoal(t, e); got.Status != "completed" || r.calls.Load() != 3 || got.CompletedWaves != 2 {
		t.Fatalf("calls=%d goal=%+v", r.calls.Load(), got)
	}
}

func TestMissingDeliverableBlocksBothCompletionPaths(t *testing.T) {
	e, _, st, _ := newEngine(t, okRun)
	_, _ = e.CreateGoal("g", "o", []string{"A"}, 0, "nope.md")
	e.tickWait()
	if g := theGoal(t, e); g.Status != "paused_owner" || !strings.Contains(g.LastNote, "nope.md") {
		t.Fatalf("after the last wave: %+v", g)
	}
	// A restart between the last wave and the completion check goes through the other path.
	if err := st.SaveJSON(pulseStateFile, map[string]any{"goals": []any{map[string]any{
		"id": "goal_x", "title": "t", "objective": "o", "status": "active", "deliverablePath": "nope.md",
		"checkpoints": []any{map[string]any{"index": 1, "title": "a", "status": "done"}},
	}}}); err != nil {
		t.Fatal(err)
	}
	if err := e.Reload(); err != nil {
		t.Fatal(err)
	}
	e.tickWait()
	if g := theGoal(t, e); g.Status != "paused_owner" {
		t.Fatalf("no-pending path: %+v", g)
	}
}

func TestPausedScheduleRunsAgainAfterOwnerAction(t *testing.T) {
	for _, action := range []string{"enable", "save", "run"} {
		t.Run(action, func(t *testing.T) {
			pause := true
			e, r, _, _ := newEngine(t, func(int, context.Context, string, string, float64) (string, float64, string, error) {
				if pause {
					return "", 0, "needs approval", nil
				}
				return "ok", 0, "", nil
			})
			now := time.Now()
			e.nowFn = func() time.Time { return now }
			s, _ := e.SaveSchedule(Schedule{Title: "a", Prompt: "b", IntervalMinutes: 60})
			now = now.Add(2 * time.Hour)
			e.tickWait()
			if s = theSchedule(t, e); s.LastStatus != "paused_owner" || s.LastNote != "needs approval" {
				t.Fatalf("pause reason not shown: %+v", s)
			}
			now = now.Add(2 * time.Hour)
			e.tickWait()
			if r.calls.Load() != 1 {
				t.Fatal("a paused schedule must wait for the owner")
			}
			pause = false
			var err error
			switch action {
			case "enable":
				s, err = e.ToggleSchedule(s.ID, true)
			case "save":
				s, err = e.SaveSchedule(s)
			case "run":
				_, err = e.StartNow(s.ID)
				e.WaitIdle()
				s = theSchedule(t, e)
			}
			if err != nil || s.LastStatus == "paused_owner" || s.LastNote != "" {
				t.Fatalf("pause not cleared: %+v %v", s, err)
			}
			before := r.calls.Load()
			now = now.Add(2 * time.Hour)
			e.tickWait()
			if r.calls.Load() != before+1 {
				t.Fatal("schedule still stuck")
			}
		})
	}
}

func TestTickNeverWaitsIsBoundedAndNeverOverlaps(t *testing.T) {
	release := make(chan struct{})
	var mu sync.Mutex
	live, peak := map[string]int{}, 0
	e, r, _, _ := newEngine(t, func(_ int, _ context.Context, sid, _ string, _ float64) (string, float64, string, error) {
		mu.Lock()
		live[sid]++
		if live[sid] > 1 {
			t.Errorf("%s runs twice at once", sid)
		}
		if len(live) > peak {
			peak = len(live)
		}
		mu.Unlock()
		<-release
		mu.Lock()
		delete(live, sid)
		mu.Unlock()
		return "ok", 0, "", nil
	})
	var offset atomic.Int64 // the workers read the clock while the test moves it
	start := time.Now()
	e.nowFn = func() time.Time { return start.Add(time.Duration(offset.Load())) }
	for i := 0; i < 5; i++ {
		_, _ = e.CreateGoal(fmt.Sprint("g", i), "o", []string{"A"}, 0, "")
	}
	e.Tick(context.Background()) // returns although every wave blocks
	_, _ = e.SaveSchedule(Schedule{Title: "s", Prompt: "p", IntervalMinutes: 1})
	offset.Store(int64(time.Hour))
	for i := 0; i < 10; i++ {
		e.Tick(context.Background())
	}
	if s := theSchedule(t, e); s.LastStatus != "running" {
		t.Fatalf("long goals must not starve schedules: %+v", s)
	}
	if _, err := e.StartNow(theSchedule(t, e).ID); !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("overlap allowed: %v", err)
	}
	close(release)
	e.WaitIdle()
	for i := 0; i < 5; i++ {
		e.tickWait()
	}
	if peak > maxWorkers || r.calls.Load() != 6 {
		t.Fatalf("peak=%d calls=%d", peak, r.calls.Load())
	}
}

func TestReloadDropsResultsOfOldState(t *testing.T) {
	started := make(chan struct{})
	e, _, _, _ := newEngine(t, func(_ int, c context.Context, _, _ string, _ float64) (string, float64, string, error) {
		close(started)
		<-c.Done()
		return "stale", 5, "", nil
	})
	_, _ = e.CreateGoal("g", "o", []string{"A"}, 0, "")
	e.Tick(context.Background())
	<-started
	if err := e.Reload(); err != nil {
		t.Fatal(err)
	}
	e.WaitIdle()
	if g := theGoal(t, e); g.SpentUSD != 0 || g.Checkpoints[0].Status != "pending" {
		t.Fatalf("result of the old state leaked into the restored one: %+v", g)
	}
}

// The runner here follows the contract of BudgetPromptRunner: a run-unique ledger ID per call.
func TestBudgetsCoverOneRunAndGoalSpendIsCountedOnce(t *testing.T) {
	home := t.TempDir()
	v, err := pqcrypto.OpenVault(home)
	if err != nil {
		t.Fatal(err)
	}
	gw := llm.NewGateway(v)
	gw.RegisterDriver("anthropic", func(_ context.Context, q llm.StreamRequest, _ func(llm.StreamEvent)) (llm.CompleteResult, error) {
		return llm.CompleteResult{Text: "x", RouteUsed: q.Route, Usage: llm.Usage{InputTokens: 10000, OutputTokens: 2000}}, nil // $0.06
	})
	var rt *router.Router
	e, _, st, _ := newEngine(t, func(n int, c context.Context, sid, _ string, b float64) (string, float64, string, error) {
		_, cost, err := rt.Stream(c, router.RoleExecutor, llm.StreamRequest{
			Route: "anthropic/m", MaxTokens: 4000, ProjectID: router.RunProjectID(sid, fmt.Sprint(n)),
			Messages: []llm.Message{{Role: "user", Content: "hi"}},
		}, b, nil)
		return "ok", cost, "", err
	})
	if rt, err = router.New(st, gw); err != nil {
		t.Fatal(err)
	}
	s, _ := e.SaveSchedule(Schedule{Title: "a", Prompt: "b", IntervalMinutes: 60, BudgetUSD: 0.10})
	for i := 0; i < 5; i++ {
		if got, err := e.TriggerNow(context.Background(), s.ID); err != nil || got.LastStatus != "done" {
			t.Fatalf("run %d stopped by earlier runs: %+v %v", i+1, got, err)
		}
	}
	e.DeleteSchedule(s.ID)
	_, _ = e.CreateGoal("g", "o", []string{"1", "2", "3", "4", "5", "6", "7", "8"}, 0.40, "")
	for i := 0; i < 8; i++ {
		e.tickWait()
	}
	// 0.40 pays for 6 waves of $0.06; double counting used to stop it after about half.
	if g := theGoal(t, e); g.CompletedWaves != 6 || g.SpentUSD > 0.40 || g.Status != "paused_owner" {
		t.Fatalf("goal: waves=%d spent=%v status=%s note=%s", g.CompletedWaves, g.SpentUSD, g.Status, g.LastNote)
	}
}

func TestUnreadableStateIsReportedAndKept(t *testing.T) {
	e, r, st, dir := newEngine(t, okRun)
	p := filepath.Join(dir, "state", pulseStateFile)
	if err := os.WriteFile(p, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(st, r, dir, dir); err == nil {
		t.Fatal("New must report unreadable state")
	}
	if e.Reload() == nil {
		t.Fatal("Reload must report unreadable state")
	}
	if _, err := e.CreateGoal("g", "o", nil, 0, ""); err == nil {
		t.Fatal("saving over unreadable state must fail")
	}
	if got, _ := os.ReadFile(p); string(got) != "{broken" {
		t.Fatalf("file overwritten: %q", got)
	}
}
