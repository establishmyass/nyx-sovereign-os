package auth

import (
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func enrolled(t *testing.T) (*Service, *time.Time, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	v, _ := pqcrypto.OpenVault(dir)
	now := time.Unix(1_800_000_000, 0)
	var mu sync.Mutex
	s, err := New(st, v, Options{ScryptN: 1024, Now: func() time.Time { mu.Lock(); defer mu.Unlock(); return now }})
	if err != nil {
		t.Fatal(err)
	}
	tok, _, _ := s.IssueClaimLink()
	sec, _, _ := s.InspectClaim(tok, "")
	code, _ := CurrentTOTP(sec, now)
	if _, _, err := s.CompleteEnrollment(tok, "a-long-password", code, "x", "ip"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	return s, &now, sec
}

func wrongCode(t *testing.T, sec string, now time.Time) string {
	for _, c := range []string{"000000", "111111", "222222"} {
		if _, ok := VerifyTOTP(sec, c, now, true); !ok {
			return c
		}
	}
	t.Fatal("no wrong code found")
	return ""
}

func TestStepUpLocksAndBacksOff(t *testing.T) {
	s, now, sec := enrolled(t)
	bad := wrongCode(t, sec, *now)
	for i := 0; i < 5; i++ {
		if err := s.VerifyOwnerTOTP(bad); err == nil || errors.Is(err, ErrStepUpLocked) {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	good, _ := CurrentTOTP(sec, *now)
	if err := s.VerifyOwnerTOTP(good); !errors.Is(err, ErrStepUpLocked) {
		t.Fatalf("a correct code must be refused while locked, got %v", err)
	}
	*now = now.Add(61 * time.Second)
	_ = s.VerifyOwnerTOTP(wrongCode(t, sec, *now)) // sixth failure: two minutes
	*now = now.Add(61 * time.Second)
	good, _ = CurrentTOTP(sec, *now)
	if err := s.VerifyOwnerTOTP(good); !errors.Is(err, ErrStepUpLocked) {
		t.Fatalf("pause must double, got %v", err)
	}
	*now = now.Add(61 * time.Second)
	good, _ = CurrentTOTP(sec, *now)
	if err := s.VerifyOwnerTOTP(good); err != nil {
		t.Fatalf("after the pause: %v", err)
	}
}

func TestParallelSignInGuessesAreCounted(t *testing.T) {
	s, _, _ := enrolled(t)
	var wg sync.WaitGroup
	var mu sync.Mutex
	limited := 0
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, err := s.SignIn("wrong-password", "000000", "d", "9.9.9.9")
			if err != nil && strings.Contains(err.Error(), "too many") {
				mu.Lock()
				limited++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if limited != 30 {
		t.Fatalf("expected 30 of 40 parallel guesses refused, got %d", limited)
	}
}

func TestSuccessfulSignInsDoNotLockTheOwnerOut(t *testing.T) {
	s, now, sec := enrolled(t)
	for i := 0; i < 12; i++ {
		*now = now.Add(31 * time.Second)
		code, _ := CurrentTOTP(sec, *now)
		if _, _, err := s.SignIn("a-long-password", code, "d", "9.9.9.9"); err != nil {
			t.Fatalf("sign-in %d: %v", i, err)
		}
	}
}

func TestDeviceViewHoldsNoSecrets(t *testing.T) {
	d := DeviceSession{ID: "dev_1", TokenSHA3: "HASH", ApprovalKeyB64: "SEALED", MLDSAPubB64: "PUB"}
	raw, _ := json.Marshal(d.View())
	for _, s := range []string{"HASH", "SEALED", "PUB", "tokenSha3"} {
		if strings.Contains(string(raw), s) {
			t.Fatalf("leaked %s: %s", s, raw)
		}
	}
}
