package cairn

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/sentinel"
)

// BrowserRecon allows Cairn exploration workers to inspect authorized live web targets
// through Nyx's C++ fingerprint-chromium kernel without escaping TargetScope.
type BrowserRecon interface {
	ScopedRecon(ctx context.Context, allowedTargets []string, rawURL, mode string) (string, error)
}

// Dispatcher runs concurrent OODA workers (Bootstrap, Reason, Explore) over active Cairn projects.
type Dispatcher struct {
	mu             sync.Mutex
	board          *Board
	router         *router.Router
	egress         *egress.Router
	sentinel       *sentinel.Gate
	browser        BrowserRecon
	sandboxBin     string
	workspace      string
	promptProvider func() string
	active         map[string]map[int]context.CancelFunc // projectID -> running workers
	nextWorker     int
	heartbeatEvery time.Duration

	life     context.Context // parent of every worker; cancelled by Stop
	lifeStop context.CancelFunc
	loopOn   bool
	stopped  bool
	loop     sync.WaitGroup
	workers  sync.WaitGroup
}

const (
	workerTimeout = 5 * time.Minute
	budgetPause   = 15 * time.Minute // wait before retrying work that a spending limit blocked
	stopGrace     = 10 * time.Second
)

func NewDispatcher(board *Board, rt *router.Router, eg *egress.Router, gate *sentinel.Gate, sandboxBin, workspaceRoot string) *Dispatcher {
	d := &Dispatcher{
		board:          board,
		router:         rt,
		egress:         eg,
		sentinel:       gate,
		sandboxBin:     sandboxBin,
		workspace:      workspaceRoot,
		active:         make(map[string]map[int]context.CancelFunc),
		heartbeatEvery: 15 * time.Second,
	}
	d.life, d.lifeStop = context.WithCancel(context.Background())
	board.mu.Lock()
	board.onInactive = d.cancelProject
	board.mu.Unlock()
	return d
}

// cancelProject stops all workers of a project, or of every project if projectID is empty.
func (d *Dispatcher) cancelProject(projectID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for id, workers := range d.active {
		if projectID == "" || id == projectID {
			for _, cancel := range workers {
				cancel()
			}
		}
	}
}

func (d *Dispatcher) SetBrowser(br BrowserRecon) {
	d.mu.Lock()
	d.browser = br
	d.mu.Unlock()
}

func (d *Dispatcher) SetPromptProvider(fn func() string) {
	d.mu.Lock()
	d.promptProvider = fn
	d.mu.Unlock()
}

func (d *Dispatcher) securityPromptSuffix() string {
	d.mu.Lock()
	fn := d.promptProvider
	d.mu.Unlock()
	if fn == nil {
		return ""
	}
	if s := strings.TrimSpace(fn()); s != "" {
		return "\n\n[OWNER SECURITY & INVESTIGATION RULES — AUTHORITATIVE]\n" + s
	}
	return ""
}

func (d *Dispatcher) Start() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.loopOn {
		return
	}
	d.loopOn = true
	if d.stopped {
		d.stopped = false
		d.life, d.lifeStop = context.WithCancel(context.Background())
	}
	ctx := d.life
	d.loop.Add(1)
	go func() {
		defer d.loop.Done()
		ticker := time.NewTicker(1500 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				d.Tick(ctx)
			}
		}
	}()
}

// Stop cancels the scheduling loop and all workers, including those started by a manual Tick, and waits for them (bounded).
func (d *Dispatcher) Stop() {
	d.mu.Lock()
	d.stopped = true
	d.loopOn = false
	d.lifeStop()
	d.mu.Unlock()
	d.loop.Wait()
	done := make(chan struct{})
	go func() { d.workers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(stopGrace):
		// A driver ignored cancellation. Its leases are released on the next start.
	}
}

