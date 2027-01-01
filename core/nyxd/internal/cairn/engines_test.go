package cairn

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

type rig struct {
	b    *Board
	d    *Dispatcher
	home string
	st   *store.Store

	mu  sync.Mutex
	now time.Time
}

func (r *rig) advance(d time.Duration) { r.mu.Lock(); r.now = r.now.Add(d); r.mu.Unlock() }

func (r *rig) tick() { r.d.Tick(context.Background()); r.d.WaitIdle() }

func newRig(t *testing.T, sandbox string, f func(context.Context, llm.StreamRequest) (llm.CompleteResult, error)) *rig {
	t.Helper()
	h := t.TempDir()
	v, err := pqcrypto.OpenVault(h)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(h, nil)
	if err != nil {
		t.Fatal(err)
	}
	gw := llm.NewGateway(v)
	rt, err := router.New(st, gw)
	if err != nil {
		t.Fatal(err)
	}
	if err := rt.UpdateConfig(map[router.Role]string{router.RolePlanner: "mock/p", router.RoleCairnWorker: "mock/w"}, 0); err != nil {
		t.Fatal(err)
	}
	gw.RegisterDriver("mock", func(ctx context.Context, q llm.StreamRequest, _ func(llm.StreamEvent)) (llm.CompleteResult, error) {
		return f(ctx, q)
	})
	b, err := NewBoard(st)
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{b: b, home: h, st: st, now: time.Now()}
	b.now = func() time.Time { r.mu.Lock(); defer r.mu.Unlock(); return r.now }
	eg, err := egress.New("localhost:0", st)
	if err != nil {
		t.Fatal(err)
	}
	r.d = NewDispatcher(b, rt, eg, sentinel.New(st, nil, "", h), sandbox, h)
	t.Cleanup(func() { r.d.Stop(); _ = eg.Close() })
	return r
}

func (r *rig) project(t *testing.T, bootstrap bool) string {
	t.Helper()
	p, err := r.b.CreateProject(CreateProjectRequest{Title: "t", Origin: "o", Goal: "g", BootstrapEnabled: &bootstrap})
	if err != nil {
		t.Fatal(err)
	}
	return p.ID
}

func (r *rig) get(t *testing.T, id string) Project {
	t.Helper()
	p, ok := r.b.GetProject(id)
	if !ok {
		t.Fatal("project missing")
	}
	return p
}

func isPlanner(q llm.StreamRequest) bool { return strings.Contains(q.SystemPrompt, "Reasoner") }

// fakeSandbox prints the JSON of nyx-sandbox exec, which exits 0 even if the command failed. Each call appends to <dir>/log.
func fakeSandbox(t *testing.T, script string) (bin, log string) {
	t.Helper()
	dir := t.TempDir()
	bin, log = filepath.Join(dir, "sb"), filepath.Join(dir, "log")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho x >> '"+log+"'\nn=$(wc -l < '"+log+"')\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin, log
}

