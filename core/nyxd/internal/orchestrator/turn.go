package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os/exec"
	"runtime/debug"
	"strings"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/sentinel"
)

var errChatDeleted = errors.New("stopped: the chat was deleted")

// turn is one live run of one chat.
type turn struct {
	o         *Orchestrator
	run       *activeRun
	sessionID string
	effort    string
	budgetUSD float64
	cost      float64
	route     string
	lastText  string
	paused    string
}

// executeTurn runs a claimed turn to its end. The chat is released before the final event goes out, so a client
// that reacts to "done" or "error" never finds the run still listed as active. A panic ends only this turn.
func (o *Orchestrator) executeTurn(ctx context.Context, run *activeRun, sessionID, mode, effort string, budgetUSD float64) (res turnResult) {
	t := &turn{o: o, run: run, sessionID: sessionID, effort: effort, budgetUSD: budgetUSD}
	defer func() {
		if p := recover(); p != nil {
			log.Printf("orchestrator: turn %s panicked: %v\n%s", run.id, p, debug.Stack())
			res = turnResult{reply: t.lastText, costUSD: t.cost, err: errors.New("internal error, the turn was stopped")}
		}
		run.cancel()
		o.mu.Lock()
		if o.runs[sessionID] == run {
			delete(o.runs, sessionID)
		}
		o.mu.Unlock()
		close(run.done)
		ev := RunEvent{Type: "done", RouteUsed: t.route, CostUSD: t.cost}
		if res.err != nil {
			msg := res.err.Error()
			if errors.Is(res.err, context.Canceled) {
				msg = "stopped"
			}
			ev = RunEvent{Type: "error", Error: msg, RouteUsed: t.route, CostUSD: t.cost}
		}
		t.emit(ev)
	}()

	// A turn that starts with workspace access keeps it when a timed window runs out halfway. The lease is based
	// on the owner's policy alone and ends at once when the owner revokes access.
	if o.sentinel != nil && o.sentinel.HasPolicyGrant(sessionID) {
		leaseID := o.sentinel.AcquireTaskLease(sessionID, "turn:"+run.id)
		defer o.sentinel.ReleaseTaskLease(leaseID)
	}
	err := t.execute(ctx, mode)
	if err != nil && ctx.Err() != nil && !errors.Is(err, errChatDeleted) {
		err = ctx.Err()
	}
	return turnResult{reply: t.lastText, costUSD: t.cost, pausedReason: t.paused, err: err}
}

func (t *turn) emit(ev RunEvent) {
	ev.RunID, ev.SessionID = t.run.id, t.sessionID
	t.o.emit(ev)
}

// append stores a message of this turn. It fails if the chat was deleted or the disk refused.
func (t *turn) append(msg ChatMessage) error {
	o := t.o
	id, err := pqcrypto.RandomHex(4)
	if err != nil {
		return err
	}
	msg.ID = "msg_" + id
	if msg.Images, err = o.spillImages(t.sessionID, msg.Images); err != nil {
		return err
	}
	o.mu.Lock()
	s := t.run.sess
	if o.sessions[t.sessionID] != s {
		o.mu.Unlock()
		return errChatDeleted
	}
	s.Messages = append(s.Messages, msg)
	snap := s.touchLocked()
	s.Messages[len(s.Messages)-1].CreatedAt = snap.UpdatedAt
	snap.Messages[len(snap.Messages)-1].CreatedAt = snap.UpdatedAt
	o.mu.Unlock()
	return o.persistSession(snap)
}

// changePlan edits the live plan under the lock, stores it, and sends clients their own copy.
func (t *turn) changePlan(edit func(p *PlanArtifact) error) error {
	o := t.o
	o.mu.Lock()
	s := t.run.sess
	if o.sessions[t.sessionID] != s {
		o.mu.Unlock()
		return errChatDeleted
	}
	if s.ActivePlan == nil {
		o.mu.Unlock()
		return errors.New("there is no active plan")
	}
	if err := edit(s.ActivePlan); err != nil {
		o.mu.Unlock()
		return err
	}
	snap := s.touchLocked()
	o.mu.Unlock()
	t.emit(RunEvent{Type: "plan-updated", Plan: clonePlan(snap.ActivePlan)})
	return o.persistSession(snap)
}

