package pulse

import (
	"context"
	"crypto/sha3"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

const pulseStateFile = "pulse_state.json"

// PromptRunner executes one autonomous prompt turn synchronously and returns the reply, cost, or an owner-pause reason.
type PromptRunner interface {
	RunPromptSync(ctx context.Context, sessionID, prompt, mode string) (reply string, costUSD float64, pausedReason string, err error)
}

// BudgetPromptRunner is an optional PromptRunner extension that enforces per-turn USD caps mid-loop.
type BudgetPromptRunner interface {
	RunPromptSyncWithBudget(ctx context.Context, sessionID, prompt, mode string, budgetUSD float64) (reply string, costUSD float64, pausedReason string, err error)
}

// LeaseAcquirer keeps owner-created Goals and Schedules from stalling mid-work when timed windows expire overnight.
type LeaseAcquirer interface {
	AcquireTaskLease(sessionID, label string) string
	ReleaseTaskLease(leaseID string)
}

// PolicyChecker allows Pulse to respect Sentinel's explicit ModeAsk lock instead of auto-bypassing it with a task lease.
type PolicyChecker interface {
	PolicyStatus() sentinel.AutonomyPolicyStatus
	HasWorkspaceGrant(sessionID string) bool
}

type Schedule struct {
	ID              string  `json:"id"`
	Title           string  `json:"title"`
	Prompt          string  `json:"prompt"`
	IntervalMinutes int     `json:"intervalMinutes,omitempty"`
	DailyAtHHMM     string  `json:"dailyAtHHMM,omitempty"` // e.g. "08:30" (UTC)
	Mode            string  `json:"mode"`                  // "fast" | "plan"
	BudgetUSD       float64 `json:"budgetUsd"`
	Enabled         bool    `json:"enabled"`
	LastRunAt       int64   `json:"lastRunAt,omitempty"`
	NextRunAt       int64   `json:"nextRunAt,omitempty"`
	LastStatus      string  `json:"lastStatus"` // "idle" | "running" | "done" | "paused_owner" | "error"
	LastSummary     string  `json:"lastSummary,omitempty"`
	LastCostUSD     float64 `json:"lastCostUsd,omitempty"`
	LastSessionID   string  `json:"lastSessionId,omitempty"`
	UpdatedAt       int64   `json:"updatedAt"`
}

type Checkpoint struct {
	Index       int     `json:"index"`
	Title       string  `json:"title"`
	Status      string  `json:"status"` // "pending" | "running" | "done" | "paused_owner" | "failed"
	Summary     string  `json:"summary,omitempty"`
	CostUSD     float64 `json:"costUsd,omitempty"`
	CompletedAt int64   `json:"completedAt,omitempty"`
}

type Goal struct {
	ID              string       `json:"id"`
	Title           string       `json:"title"`
	Objective       string       `json:"objective"`
	Checkpoints     []Checkpoint `json:"checkpoints"`
	MaxWaves        int          `json:"maxWaves"`
	CompletedWaves  int          `json:"completedWaves"`
	BudgetUSD       float64      `json:"budgetUsd"`
	SpentUSD        float64      `json:"spentUsd"`
	DeliverablePath string       `json:"deliverablePath,omitempty"`
	DeliverableSHA3 string       `json:"deliverableSha3_512,omitempty"`
	Status          string       `json:"status"` // "active" | "paused" | "paused_owner" | "completed" | "failed"
	SessionID       string       `json:"sessionId"`
	LastNote        string       `json:"lastNote,omitempty"`
	CreatedAt       int64        `json:"createdAt"`
	UpdatedAt       int64        `json:"updatedAt"`
}

type persistedState struct {
	Schedules []Schedule `json:"schedules"`
	Goals     []Goal     `json:"goals"`
}

type Engine struct {
	mu            sync.Mutex
	store         *store.Store
	runner        PromptRunner
	sentinel      LeaseAcquirer
	workspaceRoot string
	homeDir       string
	schedules     map[string]*Schedule
	goals         map[string]*Goal
	runningJobs   map[string]bool
	nowFn         func() time.Time
	onEvent       func(kind string, payload any)

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func New(st *store.Store, runner PromptRunner, homeDir, workspaceRoot string) (*Engine, error) {
	e := &Engine{
		store:         st,
		runner:        runner,
		homeDir:       homeDir,
		workspaceRoot: workspaceRoot,
		schedules:     make(map[string]*Schedule),
		goals:         make(map[string]*Goal),
		runningJobs:   make(map[string]bool),
		nowFn:         time.Now,
	}
	if err := e.Reload(); err != nil {
		return nil, err
	}
	return e, nil
}

func (e *Engine) SetSentinel(l LeaseAcquirer) {
	e.mu.Lock()
	e.sentinel = l
	e.mu.Unlock()
}

func (e *Engine) SetEventSink(fn func(kind string, payload any)) {
	e.mu.Lock()
	e.onEvent = fn
	e.mu.Unlock()
}

func (e *Engine) emit(kind string, payload any) {
	e.mu.Lock()
	fn := e.onEvent
	e.mu.Unlock()
	if fn != nil {
		fn(kind, payload)
	}
}

func (e *Engine) Reload() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.schedules = make(map[string]*Schedule)
	e.goals = make(map[string]*Goal)
	if e.store == nil {
		return nil
	}
	var saved persistedState
	if _, err := e.store.LoadJSON(pulseStateFile, &saved); err != nil {
		return err
	}
	for i := range saved.Schedules {
		s := saved.Schedules[i]
		if s.LastStatus == "running" {
			// Interrupted by SIGKILL/restart: surface honestly as paused_owner instead of blindly resending (P5)!
			s.LastStatus = "paused_owner"
			s.LastSummary = "Interrupted by daemon restart — review state before re-running"
		}
		e.schedules[s.ID] = &s
	}
	for i := range saved.Goals {
		g := saved.Goals[i]
		for j := range g.Checkpoints {
			if g.Checkpoints[j].Status == "running" {
				g.Checkpoints[j].Status = "pending"
			}
		}
		e.goals[g.ID] = &g
	}
	return nil
}

func (e *Engine) saveLocked() error {
	if e.store == nil {
		return nil
	}
	st := persistedState{
		Schedules: make([]Schedule, 0, len(e.schedules)),
		Goals:     make([]Goal, 0, len(e.goals)),
	}
	for _, s := range e.schedules {
		st.Schedules = append(st.Schedules, *s)
	}
	for _, g := range e.goals {
		cp := *g
		cp.Checkpoints = append([]Checkpoint(nil), g.Checkpoints...)
		st.Goals = append(st.Goals, cp)
	}
	sort.Slice(st.Schedules, func(i, j int) bool { return st.Schedules[i].UpdatedAt > st.Schedules[j].UpdatedAt })
	sort.Slice(st.Goals, func(i, j int) bool { return st.Goals[i].UpdatedAt > st.Goals[j].UpdatedAt })
	return e.store.SaveJSON(pulseStateFile, st)
}

func (e *Engine) Start() {
	e.mu.Lock()
	if e.cancel != nil {
		e.mu.Unlock()
		return
	}
	e.ctx, e.cancel = context.WithCancel(context.Background())
	ctx := e.ctx
	e.mu.Unlock()

	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				e.Tick(ctx)
			}
		}
	}()
}