// Tick performs one non-blocking scheduling pass across all active Cairn projects.
func (d *Dispatcher) Tick(ctx context.Context) {
	d.mu.Lock()
	stopped := d.stopped
	d.mu.Unlock()
	if stopped || ctx.Err() != nil {
		return
	}
	summaries := d.board.ListProjects()
	for _, s := range summaries {
		if s.Status != StatusActive {
			continue
		}
		p, ok := d.board.GetProject(s.ID)
		if !ok || p.Status != StatusActive {
			continue
		}
		if p.BudgetUSD > 0 && p.SpentUSD >= p.BudgetUSD {
			continue
		}
		// 1. Bootstrap phase: new project with 0 intents & BootstrapEnabled
		if len(p.Intents) == 0 && p.BootstrapEnabled {
			if in, err := d.board.CreateIntent(p.ID, []string{"origin"}, "bootstrap", "nyx.bootstrap", true); err == nil {
				d.spawn(ctx, p.ID, func(wctx context.Context) {
					d.runExploreWorker(wctx, p.ID, in.ID, "nyx.bootstrap", true)
				})
			}
			continue
		}

		// 2. Claim unclaimed open Intents concurrently up to p.MaxWorkers
		d.mu.Lock()
		cur := len(d.active[p.ID])
		d.mu.Unlock()
		for _, in := range p.Intents {
			if cur >= p.MaxWorkers {
				break
			}
			if in.To == nil && in.Worker == "" {
				workerID := newWorkerID("nyx.explore." + in.ID)
				if _, claimed := d.board.ClaimIntent(p.ID, in.ID, workerID); claimed {
					cur++
					intentID, isBootstrap := in.ID, in.Creator == "nyx.bootstrap"
					d.spawn(ctx, p.ID, func(wctx context.Context) {
						d.runExploreWorker(wctx, p.ID, intentID, workerID, isBootstrap)
					})
				}
			}
		}

		// 3. Reason phase: when new facts/hints arrived since LastReasonHash and no reason lease active
		hash := GraphDigest(p)
		if p.Reason == nil && hash != p.LastReasonHash && s.OpenIntents < p.MaxWorkers {
			workerID := newWorkerID("nyx.reason")
			if d.board.AcquireReason(p.ID, workerID, "graph_updated") {
				d.spawn(ctx, p.ID, func(wctx context.Context) {
					d.runReasonWorker(wctx, p.ID, workerID, hash)
				})
			}
		}
	}
}

// newWorkerID makes each lease holder distinct, so a late worker can never act on its successor's lease.
func newWorkerID(prefix string) string {
	rnd, _ := pqcrypto.RandomHex(3)
	return prefix + "." + rnd
}

func (d *Dispatcher) spawn(parent context.Context, projectID string, fn func(context.Context)) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.stopped {
		return // leases taken for this worker are released on the next start
	}
	ctx, cancel := context.WithTimeout(d.life, workerTimeout)
	unlink := context.AfterFunc(parent, cancel)
	id := d.nextWorker
	d.nextWorker++
	if d.active[projectID] == nil {
		d.active[projectID] = make(map[int]context.CancelFunc)
	}
	d.active[projectID][id] = cancel
	d.workers.Add(1)
	go func() {
		defer d.workers.Done()
		defer func() {
			unlink()
			cancel()
			d.mu.Lock()
			delete(d.active[projectID], id)
			if len(d.active[projectID]) == 0 {
				delete(d.active, projectID)
			}
			d.mu.Unlock()
		}()
		fn(ctx)
	}()
}

// WaitIdle waits until all in-flight OODA worker goroutines complete (used in deterministic tests).
func (d *Dispatcher) WaitIdle() { d.workers.Wait() }

// keepLease calls beat regularly until stop is called. If the lease is lost, the worker's context is cancelled.
func (d *Dispatcher) keepLease(ctx context.Context, beat func() bool) (leased context.Context, stop func()) {
	leased, cancel := context.WithCancel(ctx)
	go func() {
		tk := time.NewTicker(d.heartbeatEvery)
		defer tk.Stop()
		for {
			select {
			case <-leased.Done():
				return
			case <-tk.C:
				if !beat() {
					cancel()
					return
				}
			}
		}
	}()
	return leased, cancel
}

func isBudgetError(err error) bool { return strings.Contains(err.Error(), "BUDGET_EXCEEDED") }

