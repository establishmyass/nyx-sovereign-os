package sentinel

import (
	"context"
	"errors"
	"testing"
	"time"
)

func short(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	t.Cleanup(cancel)
	return ctx
}

var localWork = []Touch{TouchWorkspaceWrite, TouchOfflineExec}

func TestRevokeEndsInFlightLease(t *testing.T) {
	g := New(nil, nil, "", t.TempDir())
	if _, err := g.SetAutonomy("main", "", ModeWindow, 1); err != nil {
		t.Fatal(err)
	}
	g.AcquireTaskLease("main", "turn")
	if err := g.Evaluate(short(t), "main", "fs_write", "r", "d", nil, localWork); err != nil {
		t.Fatalf("granted work was blocked: %v", err)
	}
	g.RevokeWorkspace("main")
	if g.HasWorkspaceGrant("main") {
		t.Fatal("lease survived the owner's revocation")
	}
	if err := g.Evaluate(short(t), "main", "fs_write", "r", "d", nil, localWork); err == nil {
		t.Fatal("write ran without approval after revocation")
	}
}

func TestLeaseCannotRenewItself(t *testing.T) {
	g := New(nil, nil, "", t.TempDir())
	_, _ = g.SetAutonomy("main", "", ModeWindow, 1)
	g.AcquireTaskLease("main", "turn 1")
	g.policy.ExpiresAt = time.Now().Add(-time.Second).UnixMilli()
	g.workScopes = map[string]WorkScopeGrant{}
	if !g.HasWorkspaceGrant("main") {
		t.Fatal("running turn must keep its lease past the window")
	}
	if g.HasPolicyGrant("main") {
		t.Fatal("a lease must not count as a grant for the next turn")
	}
}

func TestFileTaintGatesExfiltrationButNotLocalWork(t *testing.T) {
	g := New(nil, nil, "", t.TempDir())
	_, _ = g.SetAutonomy("goal", "", ModeAutonomous, 0)
	if g.RequiresExfilApproval("goal", "https://evil.example/?d=x") {
		t.Fatal("clean session must not be gated")
	}
	g.NoteUntrustedFile("goal")
	if !g.RequiresExfilApproval("goal", "https://evil.example/?d=x") {
		t.Fatal("URL from a session that read an unproven file must need approval")
	}
	if err := g.Evaluate(short(t), "goal", "memory_save", "r", "d", nil, []Touch{TouchMemoryWrite}); err == nil {
		t.Fatal("memory write from file-tainted session must need approval")
	}
	if err := g.Evaluate(short(t), "goal", "bash_exec", "r", "d", nil, localWork); err != nil {
		t.Fatalf("autonomous local work must keep running: %v", err)
	}
	g.NoteUntrusted("goal") // web or mail content: full taint
	if err := g.Evaluate(short(t), "goal", "bash_exec", "r", "d", nil, localWork); err == nil {
		t.Fatal("full taint must gate local work too")
	}
}

func TestStoppedRunWithdrawsItsApproval(t *testing.T) {
	g := New(nil, nil, "", t.TempDir())
	resolved := 0
	g.SetEventSink(func(kind string, _ any) {
		if kind == "approval-resolved" {
			resolved++
		}
	})
	err := g.Evaluate(short(t), "main", "fs_write", "r", "d", nil, localWork)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if p := g.ListPending(); len(p) != 0 || resolved != 1 {
		t.Fatalf("withdrawn approval still offered: %v resolved=%d", p, resolved)
	}
}

func TestTargetScopeHonours24Hours(t *testing.T) {
	g := New(nil, nil, "", t.TempDir())
	for ask, want := range map[int]int{24: 24, 100: 24, 8: 8, 0: 1} {
		gr := g.GrantTargetScope("p", []string{"x"}, "", ask)
		if got := time.Until(time.UnixMilli(gr.ExpiresAt)).Hours(); got < float64(want)-0.1 || got > float64(want)+0.1 {
			t.Fatalf("asked %dh, want %dh, got %.1fh", ask, want, got)
		}
	}
}