func TestProofNeedsExitZeroAndIndependentRerun(t *testing.T) {
	const good = `echo '{"ok":true,"exit_code":0,"timed_out":false,"stdout":"uid=0(root)","stderr":""}'`
	const fail = `echo '{"ok":false,"exit_code":127,"timed_out":false,"stdout":"uid=0(root)","stderr":"not found"}'`
	for name, tc := range map[string]struct {
		script, answer string
		want           bool
		runs           int
	}{
		"proven":          {good, `"proofCommand":"id","proofExpect":"uid=0"`, true, 2},
		"failed command":  {fail, `"proofCommand":"id"`, false, 1},
		"timed out":       {`echo '{"ok":false,"exit_code":0,"timed_out":true,"stdout":"uid=0(root)"}'`, `"proofCommand":"id"`, false, 1},
		"no sandbox JSON": {`echo 'sh: id: not found'`, `"proofCommand":"id"`, false, 1},
		"sandbox error":   {`exit 1`, `"proofCommand":"id"`, false, 1},
		"only works once": {`if [ "$n" -gt 1 ]; then ` + fail + `; else ` + good + `; fi`, `"proofCommand":"id"`, false, 2},
		"no output":       {`echo '{"ok":true,"exit_code":0,"timed_out":false,"stdout":""}'`, `"proofCommand":"id"`, false, 2},
		"wrong output":    {good, `"proofCommand":"id","proofExpect":"uid=1000"`, false, 2},
		"never ran it":    {good, `"proofCommand":"whoami"`, false, 1},
		"names no proof":  {good, `"severity":"critical"`, false, 1},
	} {
		t.Run(name, func(t *testing.T) {
			sb, log := fakeSandbox(t, tc.script)
			r := newRig(t, sb, func(_ context.Context, q llm.StreamRequest) (llm.CompleteResult, error) {
				if isPlanner(q) {
					return llm.CompleteResult{}, errors.New("planner not used here")
				}
				if len(q.Messages) == 1 {
					return llm.CompleteResult{ToolCalls: []llm.ToolCall{{ID: "1", Name: "sandbox_exec", Arguments: json.RawMessage(`{"command":"id"}`)}}}, nil
				}
				return llm.CompleteResult{Text: `{"fact":"RCE confirmed","severity":"critical","goalComplete":true,` + tc.answer + `}`}, nil
			})
			id := r.project(t, true)
			r.tick()
			p := r.get(t, id)
			f := p.Facts[2]
			if f.VerifiedPoC != tc.want || (f.Severity == "critical") != tc.want {
				t.Errorf("verified=%v severity=%s", f.VerifiedPoC, f.Severity)
			}
			if runs, _ := os.ReadFile(log); len(runs)/2 != tc.runs {
				t.Errorf("command ran %d times, want %d", len(runs)/2, tc.runs)
			}
			if p.Status != StatusActive || !f.GoalClaim {
				t.Errorf("a worker's claim must not close the project: %s", p.Status)
			}
		})
	}
}

func TestOnlyReasonerClosesProjectAndMustCiteFacts(t *testing.T) {
	proving := `["origin","f999"]`
	var seen string
	r := newRig(t, "", func(_ context.Context, q llm.StreamRequest) (llm.CompleteResult, error) {
		if isPlanner(q) {
			seen = q.Messages[0].Content
			return llm.CompleteResult{Text: `{"completed":true,"provingFacts":` + proving + `,"summary":"done"}`}, nil
		}
		return llm.CompleteResult{Text: `{"fact":"x","goalComplete":true}`}, nil
	})
	id := r.project(t, true)
	r.tick()
	r.tick()
	if p := r.get(t, id); p.Status != StatusActive || p.LastReasonError == "" {
		t.Fatalf("completion without a real fact accepted: %+v", p)
	}
	if !strings.Contains(seen, "UNVERIFIED") || !strings.Contains(seen, "confirm independently") {
		t.Fatalf("the reasoner does not see that the claim is unverified:\n%s", seen)
	}
	proving = `["f001"]`
	r.advance(time.Minute)
	r.tick()
	if p := r.get(t, id); p.Status != StatusCompleted {
		t.Fatalf("status %s: %s", p.Status, p.LastReasonError)
	}
}

func TestReasonLeaseIsKeptAliveDuringSlowPlanning(t *testing.T) {
	var live, peak atomic.Int32
	release := make(chan struct{})
	r := newRig(t, "", func(_ context.Context, q llm.StreamRequest) (llm.CompleteResult, error) {
		if !isPlanner(q) {
			return llm.CompleteResult{Text: `{"fact":"x"}`}, nil
		}
		peak.Store(max(peak.Load(), live.Add(1)))
		<-release
		live.Add(-1)
		return llm.CompleteResult{Text: `{"intents":[{"from":["origin"],"description":"next"}]}`}, nil
	})
	r.d.heartbeatEvery = time.Millisecond
	id := r.project(t, false)
	r.d.Tick(context.Background())
	for i := 0; i < 6; i++ { // three minutes of planning, the lease lasts one
		r.advance(30 * time.Second)
		want := r.b.nowMs()
		for r.reasonBeat(id) != want {
			time.Sleep(time.Millisecond)
		}
		r.d.Tick(context.Background())
	}
	close(release)
	r.d.WaitIdle()
	if p := r.get(t, id); peak.Load() != 1 || len(p.Intents) != 1 {
		t.Fatalf("planners at once: %d, intents: %d", peak.Load(), len(p.Intents))
	}
}