func (e *Engine) Stop() {
	e.mu.Lock()
	cancel := e.cancel
	e.cancel = nil
	e.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	e.wg.Wait()
}

func (e *Engine) List() (schedules []Schedule, goals []Goal) {
	e.mu.Lock()
	defer e.mu.Unlock()
	schedules = make([]Schedule, 0, len(e.schedules))
	for _, s := range e.schedules {
		schedules = append(schedules, *s)
	}
	goals = make([]Goal, 0, len(e.goals))
	for _, g := range e.goals {
		cp := *g
		cp.Checkpoints = append([]Checkpoint(nil), g.Checkpoints...)
		goals = append(goals, cp)
	}
	sort.Slice(schedules, func(i, j int) bool { return schedules[i].UpdatedAt > schedules[j].UpdatedAt })
	sort.Slice(goals, func(i, j int) bool { return goals[i].UpdatedAt > goals[j].UpdatedAt })
	return schedules, goals
}

func (e *Engine) SaveSchedule(req Schedule) (Schedule, error) {
	title := strings.TrimSpace(req.Title)
	prompt := strings.TrimSpace(req.Prompt)
	if title == "" || prompt == "" {
		return Schedule{}, errors.New("pulse: schedule title and prompt are required")
	}
	if req.IntervalMinutes <= 0 && strings.TrimSpace(req.DailyAtHHMM) == "" {
		req.IntervalMinutes = 1440
	}
	if req.DailyAtHHMM != "" {
		if _, _, err := parseHHMM(req.DailyAtHHMM); err != nil {
			return Schedule{}, err
		}
	}
	if req.Mode != "plan" {
		req.Mode = "fast"
	}

	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.nowFn()
	id := strings.TrimSpace(req.ID)
	var cur *Schedule
	if id != "" && e.schedules[id] != nil {
		cur = e.schedules[id]
	} else {
		rnd, _ := pqcrypto.RandomHex(5)
		id = "pls_" + rnd
		cur = &Schedule{ID: id, LastStatus: "idle", Enabled: true}
	}
	cur.Title = title
	cur.Prompt = prompt
	cur.IntervalMinutes = req.IntervalMinutes
	cur.DailyAtHHMM = strings.TrimSpace(req.DailyAtHHMM)
	cur.Mode = req.Mode
	cur.BudgetUSD = req.BudgetUSD
	if req.ID != "" {
		cur.Enabled = req.Enabled
	}
	cur.NextRunAt = computeNextRun(now, cur.IntervalMinutes, cur.DailyAtHHMM).UnixMilli()
	cur.UpdatedAt = now.UnixMilli()
	e.schedules[id] = cur
	if err := e.saveLocked(); err != nil {
		return Schedule{}, err
	}
	if e.store != nil {
		_, _ = e.store.AppendAudit("owner", "pulse.schedule_save", id, "allowed", cur.Title)
	}
	cp := *cur
	go e.emit("pulse-update", map[string]any{"kind": "schedule", "item": cp})
	return cp, nil
}

