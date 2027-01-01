package cairn

import (
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

const cairnStateFile = "cairn_projects.json"

type ProjectStatus string

const (
	StatusActive    ProjectStatus = "active"
	StatusStopped   ProjectStatus = "stopped"
	StatusCompleted ProjectStatus = "completed"
)

// Fact is an append-only, immutable evidence stone in the Fact-Intent directed hypergraph.
type Fact struct {
	ID           string `json:"id"` // "origin" | "goal" | "f001" ..
	Description  string `json:"description"`
	EvidenceSHA3 string `json:"evidenceSha3_512"`
	VerifiedPoC  bool   `json:"verifiedPoc,omitempty"`
	ProofExcerpt string `json:"proofExcerpt,omitempty"`
	CreatedBy    string `json:"createdBy"`
	CreatedAt    int64  `json:"createdAt"`
	Severity     string `json:"severity,omitempty"`  // optional security tag: info|low|medium|high|critical
	GoalClaim    bool   `json:"goalClaim,omitempty"` // the worker believes the goal is met; only the reasoner may close the project
}

// Intent is a directed hyperedge from 1+ source Facts toward a concluded Fact.
type Intent struct {
	ID              string   `json:"id"` // "i001" ..
	From            []string `json:"from"`
	To              *string  `json:"to,omitempty"` // nil while open
	Description     string   `json:"description"`
	Creator         string   `json:"creator"`
	Worker          string   `json:"worker,omitempty"` // non-empty while claimed or concluded
	FailCount       int      `json:"failCount,omitempty"`
	LastHeartbeatAt int64    `json:"lastHeartbeatAt,omitempty"`
	RetryAt         int64    `json:"retryAt,omitempty"` // not claimable before this time
	CreatedAt       int64    `json:"createdAt"`
	ConcludedAt     int64    `json:"concludedAt,omitempty"`
}

// Hint is commander/human strategic steering outside the causal Fact graph (writable in any status).
type Hint struct {
	ID        string `json:"id"`
	Content   string `json:"content"`
	Creator   string `json:"creator"`
	CreatedAt int64  `json:"createdAt"`
}

// ReasonLease tracks exclusive project-level reasoning ownership with heartbeat expiry.
type ReasonLease struct {
	Worker          string `json:"worker"`
	Trigger         string `json:"trigger"`
	StartedAt       int64  `json:"startedAt"`
	LastHeartbeatAt int64  `json:"lastHeartbeatAt"`
}

type Project struct {
	ID               string        `json:"id"`
	Title            string        `json:"title"`
	Status           ProjectStatus `json:"status"`
	BootstrapEnabled bool          `json:"bootstrapEnabled"`
	RepoPath         string        `json:"repoPath,omitempty"`
	TargetScope      []string      `json:"targetScope,omitempty"`
	ViaProxy         string        `json:"viaProxy,omitempty"`
	BudgetUSD        float64       `json:"budgetUsd"`
	SpentUSD         float64       `json:"spentUsd"`
	MaxWorkers       int           `json:"maxWorkers"`
	Reason           *ReasonLease  `json:"reason,omitempty"`
	Facts            []Fact        `json:"facts"`
	Intents          []Intent      `json:"intents"`
	Hints            []Hint        `json:"hints"`
	NextFactNum      int           `json:"nextFactNum"`
	NextIntentNum    int           `json:"nextIntentNum"`
	LastReasonHash   string        `json:"lastReasonHash,omitempty"`
	ReasonFailures   int           `json:"reasonFailures,omitempty"`
	ReasonRetryAt    int64         `json:"reasonRetryAt,omitempty"`
	LastReasonError  string        `json:"lastReasonError,omitempty"`
	CreatedAt        int64         `json:"createdAt"`
	UpdatedAt        int64         `json:"updatedAt"`
}

type ProjectSummary struct {
	ID             string        `json:"id"`
	Title          string        `json:"title"`
	Status         ProjectStatus `json:"status"`
	RepoPath       string        `json:"repoPath,omitempty"`
	TargetScope    []string      `json:"targetScope,omitempty"`
	BudgetUSD      float64       `json:"budgetUsd"`
	SpentUSD       float64       `json:"spentUsd"`
	FactCount      int           `json:"factCount"`
	IntentCount    int           `json:"intentCount"`
	WorkingIntents int           `json:"workingIntents"`
	OpenIntents    int           `json:"openIntents"`
	HintCount      int           `json:"hintCount"`
	Reasoning      bool          `json:"reasoning"`
	CreatedAt      int64         `json:"createdAt"`
	UpdatedAt      int64         `json:"updatedAt"`
}

type CreateProjectRequest struct {
	Title            string   `json:"title"`
	Origin           string   `json:"origin"`
	Goal             string   `json:"goal"`
	RepoPath         string   `json:"repoPath,omitempty"`
	TargetScope      []string `json:"targetScope,omitempty"`
	ViaProxy         string   `json:"viaProxy,omitempty"`
	BootstrapEnabled *bool    `json:"bootstrapEnabled,omitempty"`
	BudgetUSD        float64  `json:"budgetUsd,omitempty"`
	MaxWorkers       int      `json:"maxWorkers,omitempty"`
	Hints            []string `json:"hints,omitempty"`
}

// Board owns the Fact-Intent Hypergraph state and enforces strict blackboard invariants.
type Board struct {
	mu            sync.Mutex
	store         *store.Store
	workspaceRoot string
	projects      map[string]*Project
	intentTimeout time.Duration
	reasonTimeout time.Duration
	onEvent       func(kind string, payload any)
	onInactive    func(projectID string) // project left "active" ("" = all projects were replaced)
	loadErr       error                  // set while the state on disk is unreadable; blocks saves over it
	now           func() time.Time
}

func NewBoard(st *store.Store) (*Board, error) {
	b := &Board{
		store:         st,
		projects:      make(map[string]*Project),
		intentTimeout: 90 * time.Second,
		reasonTimeout: 60 * time.Second,
		now:           time.Now,
	}
	if err := b.Reload(); err != nil {
		return nil, err
	}
	return b, nil
}

func (b *Board) SetEventSink(fn func(kind string, payload any)) {
	b.mu.Lock()
	b.onEvent = fn
	b.mu.Unlock()
}

func (b *Board) SetWorkspaceRoot(root string) {
	b.mu.Lock()
	b.workspaceRoot = strings.TrimSpace(root)
	b.mu.Unlock()
}

// Reload reads all projects from disk. Only a missing file means "none": any other problem is returned,
// the in-memory projects are kept, and the file on disk is never written over.
func (b *Board) Reload() error {
	b.mu.Lock()
	var saved []*Project
	if b.store != nil {
		_, err := b.store.LoadJSONStrict(cairnStateFile, &saved)
		for _, p := range saved {
			if p == nil && err == nil {
				err = errors.New("empty project entry")
			}
		}
		if err != nil {
			b.loadErr = fmt.Errorf("cairn: cannot read state/%s, refusing to continue without projects: %w", cairnStateFile, err)
			defer b.mu.Unlock()
			return b.loadErr
		}
	}
	b.loadErr = nil
	b.projects = make(map[string]*Project)
	for _, p := range saved {
		// Release stale worker leases after restart so active intents can be reclaimed cleanly.
		releaseLeases(p)
		b.projects[p.ID] = p
	}
	hook := b.onInactive
	b.mu.Unlock()
	if hook != nil {
		hook("")
	}
	return nil
}

func releaseLeases(p *Project) {
	p.Reason = nil
	for i := range p.Intents {
		if p.Intents[i].To == nil {
			p.Intents[i].Worker = ""
		}
	}
}

func (b *Board) nowMs() int64 { return b.now().UnixMilli() }

func (b *Board) saveLocked() error {
	if b.store == nil {
		return nil
	}
	if b.loadErr != nil {
		return b.loadErr
	}
	list := make([]*Project, 0, len(b.projects))
	for _, p := range b.projects {
		list = append(list, p)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt > list[j].CreatedAt })
	return b.store.SaveJSON(cairnStateFile, list)
}