func (r *rig) reasonBeat(id string) int64 {
	r.b.mu.Lock()
	defer r.b.mu.Unlock()
	if rs := r.b.projects[id].Reason; rs != nil {
		return rs.LastHeartbeatAt
	}
	return 0
}

func TestPlannerErrorsBackOffAndAreRetried(t *testing.T) {
	var calls atomic.Int32
	var failing atomic.Bool
	failing.Store(true)
	r := newRig(t, "", func(_ context.Context, q llm.StreamRequest) (llm.CompleteResult, error) {
		calls.Add(1)
		if failing.Load() {
			return llm.CompleteResult{}, errors.New("503")
		}
		return llm.CompleteResult{Text: `{"intents":[{"from":["origin"],"description":"next"}]}`}, nil
	})
	id := r.project(t, false)
	for i := 0; i < 20; i++ {
		r.tick()
	}
	if calls.Load() != 1 {
		t.Fatalf("no backoff: %d calls", calls.Load())
	}
	for i := 0; i < 400; i++ { // ten minutes of 1.5 s ticks
		r.advance(1500 * time.Millisecond)
		r.tick()
	}
	if n := calls.Load(); n < 5 || n > 8 {
		t.Fatalf("calls in ten minutes: %d", n)
	}
	if p := r.get(t, id); p.LastReasonHash != "" || p.LastReasonError == "" {
		t.Fatalf("a failed pass counted as progress: %+v", p)
	}
	failing.Store(false)
	r.advance(15 * time.Minute)
	r.tick()
	if p := r.get(t, id); len(p.Intents) != 1 || p.ReasonFailures != 0 || p.LastReasonError != "" {
		t.Fatalf("did not recover: %+v", p)
	}
}

func TestPlannerWithoutIdeasStopsUntilHint(t *testing.T) {
	var calls atomic.Int32
	r := newRig(t, "", func(context.Context, llm.StreamRequest) (llm.CompleteResult, error) {
		calls.Add(1)
		return llm.CompleteResult{Text: `{"intents":[]}`}, nil
	})
	id := r.project(t, false)
	for i := 0; i < 50; i++ {
		r.advance(20 * time.Minute)
		r.tick()
	}
	if calls.Load() != maxEmptyPlans {
		t.Fatalf("calls: %d", calls.Load())
	}
	if _, err := r.b.AddHint(id, "look at the login page", "owner"); err != nil {
		t.Fatal(err)
	}
	r.tick()
	if calls.Load() != maxEmptyPlans+1 {
		t.Fatal("a hint must restart planning at once")
	}
}

func TestProviderOutageDoesNotBurnIntents(t *testing.T) {
	var fail error
	r := newRig(t, "", func(_ context.Context, q llm.StreamRequest) (llm.CompleteResult, error) {
		if fail != nil {
			return llm.CompleteResult{}, fail
		}
		return llm.CompleteResult{Text: `{"fact":"found"}`}, nil
	})
	fail = errors.New("502")
	id := r.project(t, true)
	for i := 0; i < 20; i++ { // 30 s outage
		r.tick()
		r.advance(1500 * time.Millisecond)
	}
	if p := r.get(t, id); len(p.Facts) != 2 || p.Intents[0].FailCount > 3 {
		t.Fatalf("facts=%d fails=%d", len(p.Facts), p.Intents[0].FailCount)
	}
	fail = errors.New("MODEL_BUDGET_EXCEEDED: daily limit")
	before := r.get(t, id).Intents[0].FailCount
	for i := 0; i < 10; i++ {
		r.advance(time.Hour)
		r.tick()
	}
	if p := r.get(t, id); p.Intents[0].FailCount != before {
		t.Fatal("a spending limit is not a failure of the intent")
	}
	fail = nil
	r.advance(time.Hour)
	r.tick()
	if p := r.get(t, id); len(p.Facts) != 3 || p.Facts[2].Description != "found" {
		t.Fatalf("%+v", p.Facts)
	}
}

