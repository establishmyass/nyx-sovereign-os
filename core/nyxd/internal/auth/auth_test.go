package auth

import (
	"crypto/sha512"
	"encoding/base64"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestEnrollmentSignInPQApprovalAndRestoreRevocation(t *testing.T) {
	dir := t.TempDir()
	vault, err := pqcrypto.OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_760_000_000, 0)
	svc, err := New(st, vault, Options{ScryptN: 1024, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}

	claim, _, err := svc.IssueClaimLink()
	if err != nil {
		t.Fatal(err)
	}
	secret, _, err := svc.InspectClaim(claim, "Nyx Test")
	if err != nil {
		t.Fatal(err)
	}
	code, err := computeTOTP(secret, now.Unix()/30, sha512.New)
	if err != nil {
		t.Fatal(err)
	}
	sessTok, recovery, err := svc.CompleteEnrollment(claim, "StrongPQPassphrase!2026", code, "Workstation", "127.0.0.1")
	if err != nil || len(recovery) != 10 {
		t.Fatalf("enrollment failed: len=%d err=%v", len(recovery), err)
	}
	dev, ok := svc.VerifySession(sessTok)
	if !ok {
		t.Fatal("enrolled session did not verify")
	}

	// Browser HMAC-SHA-512 approval key enrollment & cryptographic verification
	rawKeyB64, err := svc.EnrollBrowserApprovalKey(dev.ID)
	if err != nil {
		t.Fatal(err)
	}
	rawKey, _ := base64.StdEncoding.DecodeString(rawKeyB64)
	argsHash := pqcrypto.Sum512Hex([]byte(`{"targets":["target.example"]}`))
	sig := pqcrypto.ComputeDeviceHMAC(rawKey, "Q1W2E3", argsHash, now.Unix())

	if err := svc.VerifyApprovalProof(dev.ID, "Q1W2E3", argsHash, now.Unix(), "HMAC-SHA-512", sig); err != nil {
		t.Fatalf("valid HMAC-SHA-512 proof rejected: %v", err)
	}
	if err := svc.VerifyApprovalProof(dev.ID, "Q1W2E3", argsHash, now.Unix(), "HMAC-SHA-512", "dummy-proof"); err == nil {
		t.Fatal("dummy proof accepted")
	}

	// Sign-in with recovery code works once, fails second time
	tok2, _, err := svc.SignIn("StrongPQPassphrase!2026", recovery[0], "BackupLaptop", "127.0.0.2")
	if err != nil || tok2 == "" {
		t.Fatalf("recovery sign-in failed: %v", err)
	}
	if _, _, err := svc.SignIn("StrongPQPassphrase!2026", recovery[0], "Replay", "127.0.0.2"); err == nil {
		t.Fatal("reused recovery code succeeded")
	}

	// Restore revokes EVERY prior session
	if err := svc.RevokeAllOnRestore(); err != nil {
		t.Fatal(err)
	}
	if _, ok := svc.VerifySession(sessTok); ok {
		t.Fatal("pre-restore session survived restore")
	}
	if _, ok := svc.VerifySession(tok2); ok {
		t.Fatal("pre-restore session 2 survived restore")
	}
}