func (b *Board) emit(kind string, payload any) {
	b.mu.Lock()
	fn := b.onEvent
	b.mu.Unlock()
	if fn != nil {
		fn(kind, payload)
	}
}

func cloneProject(p *Project) Project {
	cp := *p
	cp.Facts = append([]Fact(nil), p.Facts...)
	cp.Intents = make([]Intent, len(p.Intents))
	for i, in := range p.Intents {
		in.From = append([]string(nil), in.From...)
		if in.To != nil {
			s := *in.To
			in.To = &s
		}
		cp.Intents[i] = in
	}
	cp.Hints = append([]Hint(nil), p.Hints...)
	cp.TargetScope = append([]string(nil), p.TargetScope...)
	if p.Reason != nil {
		r := *p.Reason
		cp.Reason = &r
	}
	return cp
}

func (b *Board) CreateProject(req CreateProjectRequest) (Project, error) {
	title := strings.TrimSpace(req.Title)
	origin := strings.TrimSpace(req.Origin)
	goal := strings.TrimSpace(req.Goal)
	if title == "" || origin == "" || goal == "" {
		return Project{}, errors.New("cairn: title, origin, and goal are required")
	}
	boot := true
	if req.BootstrapEnabled != nil {
		boot = *req.BootstrapEnabled
	}
	workers := req.MaxWorkers
	if workers <= 0 {
		workers = 3
	}
	if workers > 6 {
		workers = 6
	}
	repoPath := strings.TrimSpace(req.RepoPath)
	b.mu.Lock()
	wsRoot := b.workspaceRoot
	b.mu.Unlock()
	if repoPath != "" && wsRoot != "" {
		resolved, err := sentinel.ResolveWorkspacePath(wsRoot, repoPath, false)
		if err != nil {
			return Project{}, fmt.Errorf("cairn: %w", err)
		}
		repoPath = resolved
	}
	rawID, _ := pqcrypto.RandomHex(5)
	now := b.nowMs()
	p := &Project{
		ID:               "proj_" + rawID,
		Title:            title,
		Status:           StatusActive,
		BootstrapEnabled: boot,
		RepoPath:         repoPath,
		TargetScope:      req.TargetScope,
		ViaProxy:         strings.TrimSpace(req.ViaProxy),
		BudgetUSD:        req.BudgetUSD,
		MaxWorkers:       workers,
		Facts: []Fact{
			{ID: "origin", Description: origin, EvidenceSHA3: pqcrypto.Sum512Hex([]byte(origin)), CreatedBy: "owner", CreatedAt: now},
			{ID: "goal", Description: goal, EvidenceSHA3: pqcrypto.Sum512Hex([]byte(goal)), CreatedBy: "owner", CreatedAt: now},
		},
		Intents:       []Intent{},
		Hints:         []Hint{},
		NextFactNum:   1,
		NextIntentNum: 1,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	for i, h := range req.Hints {
		h = strings.TrimSpace(h)
		if h != "" {
			p.Hints = append(p.Hints, Hint{ID: fmt.Sprintf("h%03d", i+1), Content: h, Creator: "owner", CreatedAt: now})
		}
	}

	b.mu.Lock()
	b.projects[p.ID] = p
	if err := b.saveLocked(); err != nil {
		delete(b.projects, p.ID)
		b.mu.Unlock()
		return Project{}, err
	}
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	if b.store != nil {
		_, _ = b.store.AppendAudit("owner", "cairn.create", p.ID, "allowed", title)
	}
	return cp, nil
}

func (b *Board) ListProjects() []ProjectSummary {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.expireLeasesLocked(b.nowMs())
	out := make([]ProjectSummary, 0, len(b.projects))
	for _, p := range b.projects {
		working, open := 0, 0
		for _, in := range p.Intents {
			if in.To == nil {
				open++
				if in.Worker != "" {
					working++
				}
			}
		}
		out = append(out, ProjectSummary{
			ID:             p.ID,
			Title:          p.Title,
			Status:         p.Status,
			RepoPath:       p.RepoPath,
			TargetScope:    append([]string(nil), p.TargetScope...),
			BudgetUSD:      p.BudgetUSD,
			SpentUSD:       p.SpentUSD,
			FactCount:      len(p.Facts),
			IntentCount:    len(p.Intents),
			WorkingIntents: working,
			OpenIntents:    open,
			HintCount:      len(p.Hints),
			Reasoning:      p.Reason != nil,
			CreatedAt:      p.CreatedAt,
			UpdatedAt:      p.UpdatedAt,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

func (b *Board) GetProject(id string) (Project, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.expireLeasesLocked(b.nowMs())
	p, ok := b.projects[id]
	if !ok {
		return Project{}, false
	}
	return cloneProject(p), true
}

func (b *Board) SetStatus(id string, status ProjectStatus) (Project, error) {
	switch status {
	case StatusActive, StatusStopped, StatusCompleted:
	default:
		return Project{}, errors.New("cairn: status must be active, stopped, or completed")
	}
	b.mu.Lock()
	p, ok := b.projects[id]
	if !ok {
		b.mu.Unlock()
		return Project{}, errors.New("cairn: project not found")
	}
	p.Status = status
	if status == StatusActive {
		retryNow(p)
	} else {
		releaseLeases(p)
	}
	p.UpdatedAt = b.nowMs()
	err := b.saveLocked()
	cp := cloneProject(p)
	hook := b.onInactive
	b.mu.Unlock()
	if status != StatusActive && hook != nil {
		hook(id)
	}
	b.emit("cairn-project", cp)
	return cp, err
}

// retryNow clears all backoff after the owner acted on a project.
func retryNow(p *Project) {
	p.ReasonFailures, p.ReasonRetryAt, p.LastReasonError = 0, 0, ""
	for i := range p.Intents {
		p.Intents[i].RetryAt = 0
	}
}

// SetTargetScope records which live targets the owner authorized for a project; an empty list removes the scope.
// Workers use it together with the time-limited Sentinel grant.
func (b *Board) SetTargetScope(projectID string, targets []string, viaProxy string) (*Project, error) {
	var clean []string
	for _, t := range targets {
		if t = strings.TrimSpace(t); t != "" && !slices.Contains(clean, t) {
			clean = append(clean, t)
		}
	}
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return nil, errors.New("cairn: project not found")
	}
	prev := *p
	p.TargetScope = clean
	p.ViaProxy = strings.TrimSpace(viaProxy)
	p.UpdatedAt = b.nowMs()
	if err := b.saveLocked(); err != nil {
		*p = prev
		b.mu.Unlock()
		return nil, err
	}
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return &cp, nil
}

// AddHint appends commander guidance in any project status (active, stopped, or completed).
func (b *Board) AddHint(projectID, content, creator string) (Project, error) {
	content = strings.TrimSpace(content)
	if content == "" {
		return Project{}, errors.New("cairn: hint content required")
	}
	if creator == "" {
		creator = "owner"
	}
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return Project{}, errors.New("cairn: project not found")
	}
	p.Hints = append(p.Hints, Hint{
		ID:        fmt.Sprintf("h%03d", len(p.Hints)+1),
		Content:   content,
		Creator:   creator,
		CreatedAt: b.nowMs(),
	})
	retryNow(p)
	p.UpdatedAt = b.nowMs()
	if err := b.saveLocked(); err != nil {
		p.Hints = p.Hints[:len(p.Hints)-1]
		b.mu.Unlock()
		return Project{}, err
	}
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return cp, nil
}

// CreateIntent declares a directed hyperedge from 1+ existing Facts (optionally claiming it immediately).
func (b *Board) CreateIntent(projectID string, from []string, desc, creator string, claimNow bool) (Intent, error) {
	desc = strings.TrimSpace(desc)
	if len(from) == 0 || desc == "" {
		return Intent{}, errors.New("cairn: intent requires from facts and description")
	}
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive {
		b.mu.Unlock()
		return Intent{}, errors.New("cairn: active project required")
	}
	factSet := make(map[string]bool, len(p.Facts))
	for _, f := range p.Facts {
		factSet[f.ID] = true
	}
	cleanFrom := make([]string, 0, len(from))
	for _, fid := range from {
		fid = strings.TrimSpace(fid)
		if !factSet[fid] {
			b.mu.Unlock()
			return Intent{}, fmt.Errorf("cairn: source fact %q not found", fid)
		}
		cleanFrom = append(cleanFrom, fid)
	}
	now := b.nowMs()
	in := Intent{
		ID:          fmt.Sprintf("i%03d", p.NextIntentNum),
		From:        cleanFrom,
		Description: desc,
		Creator:     creator,
		CreatedAt:   now,
	}
	if claimNow {
		in.Worker = creator
		in.LastHeartbeatAt = now
	}
	p.NextIntentNum++
	p.Intents = append(p.Intents, in)
	p.UpdatedAt = now
	_ = b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return in, nil
}

// ClaimIntent atomically claims an unclaimed open Intent for workerID.
func (b *Board) ClaimIntent(projectID, intentID, workerID string) (Intent, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.nowMs()
	b.expireLeasesLocked(now)
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive {
		return Intent{}, false
	}
	for i := range p.Intents {
		if p.Intents[i].ID == intentID && p.Intents[i].To == nil && p.Intents[i].Worker == "" && p.Intents[i].RetryAt <= now {
			p.Intents[i].Worker = workerID
			p.Intents[i].LastHeartbeatAt = now
			p.UpdatedAt = now
			_ = b.saveLocked()
			return p.Intents[i], true
		}
	}
	return Intent{}, false
}

func (b *Board) HeartbeatIntent(projectID, intentID, workerID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive {
		return false
	}
	for i := range p.Intents {
		if p.Intents[i].ID == intentID && p.Intents[i].To == nil && p.Intents[i].Worker == workerID {
			p.Intents[i].LastHeartbeatAt = b.nowMs()
			return true
		}
	}
	return false
}

// ReleaseIntent gives an unfinished intent back without counting a failure. It becomes claimable again after delay.
// The cost is booked even if the lease is already gone.
func (b *Board) ReleaseIntent(projectID, intentID, workerID string, costDelta float64, delay time.Duration) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return
	}
	p.SpentUSD += costDelta
	p.UpdatedAt = b.nowMs()
	if in := ownedIntent(p, intentID, workerID); in != nil {
		in.Worker = ""
		if delay > 0 {
			in.RetryAt = b.nowMs() + delay.Milliseconds()
		}
	}
	_ = b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
}

// ownedIntent returns the open intent held by workerID, or nil.
func ownedIntent(p *Project, intentID, workerID string) *Intent {
	for i := range p.Intents {
		if in := &p.Intents[i]; in.ID == intentID && in.To == nil && in.Worker == workerID {
			return in
		}
	}
	return nil
}

func (b *Board) EmitActivity(projectID, intentID, worker, phase, detail string) {
	b.emit("cairn-activity", map[string]any{
		"projectId": projectID,
		"intentId":  intentID,
		"worker":    worker,
		"phase":     phase,
		"detail":    detail,
		"timestamp": b.nowMs(),
	})
}

const (
	maxIntentRetries    = 2 // unusable answers
	maxTransientRetries = 6 // provider or network errors
	maxEmptyPlans       = 4
)

// backoff grows from 5 s to 15 min.
func backoff(failures int) time.Duration {
	return min(5*time.Second<<min(max(failures-1, 0), 10), 15*time.Minute)
}

// RecordIntentFailure counts a failed attempt and releases the intent for a delayed retry. Once retries are exhausted,
// it concludes the intent with an info Fact so broken intents never spin forever.
func (b *Board) RecordIntentFailure(projectID, intentID, workerID, reason string, transient bool, costDelta float64) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return
	}
	now := b.nowMs()
	p.SpentUSD += costDelta
	p.UpdatedAt = now
	if in := ownedIntent(p, intentID, workerID); in != nil {
		in.FailCount++
		limit := maxIntentRetries
		if transient {
			limit = maxTransientRetries
		}
		if in.FailCount >= limit {
			desc := fmt.Sprintf("[UNVERIFIED / MAX RETRIES REACHED] %s", strings.TrimSpace(reason))
			fact := Fact{
				ID:           fmt.Sprintf("f%03d", p.NextFactNum),
				Description:  desc,
				EvidenceSHA3: pqcrypto.Sum512Hex([]byte(desc)),
				CreatedBy:    workerID,
				CreatedAt:    now,
				Severity:     "info",
			}
			p.NextFactNum++
			p.Facts = append(p.Facts, fact)
			in.To = &fact.ID
			in.ConcludedAt = now
		} else {
			in.Worker = ""
			in.RetryAt = now + backoff(in.FailCount).Milliseconds()
		}
	}
	_ = b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
}