func (e *Engine) ToggleSchedule(id string, enabled bool) (Schedule, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s, ok := e.schedules[id]
	if !ok {
		return Schedule{}, errors.New("pulse: schedule not found")
	}
	s.Enabled = enabled
	now := e.nowFn()
	if enabled {
		s.NextRunAt = computeNextRun(now, s.IntervalMinutes, s.DailyAtHHMM).UnixMilli()
	}
	s.UpdatedAt = now.UnixMilli()
	_ = e.saveLocked()
	cp := *s
	go e.emit("pulse-update", map[string]any{"kind": "schedule", "item": cp})
	return cp, nil
}

func (e *Engine) DeleteSchedule(id string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if _, ok := e.schedules[id]; !ok {
		return false
	}
	delete(e.schedules, id)
	_ = e.saveLocked()
	return true
}

func (e *Engine) CreateGoal(title, objective string, checkpoints []string, budgetUSD float64, deliverablePath string) (Goal, error) {
	title = strings.TrimSpace(title)
	objective = strings.TrimSpace(objective)
	if title == "" || objective == "" {
		return Goal{}, errors.New("pulse: goal title and objective are required")
	}
	var cps []Checkpoint
	for _, c := range checkpoints {
		if s := strings.TrimSpace(c); s != "" {
			cps = append(cps, Checkpoint{Index: len(cps) + 1, Title: s, Status: "pending"})
		}
	}
	if len(cps) == 0 {
		cps = []Checkpoint{
			{Index: 1, Title: "Gather context & establish verifiable baseline", Status: "pending"},
			{Index: 2, Title: "Execute primary objective & produce deliverable", Status: "pending"},
			{Index: 3, Title: "Verify results & summarize findings for owner", Status: "pending"},
		}
	}
	cleanDeliverable := strings.TrimSpace(deliverablePath)
	if cleanDeliverable != "" && e.workspaceRoot != "" {
		resolved, err := sentinel.ResolveWorkspacePath(e.workspaceRoot, cleanDeliverable, false)
		if err != nil {
			return Goal{}, fmt.Errorf("pulse: deliverablePath %w", err)
		}
		if rel, rerr := filepath.Rel(e.workspaceRoot, resolved); rerr == nil && !strings.HasPrefix(rel, "..") {
			cleanDeliverable = filepath.ToSlash(rel)
		} else {
			cleanDeliverable = resolved
		}
	}
	rnd, _ := pqcrypto.RandomHex(5)
	now := e.nowFn().UnixMilli()
	g := &Goal{
		ID:              "goal_" + rnd,
		Title:           title,
		Objective:       objective,
		Checkpoints:     cps,
		MaxWaves:        len(cps),
		BudgetUSD:       budgetUSD,
		DeliverablePath: cleanDeliverable,
		Status:          "active",
		SessionID:       "goal:goal_" + rnd,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	e.mu.Lock()
	e.goals[g.ID] = g
	if err := e.saveLocked(); err != nil {
		e.mu.Unlock()
		return Goal{}, err
	}
	e.mu.Unlock()
	if e.store != nil {
		_, _ = e.store.AppendAudit("owner", "pulse.goal_created", g.ID, "allowed", g.Title)
	}
	cp := *g
	cp.Checkpoints = append([]Checkpoint(nil), g.Checkpoints...)
	go e.emit("pulse-update", map[string]any{"kind": "goal", "item": cp})
	return cp, nil
}

func (e *Engine) ControlGoal(id, action string) (Goal, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	g, ok := e.goals[id]
	if !ok {
		return Goal{}, errors.New("pulse: goal not found")
	}
	switch action {
	case "pause":
		if g.Status == "active" {
			g.Status = "paused"
		}
	case "resume":
		if g.Status == "paused" || g.Status == "paused_owner" || g.Status == "failed" {
			g.Status = "active"
		}
	case "stop":
		g.Status = "paused"
		g.LastNote = "Stopped by owner"
	default:
		return Goal{}, errors.New("pulse: action must be pause, resume, or stop")
	}
	g.UpdatedAt = e.nowFn().UnixMilli()
	_ = e.saveLocked()
	cp := *g
	cp.Checkpoints = append([]Checkpoint(nil), g.Checkpoints...)
	go e.emit("pulse-update", map[string]any{"kind": "goal", "item": cp})
	return cp, nil
}

func (e *Engine) DeleteGoal(id string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if _, ok := e.goals[id]; !ok {
		return false
	}
	delete(e.goals, id)
	_ = e.saveLocked()
	return true
}

// TriggerNow runs a schedule synchronously (or from an HTTP goroutine) immediately.
func (e *Engine) TriggerNow(ctx context.Context, id string) (Schedule, error) {
	e.mu.Lock()
	s, ok := e.schedules[id]
	if !ok {
		e.mu.Unlock()
		return Schedule{}, errors.New("pulse: schedule not found")
	}
	if e.runningJobs[id] {
		cp := *s
		e.mu.Unlock()
		return cp, errors.New("pulse: schedule is already running")
	}
	e.runningJobs[id] = true
	s.LastStatus = "running"
	s.UpdatedAt = e.nowFn().UnixMilli()
	prompt := s.Prompt
	mode := s.Mode
	title := s.Title
	budgetUSD := s.BudgetUSD
	_ = e.saveLocked()
	e.mu.Unlock()

	defer func() {
		e.mu.Lock()
		delete(e.runningJobs, id)
		e.mu.Unlock()
	}()

	if e.runner == nil {
		return e.finishSchedule(id, "error", "orchestrator runner unavailable", 0)
	}
	sessID := "pulse:" + id
	if release := e.acquireLeaseIfAllowed(sessID, "schedule:"+title); release != nil {
		defer release()
	}
	reply, cost, pausedReason, err := e.runPrompt(ctx, sessID, prompt, mode, budgetUSD)
	if pausedReason != "" {
		return e.finishSchedule(id, "paused_owner", pausedReason, cost)
	}
	if err != nil {
		status := "error"
		if isOwnerPauseError(err) {
			status = "paused_owner"
		}
		return e.finishSchedule(id, status, err.Error(), cost)
	}
	summary := strings.TrimSpace(reply)
	if len(summary) > 400 {
		summary = summary[:400] + "..."
	}
	if e.store != nil {
		_, _ = e.store.AppendAudit("nyx.pulse", "pulse.schedule_done", id, "allowed", fmt.Sprintf("%s cost=$%.4f", title, cost))
	}
	return e.finishSchedule(id, "done", summary, cost)
}

func (e *Engine) finishSchedule(id, status, summary string, cost float64) (Schedule, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s, ok := e.schedules[id]
	if !ok {
		return Schedule{}, errors.New("pulse: schedule removed")
	}
	now := e.nowFn()
	s.LastRunAt = now.UnixMilli()
	s.LastStatus = status
	s.LastSummary = summary
	s.LastCostUSD = cost
	s.LastSessionID = "pulse:" + id
	s.NextRunAt = computeNextRun(now, s.IntervalMinutes, s.DailyAtHHMM).UnixMilli()
	s.UpdatedAt = now.UnixMilli()
	_ = e.saveLocked()
	cp := *s
	go e.emit("pulse-update", map[string]any{"kind": "schedule", "item": cp})
	return cp, nil
}

// acquireLeaseIfAllowed holds a task lease only when Sentinel permits autonomous/window work,
// respecting an explicit ModeAsk lock so scheduled jobs never bypass owner approval gates.
func (e *Engine) acquireLeaseIfAllowed(sessID, label string) func() {
	e.mu.Lock()
	sen := e.sentinel
	e.mu.Unlock()
	if sen == nil {
		return nil
	}
	if pc, ok := sen.(PolicyChecker); ok {
		st := pc.PolicyStatus()
		if st.Mode == sentinel.ModeAsk && !pc.HasWorkspaceGrant(sessID) {
			return nil
		}
	}
	leaseID := sen.AcquireTaskLease(sessID, label)
	if leaseID == "" {
		return nil
	}
	return func() { sen.ReleaseTaskLease(leaseID) }
}

func (e *Engine) runPrompt(ctx context.Context, sessID, prompt, mode string, budgetUSD float64) (string, float64, string, error) {
	if br, ok := e.runner.(BudgetPromptRunner); ok {
		return br.RunPromptSyncWithBudget(ctx, sessID, prompt, mode, budgetUSD)
	}
	return e.runner.RunPromptSync(ctx, sessID, prompt, mode)
}

// Tick evaluates due schedules and executes one wave per active goal concurrently across a bounded 3-worker pool.
func (e *Engine) Tick(ctx context.Context) {
	nowMs := e.nowFn().UnixMilli()
	var dueSchedules []string
	var activeGoals []string

	e.mu.Lock()
	for id, s := range e.schedules {
		if s.Enabled && s.NextRunAt > 0 && nowMs >= s.NextRunAt && !e.runningJobs[id] && s.LastStatus != "paused_owner" {
			dueSchedules = append(dueSchedules, id)
		}
	}
	for id, g := range e.goals {
		if g.Status == "active" && !e.runningJobs[id] {
			activeGoals = append(activeGoals, id)
		}
	}
	e.mu.Unlock()

	if len(dueSchedules)+len(activeGoals) == 0 {
		return
	}
	sem := make(chan struct{}, 3)
	var wg sync.WaitGroup
	for _, sid := range dueSchedules {
		sid := sid
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			_, _ = e.TriggerNow(ctx, sid)
		}()
	}
	for _, gid := range activeGoals {
		gid := gid
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			e.advanceGoalWave(ctx, gid)
		}()
	}
	wg.Wait()
}

