package cairn

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/llm"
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
	running        bool
	stopCh     chan struct{}
	wg         sync.WaitGroup
	active     map[string]int // projectID -> active goroutines
}

func NewDispatcher(board *Board, rt *router.Router, eg *egress.Router, gate *sentinel.Gate, sandboxBin, workspaceRoot string) *Dispatcher {
	return &Dispatcher{
		board:      board,
		router:     rt,
		egress:     eg,
		sentinel:   gate,
		sandboxBin: sandboxBin,
		workspace:  workspaceRoot,
		active:     make(map[string]int),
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
	if d.running {
		d.mu.Unlock()
		return
	}
	d.running = true
	d.stopCh = make(chan struct{})
	d.mu.Unlock()

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		ticker := time.NewTicker(1500 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-d.stopCh:
				return
			case <-ticker.C:
				d.Tick(context.Background())
			}
		}
	}()
}

func (d *Dispatcher) Stop() {
	d.mu.Lock()
	if !d.running {
		d.mu.Unlock()
		return
	}
	d.running = false
	close(d.stopCh)
	d.mu.Unlock()
	d.wg.Wait()
}

// Tick performs one non-blocking scheduling pass across all active Cairn projects.
func (d *Dispatcher) Tick(ctx context.Context) {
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
		cur := d.active[p.ID]
		d.mu.Unlock()
		for _, in := range p.Intents {
			if cur >= p.MaxWorkers {
				break
			}
			if in.To == nil && in.Worker == "" {
				workerID := fmt.Sprintf("nyx.explore.%s", in.ID)
				if _, claimed := d.board.ClaimIntent(p.ID, in.ID, workerID); claimed {
					cur++
					intentID := in.ID
					d.spawn(ctx, p.ID, func(wctx context.Context) {
						d.runExploreWorker(wctx, p.ID, intentID, workerID, false)
					})
				}
			}
		}

		// 3. Reason phase: when new facts/hints arrived since LastReasonHash and no reason lease active
		hash := GraphDigest(p)
		if p.Reason == nil && (len(p.Intents) == 0 || hash != p.LastReasonHash) && s.OpenIntents < p.MaxWorkers {
			workerID := "nyx.reason"
			if d.board.AcquireReason(p.ID, workerID, "graph_updated") {
				d.spawn(ctx, p.ID, func(wctx context.Context) {
					d.runReasonWorker(wctx, p.ID, workerID, hash)
				})
			}
		}
	}
}

func (d *Dispatcher) spawn(parent context.Context, projectID string, fn func(context.Context)) {
	d.mu.Lock()
	d.active[projectID]++
	d.mu.Unlock()
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		defer func() {
			d.mu.Lock()
			d.active[projectID]--
			d.mu.Unlock()
		}()
		ctx, cancel := context.WithTimeout(parent, 5*time.Minute)
		defer cancel()
		fn(ctx)
	}()
}