// ConcludeIntent atomically appends an immutable Fact stone and concludes the Intent edge.
func (b *Board) ConcludeIntent(projectID, intentID, workerID, factDesc, severity string, costDelta float64) (Fact, error) {
	return b.ConcludeIntentWithProof(projectID, intentID, workerID, factDesc, severity, "", false, false, costDelta)
}

// ConcludeIntentWithProof appends an immutable Fact backed by deterministic raw sandbox/HTTP proof evidence.
// High/critical security claims without empirical raw proof are automatically downgraded to prevent LLM hallucinations.
func (b *Board) ConcludeIntentWithProof(projectID, intentID, workerID, factDesc, severity, rawProof string, verifiedPoC, goalClaim bool, costDelta float64) (Fact, error) {
	factDesc = strings.TrimSpace(factDesc)
	if factDesc == "" {
		return Fact{}, errors.New("cairn: conclusion fact description required")
	}
	sev := strings.ToLower(strings.TrimSpace(severity))
	if !verifiedPoC && (sev == "high" || sev == "critical") {
		sev = "low"
		factDesc += " [unverified hypothesis — downgraded pending reproducible sandbox/PoC evidence]"
	}
	digestInput := factDesc
	proofExcerpt := ""
	if strings.TrimSpace(rawProof) != "" {
		digestInput = rawProof
		runes := []rune(strings.TrimSpace(rawProof))
		if len(runes) > 600 {
			proofExcerpt = string(runes[:600]) + "…"
		} else {
			proofExcerpt = string(runes)
		}
	}
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive {
		b.mu.Unlock()
		return Fact{}, errors.New("cairn: project not active")
	}
	idx := -1
	for i := range p.Intents {
		if p.Intents[i].ID == intentID {
			idx = i
			break
		}
	}
	if idx < 0 || p.Intents[idx].To != nil || p.Intents[idx].Worker != workerID {
		b.mu.Unlock()
		return Fact{}, errors.New("cairn: intent not owned or already concluded")
	}
	now := b.nowMs()
	fact := Fact{
		ID:           fmt.Sprintf("f%03d", p.NextFactNum),
		Description:  factDesc,
		EvidenceSHA3: pqcrypto.Sum512Hex([]byte(digestInput)),
		VerifiedPoC:  verifiedPoC,
		ProofExcerpt: proofExcerpt,
		CreatedBy:    workerID,
		CreatedAt:    now,
		Severity:     sev,
		GoalClaim:    goalClaim,
	}
	p.NextFactNum++
	p.Facts = append(p.Facts, fact)
	toID := fact.ID
	p.Intents[idx].To = &toID
	p.Intents[idx].ConcludedAt = now
	p.ReasonFailures, p.ReasonRetryAt = 0, 0 // real progress: plan again without delay
	p.SpentUSD += costDelta
	p.UpdatedAt = now
	_ = b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return fact, nil
}

