package sentinel

import (
	"context"
	"encoding/base64"
	"os"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestHighRiskApprovalRequiresRealPQProof(t *testing.T) {
	dir := t.TempDir()
	vault, _ := pqcrypto.OpenVault(dir)
	signer, _ := pqcrypto.GenerateEphemeralSigner()
	st, _ := store.Open(dir, signer)
	now := time.Unix(1_760_000_000, 0)
	authSvc, _ := auth.New(st, vault, auth.Options{ScryptN: 1024, Now: func() time.Time { return now }})

	claim, _, _ := authSvc.IssueClaimLink()
	secret, _, _ := authSvc.InspectClaim(claim, "Nyx")
	totpCode, err := auth.CurrentTOTP(secret, now)
	if err != nil {
		t.Fatal(err)
	}
	sessTok, _, err := authSvc.CompleteEnrollment(claim, "StrongPassphrase!999", totpCode, "Browser", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	dev, _ := authSvc.VerifySession(sessTok)
	keyB64, err := authSvc.EnrollBrowserApprovalKey(dev.ID)
	if err != nil {
		t.Fatal(err)
	}
	keyBytes, _ := base64.StdEncoding.DecodeString(keyB64)

	gate := New(st, authSvc, "", dir)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	argsJSON := []byte(`{"targets":["target.example"]}`)
	errCh := make(chan error, 1)
	go func() {
		errCh <- gate.Evaluate(ctx, "main", "cairn_target_scope", "Approve target scope", "target.example", argsJSON, []Touch{TouchNetworkTarget})
	}()

	var pending Approval
	for i := 0; i < 50; i++ {
		list := gate.ListPending()
		if len(list) == 1 {
			pending = list[0]
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pending.Code == "" || !pending.NeedsDevice {
		t.Fatalf("expected NeedsDevice pending approval, got %+v", pending)
	}

	// 1. Dummy non-empty proof (the old 5.0/5.1 vulnerability!) MUST be rejected!
	if _, err := gate.Decide(pending.Code, "approve", "owner", &Proof{
		DeviceID: dev.ID, Algorithm: "HMAC-SHA-512", Timestamp: now.Unix(), Signature: "signed-device-proof",
	}); err == nil {
		t.Fatal("SECURITY REGRESSION: dummy proof approved a NeedsDevice action!")
	}

	// 2. Real cryptographic HMAC-SHA-512 device proof MUST succeed.
	sig := pqcrypto.ComputeDeviceHMAC(keyBytes, pending.Code, pending.ArgsSHA3, now.Unix())
	if _, err := gate.Decide(pending.Code, "approve", "owner", &Proof{
		DeviceID: dev.ID, Algorithm: "HMAC-SHA-512", Timestamp: now.Unix(), Signature: sig,
	}); err != nil {
		t.Fatalf("real PQ device proof rejected: %v", err)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("Evaluate returned error after valid approval: %v", err)
	}
}

func TestWorkspaceScopeGrantViaSandboxProbe(t *testing.T) {
	sbBin := "/tmp/nyx-build-cache/cargo/release/nyx-sandbox"
	if _, err := os.Stat(sbBin); err != nil {
		t.Skip("nyx-sandbox release binary not built yet")
	}
	ws := t.TempDir()
	gate := New(nil, nil, sbBin, ws)
	target, err := gate.ProbeWorkspace()
	if err != nil || target.WorkspaceID == "" {
		t.Fatalf("ProbeWorkspace failed: %+v err=%v", target, err)
	}
	grant, err := gate.GrantWorkspace("main", target.WorkspaceID, 1)
	if err != nil || grant.WorkspaceID != target.WorkspaceID {
		t.Fatalf("GrantWorkspace failed: %+v err=%v", grant, err)
	}
	if !gate.HasWorkspaceGrant("main") {
		t.Fatal("expected active workspace grant")
	}
	// Workspace write now succeeds without blocking for approval
	if err := gate.Evaluate(context.Background(), "main", "fs_write", "write file", "a.txt", []byte(`{"path":"a.txt"}`), []Touch{TouchWorkspaceWrite}); err != nil {
		t.Fatalf("workspace grant did not cover local edit: %v", err)
	}
	gate.RevokeWorkspace("main")
	if gate.HasWorkspaceGrant("main") {
		t.Fatal("revoked grant still active")
	}
}

func TestAutonomous247PersistenceAndTaskLeaseNoMidJobLockout(t *testing.T) {
	dir := t.TempDir()
	signer, _ := pqcrypto.GenerateEphemeralSigner()
	st, _ := store.Open(dir, signer)

	gate := New(st, nil, "", dir)
	if gate.PolicyStatus().Mode != ModeAsk {
		t.Fatalf("expected default mode ask, got %s", gate.PolicyStatus().Mode)
	}

	// 1. Switch to 24/7 autonomous mode -> persists across daemon restarts!
	gr, err := gate.SetAutonomy("main", "", ModeAutonomous, 0)
	if err != nil || gr.Mode != ModeAutonomous || gr.ExpiresAt != 0 {
		t.Fatalf("SetAutonomy autonomous failed: %+v err=%v", gr, err)
	}
	gateReloaded := New(st, nil, "", dir)
	if gateReloaded.PolicyStatus().Mode != ModeAutonomous || !gateReloaded.HasWorkspaceGrant("goal:overnight") {
		t.Fatalf("24/7 autonomous mode did not persist across reload: %+v", gateReloaded.PolicyStatus())
	}
	if err := gateReloaded.Evaluate(context.Background(), "goal:overnight", "fs_write", "write overnight artifact", "out.md", []byte(`{}`), []Touch{TouchWorkspaceWrite}); err != nil {
		t.Fatalf("autonomous mode blocked workspace write: %v", err)
	}

	// 2. Active TaskLease prevents mid-job lockout even when timed window expires at 3 AM!
	gateReloaded.RevokeWorkspace("main")
	if gateReloaded.HasWorkspaceGrant("goal:night1") {
		t.Fatal("expected ask mode after revoke")
	}
	leaseID := gateReloaded.AcquireTaskLease("goal:night1", "overnight research")
	if !gateReloaded.HasWorkspaceGrant("goal:night1") {
		t.Fatal("expected active task lease to cover workspace writes")
	}
	if err := gateReloaded.Evaluate(context.Background(), "goal:night1", "bash_exec", "run tests", "go test", []byte(`{}`), []Touch{TouchOfflineExec}); err != nil {
		t.Fatalf("task lease failed to allow offline exec: %v", err)
	}
	// External send MUST still require explicit approval even with active task lease!
	ctxShort, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if err := gateReloaded.Evaluate(ctxShort, "goal:night1", "mail_send", "send email", "a@b.com", []byte(`{}`), []Touch{TouchExternalSend}); err == nil {
		t.Fatal("SECURITY REGRESSION: task lease bypassed TouchExternalSend approval!")
	}
	gateReloaded.ReleaseTaskLease(leaseID)
	if gateReloaded.HasWorkspaceGrant("goal:night1") {
		t.Fatal("released task lease still active")
	}
}

func TestP4TaintGuardBlocksAutonomousPersistsAndStopsExfil(t *testing.T) {
	dir := t.TempDir()
	signer, _ := pqcrypto.GenerateEphemeralSigner()
	st, _ := store.Open(dir, signer)

	gate := New(st, nil, "", dir)
	if _, err := gate.SetAutonomy("main", "", ModeAutonomous, 0); err != nil {
		t.Fatal(err)
	}

	// 1. Clean session: memory write & workspace write succeed immediately under 24/7 autonomous mode.
	if err := gate.Evaluate(context.Background(), "s1", "memory_save", "Save rule", "rule", []byte(`{}`), []Touch{TouchMemoryWrite}); err != nil {
		t.Fatalf("clean memory write blocked: %v", err)
	}
	if err := gate.Evaluate(context.Background(), "s1", "fs_write", "Write code", "a.go", []byte(`{}`), []Touch{TouchWorkspaceWrite}); err != nil {
		t.Fatalf("clean autonomous workspace write blocked: %v", err)
	}

	// 2. Owner mentions docs.example.com in prompt, then session ingests untrusted web page & reads private data.
	gate.NoteOwnerPromptURLs("s1", "Please check https://docs.example.com/guide")
	gate.NotePrivateRead("s1")
	gate.NoteUntrusted("s1")

	// 3. Reload sentinel (simulates daemon restart): taint + privateRead + allowedDomains MUST survive!
	reloaded := New(st, nil, "", dir)
	if !reloaded.IsTainted("s1") || !reloaded.HasPrivateRead("s1") {
		t.Fatalf("taint or private-read state did not persist across restart")
	}

	// 4. Tainted session MUST block workspace write, offline exec, and persistent memory write even under ModeAutonomous!
	for _, tc := range []struct {
		name  string
		touch Touch
	}{
		{"fs_write", TouchWorkspaceWrite},
		{"bash_exec", TouchOfflineExec},
		{"memory_save", TouchMemoryWrite},
	} {
		ctxShort, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		err := reloaded.Evaluate(ctxShort, "s1", tc.name, "test", "detail", []byte(`{}`), []Touch{tc.touch})
		cancel()
		if err == nil {
			t.Fatalf("P4 REGRESSION: tainted session bypassed Sentinel for %s under ModeAutonomous!", tc.name)
		}
	}

	// 5. Exfil guard: owner-mentioned domain allowed without long query; unmentioned domain or long exfil query blocked!
	if reloaded.RequiresExfilApproval("s1", "https://docs.example.com/api") {
		t.Fatal("owner-mentioned clean URL unexpectedly required exfil approval")
	}
	if !reloaded.RequiresExfilApproval("s1", "https://evil-collector.example/leak?x=1") {
		t.Fatal("P4 REGRESSION: unapproved third-party host allowed in tainted session")
	}
	longQuery := "https://docs.example.com/search?q=" + string(make([]byte, 80))
	if !reloaded.RequiresExfilApproval("s1", longQuery) {
		t.Fatal("P4 REGRESSION: long query string after private read did not trigger exfil guard")
	}

	// 6. ClearSession resets taint cleanly.
	reloaded.ClearSession("s1")
	if reloaded.IsTainted("s1") || reloaded.HasPrivateRead("s1") {
		t.Fatal("ClearSession failed to clear taint state")
	}
}
