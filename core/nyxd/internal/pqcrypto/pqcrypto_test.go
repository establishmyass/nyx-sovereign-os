package pqcrypto

import (
	"bytes"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestScryptRFC7914Vectors(t *testing.T) {
	// Official RFC 7914 Section 12 test vectors
	dk1, err := ScryptRFC7914([]byte(""), []byte(""), 16, 1, 1, 64)
	if err != nil {
		t.Fatal(err)
	}
	want1 := "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906"
	if got := hex.EncodeToString(dk1); got != want1 {
		t.Fatalf("RFC 7914 vector 1 mismatch:\ngot:  %s\nwant: %s", got, want1)
	}

	dk2, err := ScryptRFC7914([]byte("password"), []byte("NaCl"), 1024, 8, 16, 64)
	if err != nil {
		t.Fatal(err)
	}
	want2 := "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640"
	if got := hex.EncodeToString(dk2); got != want2 {
		t.Fatalf("RFC 7914 vector 2 mismatch:\ngot:  %s\nwant: %s", got, want2)
	}
}

func TestSelfTestAndMLDSA87(t *testing.T) {
	if err := SelfTest(); err != nil {
		t.Fatalf("PQ self-test failed: %v", err)
	}
	dir := t.TempDir()
	keyPath := filepath.Join(dir, ".identity.mldsa87")
	s1, err := LoadOrCreateSigner(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	s2, err := LoadOrCreateSigner(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if s1.KeyID() != s2.KeyID() {
		t.Fatalf("reloaded signer keyID mismatch: %s vs %s", s1.KeyID(), s2.KeyID())
	}
	sig, err := s1.Sign([]byte("receipt-v4"))
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyMLDSA87(s2.PublicKeyBase64(), []byte("receipt-v4"), sig); err != nil {
		t.Fatalf("verify failed: %v", err)
	}
	if err := VerifyMLDSA87(s2.PublicKeyBase64(), []byte("tampered"), sig); err == nil {
		t.Fatal("tampered message unexpectedly verified")
	}
}

func TestDeviceHMACApprovalVerification(t *testing.T) {
	key, err := RandomBytes(64)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_760_000_000, 0)
	argsHash := Sum512Hex([]byte(`{"target":"example.com"}`))
	sig := ComputeDeviceHMAC(key, "AB12CD", argsHash, now.Unix())

	if err := VerifyDeviceHMAC(key, "AB12CD", argsHash, now.Unix(), sig, now); err != nil {
		t.Fatalf("valid HMAC rejected: %v", err)
	}
	// Dummy proof like legacy "signed-device-proof" MUST fail.
	if err := VerifyDeviceHMAC(key, "AB12CD", argsHash, now.Unix(), "signed-device-proof", now); err == nil {
		t.Fatal("dummy proof accepted")
	}
	// Expired timestamp MUST fail.
	if err := VerifyDeviceHMAC(key, "AB12CD", argsHash, now.Unix()-300, sig, now); err == nil {
		t.Fatal("stale proof accepted")
	}
}

func TestVaultV4PQRoundtripAndTamperRejection(t *testing.T) {
	dir := t.TempDir()
	v, err := OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := v.Set("OPENAI_API_KEY", "sk-super-secret-value-9999"); err != nil {
		t.Fatal(err)
	}
	if got := v.Redact("Error using sk-super-secret-value-9999 in call"); got != "Error using [REDACTED:NYX_PQ_REF] in call" {
		t.Fatalf("redaction failed: %q", got)
	}
	v2, err := OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := v2.Get("OPENAI_API_KEY"); got != "sk-super-secret-value-9999" {
		t.Fatalf("reopened secret mismatch: %q", got)
	}
	// Tamper ciphertext byte
	vaultFile := filepath.Join(dir, "vault.pq.json")
	raw, _ := os.ReadFile(vaultFile)
	i := bytes.Index(raw, []byte(`"ciphertext": "`)) + len(`"ciphertext": "`) + 8
	if raw[i] == 'A' {
		raw[i] = 'B'
	} else {
		raw[i] = 'A'
	}
	_ = os.WriteFile(vaultFile, raw, 0o600)
	if _, err := OpenVault(dir); err == nil {
		t.Fatal("tampered vault opened")
	}
}

func TestMLKEM1024ArchiveRoundtripAndTruncationDetection(t *testing.T) {
	src := t.TempDir()
	if err := os.MkdirAll(filepath.Join(src, "state"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "state", "data.json"), []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	dk, err := GenerateKEM1024()
	if err != nil {
		t.Fatal(err)
	}
	signer, err := GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	count, err := WriteKEMArchive(&archive, src, dk.EncapsulationKey(), signer)
	if err != nil || count != 1 {
		t.Fatalf("WriteKEMArchive failed: count=%d err=%v", count, err)
	}
	dst := t.TempDir()
	extracted, err := ReadAndExtractArchive(bytes.NewReader(archive.Bytes()), dst, dk, "")
	if err != nil || extracted != 1 {
		t.Fatalf("ReadAndExtractArchive failed: count=%d err=%v", extracted, err)
	}
	got, err := os.ReadFile(filepath.Join(dst, "state", "data.json"))
	if err != nil || string(got) != `{"ok":true}` {
		t.Fatalf("extracted mismatch: %q err=%v", got, err)
	}
	// Truncated archive MUST fail authentication.
	truncated := archive.Bytes()[:len(archive.Bytes())-10]
	if _, err := ReadAndExtractArchive(bytes.NewReader(truncated), t.TempDir(), dk, ""); err == nil {
		t.Fatal("truncated ML-KEM-1024 archive unexpectedly succeeded")
	}
}

func TestArchiveExcludesHeavyBinariesCachesAndScrubsProxyPassword(t *testing.T) {
	src := t.TempDir()
	v, err := OpenVault(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := v.Set("ANTHROPIC_API_KEY", "sk-ant-keep-me-12345678"); err != nil {
		t.Fatal(err)
	}
	if err := v.Set("OUTBOUND_PROXY_PASSWORD", "proxy-secret-MUST-NOT-BACKUP"); err != nil {
		t.Fatal(err)
	}
	// Heavy / ephemeral directories that MUST be excluded from backups
	for _, rel := range []string{
		"cli-plans/bin/antigravity",
		"cli-plans/npm-global/bin/codex",
		"cli-plans/grokbuild/.grok/downloads/grok-linux-x86_64",
		"cli-plans/cc/.npm/_cacache/content-v2/blob",
		"downloads/nyx-android.apk",
		"browser-profiles/default/Default/Cache/data_0",
		"browser-profiles/default/ShaderCache/blob",
		"browser-profiles/default/optimization_guide_model_store/model.tflite",
	} {
		full := filepath.Join(src, rel)
		_ = os.MkdirAll(filepath.Dir(full), 0o700)
		_ = os.WriteFile(full, bytes.Repeat([]byte("X"), 4096), 0o600)
	}
	// Essential config that MUST be kept
	_ = os.MkdirAll(filepath.Join(src, "state"), 0o700)
	_ = os.WriteFile(filepath.Join(src, "state", "auth.json"), []byte(`{"owner":{}}`), 0o600)

	signer, _ := GenerateEphemeralSigner()
	var archive bytes.Buffer
	if _, err := WritePassphraseArchive(&archive, src, "StrongBackupPass!2026", 1024, signer); err != nil {
		t.Fatal(err)
	}

	dst := t.TempDir()
	if _, err := ReadAndExtractArchive(bytes.NewReader(archive.Bytes()), dst, nil, "StrongBackupPass!2026"); err != nil {
		t.Fatal(err)
	}

	// Verify heavy dirs were excluded
	for _, excluded := range []string{
		"cli-plans/bin/antigravity",
		"cli-plans/npm-global/bin/codex",
		"cli-plans/grokbuild/.grok/downloads/grok-linux-x86_64",
		"cli-plans/cc/.npm/_cacache/content-v2/blob",
		"downloads/nyx-android.apk",
		"browser-profiles/default/Default/Cache/data_0",
		"browser-profiles/default/ShaderCache/blob",
		"browser-profiles/default/optimization_guide_model_store/model.tflite",
	} {
		if _, err := os.Stat(filepath.Join(dst, excluded)); err == nil {
			t.Fatalf("expected %s to be excluded from backup archive", excluded)
		}
	}

	// Verify vault kept ANTHROPIC_API_KEY and scrubbed OUTBOUND_PROXY_PASSWORD (P4)
	restoredVault, err := OpenVault(dst)
	if err != nil {
		t.Fatal(err)
	}
	if got := restoredVault.Get("ANTHROPIC_API_KEY"); got != "sk-ant-keep-me-12345678" {
		t.Fatalf("restored vault lost API key: %q", got)
	}
	if got := restoredVault.Get("OUTBOUND_PROXY_PASSWORD"); got != "" {
		t.Fatalf("P4 REGRESSION: OUTBOUND_PROXY_PASSWORD leaked into backup archive: %q", got)
	}
	// Verify original vault on disk still has its proxy password untouched!
	if got := v.Get("OUTBOUND_PROXY_PASSWORD"); got != "proxy-secret-MUST-NOT-BACKUP" {
		t.Fatalf("live vault lost proxy password after backup export: %q", got)
	}
}
