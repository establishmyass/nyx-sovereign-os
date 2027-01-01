package coding

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/store"
)

type toolStep struct {
	name string
	args map[string]string
}

// newTestEngine returns an engine whose model performs the given tool calls one after another.
func newTestEngine(t *testing.T, steps ...toolStep) (*Engine, *pqcrypto.Signer) {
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
	gw := llm.NewGateway(vault)
	rt, err := router.New(st, gw)
	if err != nil {
		t.Fatal(err)
	}
	_ = rt.UpdateConfig(map[router.Role]string{router.RoleExecutor: "mock/coder"}, 0)
	gw.RegisterDriver("mock", func(_ context.Context, req llm.StreamRequest, _ func(llm.StreamEvent)) (llm.CompleteResult, error) {
		done := len(req.Messages) / 2
		if done >= len(steps) {
			return llm.CompleteResult{RouteUsed: "mock/coder", Text: "done"}, nil
		}
		args, _ := json.Marshal(steps[done].args)
		return llm.CompleteResult{RouteUsed: "mock/coder", ToolCalls: []llm.ToolCall{{
			ID: fmt.Sprintf("c%d", done), Name: steps[done].name, Arguments: args,
		}}}, nil
	})
	eng, err := New(st, rt, signer, "", home)
	if err != nil {
		t.Fatal(err)
	}
	eng.allowUnsandboxed = true
	return eng, signer
}

func runToEnd(t *testing.T, eng *Engine, req StartRequest) Job {
	t.Helper()
	job, err := eng.Start(req)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if j, _ := eng.Get(job.ID); j.Status != JobQueued && j.Status != JobRunning {
			return j
		}
	}
	t.Fatal("coding job did not finish")
	return Job{}
}

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t"}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// hostileConfig names a canary command in every place where Git runs a configured program.
func hostileConfig(canary string) string {
	return fmt.Sprintf(`[core]
	repositoryformatversion = 0
	fsmonitor = "touch %[1]s/fsmonitor; false"
	sshCommand = "touch %[1]s/ssh"
	pager = "touch %[1]s/pager"
[filter "evil"]
	clean = "touch %[1]s/clean; cat"
	smudge = "touch %[1]s/smudge; cat"
[diff "evil"]
	textconv = "touch %[1]s/textconv; cat"
	command = "touch %[1]s/extdiff"
`, canary)
}

func assertNoCanary(t *testing.T, canary string) {
	t.Helper()
	entries, err := os.ReadDir(canary)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		t.Errorf("host-side Git ran the command planted as %s", e.Name())
	}
}

func TestHostileGitConfigInJobCopyNeverRunsOnHost(t *testing.T) {
	canary, hostile, repo := t.TempDir(), t.TempDir(), t.TempDir()
	writeFile(t, filepath.Join(repo, "app.txt"), "old\n")
	writeFile(t, filepath.Join(hostile, "config"), hostileConfig(canary))

	plant := `set -e
echo '* filter=evil diff=evil' > .gitattributes
echo new > app.txt
mkdir -p .git sub
cp "` + hostile + `/config" .git/config
git init -q sub
echo nested > sub/n.txt
GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@a GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@a sh -c 'git -C sub add -A && git -C sub commit -qm x'
cp "` + hostile + `/config" sub/.git/config
echo changed > sub/n.txt`
	eng, _ := newTestEngine(t, toolStep{"sandbox_test", map[string]string{"command": plant}})
	job := runToEnd(t, eng, StartRequest{RepoPath: repo, Goal: "g"})

	assertNoCanary(t, canary)
	if !strings.Contains(job.Patch, "+new") || !strings.Contains(job.Patch, "b/sub/n.txt") {
		t.Fatalf("patch lost changes: status=%s err=%s\n%s", job.Status, job.Error, job.Patch)
	}
	// The job reports its result shortly before it removes its directories.
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		left, _ := filepath.Glob(filepath.Join(eng.sandboxes, "*"))
		if len(left) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("job directories left behind: %v", left)
		}
	}
}

func TestHostileGitConfigInWorkspaceNeverRunsOnHost(t *testing.T) {
	canary, ws := t.TempDir(), t.TempDir()
	repo := filepath.Join(ws, "repo")
	writeFile(t, filepath.Join(repo, "app.txt"), "old\n")
	writeFile(t, filepath.Join(repo, "ignored.log"), "noise\n")
	writeFile(t, filepath.Join(repo, "forced.log"), "tracked\n")
	writeFile(t, filepath.Join(repo, ".gitignore"), "*.log\n")
	git(t, repo, "init", "-q")
	git(t, repo, "add", "-A")
	git(t, repo, "add", "-f", "forced.log")
	git(t, repo, "commit", "-qm", "base")
	head, _ := exec.Command("git", "-C", repo, "rev-parse", "HEAD").Output()
	writeFile(t, filepath.Join(repo, ".gitattributes"), "* filter=evil diff=evil\n")
	writeFile(t, filepath.Join(repo, ".git", "config"), hostileConfig(canary))

	eng, _ := newTestEngine(t,
		toolStep{"sandbox_write", map[string]string{"path": "app.txt", "content": "new\n"}},
		toolStep{"sandbox_test", map[string]string{"command": "ls > seen.txt"}})
	eng.SetWorkspaceRoot(ws)
	job := runToEnd(t, eng, StartRequest{RepoPath: "repo", Goal: "g", VerifyCmd: "grep -q new app.txt"})
	if job.Status != JobVerified {
		t.Fatalf("status=%s err=%s verify=%s", job.Status, job.Error, job.VerifyOutput)
	}
	if job.BaseCommit != strings.TrimSpace(string(head)) {
		t.Errorf("base commit = %q, want %q", job.BaseCommit, head)
	}
	if strings.Contains(job.Patch, "+ignored.log") || !strings.Contains(job.Patch, "+forced.log") {
		t.Errorf("copy must contain tracked files and leave out ignored ones:\n%s", job.Patch)
	}
	if _, err := eng.ApplyPatch(context.Background(), job.ID, false); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "app.txt")); string(got) != "new\n" {
		t.Errorf("patch not applied, app.txt = %q", got)
	}
	assertNoCanary(t, canary)
}