// CompleteProject records a completion hyperedge from provingFacts -> "goal" and marks the project completed.
// It needs at least one existing fact beyond origin and goal, and the worker must still hold the reason lease.
func (b *Board) CompleteProject(projectID string, provingFacts []string, summary, workerID string, costDelta float64) (Project, error) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return Project{}, errors.New("cairn: project not found")
	}
	if p.Status != StatusActive || p.Reason == nil || p.Reason.Worker != workerID {
		b.mu.Unlock()
		return Project{}, errors.New("cairn: only the current reasoner can complete an active project")
	}
	var proving []string
	for _, id := range provingFacts {
		id = strings.TrimSpace(id)
		if id != "origin" && id != "goal" && !slices.Contains(proving, id) &&
			slices.ContainsFunc(p.Facts, func(f Fact) bool { return f.ID == id }) {
			proving = append(proving, id)
		}
	}
	if len(proving) == 0 {
		b.mu.Unlock()
		return Project{}, errors.New("cairn: completion cites no recorded fact")
	}
	now := b.nowMs()
	goalID := "goal"
	p.Intents = append(p.Intents, Intent{
		ID:          fmt.Sprintf("i%03d", p.NextIntentNum),
		From:        proving,
		To:          &goalID,
		Description: strings.TrimSpace(summary),
		Creator:     workerID,
		Worker:      workerID,
		CreatedAt:   now,
		ConcludedAt: now,
	})
	p.NextIntentNum++
	p.Status = StatusCompleted
	releaseLeases(p)
	p.SpentUSD += costDelta
	p.UpdatedAt = now
	_ = b.saveLocked()
	cp := cloneProject(p)
	hook := b.onInactive
	b.mu.Unlock()
	if hook != nil {
		hook(projectID)
	}
	b.emit("cairn-project", cp)
	return cp, nil
}