func formatGraphSnapshot(p Project) string {
	var sb strings.Builder
	sb.WriteString("PROJECT: " + p.Title + "\nFACTS:\n")
	for _, f := range p.Facts {
		sev := ""
		if f.Severity != "" {
			sev = " [" + f.Severity + "]"
		}
		switch {
		case f.ID == "origin" || f.ID == "goal":
		case f.VerifiedPoC:
			sev += " [VERIFIED: proof command re-run with exit 0]"
		default:
			sev += " [UNVERIFIED]"
		}
		if f.GoalClaim {
			sev += " [worker claims the goal is met — confirm independently]"
		}
		sb.WriteString(fmt.Sprintf("- %s%s: %s\n", f.ID, sev, f.Description))
	}
	sb.WriteString("INTENTS:\n")
	for _, in := range p.Intents {
		to := "OPEN"
		if in.To != nil {
			to = *in.To
		}
		sb.WriteString(fmt.Sprintf("- %s (%s -> %s): %s\n", in.ID, strings.Join(in.From, "+"), to, in.Description))
	}
	if len(p.Hints) > 0 {
		sb.WriteString("COMMANDER HINTS:\n")
		for _, h := range p.Hints {
			sb.WriteString(fmt.Sprintf("- %s (%s): %s\n", h.ID, h.Creator, h.Content))
		}
	}
	return sb.String()
}

func (d *Dispatcher) runReasonWorker(ctx context.Context, projectID, workerID, graphHash string) {
	p, ok := d.board.GetProject(projectID)
	if !ok || p.Status != StatusActive {
		d.board.AbandonReason(projectID, workerID, 0)
		return
	}
	lease := ctx
	ctx, stop := d.keepLease(ctx, func() bool { return d.board.HeartbeatReason(projectID, workerID) })
	defer stop()

	sysPrompt := `You are the Cairn State-Space Reasoner for a cybersecurity & engineering blackboard.
Inspect the Fact-Intent hypergraph and Commander Hints.
Return ONLY valid JSON:
{"completed": false, "provingFacts": ["f001"], "summary": "why goal is met", "intents": [{"from": ["f001"], "description": "concrete next hypothesis or verification step"}]}
Rules:
- Set completed=true ONLY when recorded Facts objectively prove the goal with concrete evidence. List those Facts in provingFacts.
- UNVERIFIED Facts and a worker's claim that the goal is met are not proof by themselves: check them against the other Facts, or propose an intent that verifies them.
- Otherwise propose 1 to 3 concrete, non-overlapping exploration intents referencing exact Fact IDs in "from".` + d.securityPromptSuffix()

	res, cost, err := d.router.Stream(ctx, router.RolePlanner, llm.StreamRequest{
		SystemPrompt: sysPrompt,
		Messages:     []llm.Message{{Role: "user", Content: formatGraphSnapshot(p)}},
		MaxTokens:    16384,
		JSONMode:     true,
		ProjectID:    projectID,
	}, p.BudgetUSD, nil)
	if err != nil {
		switch {
		case ctx.Err() != nil && lease.Err() != context.DeadlineExceeded:
			d.board.AbandonReason(projectID, workerID, cost)
		default:
			d.board.FailReason(projectID, workerID, graphHash, "planner error: "+err.Error(), false, cost)
		}
		return
	}

	var parsed struct {
		Completed    bool     `json:"completed"`
		ProvingFacts []string `json:"provingFacts"`
		Summary      string   `json:"summary"`
		Intents      []struct {
			From        []string `json:"from"`
			Description string   `json:"description"`
		} `json:"intents"`
	}
	raw := strings.TrimSpace(res.Text)
	raw = strings.TrimPrefix(raw, "```json")
	raw = strings.TrimPrefix(raw, "```")
	raw = strings.TrimSuffix(raw, "```")
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &parsed); err != nil {
		d.board.FailReason(projectID, workerID, graphHash, "planner returned no valid JSON", true, cost)
		return
	}
	if !d.board.HeartbeatReason(projectID, workerID) { // stopped or replaced meanwhile: the plan is outdated
		d.board.AbandonReason(projectID, workerID, cost)
		return
	}
	if parsed.Completed {
		if _, err := d.board.CompleteProject(projectID, parsed.ProvingFacts, parsed.Summary, workerID, cost); err != nil {
			d.board.FailReason(projectID, workerID, graphHash, err.Error(), true, cost)
		}
		return
	}
	created := 0
	for i, in := range parsed.Intents {
		if i >= 3 {
			break
		}
		if _, err := d.board.CreateIntent(projectID, in.From, in.Description, workerID, false); err == nil {
			created++
		}
	}
	if created == 0 && !d.board.hasOpenIntent(projectID) {
		d.board.FailReason(projectID, workerID, graphHash, "planner proposed no usable next step", true, cost)
		return
	}
	d.board.ReleaseReason(projectID, workerID, graphHash, cost)
}

