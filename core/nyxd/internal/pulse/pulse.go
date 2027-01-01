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
	"unicode/utf8"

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
// budgetUSD covers this one call only: implementations must book it under a run-unique ledger ID
// (router.RunProjectID(sessionID, runID)), never under the session, whose spend grows with every run.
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
	LastNote        string  `json:"lastNote,omitempty"` // why the last run paused or failed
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
	Attempts    int     `json:"attempts,omitempty"`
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
	// Digest of the deliverable before the goal ran ("" = it did not exist), so an old file is no proof of work.
	BaselineSHA3     string `json:"baselineSha3_512,omitempty"`
	BaselineRecorded bool   `json:"baselineRecorded,omitempty"` // false on goals created by older versions
	Status           string `json:"status"`                     // "active" | "paused" | "paused_owner" | "completed" | "failed"
	SessionID        string `json:"sessionId"`
	LastNote         string `json:"lastNote,omitempty"`
	CreatedAt        int64  `json:"createdAt"`
	UpdatedAt        int64  `json:"updatedAt"`
}

type persistedState struct {
	Schedules []Schedule `json:"schedules"`
	Goals     []Goal     `json:"goals"`
}

const (
	maxWorkers     = 3
	maxGoalWorkers = 2 // one slot always stays free for schedules
	stopGrace      = 20 * time.Second
)

// job is one running schedule or goal wave. A job that is no longer registered in Engine.running
// (state was reloaded under it) must not write its result.
type job struct {
	ctx    context.Context
	cancel context.CancelFunc
	goal   bool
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
	running       map[string]*job
	loadErr       error // set while the state on disk is unreadable; blocks saves over it
	nowFn         func() time.Time
	onEvent       func(kind string, payload any)

	life     context.Context // parent of every job; cancelled by Stop
	lifeStop context.CancelFunc
	loopStop context.CancelFunc
	stopped  bool
	loop     sync.WaitGroup
	jobs     sync.WaitGroup
}

