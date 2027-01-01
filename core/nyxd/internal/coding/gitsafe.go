package coding

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// Git runs programs named in its configuration (core.fsmonitor, filter.*.clean, diff.*.textconv,
// core.sshCommand, hooks). Both the disposable copy of a job and the owner's workspace can be
// written by sandboxed commands, so host-side Git must never read a configuration from them.
//
// Every host-side Git call therefore uses a repository directory that Nyx created outside all
// sandbox-writable trees, and no system, global or per-directory configuration. A .gitattributes
// file in the tree can still name a driver, but without configuration no driver has a command.

const maxCopyFileBytes = 16 * 1024 * 1024

func hostGit(ctx context.Context, gitDir, workTree, dir string, args ...string) *exec.Cmd {
	full := append([]string{
		"--git-dir=" + gitDir,
		"--work-tree=" + workTree,
		"-c", "core.fsmonitor=false",
		"-c", "core.hooksPath=/dev/null",
		"-c", "core.untrackedCache=false",
		"-c", "protocol.allow=never",
		"-c", "gc.auto=0",
		"-c", "maintenance.auto=false",
		"-c", "user.name=Nyx",
		"-c", "user.email=nyx@localhost",
	}, args...)
	cmd := exec.CommandContext(ctx, "git", full...)
	cmd.Dir = dir
	cmd.Env = isolatedGitEnv()
	return cmd
}

func isolatedGitEnv() []string {
	return []string{
		"PATH=" + os.Getenv("PATH"),
		"LC_ALL=C",
		"HOME=/nonexistent",
		"XDG_CONFIG_HOME=/nonexistent",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_ATTR_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_OPTIONAL_LOCKS=0",
	}
}

func runHostGit(cmd *exec.Cmd) ([]byte, error) {
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

// initProtectedRepo creates an empty repository directory without template hooks.
func initProtectedRepo(ctx context.Context, gitDir string) error {
	cmd := exec.CommandContext(ctx, "git", "init", "-q", "--bare", "--template=", gitDir)
	cmd.Dir = "/"
	cmd.Env = isolatedGitEnv()
	_, err := runHostGit(cmd)
	return err
}

func isGitName(name string) bool { return strings.EqualFold(name, ".git") }

func hasGitComponent(rel string) bool {
	for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
		if isGitName(part) {
			return true
		}
	}
	return false
}

// openRegular opens a regular file below root. Symlinks that leave root are refused by os.Root, and
// O_NONBLOCK keeps a FIFO planted by a sandboxed command from blocking the daemon.
func openRegular(root *os.Root, rel string) (*os.File, os.FileInfo, error) {
	f, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = errors.New("not a regular file")
	}
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

func readSmall(root *os.Root, rel string, limit int64) ([]byte, error) {
	f, info, err := openRegular(root, rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if info.Size() > limit {
		return nil, errors.New("file too large")
	}
	return io.ReadAll(io.LimitReader(f, limit))
}

// findRepoRoot returns the nearest directory at or above src, but not above limit, that holds a
// .git directory. An empty limit means no limit.
func findRepoRoot(src, limit string) string {
	for dir := src; ; dir = filepath.Dir(dir) {
		if info, err := os.Lstat(filepath.Join(dir, ".git")); err == nil && info.IsDir() {
			return dir
		}
		if dir == limit || dir == filepath.Dir(dir) {
			return ""
		}
	}
}

// readHeadCommit resolves HEAD by reading the files itself. It returns "" when it cannot.
func readHeadCommit(repo *os.Root) string {
	isHash := func(s string) bool {
		_, err := hex.DecodeString(s)
		return err == nil && (len(s) == 40 || len(s) == 64)
	}
	raw, err := readSmall(repo, ".git/HEAD", 4096)
	if err != nil {
		return ""
	}
	head := strings.TrimSpace(string(raw))
	ref, symbolic := strings.CutPrefix(head, "ref: ")
	if !symbolic {
		if isHash(head) {
			return head
		}
		return ""
	}
	if !strings.HasPrefix(ref, "refs/") || !filepath.IsLocal(ref) {
		return ""
	}
	if raw, err := readSmall(repo, ".git/"+ref, 4096); err == nil {
		if h := strings.TrimSpace(string(raw)); isHash(h) {
			return h
		}
	}
	if raw, err := readSmall(repo, ".git/packed-refs", 64*1024*1024); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if h, name, ok := strings.Cut(strings.TrimSpace(line), " "); ok && name == ref && isHash(h) {
				return h
			}
		}
	}
	return ""
}

// listRepoFiles lists tracked and untracked, not ignored files below src, relative to src. Only the
// index and info/exclude are taken from the repository: both are data and cannot name a command.
func listRepoFiles(ctx context.Context, repoRoot, src, scratch string) ([]string, error) {
	gitDir := scratch + ".list.git"
	defer os.RemoveAll(gitDir)
	if err := initProtectedRepo(ctx, gitDir); err != nil {
		return nil, err
	}
	repo, err := os.OpenRoot(repoRoot)
	if err != nil {
		return nil, err
	}
	defer repo.Close()
	if raw, err := readSmall(repo, ".git/info/exclude", 1024*1024); err == nil {
		if err := os.MkdirAll(filepath.Join(gitDir, "info"), 0o700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(gitDir, "info", "exclude"), raw, 0o600); err != nil {
			return nil, err
		}
	}
	index := filepath.Join(gitDir, "index")
	if raw, err := readSmall(repo, ".git/index", 512*1024*1024); err == nil {
		if err := os.WriteFile(index, raw, 0o600); err != nil {
			return nil, err
		}
	}
	list := func(mode string) ([]byte, error) {
		return runHostGit(hostGit(ctx, gitDir, repoRoot, src, "ls-files", mode, "--exclude-standard", "-z"))
	}
	out, err := list("-co")
	if err != nil {
		// A split, sparse or SHA-256 index needs more of the repository than is copied here.
		_ = os.Remove(index)
		if out, err = list("-o"); err != nil {
			return nil, err
		}
	}
	var files []string
	for _, rel := range strings.Split(string(out), "\x00") {
		if rel != "" {
			files = append(files, rel)
		}
	}
	return files, nil
}

