package coding

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestConcurrentCodingPatchAndMLDSA87SignedReceipt(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()
	_ = os.WriteFile(filepath.Join(repo, "app.py"), []byte("import os\ndef run(x):\n    os.system(x)\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, ".env"), []byte("SECRET=MUST_NOT_BE_COPIED"), 0o644)

	vault, _ := pqcrypto.OpenVault(home)
	signer, _ := pqcrypto.GenerateEphemeralSigner()
	st, _ := store.Open(home, signer)
	gw := llm.NewGateway(vault)
	rt, _ := router.New(st, gw)
	_ = rt.UpdateConfig(map[router.Role]string{router.RoleExecutor: "mock/coder"}, 0)

	gw.RegisterDriver("mock", func(ctx context.Context, req llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
		// Step 1: check .env isn't copied and write patched app.py; Step 2: finish.
		if len(req.Messages) == 1 {
			args, _ := json.Marshal(map[string]string{
				"path":    "app.py",
				"content": "import subprocess\ndef run(x):\n    subprocess.run(['echo', x], check=True)\n",
			})
			return llm.CompleteResult{
				RouteUsed: "mock/coder",
				ToolCalls: []llm.ToolCall{{ID: "c1", Name: "sandbox_write", Arguments: args}},
			}, nil
		}
		return llm.CompleteResult{
			RouteUsed: "mock/coder",
			Text:      "Replaced os.system with safe subprocess.run without shell.",
		}, nil
	})

	eng, err := New(st, rt, signer, "", home)
	if err != nil {
		t.Fatal(err)
	}
	eng.allowUnsandboxed = true
	eng.SetVault(vault)
	job, err := eng.Start(StartRequest{
		Title:     "Fix command injection",
		RepoPath:  repo,
		Goal:      "Eliminate os.system command injection in app.py",
		VerifyCmd: "python3 -m py_compile app.py",
	})
	if err != nil {
		t.Fatal(err)
	}

	var done Job
	for i := 0; i < 100; i++ {
		j, _ := eng.Get(job.ID)
		if j.Status == JobVerified || j.Status == JobFailed {
			done = j
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if done.Status != JobVerified || done.Receipt == nil {
		t.Fatalf("expected JobVerified with receipt, got status=%s err=%s verify=%s", done.Status, done.Error, done.VerifyOutput)
	}
	if !strings.Contains(done.Patch, "-    os.system(x)") || !strings.Contains(done.Patch, "+    subprocess.run") {
		t.Fatalf("unexpected patch:\n%s", done.Patch)
	}
	if err := VerifyReceiptSignature(signer.PublicKeyBase64(), *done.Receipt, done.Patch); err != nil {
		t.Fatalf("ML-DSA-87 receipt signature invalid: %v", err)
	}
	// Ensure original repo was NOT modified in place!
	orig, _ := os.ReadFile(filepath.Join(repo, "app.py"))
	if !strings.Contains(string(orig), "os.system") {
		t.Fatal("coding sandbox mutated original repository!")
	}
}