func (t *turn) plan() *PlanArtifact {
	t.o.mu.Lock()
	defer t.o.mu.Unlock()
	return clonePlan(t.run.sess.ActivePlan)
}

// stream makes one model call. Whatever text had arrived when a call is stopped or fails is kept in the chat,
// marked as interrupted.
func (t *turn) stream(ctx context.Context, role router.Role, req llm.StreamRequest, showText bool) (llm.CompleteResult, float64, error) {
	o := t.o
	msgs, ok := o.llmHistory(t.sessionID, t.run)
	if !ok {
		return llm.CompleteResult{}, 0, errChatDeleted
	}
	req.Messages = msgs
	req.ReasoningEffort = t.effort
	req.SessionID = t.sessionID
	if t.budgetUSD > 0 {
		// The cap covers this run only, so the ledger key must not be shared with earlier runs.
		req.ProjectID = router.RunProjectID(t.sessionID, t.run.id)
	}
	var text, thinking strings.Builder
	res, cost, err := o.router.Stream(ctx, role, req, t.budgetUSD, func(ev llm.StreamEvent) {
		switch ev.Type {
		case "text-delta":
			text.WriteString(ev.Delta)
			if showText {
				t.emit(RunEvent{Type: ev.Type, Delta: ev.Delta})
			}
		case "notice":
			t.emit(RunEvent{Type: ev.Type, Delta: ev.Delta})
		case "thinking-delta":
			thinking.WriteString(ev.Delta)
			t.emit(RunEvent{Type: ev.Type, Delta: ev.Delta})
		}
	})
	t.cost += cost
	if res.RouteUsed != "" {
		t.route = res.RouteUsed
	}
	if err != nil {
		if text.Len()+thinking.Len() > 0 {
			if text.Len() > 0 {
				t.lastText = text.String()
			}
			if aerr := t.append(ChatMessage{
				Role: "assistant", Content: text.String(), Thinking: thinking.String(),
				RouteUsed: res.RouteUsed, CostUSD: cost, Interrupted: true,
			}); aerr != nil && !errors.Is(aerr, errChatDeleted) {
				log.Printf("orchestrator: partial reply of %s was not saved: %v", t.run.id, aerr)
			}
		}
		return res, cost, err
	}
	return res, cost, nil
}

// callTool runs one tool call and stores its result. After a stop, the remaining calls of the message get a
// result that says so, because providers reject a history with unanswered calls.
func (t *turn) callTool(ctx context.Context, tc llm.ToolCall) error {
	if ctx.Err() != nil {
		return t.append(ChatMessage{Role: "tool", ToolCallID: tc.ID, ToolName: tc.Name, Content: "error: not run, the owner stopped this turn"})
	}
	t.emit(RunEvent{Type: "tool-start", Tool: tc.Name})
	var out string
	var imgs []llm.ImageBlock
	var ok bool
	if tc.Name == "update_plan_step" {
		out, ok = t.updatePlanStep(tc)
	} else {
		out, imgs, ok = t.o.invokeTool(ctx, t.sessionID, tc)
	}
	if t.o.vault != nil {
		out = t.o.vault.Redact(out)
	}
	if strings.Contains(out, "TAKEOVER_REQUIRED") {
		t.paused = "Browser awaits Owner Take-Over"
	}
	t.emit(RunEvent{Type: "tool-end", Tool: tc.Name, OK: ok, Output: truncateStr(out, 600)})
	return t.append(ChatMessage{Role: "tool", ToolCallID: tc.ID, ToolName: tc.Name, Content: out, Images: imgs})
}