// WaitIdle waits until all in-flight OODA worker goroutines complete (used in deterministic tests).
func (d *Dispatcher) WaitIdle() {
	for {
		d.mu.Lock()
		total := 0
		for _, n := range d.active {
			total += n
		}
		d.mu.Unlock()
		if total == 0 {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func formatGraphSnapshot(p Project) string {
	var sb strings.Builder
	sb.WriteString("PROJECT: " + p.Title + "\nFACTS:\n")
	for _, f := range p.Facts {
		sev := ""
		if f.Severity != "" {
			sev = " [" + f.Severity + "]"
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
	costTotal := 0.0
	defer func() {
		d.board.ReleaseReason(projectID, workerID, graphHash, costTotal)
	}()
	p, ok := d.board.GetProject(projectID)
	if !ok || p.Status != StatusActive {
		return
	}

	sysPrompt := `You are the Cairn State-Space Reasoner for a cybersecurity & engineering blackboard.
Inspect the Fact-Intent hypergraph and Commander Hints.
Return ONLY valid JSON:
{"completed": false, "provingFacts": ["f001"], "summary": "why goal is met", "intents": [{"from": ["f001"], "description": "concrete next hypothesis or verification step"}]}
Rules:
- Set completed=true ONLY when recorded Facts objectively prove the goal with concrete evidence.
- Otherwise propose 1 to 3 concrete, non-overlapping exploration intents referencing exact Fact IDs in "from".` + d.securityPromptSuffix()

	res, cost, err := d.router.Stream(ctx, router.RolePlanner, llm.StreamRequest{
		SystemPrompt: sysPrompt,
		Messages:     []llm.Message{{Role: "user", Content: formatGraphSnapshot(p)}},
		MaxTokens:    16384,
		JSONMode:     true,
		ProjectID:    projectID,
	}, p.BudgetUSD, nil)
	costTotal += cost
	if err != nil {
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
		return
	}
	if parsed.Completed {
		_, _ = d.board.CompleteProject(projectID, parsed.ProvingFacts, parsed.Summary, workerID, costTotal)
		costTotal = 0
		return
	}
	for i, in := range parsed.Intents {
		if i >= 3 {
			break
		}
		_, _ = d.board.CreateIntent(projectID, in.From, in.Description, workerID, false)
	}
}

func (d *Dispatcher) runExploreWorker(ctx context.Context, projectID, intentID, workerID string, isBootstrap bool) {
	p, ok := d.board.GetProject(projectID)
	if !ok || p.Status != StatusActive {
		d.board.ReleaseIntent(projectID, intentID, workerID)
		return
	}
	var intent Intent
	for _, in := range p.Intents {
		if in.ID == intentID {
			intent = in
			break
		}
	}

	// Keep intent heartbeat alive while sandbox work runs.
	hbStop := make(chan struct{})
	go func() {
		tk := time.NewTicker(15 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-hbStop:
				return
			case <-ctx.Done():
				return
			case <-tk.C:
				d.board.HeartbeatIntent(projectID, intentID, workerID)
			}
		}
	}()
	defer close(hbStop)

	// Determine network mode: strictly offline unless owner explicitly granted a TargetScope!
	proxyURL := ""
	var allowedTargets []string
	if d.egress != nil && d.sentinel != nil && len(p.TargetScope) > 0 {
		if gr, granted := d.sentinel.TargetScopeFor(projectID); granted {
			allowedTargets = append([]string(nil), gr.AllowedTargets...)
			if u, _, err := d.egress.IssueScope(projectID+"-"+intentID, gr.AllowedTargets, gr.ViaProxy, 10*time.Minute); err == nil {
				proxyURL = u
				defer d.egress.RevokeScope(projectID + "-" + intentID)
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
{"fact": "concise objective finding with concrete evidence/line numbers/values", "severity": "info|low|medium|high|critical", "goalComplete": false}` + d.securityPromptSuffix()

	userMsg := formatGraphSnapshot(p) +
		fmt.Sprintf("\nASSIGNED INTENT (%s): %s (from %s)\n", intent.ID, intent.Description, strings.Join(intent.From, ", ")) +
		initialAudit

	messages := []llm.Message{{Role: "user", Content: userMsg}}
	costTotal := 0.0
	finalText := ""
	var rawProof strings.Builder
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
			d.board.RecordIntentFailure(projectID, intentID, workerID, "model error: "+err.Error())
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
				out = d.execWorkerCommand(ctx, p.RepoPath, proxyURL, args.Command)
				if !strings.HasPrefix(out, "error:") && rawProof.Len() < 64*1024 {
					rawProof.WriteString("$ " + args.Command + "\n" + capWorkerOutput(out, 8192) + "\n")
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
	}
	clean := strings.TrimSpace(finalText)
	clean = strings.TrimPrefix(clean, "```json")
	clean = strings.TrimPrefix(clean, "```")
	clean = strings.TrimSuffix(clean, "```")
	if json.Unmarshal([]byte(strings.TrimSpace(clean)), &parsed) != nil || strings.TrimSpace(parsed.Fact) == "" {
		parsed.Fact = strings.TrimSpace(finalText)
		if parsed.Fact == "" {
			d.board.RecordIntentFailure(projectID, intentID, workerID, "worker returned empty finding")
			return
		}
	}

	proofText := strings.TrimSpace(rawProof.String())
	fact, err := d.board.ConcludeIntentWithProof(projectID, intentID, workerID, parsed.Fact, parsed.Severity, proofText, proofText != "", costTotal)
	if err != nil {
		d.board.ReleaseIntent(projectID, intentID, workerID)
		return
	}
	d.board.EmitActivity(projectID, intentID, workerID, "concluded", fact.ID+": "+fact.Description)
	if parsed.GoalComplete {
		_, _ = d.board.CompleteProject(projectID, []string{fact.ID}, "Goal verified directly during exploration", workerID, 0)
	}
}

func capWorkerOutput(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	half := maxBytes / 2
	return s[:half] + "\n...[truncated " + fmt.Sprintf("%d", len(s)-maxBytes) + " bytes]...\n" + s[len(s)-half:]
}

func (d *Dispatcher) execWorkerCommand(ctx context.Context, repoPath, proxyURL, command string) string {
	root := d.workspace
	if strings.TrimSpace(repoPath) != "" {
		resolved, err := sentinel.ResolveWorkspacePath(d.workspace, repoPath, false)
		if err != nil {
			return "error: " + err.Error()
		}
		root = resolved
	}
	if d.sandboxBin == "" {
		return "error: nyx-sandbox binary not configured"
	}
	mode := "offline"
	args := []string{"exec", "--root", root, "--timeout-ms", "30000"}
	if proxyURL != "" {
		mode = "proxy"
		args = append(args, "--mode", mode, "--proxy", proxyURL)
	} else {
		args = append(args, "--mode", mode)
	}
	args = append(args, "--", "/bin/sh", "-c", command)
	out, err := exec.CommandContext(ctx, d.sandboxBin, args...).CombinedOutput()
	text := capWorkerOutput(string(out), 32*1024)
	if err != nil {
		return "sandbox error: " + text
	}
	return text
}
