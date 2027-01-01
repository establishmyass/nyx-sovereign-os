package pqcrypto

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func put(t *testing.T, root, rel, body string) {
	t.Helper()
	p := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}
func get(root, rel string) string { b, _ := os.ReadFile(filepath.Join(root, rel)); return string(b) }

func TestExportWhileLogsGrowAndFilesVanish(t *testing.T) {
	home := t.TempDir()
	if _, err := OpenVault(home); err != nil {
		t.Fatal(err)
	}
	put(t, home, "state/log.jsonl", "start\n")
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		f, _ := os.OpenFile(filepath.Join(home, "state/log.jsonl"), os.O_APPEND|os.O_WRONLY, 0o600)
		defer f.Close()
		for {
			select {
			case <-stop:
				return
			default:
				_, _ = f.WriteString(strings.Repeat("x", 4096) + "\n")
				time.Sleep(50 * time.Microsecond)
			}
		}
	}()
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				_ = writeFileAtomic(filepath.Join(home, "state/busy.json"), []byte("{}"), 0o600)
				_ = os.Remove(filepath.Join(home, "state/busy.json"))
				time.Sleep(50 * time.Microsecond)
			}
		}
	}()
	for i := 0; i < 15; i++ {
		var buf bytes.Buffer
		if _, err := WritePassphraseArchive(&buf, home, "correct horse", 1024, nil); err != nil {
			t.Errorf("export %d under load: %v", i, err)
			break
		}
		if _, err := ReadAndExtractArchive(&buf, t.TempDir(), nil, "correct horse"); err != nil {
			t.Errorf("archive %d unreadable: %v", i, err)
			break
		}
	}
	close(stop)
	wg.Wait()
	if left, _ := os.ReadDir(filepath.Join(home, ".tmp")); len(left) != 0 {
		t.Fatalf("plaintext temp files left behind: %v", left)
	}
}

func TestExportRefusesWhatRestoreWouldRefuse(t *testing.T) {
	old := MaxArchiveFileBytes
	MaxArchiveFileBytes = 100
	defer func() { MaxArchiveFileBytes = old }()
	home := t.TempDir()
	put(t, home, "drive/blob", strings.Repeat("a", 101))
	if _, err := WritePassphraseArchive(&bytes.Buffer{}, home, "correct horse", 1024, nil); !errors.Is(err, ErrArchiveTooLarge) {
		t.Fatalf("got %v", err)
	}
}

func TestInjectedMasterKeyTravelsInsideTheArchive(t *testing.T) {
	t.Setenv("NYX_MASTER_KEY", strings.Repeat("ab", 64))
	home := t.TempDir()
	v, err := OpenVault(home)
	if err != nil {
		t.Fatal(err)
	}
	_ = v.Set("X_API_KEY", "value")
	_ = v.Set("OUTBOUND_PROXY_PASSWORD", "proxysecret")
	var buf bytes.Buffer
	if _, err := WritePassphraseArchive(&buf, home, "correct horse", 1024, nil); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NYX_MASTER_KEY", "")
	dst := t.TempDir()
	if _, err := ReadAndExtractArchive(&buf, dst, nil, "correct horse"); err != nil {
		t.Fatal(err)
	}
	v2, err := OpenVault(dst)
	if err != nil {
		t.Fatal(err)
	}
	if v2.Get("X_API_KEY") != "value" || v2.Get("OUTBOUND_PROXY_PASSWORD") != "" {
		t.Fatal("vault not usable on the new server, or proxy password leaked")
	}
}

func seedSwap(t *testing.T) (home, stage string) {
	home = t.TempDir()
	put(t, home, "state/sessions/later.json", "orphan")
	put(t, home, "state/a.json", "old")
	put(t, home, ".master.key", "oldkey")
	put(t, home, "downloads/app.apk", "apk")
	put(t, home, "cli-plans/bin/claude", "binary")
	put(t, home, "browser-profiles/p/Cookies", "cookie")
	stage, err := RestoreStageDir(home)
	if err != nil {
		t.Fatal(err)
	}
	put(t, stage, "state/a.json", "new")
	put(t, stage, ".master.key", "newkey")
	put(t, stage, "memory/m.json", "added")
	put(t, stage, "cli-plans/cfg.json", "cfg")
	if err := CarryOverLocalState(home, stage); err != nil {
		t.Fatal(err)
	}
	return home, stage
}

func TestRestoreSwapReplacesInsteadOfMerging(t *testing.T) {
	home, stage := seedSwap(t)
	if err := SwapInRestoredState(home, stage); err != nil {
		t.Fatal(err)
	}
	if err := CommitRestore(home); err != nil {
		t.Fatal(err)
	}
	if get(home, "state/a.json") != "new" || get(home, ".master.key") != "newkey" || get(home, "memory/m.json") != "added" {
		t.Fatal("new state not in place")
	}
	if get(home, "state/sessions/later.json") != "" {
		t.Fatal("a chat from after the backup survived the restore")
	}
	for rel, want := range map[string]string{"downloads/app.apk": "apk", "cli-plans/bin/claude": "binary", "browser-profiles/p/Cookies": "cookie"} {
		if get(home, rel) != want {
			t.Fatalf("machine-local %s was lost", rel)
		}
	}
	if get(home, ".pre-restore/state/sessions/later.json") != "orphan" {
		t.Fatal("previous state was not kept")
	}
}

// A crash can hit after any single rename. Rolling back must always give the exact old state.
func TestInterruptedRestoreRollsBackFromEveryStep(t *testing.T) {
	for steps := 0; ; steps++ {
		home, stage := seedSwap(t)
		if err := SwapInRestoredState(home, stage); err != nil {
			t.Fatal(err)
		}
		// Undo the tail of the swap by hand to reach the state after `steps` renames.
		var j restoreJournalState
		raw, _ := os.ReadFile(filepath.Join(home, restoreDirName, restoreJournal))
		if err := json.Unmarshal(raw, &j); err != nil {
			t.Fatal(err)
		}
		total := len(j.Out) + len(j.In)
		if steps > total {
			return
		}
		for i := total - 1; i >= steps; i-- {
			if i >= len(j.Out) {
				n := j.In[i-len(j.Out)]
				_ = os.Rename(filepath.Join(home, n), filepath.Join(stage, n))
			} else {
				_ = os.Rename(filepath.Join(home, preRestoreDirName, j.Out[i]), filepath.Join(home, j.Out[i]))
			}
		}
		for i := 0; i < 2; i++ { // and it must be repeatable
			if err := RollbackRestore(home); err != nil {
				t.Fatalf("step %d: %v", steps, err)
			}
		}
		if get(home, "state/a.json") != "old" || get(home, ".master.key") != "oldkey" || get(home, "state/sessions/later.json") != "orphan" ||
			get(home, "memory/m.json") != "" || get(home, "cli-plans/bin/claude") != "binary" {
			t.Fatalf("step %d of %d: previous state not restored", steps, total)
		}
	}
}

func TestSensitiveValueRedaction(t *testing.T) {
	v, _ := OpenVault(t.TempDir())
	v.RegisterSensitiveValue("737")
	v.RegisterSensitiveValue("4111 1111 1111 1111")
	got := v.Redact("cvc 737, 737 price 17370 card 4111111111111111 or 4111-1111-1111-1111")
	if strings.Contains(got, "4111") || strings.Contains(got, " 737") || !strings.Contains(got, "17370") {
		t.Fatalf("got %q", got)
	}
}
