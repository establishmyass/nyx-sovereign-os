package coding

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	codingStateFile = "coding_jobs.json"
	maxConcurrent   = 4
	maxCodingSteps  = 24
)

type JobStatus string

const (
	JobQueued   JobStatus = "queued"
	JobRunning  JobStatus = "running"
	JobVerified JobStatus = "verified"
	// JobUnverified is a finished job whose patch was never checked, because the owner gave no
	// verification command.
	JobUnverified JobStatus = "unverified"
	JobFailed     JobStatus = "failed"
	JobStopped    JobStatus = "stopped"
)

// VerificationReceipt is signed with NIST FIPS 204 ML-DSA-87 and digests the patch with SHA3-512.
type VerificationReceipt struct {
	SchemaVersion int    `json:"schemaVersion"`
	JobID         string `json:"jobId"`
	BaseCommit    string `json:"baseCommit"`
	ModelRoute    string `json:"modelRoute"`
	VerifyCmd     string `json:"verifyCmd,omitempty"`
	VerifyPassed  bool   `json:"verifyPassed"`
	PatchSHA3_512 string `json:"patchSha3_512"`
	PatchBytes    int    `json:"patchBytes"`
	GeneratedAt   int64  `json:"generatedAt"`
	SignerKeyID   string `json:"signerKeyId"`
	SignerPubB64  string `json:"signerPubB64"`
	Signature     string `json:"signature"` // ML-DSA-87 over canonical receipt payload
}

type Job struct {
	ID           string               `json:"id"`
	Title        string               `json:"title"`
	RepoPath     string               `json:"repoPath"`
	BaseCommit   string               `json:"baseCommit"`
	Goal         string               `json:"goal"`
	VerifyCmd    string               `json:"verifyCmd,omitempty"`
	CairnProject string               `json:"cairnProjectId,omitempty"`
	Status       JobStatus            `json:"status"`
	ModelRoute   string               `json:"modelRoute"`
	Summary      string               `json:"summary,omitempty"`
	DiffStat     string               `json:"diffStat,omitempty"`
	Patch        string               `json:"patch,omitempty"`
	VerifyOutput string               `json:"verifyOutput,omitempty"`
	CostUSD      float64              `json:"costUsd"`
	Error        string               `json:"error,omitempty"`
	Receipt      *VerificationReceipt `json:"receipt,omitempty"`
	AppliedAt    int64                `json:"appliedAt,omitempty"`
	CreatedAt    int64                `json:"createdAt"`
	UpdatedAt    int64                `json:"updatedAt"`
}

// JobSummary is the lightweight list projection omitting full Patch and VerifyOutput payloads.
type JobSummary struct {
	ID           string               `json:"id"`
	Title        string               `json:"title"`
	RepoPath     string               `json:"repoPath"`
	BaseCommit   string               `json:"baseCommit"`
	Goal         string               `json:"goal"`
	VerifyCmd    string               `json:"verifyCmd,omitempty"`
	CairnProject string               `json:"cairnProjectId,omitempty"`
	Status       JobStatus            `json:"status"`
	ModelRoute   string               `json:"modelRoute"`
	Summary      string               `json:"summary,omitempty"`
	DiffStat     string               `json:"diffStat,omitempty"`
	CostUSD      float64              `json:"costUsd"`
	Error        string               `json:"error,omitempty"`
	Receipt      *VerificationReceipt `json:"receipt,omitempty"`
	AppliedAt    int64                `json:"appliedAt,omitempty"`
	CreatedAt    int64                `json:"createdAt"`
	UpdatedAt    int64                `json:"updatedAt"`
}

type StartRequest struct {
	Title        string  `json:"title"`
	RepoPath     string  `json:"repoPath"`
	Goal         string  `json:"goal"`
	VerifyCmd    string  `json:"verifyCmd,omitempty"`
	CairnProject string  `json:"cairnProjectId,omitempty"`
	BudgetUSD    float64 `json:"budgetUsd,omitempty"`
}

