package store

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

func TestAuditChainIntegrityAndTamperDetection(t *testing.T) {
	dir := t.TempDir()
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendAudit("owner", "target_scope", "example.com", "approved", "1h scope"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendAudit("cairn", "explore", "example.com", "allowed", "http probe"); err != nil {
		t.Fatal(err)
	}
	n, err := st.VerifyAuditChain()
	if err != nil || n != 2 {
		t.Fatalf("VerifyAuditChain failed: n=%d err=%v", n, err)
	}

	// Tamper with audit log on disk -> MUST be detected by SHA3-512 & ML-DSA-87 verification.
	p := filepath.Join(dir, "state", "audit_chain.jsonl")
	raw, _ := os.ReadFile(p)
	tampered := strings.Replace(string(raw), "example.com", "evil.invalid", 1)
	_ = os.WriteFile(p, []byte(tampered), 0o600)
	if _, err := st.VerifyAuditChain(); err == nil {
		t.Fatal("tampered audit chain was not detected")
	}
}

func TestBilingualIndexedMemorySearch(t *testing.T) {
	st, err := Open(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = st.SaveMemory(MemoryDoc{Title: "Target Scope", Content: "Ubuntu 26.04 服务器部署与安全审计完成", Scope: "owner"})
	_, _ = st.SaveMemory(MemoryDoc{Title: "Partial", Content: "服务器维护草稿", Scope: "owner"})
	_, _ = st.SaveMemory(MemoryDoc{Title: "Isolated", Content: "Ubuntu 26.04 服务器部署与安全审计完成", Scope: "project:other"})

	hits := st.SearchMemories("安全审计 Ubuntu", "owner", 5)
	if len(hits) != 1 || hits[0].Title != "Target Scope" {
		t.Fatalf("unexpected bilingual hits: %+v", hits)
	}
}

func TestMemoryRevisionsRollbackAndPreferences(t *testing.T) {
	dir := t.TempDir()
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}

	v1, err := st.SaveMemoryWithActor(MemoryDoc{Title: "Deploy Rule", Content: "使用 ML-KEM-1024 加密备份", Scope: "owner"}, "owner")
	if err != nil {
		t.Fatal(err)
	}
	v2, err := st.SaveMemoryWithActor(MemoryDoc{ID: v1.ID, Title: "Deploy Rule", Content: "临时草稿内容", Scope: "owner"}, "nyx")
	if err != nil || v2.ID != v1.ID {
		t.Fatalf("update failed: %v", err)
	}
	if err := st.DeleteMemory(v1.ID); err != nil {
		t.Fatal(err)
	}
	if len(st.ListMemories("owner")) != 0 {
		t.Fatal("expected deleted memory removed from active index")
	}

	revs := st.ListMemoryRevisions(v1.ID, 10)
	if len(revs) != 3 {
		t.Fatalf("expected 3 revisions (delete, save v2, save v1), got %d", len(revs))
	}
	// Roll back to v1 (oldest revision at index 2)
	restored, err := st.RollbackMemory(revs[2].RevID, "owner")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(restored.Content, "ML-KEM-1024") {
		t.Fatalf("unexpected restored content: %q", restored.Content)
	}
	if hits := st.SearchMemories("加密备份 ML-KEM", "owner", 5); len(hits) != 1 {
		t.Fatalf("expected restored bilingual search hit, got %+v", hits)
	}

	// Reload from disk preserves revisions and preferences
	savedPrefs, err := st.SavePreferences(OwnerPreferences{
		NyxName: "Nyx", Theme: "light", Size: "large", Accent: "sakura", SyncAccent: true,
		Look: map[string]string{"shape": "pebble", "color": "sakura", "accessory": "halo"},
	})
	if err != nil || savedPrefs.Theme != "light" {
		t.Fatalf("SavePreferences failed: %+v err=%v", savedPrefs, err)
	}
	if err := st.Reload(); err != nil {
		t.Fatal(err)
	}
	if len(st.ListMemoryRevisions(v1.ID, 10)) != 4 {
		t.Fatalf("expected 4 revisions persisted across reload")
	}
	gotPrefs := st.GetPreferences()
	if gotPrefs.Accent != "sakura" || gotPrefs.Look["shape"] != "pebble" {
		t.Fatalf("preferences not persisted: %+v", gotPrefs)
	}
}
