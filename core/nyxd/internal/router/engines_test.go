package router

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func newTestRouter(t *testing.T) (*Router, *llm.Gateway, *store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	vault, err := pqcrypto.OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	gw := llm.NewGateway(vault)
	rt, err := New(st, gw)
	if err != nil {
		t.Fatal(err)
	}
	return rt, gw, st, dir
}

func TestPatchConfigChangesOnlyGivenFields(t *testing.T) {
	rt, gw, st, _ := newTestRouter(t)
	limit, effort := 2.5, "high"
	if err := rt.PatchConfig(map[Role]string{RolePlanner: "mock/p", RoleExecutor: "mock/e"}, &limit, &effort); err != nil {
		t.Fatal(err)
	}
	low := "low"
	if err := rt.PatchConfig(nil, nil, &low); err != nil {
		t.Fatal(err)
	}
	c := rt.Config()
	if c.ReasoningEffort != "low" || c.DailyLimitUSD != 2.5 || c.Routes[RolePlanner] != "mock/p" || c.Routes[RoleExecutor] != "mock/e" {
		t.Fatalf("effort patch touched other fields: %+v", c)
	}
	if err := rt.PatchConfig(map[Role]string{RoleExecutor: "mock/e2", RolePlanner: " "}, nil, nil); err != nil {
		t.Fatal(err)
	}
	zero := 0.0
	if err := rt.PatchConfig(nil, &zero, nil); err != nil {
		t.Fatal(err)
	}
	neg := -1.0
	if err := rt.PatchConfig(map[Role]string{RoleExecutor: "mock/bad"}, &neg, nil); err == nil {
		t.Fatal("negative limit accepted")
	}
	rt2, err := New(st, gw)
	if err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]Config{"memory": rt.Config(), "disk": rt2.Config()} {
		if c.ReasoningEffort != "low" || c.DailyLimitUSD != 0 || c.Routes[RolePlanner] != "mock/p" || c.Routes[RoleExecutor] != "mock/e2" {
			t.Fatalf("%s: unexpected merged config: %+v", name, c)
		}
	}
}

func TestReloadReadsRestoredLedgerAndNeverOverwritesUnreadableOne(t *testing.T) {
	rt, gw, st, dir := newTestRouter(t)
	other, err := New(st, gw)
	if err != nil {
		t.Fatal(err)
	}
	if err := other.UpdateConfig(map[Role]string{RoleExecutor: "mock/restored"}, 7); err != nil {
		t.Fatal(err)
	}
	if err := rt.Reload(); err != nil {
		t.Fatal(err)
	}
	if c := rt.Config(); c.Routes[RoleExecutor] != "mock/restored" || c.DailyLimitUSD != 7 {
		t.Fatalf("Reload kept the old config: %+v", c)
	}

	p := filepath.Join(dir, "state", ledgerStateFile)
	if err := os.WriteFile(p, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rt.Reload(); err == nil {
		t.Fatal("unreadable ledger must be reported")
	}
	if err := rt.UpdateConfig(nil, 1); err == nil {
		t.Fatal("save over an unreadable ledger must fail")
	}
	if got, _ := os.ReadFile(p); string(got) != "{broken" {
		t.Fatalf("unreadable ledger was overwritten: %q", got)
	}
	if _, err := New(st, gw); err == nil {
		t.Fatal("New must refuse an unreadable ledger")
	}
}

func TestAbortedStreamReturnsSettledCost(t *testing.T) {
	rt, gw, _, _ := newTestRouter(t)
	gw.RegisterDriver("anthropic", func(_ context.Context, _ llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
		onEvent(llm.StreamEvent{Type: "text-delta", Delta: strings.Repeat("x", 3000)})
		return llm.CompleteResult{}, errors.New("connection reset")
	})
	req := llm.StreamRequest{Route: "anthropic/m", MaxTokens: 1000, ProjectID: "s#r1", Messages: []llm.Message{{Role: "user", Content: "hi"}}}
	for _, limit := range []float64{1, 0} { // with and without a spend hold
		before := rt.ProjectSpentUSD("s#r1")
		_, cost, err := rt.Stream(context.Background(), RoleExecutor, req, limit, nil)
		if err == nil || cost <= 0 {
			t.Fatalf("limit %v: aborted stream must report its cost, got %v (err %v)", limit, cost, err)
		}
		if booked := rt.ProjectSpentUSD("s#r1") - before; booked < cost*0.999 || booked > cost*1.001 {
			t.Fatalf("limit %v: caller saw %v, ledger booked %v", limit, cost, booked)
		}
	}
	if s := rt.DailySummary(); s.ActiveHolds != 0 {
		t.Fatalf("leaked holds: %+v", s)
	}
}

func TestRunProjectIDGivesEveryRunItsOwnCap(t *testing.T) {
	rt, gw, _, _ := newTestRouter(t)
	gw.RegisterDriver("anthropic", func(_ context.Context, q llm.StreamRequest, _ func(llm.StreamEvent)) (llm.CompleteResult, error) {
		return llm.CompleteResult{Text: "x", RouteUsed: q.Route, Usage: llm.Usage{InputTokens: 10000, OutputTokens: 2000}}, nil // $0.06
	})
	call := func(project string) error {
		_, _, err := rt.Stream(context.Background(), RoleExecutor, llm.StreamRequest{
			Route: "anthropic/m", MaxTokens: 1000, ProjectID: project, Messages: []llm.Message{{Role: "user", Content: "hi"}},
		}, 0.10, nil)
		return err
	}
	for _, run := range []string{"r1", "r2", "r3", "r4"} {
		if err := call(RunProjectID("pulse:x", run)); err != nil {
			t.Fatalf("run %s blocked by earlier runs: %v", run, err)
		}
	}
	if err := call(RunProjectID("pulse:x", "r1")); err != nil {
		t.Fatal(err)
	}
	if err := call(RunProjectID("pulse:x", "r1")); err == nil {
		t.Fatal("the cap must still stop a single run")
	}
}
