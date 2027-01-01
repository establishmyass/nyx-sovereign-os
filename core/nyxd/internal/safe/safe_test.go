package safe

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestPersonalSafePQSealingAndBlindFillBoundaries(t *testing.T) {
	home := t.TempDir()
	vault, err := pqcrypto.OpenVault(home)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(home, nil)
	if err != nil {
		t.Fatal(err)
	}
	sf, err := New(st, vault)
	if err != nil {
		t.Fatal(err)
	}

	totpSec, err := auth.GenerateTOTPSecret()
	if err != nil {
		t.Fatal(err)
	}

	login, err := sf.Save(SaveRequest{
		Kind: KindLogin, Label: "GitHub Work", Site: "github.com",
		Username: "alice", Password: "SuperSecretLoginPass!99", TOTPSecret: totpSec,
	})
	if err != nil || !login.HasPassword || !login.HasTOTP {
		t.Fatalf("login save failed: %v %+v", err, login)
	}

	card, err := sf.Save(SaveRequest{
		Kind: KindCard, Label: "Company Visa", Holder: "Alice",
		Number: "4111 1111 1111 4242", ExpMonth: "09", ExpYear: "2029", CVC: "987",
	})
	if err != nil || card.Brand != "Visa" || card.Last4 != "4242" || !card.HasCVC {
		t.Fatalf("card save failed: %v %+v", err, card)
	}

	privNote, err := sf.Save(SaveRequest{
		Kind: KindNote, Label: "Seed Phrase", NoteBody: "TOP_SECRET_SEED_WORDS", AIReadable: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	pubNote, err := sf.Save(SaveRequest{
		Kind: KindNote, Label: "Travel Prefs", NoteBody: "Window seat, vegetarian", AIReadable: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify zero plaintext secrets on disk
	rawDisk, _ := os.ReadFile(filepath.Join(home, "state", safeStateFile))
	for _, secret := range []string{"SuperSecretLoginPass!99", "4111111111114242", "TOP_SECRET_SEED_WORDS", totpSec} {
		if strings.Contains(string(rawDisk), secret) {
			t.Fatalf("plaintext secret %q leaked into safe_items.json!", secret)
		}
	}

	// AI list MUST hide owner-private note!
	aiItems := sf.ListForAI()
	if len(aiItems) != 3 {
		t.Fatalf("expected 3 AI-visible items (login, card, aiReadable note), got %d", len(aiItems))
	}
	for _, it := range aiItems {
		if it.ID == privNote.ID {
			t.Fatal("owner-private note leaked into ListForAI!")
		}
	}
	if _, err := sf.ReadNoteForAI(privNote.ID); err == nil {
		t.Fatal("ReadNoteForAI must deny owner-private note")
	}
	gotPub, err := sf.ReadNoteForAI(pubNote.ID)
	if err != nil || gotPub != "Window seat, vegetarian" {
		t.Fatalf("ReadNoteForAI failed on authorized note: %v %q", err, gotPub)
	}

	// Owner can read private note & generate live 6-digit TOTP
	gotPriv, err := sf.ReadOwnerNote(privNote.ID)
	if err != nil || gotPriv != "TOP_SECRET_SEED_WORDS" {
		t.Fatalf("ReadOwnerNote failed: %v", err)
	}
	code, rem, err := sf.GenerateOwnerTOTP(login.ID, time.Now())
	if err != nil || len(code) != 6 || rem <= 0 || rem > 30 {
		t.Fatalf("GenerateOwnerTOTP failed: code=%q rem=%d err=%v", code, rem, err)
	}
	u, pw, liveCode, err := sf.ResolveLoginSecret(login.ID)
	if err != nil || u != "alice" || pw != "SuperSecretLoginPass!99" || len(liveCode) != 6 {
		t.Fatalf("ResolveLoginSecret failed: %v", err)
	}
}