func (b *Board) hasOpenIntent(projectID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	p, ok := b.projects[projectID]
	return ok && slices.ContainsFunc(p.Intents, func(in Intent) bool { return in.To == nil })
}

func (b *Board) AcquireReason(projectID, workerID, trigger string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.nowMs()
	b.expireLeasesLocked(now)
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive || p.Reason != nil || p.ReasonRetryAt > now {
		return false
	}
	p.Reason = &ReasonLease{
		Worker:          workerID,
		Trigger:         trigger,
		StartedAt:       now,
		LastHeartbeatAt: now,
	}
	p.UpdatedAt = now
	_ = b.saveLocked()
	return true
}

// HeartbeatReason extends the reason lease. false means the worker lost it and must stop.
func (b *Board) HeartbeatReason(projectID, workerID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive || p.Reason == nil || p.Reason.Worker != workerID {
		return false
	}
	p.Reason.LastHeartbeatAt = b.nowMs()
	return true
}

// ReleaseReason ends a successful planning pass over the graph identified by graphHash.
func (b *Board) ReleaseReason(projectID, workerID, graphHash string, costDelta float64) {
	b.endReason(projectID, workerID, costDelta, func(p *Project) {
		p.ReasonFailures, p.ReasonRetryAt, p.LastReasonError = 0, 0, ""
		p.LastReasonHash = graphHash
	})
}