// proof is a successful tool call that the worker may name as evidence.
type proof struct {
	label string // what the model passes as proofCommand
	rerun func(context.Context) (output string, ok bool)
}

func (d *Dispatcher) runExploreWorker(ctx context.Context, projectID, intentID, workerID string, isBootstrap bool) {
	p, ok := d.board.GetProject(projectID)
	if !ok || p.Status != StatusActive {
		d.board.ReleaseIntent(projectID, intentID, workerID, 0, 0)
		return
	}
	var intent Intent
	for _, in := range p.Intents {
		if in.ID == intentID {
			intent = in
			break
		}
	}

	lease := ctx
	ctx, stop := d.keepLease(ctx, func() bool { return d.board.HeartbeatIntent(projectID, intentID, workerID) })
	defer stop()

	// Determine network mode: strictly offline unless owner explicitly granted a TargetScope!
	proxyURL := ""
	var allowedTargets []string
	if d.egress != nil && d.sentinel != nil && len(p.TargetScope) > 0 {
		if gr, granted := d.sentinel.TargetScopeFor(projectID); granted {
			ttl := min(2*workerTimeout, time.Until(time.UnixMilli(gr.ExpiresAt)))
			if ttl > 0 {
				allowedTargets = append([]string(nil), gr.AllowedTargets...)
				if u, _, err := d.egress.IssueScope(projectID+"-"+intentID, gr.AllowedTargets, gr.ViaProxy, ttl); err == nil {
					proxyURL = u
					defer d.egress.RevokeScope(projectID + "-" + intentID)
				}
			}
		}
	}

	// On bootstrap of a local repo, run high-speed Rust `nyx-sandbox audit` confined to workspaceRoot first!
	initialAudit := ""
	if isBootstrap && p.RepoPath != "" && d.sandboxBin != "" {
		if resolved, err := sentinel.ResolveWorkspacePath(d.workspace, p.RepoPath, false); err == nil {
			if out, err := exec.CommandContext(ctx, d.sandboxBin, "audit", resolved).Output(); err == nil {
				initialAudit = "\nINITIAL RUST STATIC AUDIT:\n" + string(out)
			}
		}
	}

	tools := []llm.ToolSchema{
		{
			Name:        "sandbox_exec",
			Description: "Run a read-only recon/analysis command inside an isolated Nyx sandbox.",
			Parameters: map[string]any{
				"type": "object", "required": []string{"command"},
				"properties": map[string]any{"command": map[string]any{"type": "string"}},
			},
		},
	}
	d.mu.Lock()
	br := d.browser
	d.mu.Unlock()
	if br != nil && len(allowedTargets) > 0 {
		tools = append(tools, llm.ToolSchema{
			Name:        "browser_recon",
			Description: "Inspect an authorized web target inside Nyx's C++ fingerprint-chromium browser (strictly limited to TargetScope) and return semantic markdown + passive XHR network endpoints.",
			Parameters: map[string]any{
				"type": "object", "required": []string{"url"},
				"properties": map[string]any{
					"url":  map[string]any{"type": "string"},
					"mode": map[string]any{"type": "string", "enum": []string{"markdown", "links", "interactive", "network"}},
				},
			},
		})
	}

	sysPrompt := `You are a Cairn OODA Exploration Worker inside an isolated sandbox.
Investigate ONLY the assigned Intent based on the Fact-Intent graph.
Use sandbox_exec if verification is needed. When done, return ONLY valid JSON:
{"fact": "concise objective finding with concrete evidence/line numbers/values", "severity": "info|low|medium|high|critical", "proofCommand": "", "proofExpect": "", "goalComplete": false}
- proofCommand: the exact sandbox_exec command (or "browser_recon <url>") you ran that proves the finding. It must exit 0 and is run again independently; without it the finding stays unverified and high/critical is downgraded.
- proofExpect: text that the output of proofCommand must contain.` + d.securityPromptSuffix()

	userMsg := formatGraphSnapshot(p) +
		fmt.Sprintf("\nASSIGNED INTENT (%s): %s (from %s)\n", intent.ID, intent.Description, strings.Join(intent.From, ", ")) +
		initialAudit

	messages := []llm.Message{{Role: "user", Content: userMsg}}
	costTotal := 0.0
	finalText := ""
	var rawProof strings.Builder
	var proofs []proof
	if initialAudit != "" {
		rawProof.WriteString(initialAudit)
		rawProof.WriteString("\n")
	}
	d.board.EmitActivity(projectID, intentID, workerID, "started", intent.Description)

	for turn := 0; turn < 6; turn++ {
		useTools := tools
		jsonMode := false
		if turn == 5 {
			useTools = nil
			jsonMode = true
		}
		res, cost, err := d.router.Stream(ctx, router.RoleCairnWorker, llm.StreamRequest{
			SystemPrompt: sysPrompt,
			Messages:     messages,
			Tools:        useTools,
			MaxTokens:    16384,
			JSONMode:     jsonMode,
			ProjectID:    projectID,
		}, p.BudgetUSD, nil)
		costTotal += cost
		if err != nil {
			d.board.EmitActivity(projectID, intentID, workerID, "error", err.Error())
			switch {
			case ctx.Err() != nil && lease.Err() != context.DeadlineExceeded:
				d.board.ReleaseIntent(projectID, intentID, workerID, costTotal, 0) // stopped, not failed
			case isBudgetError(err):
				d.board.ReleaseIntent(projectID, intentID, workerID, costTotal, budgetPause)
			default:
				d.board.RecordIntentFailure(projectID, intentID, workerID, "model error: "+err.Error(), true, costTotal)
			}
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
			finalText = res.Text
			break
		}
		for _, tc := range res.ToolCalls {
			var out string
			if tc.Name == "browser_recon" && br != nil && len(allowedTargets) > 0 {
				var bArgs struct {
					URL  string `json:"url"`
					Mode string `json:"mode"`
				}
				_ = json.Unmarshal(tc.Arguments, &bArgs)
				d.board.EmitActivity(projectID, intentID, workerID, "tool", "browser_recon "+bArgs.URL)
				resStr, err := br.ScopedRecon(ctx, allowedTargets, bArgs.URL, bArgs.Mode)
				if err != nil {
					out = "browser_recon error: " + err.Error()
				} else {
					out = resStr
					proofs = append(proofs, proof{"browser_recon " + strings.TrimSpace(bArgs.URL), func(ctx context.Context) (string, bool) {
						again, err := br.ScopedRecon(ctx, allowedTargets, bArgs.URL, bArgs.Mode)
						return again, err == nil
					}})
					if rawProof.Len() < 64*1024 {
						rawProof.WriteString("$ browser_recon " + bArgs.URL + "\n" + capWorkerOutput(resStr, 8192) + "\n")
					}
				}
			} else {
				var args struct {
					Command string `json:"command"`
				}
				_ = json.Unmarshal(tc.Arguments, &args)
				d.board.EmitActivity(projectID, intentID, workerID, "tool", "$ "+args.Command)
				res := d.execWorkerCommand(ctx, p.RepoPath, proxyURL, args.Command)
				out = res.text
				if res.ok {
					proofs = append(proofs, proof{strings.TrimSpace(args.Command), func(ctx context.Context) (string, bool) {
						again := d.execWorkerCommand(ctx, p.RepoPath, proxyURL, args.Command)
						return again.stdout, again.ok
					}})
					if rawProof.Len() < 64*1024 {
						rawProof.WriteString("$ " + args.Command + "\n" + capWorkerOutput(out, 8192) + "\n")
					}
				}
			}
			messages = append(messages, llm.Message{
				Role: "tool", ToolCallID: tc.ID, ToolName: tc.Name, Content: out,
			})
		}
	}

	var parsed struct {
		Fact         string `json:"fact"`
		Severity     string `json:"severity"`
		GoalComplete bool   `json:"goalComplete"`
		ProofCommand string `json:"proofCommand"`
		ProofExpect  string `json:"proofExpect"`
	}
	clean := strings.TrimSpace(finalText)
	clean = strings.TrimPrefix(clean, "```json")
	clean = strings.TrimPrefix(clean, "```")
	clean = strings.TrimSuffix(clean, "```")
	if json.Unmarshal([]byte(strings.TrimSpace(clean)), &parsed) != nil || strings.TrimSpace(parsed.Fact) == "" {
		parsed.Fact = strings.TrimSpace(finalText)
		if parsed.Fact == "" {
			d.board.RecordIntentFailure(projectID, intentID, workerID, "worker returned empty finding", false, costTotal)
			return
		}
	}

	proofText := strings.TrimSpace(rawProof.String())
	verified := false
	if want := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(parsed.ProofCommand), "$ ")); want != "" {
		for _, pr := range proofs {
			if pr.label != want {
				continue
			}
			d.board.EmitActivity(projectID, intentID, workerID, "verifying", "$ "+want)
			out, ok := pr.rerun(ctx)
			if ok && strings.TrimSpace(out) != "" && strings.Contains(out, strings.TrimSpace(parsed.ProofExpect)) {
				verified = true
				proofText = "$ " + want + "\n" + capWorkerOutput(out, 8192)
			}
			break
		}
	}
	if ctx.Err() != nil && lease.Err() != context.DeadlineExceeded {
		d.board.ReleaseIntent(projectID, intentID, workerID, costTotal, 0)
		return
	}
	// A worker's goalComplete is only a claim on the fact: the reasoner confirms it in a separate pass.
	fact, err := d.board.ConcludeIntentWithProof(projectID, intentID, workerID, parsed.Fact, parsed.Severity, proofText, verified, parsed.GoalComplete, costTotal)
	if err != nil {
		d.board.ReleaseIntent(projectID, intentID, workerID, costTotal, 0)
		return
	}
	d.board.EmitActivity(projectID, intentID, workerID, "concluded", fact.ID+": "+fact.Description)
}