func TestStopAndProjectStopCancelWorkers(t *testing.T) {
	for _, how := range []string{"dispatcher", "project", "reload"} {
		t.Run(how, func(t *testing.T) {
			started := make(chan struct{})
			ended := make(chan error, 1)
			r := newRig(t, "", func(ctx context.Context, _ llm.StreamRequest) (llm.CompleteResult, error) {
				close(started)
				<-ctx.Done() // only cancellation ends this
				ended <- ctx.Err()
				return llm.CompleteResult{}, ctx.Err()
			})
			id := r.project(t, true)
			r.d.Tick(context.Background()) // as the HTTP handlers call it
			<-started
			switch how {
			case "dispatcher":
				begin := time.Now()
				r.d.Stop()
				if took := time.Since(begin); took > stopGrace/2 {
					t.Fatalf("Stop waited %v for a worker it should have cancelled", took)
				}
			case "project":
				if _, err := r.b.SetStatus(id, StatusStopped); err != nil {
					t.Fatal(err)
				}
			case "reload":
				if err := r.b.Reload(); err != nil {
					t.Fatal(err)
				}
			}
			if err := <-ended; !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			r.d.WaitIdle()
			p := r.get(t, id)
			if in := p.Intents[0]; in.Worker != "" || in.FailCount != 0 || in.To != nil {
				t.Fatalf("a cancelled intent must be free and not count as failed: %+v", in)
			}
			if how == "dispatcher" {
				r.tick()
				if p := r.get(t, id); p.Intents[0].Worker != "" {
					t.Fatal("work was started after Stop")
				}
			}
		})
	}
}

func TestTargetScopeReachesWorkers(t *testing.T) {
	var tools atomic.Int32
	r := newRig(t, "", func(_ context.Context, q llm.StreamRequest) (llm.CompleteResult, error) {
		if !isPlanner(q) {
			tools.Store(int32(len(q.Tools)))
		}
		return llm.CompleteResult{Text: `{"fact":"x"}`}, nil
	})
	r.d.SetBrowser(noBrowser{})
	id := r.project(t, true)
	p, err := r.b.SetTargetScope(id, []string{" app.example.com ", "", "app.example.com", "api.example.com"}, "socks")
	if err != nil || fmt.Sprint(p.TargetScope) != "[app.example.com api.example.com]" || p.ViaProxy != "socks" {
		t.Fatalf("%+v %v", p, err)
	}
	again, err := NewBoard(r.st)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := again.GetProject(id); len(got.TargetScope) != 2 {
		t.Fatalf("scope not saved: %+v", got.TargetScope)
	}
	r.d.sentinel.GrantTargetScope(id, p.TargetScope, "", 1)
	r.tick()
	if tools.Load() != 2 {
		t.Fatalf("worker got %d tools, the target browser is missing", tools.Load())
	}
	if p, err = r.b.SetTargetScope(id, nil, ""); err != nil || len(p.TargetScope) != 0 {
		t.Fatalf("clear: %+v %v", p, err)
	}
	if _, err := r.b.SetTargetScope("nope", nil, ""); err == nil {
		t.Fatal("unknown project accepted")
	}
}

type noBrowser struct{}

func (noBrowser) ScopedRecon(context.Context, []string, string, string) (string, error) {
	return "", errors.New("unused")
}

func TestUnreadableProjectsAreReportedAndKept(t *testing.T) {
	r := newRig(t, "", func(context.Context, llm.StreamRequest) (llm.CompleteResult, error) {
		return llm.CompleteResult{}, errors.New("unused")
	})
	r.project(t, false)
	p := filepath.Join(r.home, "state", cairnStateFile)
	if err := os.WriteFile(p, []byte("[{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewBoard(r.st); err == nil || !strings.Contains(err.Error(), cairnStateFile) {
		t.Fatalf("NewBoard: %v", err)
	}
	if r.b.Reload() == nil {
		t.Fatal("Reload must fail")
	}
	if _, err := r.b.CreateProject(CreateProjectRequest{Title: "t", Origin: "o", Goal: "g"}); err == nil {
		t.Fatal("saving over unreadable state must fail")
	}
	if got, _ := os.ReadFile(p); string(got) != "[{broken" {
		t.Fatalf("file overwritten: %q", got)
	}
}