type Engine struct {
	mu               sync.Mutex
	store            *store.Store
	vault            *pqcrypto.Vault
	router           *router.Router
	signer           *pqcrypto.Signer
	sandboxBin       string
	workspaceRoot    string
	sandboxes        string
	allowUnsandboxed bool // test-only seam when nyx-sandbox binary is not passed in unit tests
	jobs             map[string]*Job
	cancels          map[string]context.CancelFunc
	sem              chan struct{}
	onEvent          func(kind string, payload any)
}

func New(st *store.Store, rt *router.Router, signer *pqcrypto.Signer, sandboxBin, homeDir string) (*Engine, error) {
	sbDir := filepath.Join(homeDir, "sandboxes")
	if err := os.MkdirAll(sbDir, 0o700); err != nil {
		return nil, err
	}
	e := &Engine{
		store:      st,
		router:     rt,
		signer:     signer,
		sandboxBin: sandboxBin,
		sandboxes:  sbDir,
		jobs:       make(map[string]*Job),
		cancels:    make(map[string]context.CancelFunc),
		sem:        make(chan struct{}, maxConcurrent),
	}
	if err := e.Reload(); err != nil {
		return nil, err
	}
	return e, nil
}

// Reload reads the jobs from disk. A file that exists but cannot be read is an error and stays untouched.
func (e *Engine) Reload() error {
	if e.store == nil {
		return nil
	}
	var saved []*Job
	if _, err := e.store.LoadJSONStrict(codingStateFile, &saved); err != nil {
		return err
	}
	jobs := make(map[string]*Job, len(saved))
	for _, j := range saved {
		if j == nil {
			continue
		}
		if j.Status == JobRunning || j.Status == JobQueued {
			j.Status = JobStopped
			j.Error = "server restarted while coding job was active"
		}
		// Older versions called a job without a verification command verified.
		if j.Status == JobVerified && j.VerifyCmd == "" {
			j.Status = JobUnverified
		}
		jobs[j.ID] = j
	}
	e.mu.Lock()
	e.jobs = jobs
	e.mu.Unlock()
	return nil
}