func (t *turn) execute(ctx context.Context, mode string) error {
	if mode == "plan" {
		answered, err := t.makePlan(ctx, "")
		if err != nil || answered {
			return err
		}
	}
	replans := 0
	reminded := false
	recentCalls := make([]string, 0, 8)
	for step := 0; step < defaultMaxSteps; step++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		res, cost, err := t.stream(ctx, router.RoleExecutor, llm.StreamRequest{
			SystemPrompt: t.o.systemPrompt(""),
			Tools:        t.o.sessionTools(t.sessionID, false),
			MaxTokens:    8192,
		}, true)
		if err != nil {
			return err
		}
		if res.Text != "" {
			t.lastText = res.Text
		}
		if err := t.append(ChatMessage{
			Role: "assistant", Content: res.Text, Thinking: res.Thinking,
			ToolCalls: res.ToolCalls, ProviderParts: res.ProviderParts,
			Plan: t.plan(), RouteUsed: res.RouteUsed, CostUSD: cost,
		}); err != nil {
			return err
		}

		if len(res.ToolCalls) > 0 {
			for _, tc := range res.ToolCalls {
				sig := tc.Name + ":" + string(tc.Arguments)
				recentCalls = append(recentCalls, sig)
				if len(recentCalls) > 6 {
					recentCalls = recentCalls[1:]
				}
				// Detect both exact 4x repeats and alternating A/B/A/B/A/B loops.
				if isLooping(recentCalls) {
					err = t.append(ChatMessage{
						Role: "tool", ToolCallID: tc.ID, ToolName: tc.Name,
						Content: "LOOP_GUARD: Repeated tool call cycle detected. Stop repeating calls and summarize current findings or blockers for the owner.",
					})
				} else {
					err = t.callTool(ctx, tc)
				}
				if err != nil {
					return err
				}
			}
			if t.paused != "" {
				continue // the model still gets to tell the owner what it needs
			}
			if reason := t.planTrouble(); reason != "" && replans < defaultMaxReplans {
				replans++
				if _, err := t.makePlan(ctx, reason); err != nil {
					return err
				}
			}
			continue
		}

		// The model considers itself finished. Without a plan, or while the owner is needed, so is the turn.
		plan := t.plan()
		if plan == nil || t.paused != "" {
			return nil
		}
		if open := openSteps(plan); len(open) > 0 && !reminded {
			reminded = true
			if err := t.nudge("These plan steps have no final status yet: " + strings.Join(open, "; ") +
				". Finish them, or call update_plan_step to mark each one done, failed (with the reason) or skipped. Then give the final answer."); err != nil {
				return err
			}
			continue
		}
		reason, err := t.verifyPlan(ctx)
		if err != nil {
			return err
		}
		if reason == "" {
			return nil
		}
		if replans >= defaultMaxReplans {
			return fmt.Errorf("the plan was not completed: %s", reason)
		}
		replans++
		reminded = false
		if _, err := t.makePlan(ctx, reason); err != nil {
			return err
		}
	}
	return fmt.Errorf("reached finite step safeguard (%d steps)", defaultMaxSteps)
}

// nudge adds an instruction from Nyx itself. It is stored, so a restart sees the same history, but never shown
// as if the owner had written it.
func (t *turn) nudge(text string) error {
	return t.append(ChatMessage{Role: "user", Content: "[NYX RUNTIME NOTE] " + text, Synthetic: true})
}

// makePlan lets the planner look around read-only and submit a plan. A non-empty reason makes it a re-plan.
// It returns true if the planner answered directly because no plan was needed.
func (t *turn) makePlan(ctx context.Context, reason string) (answered bool, err error) {
	instructions := "PLANNING PHASE (Read-Only): Inspect files/graph read-only if needed, then call `submit_plan` with concise steps, verificationCmd, and replanIf triggers. Do not mutate files yet."
	if reason != "" {
		instructions = "RE-PLANNING PHASE (Read-Only): The current plan did not work out. Inspect what went wrong read-only, then call `submit_plan` with a corrected plan for the remaining work. Do not mutate files yet."
		if err := t.nudge("The current plan needs to change: " + reason); err != nil {
			return false, err
		}
	}
	for i := 0; i < 6; i++ {
		res, cost, err := t.stream(ctx, router.RolePlanner, llm.StreamRequest{
			SystemPrompt: t.o.systemPrompt(instructions),
			Tools:        t.o.sessionTools(t.sessionID, true),
			MaxTokens:    4096,
		}, false)
		if err != nil {
			return false, err
		}
		if err := t.append(ChatMessage{
			Role: "assistant", Content: res.Text, Thinking: res.Thinking,
			ToolCalls: res.ToolCalls, ProviderParts: res.ProviderParts, RouteUsed: res.RouteUsed, CostUSD: cost,
		}); err != nil {
			return false, err
		}
		if len(res.ToolCalls) == 0 {
			if reason != "" {
				return false, nil // keep the old plan; the executor goes on with the planner's remarks
			}
			t.lastText = res.Text
			t.emit(RunEvent{Type: "text-delta", Delta: res.Text})
			return true, nil
		}
		accepted := false
		for _, tc := range res.ToolCalls {
			if tc.Name != "submit_plan" {
				if err := t.callTool(ctx, tc); err != nil {
					return false, err
				}
				continue
			}
			content := `{"ok":true,"status":"plan_accepted_handing_off_to_executor"}`
			if perr := t.acceptPlan(tc.Arguments); errors.Is(perr, errChatDeleted) {
				return false, perr
			} else if perr != nil {
				content = "error: " + perr.Error()
			} else {
				accepted = true
			}
			if err := t.append(ChatMessage{Role: "tool", ToolCallID: tc.ID, ToolName: tc.Name, Content: content}); err != nil {
				return false, err
			}
		}
		if accepted {
			return false, nil
		}
	}
	return false, nil
}