func (e *Engine) advanceGoalWave(ctx context.Context, id string) {
	e.mu.Lock()
	g, ok := e.goals[id]
	if !ok || g.Status != "active" || e.runningJobs[id] {
		e.mu.Unlock()
		return
	}
	// Budget cap check BEFORE starting next wave!
	if g.BudgetUSD > 0 && g.SpentUSD >= g.BudgetUSD {
		g.Status = "paused_owner"
		g.LastNote = fmt.Sprintf("Budget cap reached ($%.4f / $%.2f)", g.SpentUSD, g.BudgetUSD)
		g.UpdatedAt = e.nowFn().UnixMilli()
		_ = e.saveLocked()
		cp := *g
		e.mu.Unlock()
		e.emit("pulse-update", map[string]any{"kind": "goal", "item": cp})
		return
	}
	nextIdx := -1
	for i := range g.Checkpoints {
		if g.Checkpoints[i].Status == "pending" {
			nextIdx = i
			break
		}
	}
	if nextIdx == -1 {
		g.DeliverableSHA3 = e.computeDeliverableDigest(g.DeliverablePath)
		if strings.TrimSpace(g.DeliverablePath) != "" && g.DeliverableSHA3 == "" {
			g.Status = "paused_owner"
			g.LastNote = "Deliverable file missing at " + g.DeliverablePath
		} else {
			g.Status = "completed"
		}
		g.UpdatedAt = e.nowFn().UnixMilli()
		_ = e.saveLocked()
		cp := *g
		e.mu.Unlock()
		e.emit("pulse-update", map[string]any{"kind": "goal", "item": cp})
		return
	}
	e.runningJobs[id] = true
	g.Checkpoints[nextIdx].Status = "running"
	g.UpdatedAt = e.nowFn().UnixMilli()
	_ = e.saveLocked()
	prompt := fmt.Sprintf("Autonomous Goal: %s\nObjective: %s\nCurrent Checkpoint %d/%d: %s\nComplete this checkpoint cleanly and report concrete evidence.",
		g.Title, g.Objective, nextIdx+1, len(g.Checkpoints), g.Checkpoints[nextIdx].Title)
	if strings.TrimSpace(g.DeliverablePath) != "" {
		prompt += "\nTarget Deliverable Path (write inside workspace): " + g.DeliverablePath
	}
	remBudget := 0.0
	if g.BudgetUSD > 0 {
		rem := g.BudgetUSD - g.SpentUSD
		if rem < 0 {
			rem = 0
		}
		remBudget = rem
		prompt += fmt.Sprintf("\nRemaining Goal Budget: $%.4f (cap $%.2f)", rem, g.BudgetUSD)
	}
	sessID := g.SessionID
	e.mu.Unlock()

	defer func() {
		e.mu.Lock()
		delete(e.runningJobs, id)
		e.mu.Unlock()
	}()

	if e.runner == nil {
		return
	}
	if release := e.acquireLeaseIfAllowed(sessID, "goal:"+id); release != nil {
		defer release()
	}
	reply, cost, pausedReason, err := e.runPrompt(ctx, sessID, prompt, "plan", remBudget)

	e.mu.Lock()
	g, ok = e.goals[id]
	if !ok {
		e.mu.Unlock()
		return
	}
	now := e.nowFn().UnixMilli()
	g.SpentUSD += cost
	g.Checkpoints[nextIdx].CostUSD += cost

	switch {
	case pausedReason != "" || (err != nil && isOwnerPauseError(err)):
		reason := pausedReason
		if reason == "" && err != nil {
			reason = err.Error()
		}
		g.Checkpoints[nextIdx].Status = "paused_owner"
		g.Checkpoints[nextIdx].Summary = reason
		g.Status = "paused_owner"
		g.LastNote = reason
	case err != nil:
		g.Checkpoints[nextIdx].Status = "failed"
		g.Checkpoints[nextIdx].Summary = err.Error()
		g.Status = "failed"
		g.LastNote = err.Error()
	default:
		sum := strings.TrimSpace(reply)
		if len(sum) > 360 {
			sum = sum[:360] + "..."
		}
		g.Checkpoints[nextIdx].Status = "done"
		g.Checkpoints[nextIdx].Summary = sum
		g.Checkpoints[nextIdx].CompletedAt = now
		g.CompletedWaves++
		g.LastNote = sum
		allDone := true
		for _, c := range g.Checkpoints {
			if c.Status != "done" {
				allDone = false
				break
			}
		}
		if allDone {
			g.DeliverableSHA3 = e.computeDeliverableDigest(g.DeliverablePath)
			if strings.TrimSpace(g.DeliverablePath) != "" && g.DeliverableSHA3 == "" {
				g.Status = "paused_owner"
				g.LastNote = "Checkpoints finished but deliverable file was not created at " + g.DeliverablePath
			} else {
				g.Status = "completed"
				if e.store != nil {
					_, _ = e.store.AppendAudit("nyx.goal", "pulse.goal_completed", g.ID, "allowed", fmt.Sprintf("%s cost=$%.4f sha3=%s", g.Title, g.SpentUSD, g.DeliverableSHA3))
				}
			}
		}
	}
	g.UpdatedAt = now
	_ = e.saveLocked()
	cp := *g
	cp.Checkpoints = append([]Checkpoint(nil), g.Checkpoints...)
	e.mu.Unlock()
	e.emit("pulse-update", map[string]any{"kind": "goal", "item": cp})
}

