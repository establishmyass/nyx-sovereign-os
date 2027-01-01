package cairn

import (
	"errors"
	"fmt"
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
	Severity     string `json:"severity,omitempty"` // optional security tag: info|low|medium|high|critical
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
	CreatedAt        int64         `json:"createdAt"`
	UpdatedAt        int64         `json:"updatedAt"`
}

type ProjectSummary struct {
	ID              string        `json:"id"`
	Title           string        `json:"title"`
	Status          ProjectStatus `json:"status"`
	RepoPath        string        `json:"repoPath,omitempty"`
	TargetScope     []string      `json:"targetScope,omitempty"`
	BudgetUSD       float64       `json:"budgetUsd"`
	SpentUSD        float64       `json:"spentUsd"`
	FactCount       int           `json:"factCount"`
	IntentCount     int           `json:"intentCount"`
	WorkingIntents  int           `json:"workingIntents"`
	OpenIntents     int           `json:"openIntents"`
	HintCount       int           `json:"hintCount"`
	Reasoning       bool          `json:"reasoning"`
	CreatedAt       int64         `json:"createdAt"`
	UpdatedAt       int64         `json:"updatedAt"`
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
}

func NewBoard(st *store.Store) (*Board, error) {
	b := &Board{
		store:         st,
		projects:      make(map[string]*Project),
		intentTimeout: 90 * time.Second,
		reasonTimeout: 60 * time.Second,
	}
	if st != nil {
		var saved []*Project
		if _, err := st.LoadJSON(cairnStateFile, &saved); err == nil {
			for _, p := range saved {
				// Release stale worker leases after restart so active intents can be reclaimed cleanly.
				p.Reason = nil
				for i := range p.Intents {
					if p.Intents[i].To == nil {
						p.Intents[i].Worker = ""
					}
				}
				b.projects[p.ID] = p
			}
		}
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

func (b *Board) Reload() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.projects = make(map[string]*Project)
	if b.store == nil {
		return nil
	}
	var saved []*Project
	if _, err := b.store.LoadJSON(cairnStateFile, &saved); err != nil {
		return err
	}
	for _, p := range saved {
		p.Reason = nil
		for i := range p.Intents {
			if p.Intents[i].To == nil {
				p.Intents[i].Worker = ""
			}
		}
		b.projects[p.ID] = p
	}
	return nil
}

func (b *Board) saveLocked() {
	if b.store == nil {
		return
	}
	list := make([]*Project, 0, len(b.projects))
	for _, p := range b.projects {
		list = append(list, p)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt > list[j].CreatedAt })
	_ = b.store.SaveJSON(cairnStateFile, list)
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
	now := time.Now().UnixMilli()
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
	b.saveLocked()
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
	b.expireLeasesLocked(time.Now().UnixMilli())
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
	b.expireLeasesLocked(time.Now().UnixMilli())
	p, ok := b.projects[id]
	if !ok {
		return Project{}, false
	}
	return cloneProject(p), true
}

func (b *Board) SetStatus(id string, status ProjectStatus) (Project, error) {
	b.mu.Lock()
	p, ok := b.projects[id]
	if !ok {
		b.mu.Unlock()
		return Project{}, errors.New("cairn: project not found")
	}
	p.Status = status
	if status != StatusActive {
		p.Reason = nil
		for i := range p.Intents {
			if p.Intents[i].To == nil {
				p.Intents[i].Worker = ""
			}
		}
	}
	p.UpdatedAt = time.Now().UnixMilli()
	b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return cp, nil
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
		CreatedAt: time.Now().UnixMilli(),
	})
	p.UpdatedAt = time.Now().UnixMilli()
	b.saveLocked()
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
	now := time.Now().UnixMilli()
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
	b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return in, nil
}

// ClaimIntent atomically claims an unclaimed open Intent for workerID.
func (b *Board) ClaimIntent(projectID, intentID, workerID string) (Intent, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UnixMilli()
	b.expireLeasesLocked(now)
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive {
		return Intent{}, false
	}
	for i := range p.Intents {
		if p.Intents[i].ID == intentID && p.Intents[i].To == nil && p.Intents[i].Worker == "" {
			p.Intents[i].Worker = workerID
			p.Intents[i].LastHeartbeatAt = now
			p.UpdatedAt = now
			b.saveLocked()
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
			p.Intents[i].LastHeartbeatAt = time.Now().UnixMilli()
			return true
		}
	}
	return false
}

func (b *Board) ReleaseIntent(projectID, intentID, workerID string) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if ok {
		for i := range p.Intents {
			if p.Intents[i].ID == intentID && p.Intents[i].To == nil && p.Intents[i].Worker == workerID {
				p.Intents[i].Worker = ""
				p.UpdatedAt = time.Now().UnixMilli()
				b.saveLocked()
				cp := cloneProject(p)
				b.mu.Unlock()
				b.emit("cairn-project", cp)
				return
			}
		}
	}
	b.mu.Unlock()
}