func New(st *store.Store, runner PromptRunner, homeDir, workspaceRoot string) (*Engine, error) {
	e := &Engine{
		store:         st,
		runner:        runner,
		homeDir:       homeDir,
		workspaceRoot: workspaceRoot,
		schedules:     make(map[string]*Schedule),
		goals:         make(map[string]*Goal),
		running:       make(map[string]*job),
		nowFn:         time.Now,
	}
	e.life, e.lifeStop = context.WithCancel(context.Background())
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

// Reload replaces the in-memory state with the one on disk. Jobs started from the old state are cancelled
// and their results dropped. On error nothing changes in memory and the file on disk stays untouched.
func (e *Engine) Reload() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	var saved persistedState
	if e.store != nil {
		if _, err := e.store.LoadJSONStrict(pulseStateFile, &saved); err != nil {
			e.loadErr = fmt.Errorf("pulse: cannot read state/%s: %w", pulseStateFile, err)
			return e.loadErr
		}
	}
	e.loadErr = nil
	for id, j := range e.running {
		j.cancel()
		delete(e.running, id)
	}
	e.schedules = make(map[string]*Schedule)
	e.goals = make(map[string]*Goal)
	for i := range saved.Schedules {
		s := saved.Schedules[i]
		if s.LastStatus == "running" {
			// Interrupted by SIGKILL/restart: surface honestly as paused_owner instead of blindly resending (P5)!
			s.LastStatus = "paused_owner"
			s.LastSummary = interruptedNote
			s.LastNote = interruptedNote
		}
		if s.LastStatus == "paused_owner" && s.LastNote == "" {
			s.LastNote = s.LastSummary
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

const interruptedNote = "Interrupted by daemon restart — review state before re-running"

func (e *Engine) saveLocked() error {
	if e.store == nil {
		return nil
	}
	if e.loadErr != nil {
		return e.loadErr
	}
	st := persistedState{
		Schedules: make([]Schedule, 0, len(e.schedules)),
		Goals:     make([]Goal, 0, len(e.goals)),
	}
	for _, s := range e.schedules {
		st.Schedules = append(st.Schedules, *s)
	}
	for _, g := range e.goals {
		st.Goals = append(st.Goals, cloneGoal(g))
	}
	sort.Slice(st.Schedules, func(i, j int) bool { return st.Schedules[i].UpdatedAt > st.Schedules[j].UpdatedAt })
	sort.Slice(st.Goals, func(i, j int) bool { return st.Goals[i].UpdatedAt > st.Goals[j].UpdatedAt })
	return e.store.SaveJSON(pulseStateFile, st)
}

func cloneGoal(g *Goal) Goal {
	cp := *g
	cp.Checkpoints = append([]Checkpoint(nil), g.Checkpoints...)
	return cp
}

func (e *Engine) Start() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.loopStop != nil {
		return
	}
	if e.stopped {
		e.stopped = false
		e.life, e.lifeStop = context.WithCancel(context.Background())
	}
	var ctx context.Context
	ctx, e.loopStop = context.WithCancel(e.life)
	e.loop.Add(1)
	go func() {
		defer e.loop.Done()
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

// Stop cancels every running job and waits (bounded) until each has recorded where it stopped.
func (e *Engine) Stop() {
	e.mu.Lock()
	e.stopped = true
	e.loopStop = nil
	e.lifeStop()
	e.mu.Unlock()
	e.loop.Wait()
	done := make(chan struct{})
	go func() { e.jobs.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(stopGrace):
		// A runner ignored cancellation. Its state is still "running" on disk, which Reload recovers.
	}
}

// WaitIdle blocks until no schedule or goal wave is running.
func (e *Engine) WaitIdle() { e.jobs.Wait() }

// beginLocked registers a job, or returns nil if that ID is already running or the engine is stopped.
// The job ends when parent, the engine, or the job itself is cancelled.
func (e *Engine) beginLocked(parent context.Context, id string, goal bool) *job {
	if e.stopped || e.running[id] != nil {
		return nil
	}
	ctx, cancel := context.WithCancel(e.life)
	unlink := context.AfterFunc(parent, cancel)
	j := &job{ctx: ctx, goal: goal, cancel: func() { unlink(); cancel() }}
	e.running[id] = j
	e.jobs.Add(1)
	return j
}

func (e *Engine) end(id string, j *job) {
	j.cancel()
	e.mu.Lock()
	if e.running[id] == j {
		delete(e.running, id)
	}
	e.mu.Unlock()
	e.jobs.Done()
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
		goals = append(goals, cloneGoal(g))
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
	prev := e.schedules[id]
	if prev != nil {
		cp := *prev
		cur = &cp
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
	if cur.Enabled {
		e.clearPauseLocked(cur)
	}
	cur.NextRunAt = computeNextRun(now, cur.IntervalMinutes, cur.DailyAtHHMM).UnixMilli()
	cur.UpdatedAt = now.UnixMilli()
	e.schedules[id] = cur
	if err := e.saveLocked(); err != nil {
		if prev != nil {
			e.schedules[id] = prev
		} else {
			delete(e.schedules, id)
		}
		return Schedule{}, err
	}
	if e.store != nil {
		_, _ = e.store.AppendAudit("owner", "pulse.schedule_save", id, "allowed", cur.Title)
	}
	cp := *cur
	go e.emit("pulse-update", map[string]any{"kind": "schedule", "item": cp})
	return cp, nil
}

// clearPauseLocked lifts the owner pause: a paused_owner schedule is never picked up by Tick,
// so every explicit owner "go" (enable, edit, Run Now) has to clear it.
func (e *Engine) clearPauseLocked(s *Schedule) {
	if s.LastStatus == "paused_owner" && e.running[s.ID] == nil {
		s.LastStatus = "idle"
		s.LastNote = ""
	}
}

func (e *Engine) ToggleSchedule(id string, enabled bool) (Schedule, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s, ok := e.schedules[id]
	if !ok {
		return Schedule{}, ErrNotFound
	}
	prev := *s
	s.Enabled = enabled
	now := e.nowFn()
	if enabled {
		e.clearPauseLocked(s)
		s.NextRunAt = computeNextRun(now, s.IntervalMinutes, s.DailyAtHHMM).UnixMilli()
	}
	s.UpdatedAt = now.UnixMilli()
	if err := e.saveLocked(); err != nil {
		*s = prev
		return prev, err
	}
	cp := *s
	go e.emit("pulse-update", map[string]any{"kind": "schedule", "item": cp})
	return cp, nil
}

func (e *Engine) DeleteSchedule(id string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	s, ok := e.schedules[id]
	if !ok {
		return false
	}
	delete(e.schedules, id)
	if e.saveLocked() != nil {
		e.schedules[id] = s
		return false
	}
	if j := e.running[id]; j != nil {
		j.cancel()
	}
	return true
}

var (
	ErrNotFound       = errors.New("pulse: schedule not found")
	ErrAlreadyRunning = errors.New("pulse: schedule is already running")
	errStopped        = errors.New("pulse: engine is shutting down")
)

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
	baseline := e.computeDeliverableDigest(cleanDeliverable)
	g := &Goal{
		ID:               "goal_" + rnd,
		Title:            title,
		Objective:        objective,
		Checkpoints:      cps,
		MaxWaves:         len(cps),
		BudgetUSD:        budgetUSD,
		DeliverablePath:  cleanDeliverable,
		BaselineSHA3:     baseline,
		BaselineRecorded: true,
		Status:           "active",
		SessionID:        "goal:goal_" + rnd,
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	e.mu.Lock()
	e.goals[g.ID] = g
	if err := e.saveLocked(); err != nil {
		delete(e.goals, g.ID)
		e.mu.Unlock()
		return Goal{}, err
	}
	cp := cloneGoal(g)
	e.mu.Unlock()
	if e.store != nil {
		_, _ = e.store.AppendAudit("owner", "pulse.goal_created", cp.ID, "allowed", cp.Title)
	}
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
	prev := cloneGoal(g)
	stopJob := false
	switch action {
	case "pause":
		if g.Status == "active" {
			g.Status = "paused"
		}
	case "resume":
		if g.Status == "paused" || g.Status == "paused_owner" || g.Status == "failed" {
			e.resumeGoalLocked(g)
		}
	case "stop":
		if g.Status != "completed" {
			g.Status = "paused"
			g.LastNote = "Stopped by owner"
			stopJob = true
		}
	default:
		return Goal{}, errors.New("pulse: action must be pause, resume, or stop")
	}
	g.UpdatedAt = e.nowFn().UnixMilli()
	if err := e.saveLocked(); err != nil {
		*g = prev
		return prev, err
	}
	if j := e.running[id]; j != nil && stopJob {
		j.cancel()
	}
	cp := cloneGoal(g)
	go e.emit("pulse-update", map[string]any{"kind": "goal", "item": cp})
	return cp, nil
}

// resumeGoalLocked puts every checkpoint that did not finish back in the queue. If all finished but the goal
// did not complete (missing or unchanged deliverable), the last checkpoint runs again.
func (e *Engine) resumeGoalLocked(g *Goal) {
	g.Status = "active"
	g.LastNote = ""
	if e.running[g.ID] != nil {
		return // the wave in flight still owns its checkpoint
	}
	open := false
	for i := range g.Checkpoints {
		if g.Checkpoints[i].Status != "done" {
			g.Checkpoints[i].Status = "pending"
			open = true
		}
	}
	if n := len(g.Checkpoints); !open && n > 0 {
		g.Checkpoints[n-1].Status = "pending"
		g.Checkpoints[n-1].CompletedAt = 0
	}
	g.CompletedWaves = doneCount(g)
}

func doneCount(g *Goal) int {
	n := 0
	for _, c := range g.Checkpoints {
		if c.Status == "done" {
			n++
		}
	}
	return n
}

func (e *Engine) DeleteGoal(id string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	g, ok := e.goals[id]
	if !ok {
		return false
	}
	delete(e.goals, id)
	if e.saveLocked() != nil {
		e.goals[id] = g
		return false
	}
	if j := e.running[id]; j != nil {
		j.cancel()
	}
	return true
}

// TriggerNow runs a schedule immediately and waits for the result.
func (e *Engine) TriggerNow(ctx context.Context, id string) (Schedule, error) {
	e.mu.Lock()
	j, s, err := e.beginScheduleLocked(ctx, id)
	e.mu.Unlock()
	if err != nil {
		return s, err
	}
	return e.runSchedule(j, s)
}

// StartNow starts a schedule in the background (the owner's Run Now) and returns its running state.
func (e *Engine) StartNow(id string) (Schedule, error) {
	e.mu.Lock()
	j, s, err := e.beginScheduleLocked(context.Background(), id)
	e.mu.Unlock()
	if err != nil {
		return s, err
	}
	go e.emit("pulse-update", map[string]any{"kind": "schedule", "item": s})
	go func() { _, _ = e.runSchedule(j, s) }()
	return s, nil
}

func (e *Engine) beginScheduleLocked(ctx context.Context, id string) (*job, Schedule, error) {
	s, ok := e.schedules[id]
	if !ok {
		return nil, Schedule{}, ErrNotFound
	}
	if e.stopped {
		return nil, *s, errStopped
	}
	j := e.beginLocked(ctx, id, false)
	if j == nil {
		return nil, *s, ErrAlreadyRunning
	}
	s.LastStatus = "running"
	s.LastNote = ""
	s.UpdatedAt = e.nowFn().UnixMilli()
	_ = e.saveLocked()
	return j, *s, nil
}

func (e *Engine) runSchedule(j *job, s Schedule) (Schedule, error) {
	defer e.end(s.ID, j)
	if e.runner == nil {
		return e.finishSchedule(j, s.ID, "error", "orchestrator runner unavailable", 0)
	}
	sessID := "pulse:" + s.ID
	if release := e.acquireLeaseIfAllowed(sessID, "schedule:"+s.Title); release != nil {
		defer release()
	}
	reply, cost, pausedReason, err := e.runPrompt(j.ctx, sessID, s.Prompt, s.Mode, s.BudgetUSD)
	switch {
	case err != nil && j.ctx.Err() != nil:
		// Shutdown mid-run: same outcome as a crash, external effects are unknown (P5).
		return e.finishSchedule(j, s.ID, "paused_owner", interruptedNote, cost)
	case pausedReason != "":
		return e.finishSchedule(j, s.ID, "paused_owner", pausedReason, cost)
	case err != nil && isOwnerPauseError(err):
		return e.finishSchedule(j, s.ID, "paused_owner", err.Error(), cost)
	case err != nil:
		return e.finishSchedule(j, s.ID, "error", err.Error(), cost)
	}
	if e.store != nil {
		_, _ = e.store.AppendAudit("nyx.pulse", "pulse.schedule_done", s.ID, "allowed", fmt.Sprintf("%s cost=$%.4f", s.Title, cost))
	}
	return e.finishSchedule(j, s.ID, "done", clip(reply, 400), cost)
}

// clip shortens text to at most n bytes without cutting a UTF-8 character.
func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n] + "..."
}

func (e *Engine) finishSchedule(j *job, id, status, summary string, cost float64) (Schedule, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s, ok := e.schedules[id]
	if !ok || e.running[id] != j {
		return Schedule{}, errors.New("pulse: schedule removed")
	}
	now := e.nowFn()
	s.LastRunAt = now.UnixMilli()
	s.LastStatus = status
	s.LastSummary = summary
	s.LastNote = ""
	if status != "done" {
		s.LastNote = summary
	}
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

// Tick starts due schedules and one wave per active goal on a bounded worker pool and returns at once.
// Work that finds no free slot stays due and is picked up by a later tick, longest-waiting first.
func (e *Engine) Tick(ctx context.Context) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.stopped || ctx.Err() != nil {
		return
	}
	nowMs := e.nowFn().UnixMilli()
	total, goalJobs := len(e.running), 0
	for _, j := range e.running {
		if j.goal {
			goalJobs++
		}
	}

	var due []*Schedule
	for id, s := range e.schedules {
		if s.Enabled && s.NextRunAt > 0 && nowMs >= s.NextRunAt && e.running[id] == nil && s.LastStatus != "paused_owner" {
			due = append(due, s)
		}
	}
	sort.Slice(due, func(i, j int) bool { return due[i].NextRunAt < due[j].NextRunAt })
	for _, s := range due {
		if total >= maxWorkers {
			break
		}
		if j, snap, err := e.beginScheduleLocked(ctx, s.ID); err == nil {
			total++
			go func() { _, _ = e.runSchedule(j, snap) }()
		}
	}

	var active []*Goal
	for id, g := range e.goals {
		if g.Status == "active" && e.running[id] == nil {
			active = append(active, g)
		}
	}
	sort.Slice(active, func(i, j int) bool { return active[i].UpdatedAt < active[j].UpdatedAt })
	for _, g := range active {
		if total >= maxWorkers || goalJobs >= maxGoalWorkers {
			break
		}
		if j := e.beginLocked(ctx, g.ID, true); j != nil {
			total++
			goalJobs++
			go e.advanceGoalWave(j, g.ID)
		}
	}
}

func (e *Engine) advanceGoalWave(j *job, id string) {
	defer e.end(id, j)
	if e.runner == nil {
		return
	}
	e.mu.Lock()
	g, ok := e.goals[id]
	if !ok || g.Status != "active" || e.running[id] != j {
		e.mu.Unlock()
		return
	}
	nextIdx := -1
	for i := range g.Checkpoints {
		if g.Checkpoints[i].Status != "done" {
			nextIdx = i
			break
		}
	}
	if nextIdx == -1 {
		e.mu.Unlock()
		e.settleGoal(j, id)
		return
	}
	// Budget cap check BEFORE starting next wave!
	if g.BudgetUSD > 0 && g.SpentUSD >= g.BudgetUSD {
		g.Status = "paused_owner"
		g.LastNote = fmt.Sprintf("Budget cap reached ($%.4f / $%.2f)", g.SpentUSD, g.BudgetUSD)
		e.publishGoalLocked(g)
		return
	}
	needBaseline := !g.BaselineRecorded && nextIdx == 0 && g.Checkpoints[0].Attempts == 0 && g.SpentUSD == 0
	deliverable := g.DeliverablePath
	e.mu.Unlock()
	baseline := ""
	if needBaseline {
		baseline = e.computeDeliverableDigest(deliverable)
	}

	e.mu.Lock()
	g, ok = e.goals[id]
	if !ok || g.Status != "active" || e.running[id] != j {
		e.mu.Unlock()
		return
	}
	if needBaseline {
		g.BaselineSHA3, g.BaselineRecorded = baseline, true
	}
	cp := &g.Checkpoints[nextIdx]
	cp.Status = "running"
	cp.Attempts++
	g.UpdatedAt = e.nowFn().UnixMilli()
	_ = e.saveLocked()
	prompt := fmt.Sprintf("Autonomous Goal: %s\nObjective: %s\nCurrent Checkpoint %d/%d: %s\nComplete this checkpoint cleanly and report concrete evidence.",
		g.Title, g.Objective, nextIdx+1, len(g.Checkpoints), cp.Title)
	if cp.Attempts > 1 {
		prompt += "\nAn earlier attempt at this checkpoint did not finish. Check the current state first and do not repeat external actions that already happened."
	}
	if strings.TrimSpace(g.DeliverablePath) != "" {
		prompt += "\nTarget Deliverable Path (write inside workspace): " + g.DeliverablePath
		if g.BaselineSHA3 != "" {
			prompt += "\nThat file existed before this goal started. The goal only counts as completed once this goal has changed it."
		}
	}
	remBudget := 0.0
	if g.BudgetUSD > 0 {
		remBudget = g.BudgetUSD - g.SpentUSD
		prompt += fmt.Sprintf("\nRemaining Goal Budget: $%.4f (cap $%.2f)", remBudget, g.BudgetUSD)
	}
	sessID := g.SessionID
	e.mu.Unlock()

	if release := e.acquireLeaseIfAllowed(sessID, "goal:"+id); release != nil {
		defer release()
	}
	reply, cost, pausedReason, err := e.runPrompt(j.ctx, sessID, prompt, "plan", remBudget)

	e.mu.Lock()
	g, ok = e.goals[id]
	if !ok || e.running[id] != j {
		e.mu.Unlock()
		return
	}
	cp = &g.Checkpoints[nextIdx]
	g.SpentUSD += cost
	cp.CostUSD += cost
	if pausedReason == "" && err != nil && j.ctx.Err() == nil && (isOwnerPauseError(err) || strings.Contains(err.Error(), "BUDGET_EXCEEDED")) {
		pausedReason = err.Error()
	}

	switch {
	case err != nil && j.ctx.Err() != nil:
		// Shutdown or owner stop: the checkpoint is unfinished, not failed. The goal keeps the status it has.
		cp.Status = "pending"
		if g.Status == "active" {
			g.LastNote = "Interrupted — continues with this checkpoint"
		}
	case err != nil && errors.Is(err, context.Canceled):
		// The owner stopped just this run.
		cp.Status = "pending"
		g.Status = "paused"
		g.LastNote = "Run stopped by owner"
	case pausedReason != "":
		cp.Status = "paused_owner"
		cp.Summary = pausedReason
		g.Status = "paused_owner"
		g.LastNote = pausedReason
	case err != nil:
		cp.Status = "failed"
		cp.Summary = err.Error()
		g.Status = "failed"
		g.LastNote = err.Error()
	default:
		cp.Status = "done"
		cp.Summary = clip(reply, 360)
		cp.CompletedAt = e.nowFn().UnixMilli()
		g.CompletedWaves = doneCount(g)
		g.LastNote = cp.Summary
		if g.CompletedWaves == len(g.Checkpoints) {
			e.publishGoalLocked(g)
			e.settleGoal(j, id)
			return
		}
	}
	e.publishGoalLocked(g)
}

// publishGoalLocked saves the goal, releases e.mu, and notifies clients.
func (e *Engine) publishGoalLocked(g *Goal) {
	g.UpdatedAt = e.nowFn().UnixMilli()
	_ = e.saveLocked()
	cp := cloneGoal(g)
	e.mu.Unlock()
	e.emit("pulse-update", map[string]any{"kind": "goal", "item": cp})
}

// settleGoal is the only place a goal becomes completed: every checkpoint is done and the deliverable,
// if one was promised, exists and differs from what was there before the goal started.
func (e *Engine) settleGoal(j *job, id string) {
	e.mu.Lock()
	g, ok := e.goals[id]
	if !ok || e.running[id] != j {
		e.mu.Unlock()
		return
	}
	deliverable := strings.TrimSpace(g.DeliverablePath)
	e.mu.Unlock()
	digest := e.computeDeliverableDigest(deliverable)

	e.mu.Lock()
	g, ok = e.goals[id]
	if !ok || e.running[id] != j || doneCount(g) != len(g.Checkpoints) {
		e.mu.Unlock()
		return
	}
	g.DeliverableSHA3 = digest
	switch {
	case deliverable != "" && digest == "":
		g.Status = "paused_owner"
		g.LastNote = "Checkpoints finished but deliverable file was not created at " + deliverable
	case deliverable != "" && g.BaselineRecorded && digest == g.BaselineSHA3:
		g.Status = "paused_owner"
		g.LastNote = "Checkpoints finished but this goal did not change the existing file at " + deliverable
	default:
		g.Status = "completed"
		if e.store != nil {
			_, _ = e.store.AppendAudit("nyx.goal", "pulse.goal_completed", g.ID, "allowed", fmt.Sprintf("%s cost=$%.4f sha3=%s", g.Title, g.SpentUSD, g.DeliverableSHA3))
		}
	}
	e.publishGoalLocked(g)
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