func (e *Engine) computeDeliverableDigest(relOrAbs string) string {
	p := strings.TrimSpace(relOrAbs)
	if p == "" {
		return ""
	}
	candidate := p
	if !filepath.IsAbs(candidate) && e.workspaceRoot != "" {
		candidate = filepath.Join(e.workspaceRoot, candidate)
	}
	// Confine relative lookup inside workspaceRoot or homeDir
	absCand, err := filepath.Abs(candidate)
	if err != nil {
		return ""
	}
	allowed := false
	for _, root := range []string{e.workspaceRoot, e.homeDir} {
		if root == "" {
			continue
		}
		absRoot, _ := filepath.Abs(root)
		if strings.HasPrefix(absCand, absRoot+string(os.PathSeparator)) {
			allowed = true
			break
		}
	}
	if !allowed {
		return ""
	}
	f, err := os.Open(absCand)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha3.New512()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func isOwnerPauseError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "TAKEOVER_REQUIRED") ||
		strings.Contains(msg, "approval") ||
		strings.Contains(msg, "uncertain_delivery")
}

func parseHHMM(s string) (int, int, error) {
	parts := strings.Split(strings.TrimSpace(s), ":")
	if len(parts) != 2 {
		return 0, 0, errors.New("pulse: dailyAtHHMM must be HH:MM")
	}
	h, err1 := strconv.Atoi(parts[0])
	m, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, 0, errors.New("pulse: invalid HH:MM time")
	}
	return h, m, nil
}

func computeNextRun(now time.Time, intervalMinutes int, dailyHHMM string) time.Time {
	if dailyHHMM != "" {
		if h, m, err := parseHHMM(dailyHHMM); err == nil {
			utc := now.UTC()
			cand := time.Date(utc.Year(), utc.Month(), utc.Day(), h, m, 0, 0, time.UTC)
			if !cand.After(utc) {
				cand = cand.Add(24 * time.Hour)
			}
			return cand
		}
	}
	if intervalMinutes <= 0 {
		intervalMinutes = 60
	}
	return now.Add(time.Duration(intervalMinutes) * time.Minute)
}