// AbandonReason gives the lease back after an interruption (shutdown, project stopped): no result, no failure.
func (b *Board) AbandonReason(projectID, workerID string, costDelta float64) {
	b.endReason(projectID, workerID, costDelta, func(*Project) {})
}

// FailReason ends a pass without a usable plan. The graph does not count as planned, so it is retried with growing delays.
// A planner that answers but proposes nothing (emptyPlan) gives up after a few tries until new facts or hints arrive.
func (b *Board) FailReason(projectID, workerID, graphHash, reason string, emptyPlan bool, costDelta float64) {
	b.endReason(projectID, workerID, costDelta, func(p *Project) {
		p.ReasonFailures++
		p.ReasonRetryAt = b.nowMs() + backoff(p.ReasonFailures).Milliseconds()
		p.LastReasonError = reason
		if emptyPlan && p.ReasonFailures >= maxEmptyPlans {
			p.LastReasonHash = graphHash
			p.LastReasonError = reason + " — add a hint to continue"
		}
	})
}

func (b *Board) endReason(projectID, workerID string, costDelta float64, apply func(*Project)) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return
	}
	p.SpentUSD += costDelta
	p.UpdatedAt = b.nowMs()
	if p.Reason != nil && p.Reason.Worker == workerID {
		p.Reason = nil
		apply(p)
	}
	_ = b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
}

func (b *Board) expireLeasesLocked(nowMs int64) {
	changed := false
	for _, p := range b.projects {
		if p.Status != StatusActive {
			continue
		}
		if p.Reason != nil && nowMs-p.Reason.LastHeartbeatAt > b.reasonTimeout.Milliseconds() {
			p.Reason = nil
			changed = true
		}
		for i := range p.Intents {
			if p.Intents[i].To == nil && p.Intents[i].Worker != "" &&
				nowMs-p.Intents[i].LastHeartbeatAt > b.intentTimeout.Milliseconds() {
				p.Intents[i].Worker = ""
				changed = true
			}
		}
	}
	if changed {
		_ = b.saveLocked()
	}
}

// GraphDigest hashes current Facts + Hints + open Intent count to prevent redundant Reason spins.
func GraphDigest(p Project) string {
	var sb strings.Builder
	for _, f := range p.Facts {
		sb.WriteString(f.ID + ":" + f.EvidenceSHA3 + "\n")
	}
	for _, h := range p.Hints {
		sb.WriteString(h.ID + ":" + h.Content + "\n")
	}
	return pqcrypto.Sum512Hex([]byte(sb.String()))[:24]
}