func (b *Board) EmitActivity(projectID, intentID, worker, phase, detail string) {
	b.emit("cairn-activity", map[string]any{
		"projectId": projectID,
		"intentId":  intentID,
		"worker":    worker,
		"phase":     phase,
		"detail":    detail,
		"timestamp": time.Now().UnixMilli(),
	})
}

const maxIntentRetries = 2

// RecordIntentFailure increments FailCount and releases the intent for retry up to maxIntentRetries.
// Once retries are exhausted, it concludes the intent with an info Fact so broken intents never spin forever.
func (b *Board) RecordIntentFailure(projectID, intentID, workerID, reason string) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return
	}
	for i := range p.Intents {
		if p.Intents[i].ID == intentID && p.Intents[i].To == nil && p.Intents[i].Worker == workerID {
			p.Intents[i].FailCount++
			now := time.Now().UnixMilli()
			if p.Intents[i].FailCount >= maxIntentRetries {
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
				toID := fact.ID
				p.Intents[i].To = &toID
				p.Intents[i].ConcludedAt = now
			} else {
				p.Intents[i].Worker = ""
			}
			p.UpdatedAt = now
			b.saveLocked()
			cp := cloneProject(p)
			b.mu.Unlock()
			b.emit("cairn-project", cp)
			return
		}
	}
	b.mu.Unlock()
}

// ConcludeIntent atomically appends an immutable Fact stone and concludes the Intent edge.
func (b *Board) ConcludeIntent(projectID, intentID, workerID, factDesc, severity string, costDelta float64) (Fact, error) {
	return b.ConcludeIntentWithProof(projectID, intentID, workerID, factDesc, severity, "", false, costDelta)
}

// ConcludeIntentWithProof appends an immutable Fact backed by deterministic raw sandbox/HTTP proof evidence.
// High/critical security claims without empirical raw proof are automatically downgraded to prevent LLM hallucinations.
func (b *Board) ConcludeIntentWithProof(projectID, intentID, workerID, factDesc, severity, rawProof string, verifiedPoC bool, costDelta float64) (Fact, error) {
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
	now := time.Now().UnixMilli()
	fact := Fact{
		ID:           fmt.Sprintf("f%03d", p.NextFactNum),
		Description:  factDesc,
		EvidenceSHA3: pqcrypto.Sum512Hex([]byte(digestInput)),
		VerifiedPoC:  verifiedPoC,
		ProofExcerpt: proofExcerpt,
		CreatedBy:    workerID,
		CreatedAt:    now,
		Severity:     sev,
	}
	p.NextFactNum++
	p.Facts = append(p.Facts, fact)
	toID := fact.ID
	p.Intents[idx].To = &toID
	p.Intents[idx].ConcludedAt = now
	p.SpentUSD += costDelta
	p.UpdatedAt = now
	b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return fact, nil
}

// CompleteProject records a completion hyperedge from provingFacts -> "goal" and marks the project completed.
func (b *Board) CompleteProject(projectID string, provingFacts []string, summary, workerID string, costDelta float64) (Project, error) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if !ok {
		b.mu.Unlock()
		return Project{}, errors.New("cairn: project not found")
	}
	if len(provingFacts) == 0 {
		provingFacts = []string{"origin"}
	}
	now := time.Now().UnixMilli()
	goalID := "goal"
	p.Intents = append(p.Intents, Intent{
		ID:          fmt.Sprintf("i%03d", p.NextIntentNum),
		From:        provingFacts,
		To:          &goalID,
		Description: strings.TrimSpace(summary),
		Creator:     workerID,
		Worker:      workerID,
		CreatedAt:   now,
		ConcludedAt: now,
	})
	p.NextIntentNum++
	p.Status = StatusCompleted
	p.Reason = nil
	p.SpentUSD += costDelta
	p.UpdatedAt = now
	b.saveLocked()
	cp := cloneProject(p)
	b.mu.Unlock()
	b.emit("cairn-project", cp)
	return cp, nil
}

func (b *Board) AcquireReason(projectID, workerID, trigger string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UnixMilli()
	b.expireLeasesLocked(now)
	p, ok := b.projects[projectID]
	if !ok || p.Status != StatusActive || p.Reason != nil {
		return false
	}
	p.Reason = &ReasonLease{
		Worker:          workerID,
		Trigger:         trigger,
		StartedAt:       now,
		LastHeartbeatAt: now,
	}
	p.UpdatedAt = now
	b.saveLocked()
	return true
}

func (b *Board) ReleaseReason(projectID, workerID, graphHash string, costDelta float64) {
	b.mu.Lock()
	p, ok := b.projects[projectID]
	if ok && p.Reason != nil && p.Reason.Worker == workerID {
		p.Reason = nil
		if graphHash != "" {
			p.LastReasonHash = graphHash
		}
		p.SpentUSD += costDelta
		p.UpdatedAt = time.Now().UnixMilli()
		b.saveLocked()
		cp := cloneProject(p)
		b.mu.Unlock()
		b.emit("cairn-project", cp)
		return
	}
	b.mu.Unlock()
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
		b.saveLocked()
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
