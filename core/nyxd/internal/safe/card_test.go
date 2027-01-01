package safe

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func newTestSafe(t *testing.T) (*Safe, *pqcrypto.Vault, *store.Store, string) {
	t.Helper()
	home := t.TempDir()
	vault, err := pqcrypto.OpenVault(home)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(home, signer)
	if err != nil {
		t.Fatal(err)
	}
	sf, err := New(st, vault)
	if err != nil {
		t.Fatal(err)
	}
	return sf, vault, st, home
}

// breakDisk makes the state directory unusable (also for root, unlike chmod) and returns the repair.
func breakDisk(t *testing.T, home string) func() {
	t.Helper()
	dir := filepath.Join(home, "state")
	if err := os.Rename(dir, dir+".away"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return func() {
		_ = os.Remove(dir)
		if err := os.Rename(dir+".away", dir); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSafeRollsBackWhenDiskFails(t *testing.T) {
	sf, vault, st, home := newTestSafe(t)
	kept, err := sf.Save(SaveRequest{Kind: KindLogin, Label: "Kept", Site: "example.com", Username: "a", Password: "first-password"})
	if err != nil {
		t.Fatal(err)
	}
	repair := breakDisk(t, home)
	if ok, err := sf.Delete(kept.ID); ok || !errors.Is(err, ErrPersist) {
		t.Fatalf("delete on a broken disk must fail: ok=%v err=%v", ok, err)
	}
	if _, err := sf.Save(SaveRequest{Kind: KindLogin, Label: "New", Site: "example.org", Password: "x"}); !errors.Is(err, ErrPersist) {
		t.Fatalf("create on a broken disk must fail: %v", err)
	}
	if _, err := sf.Save(SaveRequest{ID: kept.ID, Kind: KindLogin, Label: "Renamed", Site: "example.com", Password: "second"}); !errors.Is(err, ErrPersist) {
		t.Fatalf("update on a broken disk must fail: %v", err)
	}
	check := func(s *Safe, when string) {
		t.Helper()
		list := s.ListOwner()
		if len(list) != 1 || list[0].Label != "Kept" {
			t.Fatalf("%s: memory and disk must still hold the one original item, got %+v", when, list)
		}
		if _, pw, _, err := s.ResolveLoginSecret(kept.ID); err != nil || pw != "first-password" {
			t.Fatalf("%s: original secret lost: %q %v", when, pw, err)
		}
	}
	check(sf, "before restart")
	repair()
	again, err := New(st, vault)
	if err != nil {
		t.Fatal(err)
	}
	check(again, "after restart")
	if ok, err := sf.Delete(kept.ID); !ok || err != nil {
		t.Fatalf("delete after repair: %v %v", ok, err)
	}
	if ok, err := sf.Delete(kept.ID); ok || err != nil {
		t.Fatalf("second delete: %v %v", ok, err)
	}
}

func TestSafeSiteTOTPUsesSHA1AndURIParameters(t *testing.T) {
	sf, _, _, _ := newTestSafe(t)
	// RFC 6238 SHA-1 seed "12345678901234567890"; the 8-digit vector at 59 s is 94287082.
	const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	bare, err := sf.Save(SaveRequest{Kind: KindLogin, Label: "SHA1", Site: "example.com", Password: "p", TOTPSecret: strings.ToLower(seed)})
	if err != nil {
		t.Fatal(err)
	}
	if code, rem, err := sf.GenerateOwnerTOTP(bare.ID, time.Unix(59, 0)); err != nil || code != "287082" || rem != 1 {
		t.Fatalf("bare seed must use SHA-1: %q %d %v", code, rem, err)
	}
	uri, err := sf.Save(SaveRequest{Kind: KindLogin, Label: "URI", Site: "example.com", Password: "p",
		TOTPSecret: "otpauth://totp/x?secret=" + seed + "&digits=8&period=60&algorithm=SHA1"})
	if err != nil {
		t.Fatal(err)
	}
	// Step 1 at 60 s period equals step 1 at 30 s period, i.e. the vector for 59 s.
	if code, rem, err := sf.GenerateOwnerTOTP(uri.ID, time.Unix(61, 0)); err != nil || code != "94287082" || rem != 59 {
		t.Fatalf("URI parameters ignored: %q %d %v", code, rem, err)
	}
	// An item written by an older release: a bare seed sealed directly.
	sealed, err := sf.sealField(bare.ID, "totp", seed)
	if err != nil {
		t.Fatal(err)
	}
	it := sf.items[bare.ID]
	it.SealedTOTPSecret = sealed
	sf.items[bare.ID] = it
	if code, _, err := sf.GenerateOwnerTOTP(bare.ID, time.Unix(59, 0)); err != nil || code != "287082" {
		t.Fatalf("existing stored seed: %q %v", code, err)
	}
	// The owner's own Nyx login stays on SHA-512.
	own, _ := auth.CurrentTOTP(seed, time.Unix(59, 0))
	if own == "287082" {
		t.Fatal("owner login verification must not change to SHA-1")
	}
	// A TOTP-only login (no password) still yields a code.
	only, err := sf.Save(SaveRequest{Kind: KindLogin, Label: "Only", Site: "example.com", TOTPSecret: seed})
	if err != nil {
		t.Fatal(err)
	}
	if _, pw, code, err := sf.ResolveLoginSecret(only.ID); err != nil || pw != "" || len(code) != 6 {
		t.Fatalf("totp-only login: %q %q %v", pw, code, err)
	}
}

func TestCardRevealKeepsValuesOutOfMetadataAndAudit(t *testing.T) {
	sf, vault, st, home := newTestSafe(t)
	card, err := sf.Save(SaveRequest{Kind: KindCard, Label: "Visa", Holder: "Alice Doe", Number: "4111 1111 1111 4242",
		ExpMonth: "9", ExpYear: "29", CVC: "987", BillingZip: "90210", AllowedSites: []string{"https://Shop.Example.com/pay", "shop.example.com"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(card.AllowedSites) != 1 || card.AllowedSites[0] != "shop.example.com" {
		t.Fatalf("allowed sites not normalized: %v", card.AllowedSites)
	}
	got, err := sf.RevealCard(card.ID, "owner")
	if err != nil || got.Number != "4111111111114242" || got.CVC != "987" || got.Expiry() != "09/29" || got.Holder != "Alice Doe" || got.BillingZip != "90210" {
		t.Fatalf("reveal failed: %v", err)
	}
	if s := fmt.Sprintf("%v %+v %#v", got, got, got); strings.Contains(s, "4242") || strings.Contains(s, "987") {
		t.Fatalf("card prints its values: %s", s)
	}
	if out := vault.Redact("n=4111111111114242 g=4111 1111 1111 4242"); strings.Contains(out, "4242") {
		t.Fatalf("card number not registered with the redactor: %s", out)
	}
	owner, _ := json.Marshal(sf.ListOwner())
	ai, _ := json.Marshal(sf.ListForAI())
	for _, raw := range []string{string(owner), string(ai)} {
		if strings.Contains(raw, "411111") || strings.Contains(raw, `"987"`) {
			t.Fatalf("list metadata leaks card data: %s", raw)
		}
	}
	for _, v := range []string{"Alice Doe", "90210", "expYear"} {
		if strings.Contains(string(ai), v) {
			t.Fatalf("model-facing list contains %q: %s", v, ai)
		}
	}
	_ = filepath.Walk(home, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		raw, _ := os.ReadFile(path)
		if strings.Contains(string(raw), "4111111111114242") {
			t.Errorf("card number in clear in %s", path)
		}
		return nil
	})
	if _, err := st.VerifyAuditChain(); err != nil {
		t.Fatal(err)
	}
	// An older client that does not know allowedSites must not clear the list; an explicit [] does.
	upd, err := sf.Save(SaveRequest{ID: card.ID, Kind: KindCard, Label: "Visa 2", Holder: "Alice Doe"})
	if err != nil || len(upd.AllowedSites) != 1 || !upd.HasNumber {
		t.Fatalf("partial edit lost data: %+v %v", upd, err)
	}
	upd, err = sf.Save(SaveRequest{ID: card.ID, Kind: KindCard, Label: "Visa 2", AllowedSites: []string{}})
	if err != nil || len(upd.AllowedSites) != 0 {
		t.Fatalf("explicit clear ignored: %+v %v", upd, err)
	}
	for _, bad := range []string{"com", "co.uk", "*.com", "localhost"} {
		if _, err := sf.Save(SaveRequest{Kind: KindCard, Label: "x", AllowedSites: []string{bad}}); err == nil {
			t.Fatalf("site %q must be refused as too broad", bad)
		}
	}
	if _, err := sf.ResolveCardSecret("nope"); err == nil {
		t.Fatal("unknown card must fail")
	}
}