func (t *turn) acceptPlan(args json.RawMessage) error {
	var raw struct {
		Goal            string   `json:"goal"`
		Steps           []string `json:"steps"`
		VerificationCmd string   `json:"verificationCmd"`
		ReplanIf        []string `json:"replanIf"`
	}
	if err := json.Unmarshal(args, &raw); err != nil {
		return errors.New("the plan is not valid JSON for this tool")
	}
	plan := &PlanArtifact{Goal: raw.Goal, VerificationCmd: strings.TrimSpace(raw.VerificationCmd), ReplanIf: raw.ReplanIf}
	for _, title := range raw.Steps {
		if title = strings.TrimSpace(title); title != "" {
			plan.Steps = append(plan.Steps, PlanStep{Title: title, Status: "pending"})
		}
	}
	if len(plan.Steps) == 0 {
		return errors.New("the plan has no steps")
	}
	plan.Steps[0].Status = "in_progress"
	o := t.o
	o.mu.Lock()
	s := t.run.sess
	if o.sessions[t.sessionID] != s {
		o.mu.Unlock()
		return errChatDeleted
	}
	if s.ActivePlan != nil {
		plan.Revision = s.ActivePlan.Revision + 1
	}
	s.ActivePlan = plan
	o.mu.Unlock()
	return t.changePlan(func(*PlanArtifact) error { return nil })
}

func (t *turn) updatePlanStep(tc llm.ToolCall) (string, bool) {
	var a struct {
		Step   int    `json:"step"`
		Status string `json:"status"`
		Note   string `json:"note"`
	}
	if err := json.Unmarshal(tc.Arguments, &a); err != nil {
		return "error: invalid arguments", false
	}
	err := t.changePlan(func(p *PlanArtifact) error {
		if a.Step < 1 || a.Step > len(p.Steps) {
			return fmt.Errorf("step must be between 1 and %d", len(p.Steps))
		}
		st := &p.Steps[a.Step-1]
		switch a.Status {
		case "in_progress", "done", "skipped":
		case "failed":
			if strings.TrimSpace(a.Note) == "" {
				return errors.New("a failed step needs a note with the reason")
			}
		default:
			return errors.New("status must be in_progress, done, failed or skipped")
		}
		st.Status, st.Note = a.Status, truncateStr(strings.TrimSpace(a.Note), 400)
		if a.Status == "done" || a.Status == "skipped" {
			for i := range p.Steps {
				if p.Steps[i].Status == "in_progress" {
					return nil
				}
			}
			for i := range p.Steps {
				if p.Steps[i].Status == "pending" {
					p.Steps[i].Status = "in_progress"
					break
				}
			}
		}
		return nil
	})
	if err != nil {
		return "error: " + err.Error(), false
	}
	return `{"ok":true}`, true
}

func openSteps(p *PlanArtifact) []string {
	var out []string
	for i, s := range p.Steps {
		if s.Status == "pending" || s.Status == "in_progress" {
			out = append(out, fmt.Sprintf("%d. %s", i+1, s.Title))
		}
	}
	return out
}

// planTrouble returns why the plan must change now, or "": a step failed.
func (t *turn) planTrouble() string {
	p := t.plan()
	if p == nil {
		return ""
	}
	for i, s := range p.Steps {
		if s.Status == "failed" {
			reason := fmt.Sprintf("step %d (%s) failed: %s", i+1, s.Title, s.Note)
			if hit := matchReplanIf(p.ReplanIf, s.Note); hit != "" {
				reason += " (re-plan condition: " + hit + ")"
			}
			return reason
		}
	}
	return ""
}