// StopAll cancels every running job and waits up to limit until they have recorded their end.
func (e *Engine) StopAll(limit time.Duration) {
	deadline := time.Now().Add(limit)
	for {
		e.mu.Lock()
		running := len(e.cancels)
		for _, cancel := range e.cancels {
			cancel()
		}
		e.mu.Unlock()
		if running == 0 || time.Now().After(deadline) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (e *Engine) SetEventSink(fn func(kind string, payload any)) {
	e.mu.Lock()
	e.onEvent = fn
	e.mu.Unlock()
}

func (e *Engine) SetWorkspaceRoot(root string) {
	e.mu.Lock()
	e.workspaceRoot = strings.TrimSpace(root)
	e.mu.Unlock()
}

func (e *Engine) SetVault(v *pqcrypto.Vault) {
	e.mu.Lock()
	e.vault = v
	e.mu.Unlock()
}

func (e *Engine) redact(s string) string {
	e.mu.Lock()
	v := e.vault
	e.mu.Unlock()
	if v != nil {
		return v.Redact(s)
	}
	return s
}

func (e *Engine) saveLocked() {
	if e.store == nil {
		return
	}
	list := make([]*Job, 0, len(e.jobs))
	for _, j := range e.jobs {
		list = append(list, j)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt > list[j].CreatedAt })
	_ = e.store.SaveJSON(codingStateFile, list)
}

func (e *Engine) emit(kind string, payload any) {
	e.mu.Lock()
	fn := e.onEvent
	e.mu.Unlock()
	if fn != nil {
		fn(kind, payload)
	}
}

func (e *Engine) List() []Job {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]Job, 0, len(e.jobs))
	for _, j := range e.jobs {
		cp := *j
		out = append(out, cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

// ListSummaries returns lightweight job projections omitting multi-megabyte Patch & VerifyOutput blobs.
func (e *Engine) ListSummaries() []JobSummary {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]JobSummary, 0, len(e.jobs))
	for _, j := range e.jobs {
		out = append(out, JobSummary{
			ID:           j.ID,
			Title:        j.Title,
			RepoPath:     j.RepoPath,
			BaseCommit:   j.BaseCommit,
			Goal:         j.Goal,
			VerifyCmd:    j.VerifyCmd,
			CairnProject: j.CairnProject,
			Status:       j.Status,
			ModelRoute:   j.ModelRoute,
			Summary:      j.Summary,
			DiffStat:     j.DiffStat,
			CostUSD:      j.CostUSD,
			Error:        j.Error,
			Receipt:      j.Receipt,
			AppliedAt:    j.AppliedAt,
			CreatedAt:    j.CreatedAt,
			UpdatedAt:    j.UpdatedAt,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

// ApplyPatch checks the ML-DSA-87 receipt against this server's own key and applies the patch to
// RepoPath, confined within workspaceRoot. A patch that no verification command has checked needs
// acceptUnverified.
func (e *Engine) ApplyPatch(ctx context.Context, id string, acceptUnverified bool) (Job, error) {
	e.mu.Lock()
	j, ok := e.jobs[id]
	if !ok {
		e.mu.Unlock()
		return Job{}, errors.New("coding: job not found")
	}
	cp := *j
	wsRoot := e.workspaceRoot
	e.mu.Unlock()

	if (cp.Status != JobVerified && cp.Status != JobUnverified) || strings.TrimSpace(cp.Patch) == "" {
		return cp, errors.New("coding: only finished jobs with a non-empty patch can be applied")
	}
	if cp.Receipt == nil || cp.Receipt.Signature == "" {
		return cp, errors.New("coding: refusing to apply a patch without a signed receipt")
	}
	if e.signer == nil {
		return cp, errors.New("coding: server signing key unavailable, cannot check the receipt")
	}
	if cp.Receipt.JobID != cp.ID {
		return cp, errors.New("coding: receipt belongs to another job")
	}
	if err := VerifyReceiptSignature(e.signer.PublicKeyBase64(), *cp.Receipt, cp.Patch); err != nil {
		return cp, fmt.Errorf("coding: receipt signature check failed: %w", err)
	}
	if cp.Status == JobUnverified {
		if !acceptUnverified {
			return cp, errors.New("coding: this patch was never verified; confirm with acceptUnverified to apply it")
		}
	} else if !cp.Receipt.VerifyPassed {
		return cp, errors.New("coding: refusing to apply patch whose verification did not pass")
	}
	targetRepo := cp.RepoPath
	if wsRoot != "" {
		resolved, err := sentinel.ResolveWorkspacePath(wsRoot, cp.RepoPath, false)
		if err != nil {
			return cp, fmt.Errorf("coding: target repo rejected: %w", err)
		}
		targetRepo = resolved
	}
	rnd, _ := pqcrypto.RandomHex(6)
	patchPath := filepath.Join(e.sandboxes, "apply-"+id+"-"+rnd+".patch")
	if err := os.WriteFile(patchPath, []byte(cp.Patch), 0o600); err != nil {
		return cp, err
	}
	defer os.Remove(patchPath)

	gitDir := filepath.Join(e.sandboxes, "apply-"+id+"-"+rnd+".git")
	if err := applyPatchTo(ctx, gitDir, targetRepo, patchPath); err != nil {
		return cp, err
	}

	now := time.Now().UnixMilli()
	e.mu.Lock()
	if cur := e.jobs[id]; cur != nil {
		cur.AppliedAt = now
		cur.UpdatedAt = now
		e.saveLocked()
		cp = *cur
	}
	e.mu.Unlock()
	e.emit("coding-job", cp)
	if e.store != nil {
		_, _ = e.store.AppendAudit("owner", "coding.apply_patch", id, "allowed", cp.RepoPath+" ("+cp.DiffStat+", "+string(cp.Status)+")")
	}
	return cp, nil
}

func (e *Engine) Get(id string) (Job, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	j, ok := e.jobs[id]
	if !ok {
		return Job{}, false
	}
	return *j, true
}

func (e *Engine) Stop(id string) error {
	e.mu.Lock()
	cancel, ok := e.cancels[id]
	j := e.jobs[id]
	e.mu.Unlock()
	if j == nil {
		return errors.New("coding job not found")
	}
	if ok {
		cancel()
	}
	return nil
}

// Start launches an isolated concurrent coding sandbox job (up to 4 parallel sandboxes!).
func (e *Engine) Start(req StartRequest) (Job, error) {
	if strings.TrimSpace(req.RepoPath) == "" || strings.TrimSpace(req.Goal) == "" {
		return Job{}, errors.New("coding: repoPath and goal are required")
	}
	e.mu.Lock()
	wsRoot := e.workspaceRoot
	e.mu.Unlock()
	var absRepo string
	var err error
	if wsRoot != "" {
		absRepo, err = sentinel.ResolveWorkspacePath(wsRoot, req.RepoPath, false)
		if err != nil {
			return Job{}, fmt.Errorf("coding: %w", err)
		}
	} else {
		absRepo, err = filepath.Abs(req.RepoPath)
		if err != nil {
			return Job{}, err
		}
	}
	info, err := os.Stat(absRepo)
	if err != nil || !info.IsDir() {
		return Job{}, errors.New("coding: repoPath must be an existing directory inside workspace")
	}
	idRaw, _ := pqcrypto.RandomHex(6)
	now := time.Now().UnixMilli()
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = filepath.Base(absRepo) + " patch"
	}
	job := &Job{
		ID:           "code_" + idRaw,
		Title:        title,
		RepoPath:     absRepo,
		Goal:         strings.TrimSpace(req.Goal),
		VerifyCmd:    strings.TrimSpace(req.VerifyCmd),
		CairnProject: strings.TrimSpace(req.CairnProject),
		Status:       JobQueued,
		ModelRoute:   e.router.RouteFor(router.RoleExecutor),
		CreatedAt:    now,
		UpdatedAt:    now,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	e.mu.Lock()
	e.jobs[job.ID] = job
	e.cancels[job.ID] = cancel
	e.saveLocked()
	queued := *job // the worker owns job from here on
	e.mu.Unlock()
	e.emit("coding-job", queued)

	go e.runJob(ctx, queued.ID, req.BudgetUSD)
	return queued, nil
}

func (e *Engine) runJob(ctx context.Context, id string, budgetUSD float64) {
	defer func() {
		e.mu.Lock()
		delete(e.cancels, id)
		e.mu.Unlock()
	}()

	select {
	case e.sem <- struct{}{}:
		defer func() { <-e.sem }()
	case <-ctx.Done():
		e.finishJob(id, JobStopped, "", "", "", "", "cancelled while queued", nil, 0)
		return
	}

	e.mu.Lock()
	job := e.jobs[id]
	if job == nil { // the job list was replaced by a restore
		e.mu.Unlock()
		return
	}
	job.Status = JobRunning
	job.UpdatedAt = time.Now().UnixMilli()
	repoPath := job.RepoPath
	goal := job.Goal
	verifyCmd := job.VerifyCmd
	wsRoot := e.workspaceRoot
	e.saveLocked()
	cp := *job
	e.mu.Unlock()
	e.emit("coding-job", cp)

	workDir := filepath.Join(e.sandboxes, id)
	// The repository directory lies beside workDir, where no sandboxed command can reach it.
	gitDir := workDir + ".git"
	removeCopy := func() {
		_ = os.RemoveAll(workDir)
		_ = os.RemoveAll(gitDir)
	}
	removeCopy()
	defer removeCopy()

	if real, err := filepath.EvalSymlinks(wsRoot); wsRoot != "" && err == nil {
		wsRoot = real
	}
	baseCommit, err := cloneFilteredRepo(ctx, repoPath, wsRoot, workDir, gitDir)
	if err != nil {
		e.finishJob(id, JobFailed, "", "", "", "", "prepare sandbox copy failed: "+err.Error(), nil, 0)
		return
	}
	e.mu.Lock()
	job.BaseCommit = baseCommit
	e.saveLocked()
	e.mu.Unlock()

	// Multi-step coding tool loop strictly confined inside `workDir` (zero popup spam for internal copy edits!).
	tools := []llm.ToolSchema{
		{
			Name:        "sandbox_list",
			Description: "List files inside the disposable repository copy.",
			Parameters:  map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}}},
		},
		{
			Name:        "sandbox_read",
			Description: "Read a file inside the disposable repository copy (supports optional 1-indexed startLine/endLine range).",
			Parameters: map[string]any{
				"type": "object", "required": []string{"path"},
				"properties": map[string]any{
					"path":      map[string]any{"type": "string"},
					"startLine": map[string]any{"type": "integer"},
					"endLine":   map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "sandbox_edit",
			Description: "Surgically replace an exact target snippet in a file inside the disposable repository copy (preferred over rewriting entire large files).",
			Parameters: map[string]any{
				"type": "object", "required": []string{"path", "target", "replacement"},
				"properties": map[string]any{
					"path":        map[string]any{"type": "string"},
					"target":      map[string]any{"type": "string"},
					"replacement": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "sandbox_write",
			Description: "Create or overwrite a full file inside the disposable repository copy.",
			Parameters: map[string]any{
				"type": "object", "required": []string{"path", "content"},
				"properties": map[string]any{"path": map[string]any{"type": "string"}, "content": map[string]any{"type": "string"}},
			},
		},
		{
			Name:        "sandbox_test",
			Description: "Run a test/build/lint command inside the isolated sandbox copy.",
			Parameters: map[string]any{
				"type": "object", "required": []string{"command"},
				"properties": map[string]any{"command": map[string]any{"type": "string"}},
			},
		},
	}

	sysPrompt := "You are Nyx's isolated Coding & Auto-Remediation Engineer. Work ONLY inside the disposable repository copy using sandbox_list, sandbox_read, sandbox_write, and sandbox_test. Implement clean minimal fixes with focused tests, verify them, and summarize what changed."
	if e.store != nil {
		if cp := strings.TrimSpace(e.store.GetPreferences().CodingPrompt); cp != "" {
			sysPrompt += "\n\n[OWNER CODING & ARCHITECTURE RULES — AUTHORITATIVE]\n" + cp
		}
	}
	messages := []llm.Message{{
		Role:    "user",
		Content: fmt.Sprintf("Task:\n%s\n\nVerification command (if any): %s", goal, verifyCmd),
	}}

	totalCost := 0.0
	summary := ""
	routeUsed := e.router.RouteFor(router.RoleExecutor)

	for step := 0; step < maxCodingSteps; step++ {
		if ctx.Err() != nil {
			e.finishJob(id, JobStopped, "", "", "", "", "stopped by owner", nil, totalCost)
			return
		}
		res, cost, err := e.router.Stream(ctx, router.RoleExecutor, llm.StreamRequest{
			SystemPrompt: sysPrompt,
			Messages:     messages,
			Tools:        tools,
			MaxTokens:    8192,
			ProjectID:    id,
		}, budgetUSD, nil)
		totalCost += cost
		if res.RouteUsed != "" {
			routeUsed = res.RouteUsed
		}
		if err != nil {
			e.finishJob(id, JobFailed, "", "", "", "", "model error: "+err.Error(), nil, totalCost)
			return
		}
		messages = append(messages, llm.Message{
			Role:          "assistant",
			Content:       res.Text,
			Thinking:      res.Thinking,
			ToolCalls:     res.ToolCalls,
			ProviderParts: res.ProviderParts,
		})
		if len(res.ToolCalls) == 0 {
			summary = strings.TrimSpace(res.Text)
			break
		}
		for _, tc := range res.ToolCalls {
			out := e.execSandboxTool(ctx, workDir, tc)
			e.emit("coding-activity", map[string]any{
				"jobId": id,
				"step":  step + 1,
				"tool":  tc.Name,
				"ok":    !strings.HasPrefix(out, "error:") && !strings.HasPrefix(out, "ok=false"),
			})
			messages = append(messages, llm.Message{
				Role:       "tool",
				ToolCallID: tc.ID,
				ToolName:   tc.Name,
				Content:    out,
			})
		}
	}

	// Run independent verification command if provided.
	verifyPassed := false
	verifyOut := ""
	if verifyCmd != "" {
		ok, out := e.runVerifyCmd(ctx, workDir, verifyCmd)
		verifyPassed = ok
		verifyOut = out
	}

	// Extract clean unified patch and diff stat against base commit.
	diffStat, patch, err := computeGitPatch(ctx, gitDir, workDir)
	if err != nil {
		e.finishJob(id, JobFailed, summary, "", "", verifyOut, "diff generation failed: "+err.Error(), nil, totalCost)
		return
	}
	if strings.TrimSpace(patch) == "" {
		e.finishJob(id, JobFailed, summary, "", "", verifyOut, "no file changes produced", nil, totalCost)
		return
	}

	receipt, err := e.signReceipt(id, baseCommit, routeUsed, verifyCmd, verifyPassed, patch)
	if err != nil {
		e.finishJob(id, JobFailed, summary, diffStat, patch, verifyOut, "receipt signing failed: "+err.Error(), nil, totalCost)
		return
	}

	status := JobVerified
	errMsg := ""
	if verifyCmd == "" {
		status = JobUnverified
	} else if !verifyPassed {
		status = JobFailed
		errMsg = "verification command failed"
	}
	e.finishJob(id, status, summary, diffStat, patch, verifyOut, errMsg, receipt, totalCost)
}

func (e *Engine) finishJob(id string, status JobStatus, summary, diffStat, patch, verifyOut, errMsg string, receipt *VerificationReceipt, cost float64) {
	summary = e.redact(summary)
	patch = e.redact(patch)
	verifyOut = e.redact(verifyOut)
	errMsg = e.redact(errMsg)
	e.mu.Lock()
	j := e.jobs[id]
	if j != nil {
		j.Status = status
		j.Summary = summary
		j.DiffStat = diffStat
		j.Patch = patch
		j.VerifyOutput = verifyOut
		j.Error = errMsg
		j.Receipt = receipt
		j.CostUSD = cost
		j.UpdatedAt = time.Now().UnixMilli()
		e.saveLocked()
		cp := *j
		e.mu.Unlock()
		e.emit("coding-job", cp)
		if e.store != nil {
			_, _ = e.store.AppendAudit("coding", "coding.finish", id, string(status), diffStat)
		}
		return
	}
	e.mu.Unlock()
}

func (e *Engine) execSandboxTool(ctx context.Context, workDir string, tc llm.ToolCall) string {
	var rawArgs map[string]any
	_ = json.Unmarshal(tc.Arguments, &rawArgs)
	strArg := func(k string) string {
		if v, ok := rawArgs[k].(string); ok {
			return v
		}
		return ""
	}
	intArg := func(k string) int {
		if v, ok := rawArgs[k].(float64); ok {
			return int(v)
		}
		return 0
	}
	readRaw := func(rel string) (string, error) {
		if e.sandboxBin != "" {
			out, err := exec.CommandContext(ctx, e.sandboxBin, "read", workDir, rel).CombinedOutput()
			if err != nil {
				return "", errors.New(string(out))
			}
			return string(out), nil
		}
		clean := filepath.Clean(rel)
		if strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
			return "", errors.New("path escapes sandbox")
		}
		raw, err := os.ReadFile(filepath.Join(workDir, clean))
		if err != nil {
			return "", err
		}
		return string(raw), nil
	}
	writeRaw := func(rel, content string) error {
		if e.sandboxBin != "" {
			cmd := exec.CommandContext(ctx, e.sandboxBin, "write", workDir, rel)
			cmd.Stdin = strings.NewReader(content)
			out, err := cmd.CombinedOutput()
			if err != nil {
				return errors.New(string(out))
			}
			return nil
		}
		clean := filepath.Clean(rel)
		if strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) || strings.HasPrefix(clean, ".git") {
			return errors.New("unsafe path")
		}
		full := filepath.Join(workDir, clean)
		_ = os.MkdirAll(filepath.Dir(full), 0o700)
		return os.WriteFile(full, []byte(content), 0o644)
	}

	switch tc.Name {
	case "sandbox_list":
		rel := strArg("path")
		if rel == "" {
			rel = "."
		}
		if e.sandboxBin != "" {
			out, err := exec.CommandContext(ctx, e.sandboxBin, "list", workDir, rel).CombinedOutput()
			if err != nil {
				return "error: " + string(out)
			}
			return string(out)
		}
		entries, err := os.ReadDir(filepath.Join(workDir, filepath.Clean(rel)))
		if err != nil {
			return "error: " + err.Error()
		}
		var names []string
		for _, ent := range entries {
			if ent.Name() != ".git" {
				names = append(names, ent.Name())
			}
		}
		return strings.Join(names, "\n")
	case "sandbox_read":
		rel := strArg("path")
		txt, err := readRaw(rel)
		if err != nil {
			return "error: " + err.Error()
		}
		startLine, endLine := intArg("startLine"), intArg("endLine")
		if startLine > 0 || endLine > 0 {
			lines := strings.Split(txt, "\n")
			if startLine < 1 {
				startLine = 1
			}
			if endLine <= 0 || endLine > len(lines) {
				endLine = len(lines)
			}
			if startLine > len(lines) {
				return ""
			}
			var sb strings.Builder
			for i := startLine; i <= endLine; i++ {
				sb.WriteString(fmt.Sprintf("%d: %s\n", i, lines[i-1]))
			}
			return sb.String()
		}
		return txt
	case "sandbox_edit":
		rel := strArg("path")
		target := strArg("target")
		replacement := strArg("replacement")
		if target == "" {
			return "error: target snippet cannot be empty"
		}
		txt, err := readRaw(rel)
		if err != nil {
			return "error: " + err.Error()
		}
		cnt := strings.Count(txt, target)
		if cnt == 0 {
			return "error: target snippet not found in " + rel
		}
		if cnt > 1 {
			return fmt.Sprintf("error: target snippet matched %d times in %s; include more surrounding context", cnt, rel)
		}
		updated := strings.Replace(txt, target, replacement, 1)
		if err := writeRaw(rel, updated); err != nil {
			return "error: " + err.Error()
		}
		return `{"ok":true}`
	case "sandbox_write":
		if err := writeRaw(strArg("path"), strArg("content")); err != nil {
			return "error: " + err.Error()
		}
		return `{"ok":true}`
	case "sandbox_test":
		ok, out := e.runVerifyCmd(ctx, workDir, strArg("command"))
		return e.redact(fmt.Sprintf("ok=%v\n%s", ok, out))
	default:
		return "error: unknown tool"
	}
}

func (e *Engine) runVerifyCmd(ctx context.Context, workDir, command string) (bool, string) {
	if e.sandboxBin != "" {
		cmd := exec.CommandContext(ctx, e.sandboxBin, "exec", "--root", workDir, "--mode", "offline", "--timeout-ms", "120000", "--", "/bin/sh", "-c", command)
		raw, err := cmd.CombinedOutput()
		var parsed struct {
			OK       bool   `json:"ok"`
			ExitCode int    `json:"exit_code"`
			Stdout   string `json:"stdout"`
			Stderr   string `json:"stderr"`
		}
		if err == nil && json.Unmarshal(raw, &parsed) == nil {
			// If running inside an outer nested container without offline_capable (exit 126), fail closed clearly.
			return parsed.OK, e.redact(strings.TrimSpace(parsed.Stdout + "\n" + parsed.Stderr))
		}
		return false, e.redact(string(raw))
	}
	if !e.allowUnsandboxed {
		return false, "fail-closed: nyx-sandbox binary is required to run coding verification commands"
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command)
	cmd.Dir = workDir
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + workDir, "LANG=C.UTF-8"}
	out, err := cmd.CombinedOutput()
	return err == nil, e.redact(string(out))
}

func (e *Engine) signReceipt(jobID, baseCommit, route, verifyCmd string, passed bool, patch string) (*VerificationReceipt, error) {
	r := &VerificationReceipt{
		SchemaVersion: 2,
		JobID:         jobID,
		BaseCommit:    baseCommit,
		ModelRoute:    route,
		VerifyCmd:     verifyCmd,
		VerifyPassed:  passed,
		PatchSHA3_512: pqcrypto.Sum512Hex([]byte(patch)),
		PatchBytes:    len(patch),
		GeneratedAt:   time.Now().UnixMilli(),
	}
	if e.signer != nil {
		r.SignerKeyID = e.signer.KeyID()
		r.SignerPubB64 = e.signer.PublicKeyBase64()
		canonical := fmt.Sprintf("nyx-patch-receipt-v2|%s|%s|%s|%v|%s|%d",
			r.JobID, r.BaseCommit, r.ModelRoute, r.VerifyPassed, r.PatchSHA3_512, r.GeneratedAt)
		sig, err := e.signer.Sign([]byte(canonical))
		if err != nil {
			return nil, err
		}
		r.Signature = sig
	}
	return r, nil
}

// VerifyReceiptSignature checks a receipt against a public key the caller already trusts. The key
// inside the receipt proves nothing: whoever forges a receipt also chooses that key.
func VerifyReceiptSignature(trustedPubB64 string, r VerificationReceipt, patch string) error {
	if !pqcrypto.EqualConstantTime(r.PatchSHA3_512, pqcrypto.Sum512Hex([]byte(patch))) {
		return errors.New("patch SHA3-512 digest mismatch")
	}
	canonical := fmt.Sprintf("nyx-patch-receipt-v2|%s|%s|%s|%v|%s|%d",
		r.JobID, r.BaseCommit, r.ModelRoute, r.VerifyPassed, r.PatchSHA3_512, r.GeneratedAt)
	return pqcrypto.VerifyMLDSA87(trustedPubB64, []byte(canonical), r.Signature)
}

func isSecretFilename(name string) bool {
	lower := strings.ToLower(name)
	if (lower == ".env" || (strings.HasPrefix(lower, ".env.") && lower != ".env.example" && lower != ".env.sample" && lower != ".env.template")) ||
		lower == ".npmrc" || lower == ".netrc" || lower == ".pypirc" || lower == "credentials.json" ||
		strings.HasPrefix(lower, "id_rsa") || strings.HasPrefix(lower, "id_ed25519") || strings.HasPrefix(lower, "id_ecdsa") ||
		strings.HasSuffix(lower, ".key") || strings.HasSuffix(lower, ".pem") || strings.HasSuffix(lower, ".agekey") ||
		strings.HasSuffix(lower, ".p12") || strings.HasSuffix(lower, ".pfx") || strings.HasSuffix(lower, ".jks") {
		return true
	}
	return false
}
