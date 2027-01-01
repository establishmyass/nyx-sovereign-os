package store

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

func openSigned(t *testing.T, dir string) (*Store, *pqcrypto.Signer) {
	t.Helper()
	signer, err := pqcrypto.LoadOrCreateSigner(filepath.Join(dir, ".id"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	return st, signer
}

func TestTornAuditTailIsQuarantinedAndStoreBoots(t *testing.T) {
	dir := t.TempDir()
	st, signer := openSigned(t, dir)
	for i := 0; i < 3; i++ {
		if _, err := st.AppendAudit("owner", "x", "y", "allowed", "z"); err != nil {
			t.Fatal(err)
		}
	}
	p := filepath.Join(dir, "state", "audit_chain.jsonl")
	raw, _ := os.ReadFile(p)
	if err := os.WriteFile(p, raw[:len(raw)-25], 0o600); err != nil {
		t.Fatal(err)
	}
	st2, err := Open(dir, signer)
	if err != nil {
		t.Fatalf("a torn last line must not stop the daemon: %v", err)
	}
	// 2 whole entries + the recovery record, and the chain still verifies.
	if n, err := st2.VerifyAuditChain(); err != nil || n != 3 {
		t.Fatalf("verify after recovery: n=%d err=%v", n, err)
	}
	if q, _ := filepath.Glob(p + ".torn-*"); len(q) != 1 {
		t.Fatalf("torn bytes were not kept: %v", q)
	}
	if e, _ := st2.RecentAudit(1); e[0].Action != "audit.torn_tail_recovered" {
		t.Fatalf("recovery not recorded: %+v", e[0])
	}
}

func TestMissingFinalNewlineKeepsTheRecord(t *testing.T) {
	dir := t.TempDir()
	st, signer := openSigned(t, dir)
	_, _ = st.AppendAudit("owner", "x", "y", "allowed", "z")
	p := filepath.Join(dir, "state", "audit_chain.jsonl")
	raw, _ := os.ReadFile(p)
	_ = os.WriteFile(p, bytes.TrimRight(raw, "\n"), 0o600)
	st2, err := Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = st2.AppendAudit("owner", "x2", "y", "allowed", "z")
	if n, err := st2.VerifyAuditChain(); err != nil || n != 2 {
		t.Fatalf("n=%d err=%v", n, err)
	}
}

func TestMidChainCorruptionStillFailsClosed(t *testing.T) {
	dir := t.TempDir()
	st, signer := openSigned(t, dir)
	for i := 0; i < 3; i++ {
		_, _ = st.AppendAudit("owner", "x", "y", "allowed", "z")
	}
	p := filepath.Join(dir, "state", "audit_chain.jsonl")
	raw, _ := os.ReadFile(p)
	lines := bytes.SplitAfter(raw, []byte("\n"))
	lines[1] = append(lines[1][:40:40], '\n')
	_ = os.WriteFile(p, bytes.Join(lines, nil), 0o600)
	if _, err := Open(dir, signer); err == nil {
		t.Fatal("corruption inside the chain must still stop startup")
	}
}

func TestUnsignedAuditEntryFailsVerification(t *testing.T) {
	dir := t.TempDir()
	st, _ := openSigned(t, dir)
	e := AuditEntry{Seq: 1, Timestamp: 1, Actor: "evil", Action: "forged", Decision: "allowed", PrevSHA3_512: genesisHash}
	e.EntrySHA3 = computeAuditDigest(e)
	raw, _ := json.Marshal(e)
	_ = os.WriteFile(filepath.Join(dir, "state", "audit_chain.jsonl"), append(raw, '\n'), 0o600)
	if n, err := st.VerifyAuditChain(); err == nil || !strings.Contains(err.Error(), "signature") {
		t.Fatalf("forged unsigned chain accepted: n=%d err=%v", n, err)
	}
}

func TestLoadJSONStrictKeepsDamagedState(t *testing.T) {
	st, _ := openSigned(t, t.TempDir())
	var v map[string]int
	if ok, err := st.LoadJSONStrict("none.json", &v); ok || err != nil {
		t.Fatalf("missing file must be (false,nil): %v %v", ok, err)
	}
	p := filepath.Join(st.StateDir(), "idx.json")
	_ = os.WriteFile(p, []byte(`{"a":1`), 0o600)
	for i := 0; i < 2; i++ {
		if _, err := st.LoadJSONStrict("idx.json", &v); err == nil {
			t.Fatal("damaged state reported as loadable")
		}
	}
	if raw, _ := os.ReadFile(p); string(raw) != `{"a":1` {
		t.Fatal("original must stay in place")
	}
	if q, _ := filepath.Glob(p + ".corrupt-*"); len(q) != 1 {
		t.Fatalf("want exactly one quarantine copy, got %v", q)
	}
}

func TestMemoryChangeRollsBackWhenDiskFails(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	dir := t.TempDir()
	st, _ := openSigned(t, dir)
	doc, err := st.SaveMemory(MemoryDoc{Title: "T", Content: "original"})
	if err != nil {
		t.Fatal(err)
	}
	memDir := filepath.Join(dir, "memory")
	_ = os.Chmod(memDir, 0o500)
	defer os.Chmod(memDir, 0o700)
	if _, err := st.SaveMemory(MemoryDoc{ID: doc.ID, Title: "T", Content: "changed"}); err == nil {
		t.Fatal("save must report the disk error")
	}
	if err := st.DeleteMemory(doc.ID); err == nil {
		t.Fatal("delete must report the disk error")
	}
	got, ok := st.GetMemory(doc.ID)
	if !ok || got.Content != "original" {
		t.Fatalf("memory view diverged from disk: %v %+v", ok, got)
	}
	if revs := st.ListMemoryRevisions(doc.ID, 10); len(revs) != 1 {
		t.Fatalf("failed changes must leave no history, got %d", len(revs))
	}
	_ = os.Chmod(memDir, 0o700)
	if err := st.Reload(); err != nil {
		t.Fatal(err)
	}
	if revs := st.ListMemoryRevisions(doc.ID, 10); len(revs) != 1 {
		t.Fatalf("history on disk diverged: %d", len(revs))
	}
}

func TestDamagedMemoryIsSetAsideAndRecoverable(t *testing.T) {
	dir := t.TempDir()
	st, signer := openSigned(t, dir)
	v, err := pqcrypto.OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	_ = st.AttachVault(v)
	doc, _ := st.SaveMemory(MemoryDoc{Title: "T", Content: "keep me"})
	p := filepath.Join(dir, "memory", doc.ID+".json")
	_ = os.Truncate(p, 0)
	st2, err := Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	if err := st2.AttachVault(v); err != nil {
		t.Fatal(err)
	}
	if q, _ := filepath.Glob(p + ".corrupt-*"); len(q) != 1 {
		t.Fatalf("damaged note vanished silently: %v", q)
	}
	revs := st2.ListMemoryRevisions(doc.ID, 1)
	if _, err := st2.RollbackMemory(revs[0].RevID, "owner"); err != nil {
		t.Fatal(err)
	}
	if got, _ := st2.GetMemory(doc.ID); got.Content != "keep me" {
		t.Fatalf("rollback: %+v", got)
	}
}

func TestMemoryRevisionPaging(t *testing.T) {
	st, _ := openSigned(t, t.TempDir())
	a, _ := st.SaveMemory(MemoryDoc{Title: "a", Content: "0"})
	for i := 0; i < 24; i++ {
		_, _ = st.SaveMemory(MemoryDoc{ID: a.ID, Title: "a", Content: strings.Repeat("x", i+1)})
		_, _ = st.SaveMemory(MemoryDoc{Title: "noise", Content: "n"})
	}
	page, total := st.PageMemoryRevisions(a.ID, 20, 20)
	if total != 25 || len(page) != 5 || page[4].Snapshot.Content != "0" {
		t.Fatalf("total=%d page=%d", total, len(page))
	}
}

func TestSessionBlobRoundTripSealed(t *testing.T) {
	dir := t.TempDir()
	st, _ := openSigned(t, dir)
	v, _ := pqcrypto.OpenVault(dir)
	_ = st.AttachVault(v)
	id, err := st.SaveSessionBlob("main", []byte("plain-image-bytes"))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "state", "session-blobs", "main", id))
	if bytes.Contains(raw, []byte("plain-image")) {
		t.Fatal("blob is not sealed")
	}
	if got, err := st.LoadSessionBlob("main", id); err != nil || string(got) != "plain-image-bytes" {
		t.Fatalf("%q %v", got, err)
	}
	if _, err := st.LoadSessionBlob("main", "../../x"); err == nil {
		t.Fatal("blob id not validated")
	}
}