func matchReplanIf(conds []string, text string) string {
	low := strings.ToLower(text)
	for _, c := range conds {
		if c = strings.TrimSpace(c); c != "" && strings.Contains(low, strings.ToLower(c)) {
			return c
		}
	}
	return ""
}

// verifyPlan decides whether a finished plan may be called complete. It runs the verification command in the
// offline sandbox, under the same approval rules as bash_exec, and returns the reason if the plan falls short.
func (t *turn) verifyPlan(ctx context.Context) (string, error) {
	p := t.plan()
	if r := t.planTrouble(); r != "" {
		return r, nil
	}
	if len(openSteps(p)) > 0 {
		// The model was reminded once and still did not say. Record that instead of guessing "done".
		if err := t.changePlan(func(p *PlanArtifact) error {
			for i := range p.Steps {
				if s := &p.Steps[i]; s.Status == "pending" || s.Status == "in_progress" {
					s.Status, s.Note = "skipped", "no result was reported"
				}
			}
			return nil
		}); err != nil {
			return "", err
		}
	}
	if p.VerificationCmd == "" {
		return "", nil
	}
	set := func(v PlanVerification) error {
		return t.changePlan(func(p *PlanArtifact) error { p.Verification = &v; return nil })
	}
	if err := set(PlanVerification{Status: "running"}); err != nil {
		return "", err
	}
	out, ok, err := t.o.runSandboxed(ctx, t.sessionID, "plan_verification", "Run the plan's verification command in the offline sandbox", p.VerificationCmd, ".")
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		out, ok = err.Error(), false
	}
	hit := matchReplanIf(p.ReplanIf, out)
	v := PlanVerification{Status: "passed", Output: truncateStr(out, 4000)}
	if !ok || hit != "" {
		v.Status = "failed"
	}
	if serr := set(v); serr != nil {
		return "", serr
	}
	switch {
	case !ok:
		return fmt.Sprintf("the verification command `%s` failed: %s", p.VerificationCmd, truncateStr(out, 1500)), nil
	case hit != "":
		return fmt.Sprintf("the verification output matches the re-plan condition %q", hit), nil
	}
	return "", nil
}

// runSandboxed runs a shell command offline in nyx-sandbox after the Sentinel check for offline execution.
// ok is true only for exit code 0 without a timeout.
func (o *Orchestrator) runSandboxed(ctx context.Context, sessionID, tool, reason, command, cwd string) (out string, ok bool, err error) {
	args, _ := json.Marshal(map[string]string{"command": command, "cwd": cwd})
	if o.sentinel != nil {
		if err := o.sentinel.Evaluate(ctx, sessionID, tool, reason, command, args, []sentinel.Touch{sentinel.TouchOfflineExec}); err != nil {
			return "", false, fmt.Errorf("blocked: %w", err)
		}
		// Command output can quote any file, so it is as trustworthy as the least trusted file in reach.
		o.sentinel.NoteUntrustedFile(sessionID)
	}
	raw, runErr := exec.CommandContext(ctx, o.sandboxBin, "exec", "--root", o.workspaceRoot, "--cwd", cwd, "--mode", "offline", "--timeout-ms", "60000", "--", "/bin/sh", "-c", command).CombinedOutput()
	var res struct {
		ExitCode *int `json:"exit_code"`
		TimedOut bool `json:"timed_out"`
	}
	ok = runErr == nil && json.Unmarshal(raw, &res) == nil && res.ExitCode != nil && *res.ExitCode == 0 && !res.TimedOut
	out = string(raw)
	if o.vault != nil {
		out = o.vault.Redact(out)
	}
	return out, ok, nil
}

func isLooping(recent []string) bool {
	n := len(recent)
	if n >= 4 && recent[n-1] == recent[n-2] && recent[n-2] == recent[n-3] && recent[n-3] == recent[n-4] {
		return true
	}
	if n >= 6 && recent[n-1] == recent[n-3] && recent[n-3] == recent[n-5] && recent[n-2] == recent[n-4] && recent[n-4] == recent[n-6] {
		return true
	}
	return false
}