func capWorkerOutput(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	half := maxBytes / 2
	return s[:half] + "\n...[truncated " + fmt.Sprintf("%d", len(s)-maxBytes) + " bytes]...\n" + s[len(s)-half:]
}

type workerResult struct {
	text   string // what the model sees
	stdout string
	ok     bool // the command itself ran to the end with exit code 0
}

func (d *Dispatcher) execWorkerCommand(ctx context.Context, repoPath, proxyURL, command string) workerResult {
	root := d.workspace
	if strings.TrimSpace(repoPath) != "" {
		resolved, err := sentinel.ResolveWorkspacePath(d.workspace, repoPath, false)
		if err != nil {
			return workerResult{text: "error: " + err.Error()}
		}
		root = resolved
	}
	if d.sandboxBin == "" {
		return workerResult{text: "error: nyx-sandbox binary not configured"}
	}
	args := []string{"exec", "--root", root, "--timeout-ms", "30000"}
	if proxyURL != "" {
		args = append(args, "--mode", "proxy", "--proxy", proxyURL)
	} else {
		args = append(args, "--mode", "offline")
	}
	args = append(args, "--", "/bin/sh", "-c", command)
	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, d.sandboxBin, args...)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	cmd.WaitDelay = 2 * time.Second // do not wait for orphans that keep the pipes open
	if err := cmd.Run(); err != nil {
		return workerResult{text: "sandbox error: " + capWorkerOutput(stdout.String()+stderr.String(), 32*1024)}
	}
	// nyx-sandbox itself exits 0 whenever it could run the command; the command's own result is in the JSON.
	var res struct {
		OK       bool   `json:"ok"`
		ExitCode *int   `json:"exit_code"`
		TimedOut bool   `json:"timed_out"`
		Stdout   string `json:"stdout"`
	}
	text := capWorkerOutput(stdout.String(), 32*1024)
	if err := json.Unmarshal(stdout.Bytes(), &res); err != nil || res.ExitCode == nil {
		return workerResult{text: "sandbox error: unreadable result: " + text}
	}
	return workerResult{text: text, stdout: res.Stdout, ok: res.OK && *res.ExitCode == 0 && !res.TimedOut}
}