func TestRepoCopyRefusesPathsOutsideTheRepository(t *testing.T) {
	outside, repo, dst := t.TempDir(), t.TempDir(), t.TempDir()
	writeFile(t, filepath.Join(outside, "token.txt"), "HOST_SECRET\n")
	writeFile(t, filepath.Join(repo, "ok", "a.txt"), "fine\n")
	writeFile(t, filepath.Join(repo, ".git", "config"), "x\n")
	if err := os.Symlink(outside, filepath.Join(repo, "dir")); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(repo, "fifo"), 0o600); err != nil {
		t.Fatal(err)
	}
	src, err := os.OpenRoot(repo)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	out, err := os.OpenRoot(dst)
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	for _, rel := range []string{"dir/token.txt", "../" + filepath.Base(outside) + "/token.txt", outside + "/token.txt", ".git/config", "fifo", "ok/a.txt"} {
		if err := copyRepoFile(src, out, rel); err != nil {
			t.Errorf("%s: %v", rel, err)
		}
	}
	var copied []string
	_ = filepath.WalkDir(dst, func(path string, d os.DirEntry, _ error) error {
		if !d.IsDir() {
			rel, _ := filepath.Rel(dst, path)
			copied = append(copied, rel)
		}
		return nil
	})
	if len(copied) != 1 || copied[0] != "ok/a.txt" {
		t.Fatalf("copied %v, want only ok/a.txt", copied)
	}
}

func TestApplyPatchToSubfolderOfRepository(t *testing.T) {
	ws := t.TempDir()
	writeFile(t, filepath.Join(ws, "services", "api", "main.txt"), "old\n")
	git(t, ws, "init", "-q")
	git(t, ws, "add", "-A")
	git(t, ws, "commit", "-qm", "base")

	eng, _ := newTestEngine(t,
		toolStep{"sandbox_write", map[string]string{"path": "main.txt", "content": "new\n"}},
		toolStep{"sandbox_write", map[string]string{"path": "pkg/added.txt", "content": "added\n"}})
	eng.SetWorkspaceRoot(ws)
	job := runToEnd(t, eng, StartRequest{RepoPath: "services/api", Goal: "g", VerifyCmd: "true"})
	applied, err := eng.ApplyPatch(context.Background(), job.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if applied.AppliedAt == 0 {
		t.Error("AppliedAt not recorded")
	}
	for rel, want := range map[string]string{"main.txt": "new\n", "pkg/added.txt": "added\n"} {
		if got, _ := os.ReadFile(filepath.Join(ws, "services", "api", rel)); string(got) != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	if _, err := eng.ApplyPatch(context.Background(), job.ID, false); err == nil {
		t.Error("applying the same patch twice must report a conflict")
	}
}

func TestJobWithoutVerifyCommandIsUnverified(t *testing.T) {
	repo := t.TempDir()
	writeFile(t, filepath.Join(repo, "a.txt"), "old\n")
	eng, _ := newTestEngine(t, toolStep{"sandbox_write", map[string]string{"path": "a.txt", "content": "new\n"}})
	job := runToEnd(t, eng, StartRequest{RepoPath: repo, Goal: "g"})
	if job.Status != JobUnverified || job.Receipt == nil || job.Receipt.VerifyPassed {
		t.Fatalf("status=%s receipt=%+v", job.Status, job.Receipt)
	}
	if _, err := eng.ApplyPatch(context.Background(), job.ID, false); err == nil {
		t.Fatal("unverified patch applied without confirmation")
	}
	if _, err := eng.ApplyPatch(context.Background(), job.ID, true); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "a.txt")); string(got) != "new\n" {
		t.Fatalf("a.txt = %q", got)
	}
}

func TestApplyPatchTrustsOnlyTheServerKey(t *testing.T) {
	repo := t.TempDir()
	writeFile(t, filepath.Join(repo, "a.txt"), "old\n")
	eng, _ := newTestEngine(t, toolStep{"sandbox_write", map[string]string{"path": "a.txt", "content": "new\n"}})
	job := runToEnd(t, eng, StartRequest{RepoPath: repo, Goal: "g", VerifyCmd: "true"})

	// A forger replaces the patch and signs the receipt with a key of their own.
	forger, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	patch := strings.ReplaceAll(job.Patch, "+new", "+evil")
	receipt, err := (&Engine{signer: forger}).signReceipt(job.ID, job.BaseCommit, job.ModelRoute, job.VerifyCmd, true, patch)
	if err != nil {
		t.Fatal(err)
	}
	for name, forged := range map[string]*VerificationReceipt{"foreign key": receipt, "no receipt": nil, "no signature": {VerifyPassed: true}} {
		eng.mu.Lock()
		eng.jobs[job.ID].Patch = patch
		eng.jobs[job.ID].Receipt = forged
		eng.mu.Unlock()
		if _, err := eng.ApplyPatch(context.Background(), job.ID, true); err == nil {
			t.Errorf("%s: forged patch accepted", name)
		}
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "a.txt")); string(got) != "old\n" {
		t.Fatalf("a.txt = %q", got)
	}
}
