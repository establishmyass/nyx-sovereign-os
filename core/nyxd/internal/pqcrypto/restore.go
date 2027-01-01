package pqcrypto

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// A restore swaps whole top-level entries of the Nyx home. The home directory itself cannot be renamed
// (systemd owns it), so a journal makes the sequence of renames all-or-nothing across a crash.
const (
	restoreDirName    = ".restore"     // working area: stage/ and journal.json
	preRestoreDirName = ".pre-restore" // the state from before the most recent restore
	restoreJournal    = "journal.json"
)

type restoreJournalState struct {
	Out []string `json:"out"` // live entries moved to .pre-restore
	In  []string `json:"in"`  // staged entries moved into the home
}

// RestoreStageDir returns an empty staging directory on the same filesystem as home.
func RestoreStageDir(home string) (string, error) {
	base := filepath.Join(home, restoreDirName)
	if err := os.RemoveAll(base); err != nil {
		return "", err
	}
	stage := filepath.Join(base, "stage")
	return stage, os.MkdirAll(stage, 0o700)
}

// DiscardRestoreStage removes the staging area after a failed or finished restore.
func DiscardRestoreStage(home string) { _ = os.RemoveAll(filepath.Join(home, restoreDirName)) }

// CarryOverLocalState links everything a backup deliberately leaves out (installed CLIs, browser cookies,
// caches) from the live home into the stage, so the swap does not delete it. Only the directories that the
// backup contains in part are concerned; fully excluded top-level entries are never swapped.
func CarryOverLocalState(home, stage string) error {
	for _, top := range []string{"cli-plans", "browser-profiles"} {
		root := filepath.Join(home, top)
		if _, err := os.Lstat(root); errors.Is(err, os.ErrNotExist) {
			continue
		}
		err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return nil
				}
				return err
			}
			rel, err := filepath.Rel(home, path)
			if err != nil {
				return err
			}
			if !shouldSkipArchiveEntry(filepath.ToSlash(rel), d.Name(), d.IsDir()) {
				return nil
			}
			if err := linkTree(path, filepath.Join(stage, rel)); err != nil {
				return err
			}
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func linkTree(src, dst string) error {
	return filepath.WalkDir(src, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return err
		}
		switch {
		case d.IsDir():
			return os.MkdirAll(target, 0o700)
		case d.Type()&os.ModeSymlink != 0:
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			_ = os.Remove(target)
			return os.Symlink(link, target)
		case d.Type().IsRegular():
			_ = os.Remove(target)
			if err := os.Link(path, target); err != nil && !errors.Is(err, os.ErrNotExist) {
				return copyRegular(path, target)
			}
		}
		return nil
	})
}

func swappable(name string) bool {
	return name != restoreDirName && name != preRestoreDirName && !strings.HasSuffix(name, ".sock") &&
		!shouldSkipArchiveEntry(name, name, true)
}

// SwapInRestoredState replaces the live state with the stage. The previous state is kept in .pre-restore.
// On any error the previous state is put back before returning.
func SwapInRestoredState(home, stage string) error {
	old := filepath.Join(home, preRestoreDirName)
	if err := os.RemoveAll(old); err != nil {
		return err
	}
	if err := os.MkdirAll(old, 0o700); err != nil {
		return err
	}
	var j restoreJournalState
	live, err := os.ReadDir(home)
	if err != nil {
		return err
	}
	for _, e := range live {
		if swappable(e.Name()) {
			j.Out = append(j.Out, e.Name())
		}
	}
	staged, err := os.ReadDir(stage)
	if err != nil {
		return err
	}
	for _, e := range staged {
		if swappable(e.Name()) {
			j.In = append(j.In, e.Name())
		}
	}
	if len(j.In) == 0 {
		return errors.New("pqcrypto: backup holds no state")
	}
	raw, err := json.Marshal(j)
	if err != nil {
		return err
	}
	if err := writeFileAtomic(filepath.Join(home, restoreDirName, restoreJournal), raw, 0o600); err != nil {
		return err
	}
	fail := func(err error) error {
		if rerr := RollbackRestore(home); rerr != nil {
			return fmt.Errorf("%w; putting the previous state back also failed: %v (it is in %s)", err, rerr, old)
		}
		return err
	}
	for _, name := range j.Out {
		if err := os.Rename(filepath.Join(home, name), filepath.Join(old, name)); err != nil {
			return fail(err)
		}
	}
	for _, name := range j.In {
		if err := os.Rename(filepath.Join(stage, name), filepath.Join(home, name)); err != nil {
			return fail(err)
		}
	}
	return nil
}

// CommitRestore makes a finished swap permanent. Until then a restart rolls it back.
func CommitRestore(home string) error {
	if err := os.Remove(filepath.Join(home, restoreDirName, restoreJournal)); err != nil {
		return err
	}
	if d, err := os.Open(home); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	DiscardRestoreStage(home)
	return nil
}

// RollbackRestore puts the previous state back if an uncommitted swap exists. It is safe to repeat, and
// nyxd calls it before opening any state, which covers a crash in the middle of a restore.
func RollbackRestore(home string) error {
	jPath := filepath.Join(home, restoreDirName, restoreJournal)
	raw, err := os.ReadFile(jPath)
	if errors.Is(err, os.ErrNotExist) {
		DiscardRestoreStage(home)
		return nil
	}
	if err != nil {
		return err
	}
	var j restoreJournalState
	if err := json.Unmarshal(raw, &j); err != nil {
		return fmt.Errorf("pqcrypto: unreadable restore journal: %w", err)
	}
	old := filepath.Join(home, preRestoreDirName)
	exists := func(p string) bool { _, err := os.Lstat(p); return err == nil }
	wasLive := make(map[string]bool, len(j.Out))
	for _, name := range j.Out {
		wasLive[name] = true
		if !exists(filepath.Join(old, name)) {
			continue // never moved out
		}
		if err := os.RemoveAll(filepath.Join(home, name)); err != nil {
			return err
		}
		if err := os.Rename(filepath.Join(old, name), filepath.Join(home, name)); err != nil {
			return err
		}
	}
	for _, name := range j.In {
		// Entries that exist only in the backup; gone from the stage means they were moved in.
		if !wasLive[name] && !exists(filepath.Join(home, restoreDirName, "stage", name)) {
			if err := os.RemoveAll(filepath.Join(home, name)); err != nil {
				return err
			}
		}
	}
	if err := os.Remove(jPath); err != nil {
		return err
	}
	DiscardRestoreStage(home)
	return nil
}