// copyRepoFile copies one regular file. Links, special files, large files and known secret files are
// left out of the copy.
func copyRepoFile(src, dst *os.Root, rel string) error {
	if !filepath.IsLocal(rel) || hasGitComponent(rel) || isSecretFilename(filepath.Base(rel)) {
		return nil
	}
	if info, err := src.Lstat(rel); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	in, info, err := openRegular(src, rel)
	if err != nil {
		return nil
	}
	defer in.Close()
	if info.Size() > maxCopyFileBytes {
		return nil
	}
	if dir := filepath.Dir(rel); dir != "." {
		if err := dst.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	out, err := dst.OpenFile(rel, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode()&0o755)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}

// cloneFilteredRepo copies the repository at src into workDir and records the copy as the base
// commit in gitDir. workDir itself gets no .git directory.
func cloneFilteredRepo(ctx context.Context, src, limit, workDir, gitDir string) (string, error) {
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		return "", err
	}
	srcRoot, err := os.OpenRoot(src)
	if err != nil {
		return "", err
	}
	defer srcRoot.Close()
	dstRoot, err := os.OpenRoot(workDir)
	if err != nil {
		return "", err
	}
	defer dstRoot.Close()

	base := "snapshot"
	listed := false
	if repoRoot := findRepoRoot(src, limit); repoRoot != "" {
		if repo, err := os.OpenRoot(repoRoot); err == nil {
			if head := readHeadCommit(repo); head != "" {
				base = head
			}
			_ = repo.Close()
		}
		files, err := listRepoFiles(ctx, repoRoot, src, gitDir)
		if err != nil {
			return "", err
		}
		for _, rel := range files {
			if err := copyRepoFile(srcRoot, dstRoot, rel); err != nil {
				return "", err
			}
		}
		listed = len(files) > 0
	}
	if !listed {
		err := fs.WalkDir(srcRoot.FS(), ".", func(rel string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				switch d.Name() {
				case ".git", "node_modules", "target", ".venv", ".aws", ".docker", ".ssh":
					return fs.SkipDir
				}
				return nil
			}
			return copyRepoFile(srcRoot, dstRoot, rel)
		})
		if err != nil {
			return "", err
		}
	}

	if err := initProtectedRepo(ctx, gitDir); err != nil {
		return "", err
	}
	for _, args := range [][]string{{"add", "-A"}, {"commit", "-qm", "base snapshot", "--allow-empty"}} {
		if _, err := runHostGit(hostGit(ctx, gitDir, workDir, workDir, args...)); err != nil {
			return "", err
		}
	}
	return base, nil
}

// removeNestedGit deletes every .git entry a worker created in its disposable copy. Git would treat
// a nested repository as a submodule and start a second Git process that reads its configuration.
func removeNestedGit(workDir string) error {
	return filepath.WalkDir(workDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !isGitName(d.Name()) {
			return nil
		}
		if err := os.RemoveAll(path); err != nil {
			return err
		}
		if d.IsDir() {
			return fs.SkipDir
		}
		return nil
	})
}

func computeGitPatch(ctx context.Context, gitDir, workDir string) (stat string, patch string, err error) {
	if err := removeNestedGit(workDir); err != nil {
		return "", "", err
	}
	if _, err := runHostGit(hostGit(ctx, gitDir, workDir, workDir, "add", "-A")); err != nil {
		return "", "", err
	}
	diff := func(extra ...string) ([]byte, error) {
		args := append([]string{"diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"}, extra...)
		return runHostGit(hostGit(ctx, gitDir, workDir, workDir, args...))
	}
	stOut, err := diff("--stat")
	if err != nil {
		return "", "", err
	}
	diffOut, err := diff("--binary", "--full-index")
	if err != nil {
		return "", "", err
	}
	return strings.TrimSpace(string(stOut)), string(diffOut), nil
}

// applyPatchTo applies patchPath with paths relative to target and proves that the result is on
// disk. Git runs with its own empty repository: inside the owner's repository `git apply` would read
// that repository's configuration, and in a subfolder it would skip every path and report success.
func applyPatchTo(ctx context.Context, gitDir, target, patchPath string) error {
	if err := initProtectedRepo(ctx, gitDir); err != nil {
		return err
	}
	defer os.RemoveAll(gitDir)
	apply := func(args ...string) ([]byte, error) {
		return runHostGit(hostGit(ctx, gitDir, target, target, append([]string{"apply", "--whitespace=nowarn"}, append(args, patchPath)...)...))
	}
	files, err := apply("--numstat")
	if err != nil {
		return fmt.Errorf("coding: unreadable patch: %w", err)
	}
	if len(bytes.TrimSpace(files)) == 0 {
		return errors.New("coding: patch changes no files")
	}
	if _, err := apply("--check"); err != nil {
		return fmt.Errorf("coding: patch conflict against current workspace: %w", err)
	}
	if _, err := apply(); err != nil {
		return fmt.Errorf("coding: git apply failed: %w", err)
	}
	if _, err := apply("--check", "--reverse"); err != nil {
		return fmt.Errorf("coding: patch was not fully applied: %w", err)
	}
	return nil
}
