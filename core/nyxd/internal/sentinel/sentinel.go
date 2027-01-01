package sentinel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	policyStateFile = "sentinel_policy.json"
	taintStateFile  = "sentinel_taint.json"
)

type persistedTaintState struct {
	TaintedSessions     map[string]int64    `json:"taintedSessions,omitempty"`
	FileTaintSessions   map[string]int64    `json:"fileTaintSessions,omitempty"`
	PrivateReadSessions map[string]int64    `json:"privateReadSessions,omitempty"`
	AllowedDomains      map[string][]string `json:"allowedDomains,omitempty"`
}

var reOwnerPromptURL = regexp.MustCompile(`https?://[^\s"'<>)\]]+`)

type AutonomyMode string

const (
	ModeAsk        AutonomyMode = "ask"        // Ask before workspace writes / offline sandbox exec
	ModeWindow     AutonomyMode = "window"     // Timed autonomous window (1h / 8h / 24h)
	ModeAutonomous AutonomyMode = "autonomous" // 24/7 persistent autonomous workspace & sandbox work
)

type persistedPolicy struct {
	Mode        AutonomyMode `json:"mode"`
	WorkspaceID string       `json:"workspaceId,omitempty"`
	Root        string       `json:"root,omitempty"`
	ExpiresAt   int64        `json:"expiresAt,omitempty"` // 0 for autonomous or ask
	UpdatedAt   int64        `json:"updatedAt,omitempty"`
}

type TaskLease struct {
	ID        string `json:"id"`
	SessionID string `json:"sessionId"`
	Label     string `json:"label"`
	StartedAt int64  `json:"startedAt"`
}

type AutonomyPolicyStatus struct {
	Mode         AutonomyMode `json:"mode"`
	WorkspaceID  string       `json:"workspaceId,omitempty"`
	Root         string       `json:"root,omitempty"`
	ExpiresAt    int64        `json:"expiresAt,omitempty"`
	ActiveLeases int          `json:"activeLeases"`
}

type Touch string

const (
	TouchRead           Touch = "read"
	TouchMemoryWrite    Touch = "memory-write"
	TouchWorkspaceWrite Touch = "workspace-write"
	TouchOfflineExec    Touch = "offline-exec"
	TouchNetworkTarget  Touch = "network-target"
	TouchExternalSend   Touch = "external-send"
	TouchHostAdmin      Touch = "host-admin"
)

type ApprovalStatus string

const (
	StatusPending  ApprovalStatus = "pending"
	StatusApproved ApprovalStatus = "approved"
	StatusDenied   ApprovalStatus = "denied"
	StatusExpired  ApprovalStatus = "expired"
)

type Approval struct {
	Code        string         `json:"code"`
	SessionID   string         `json:"sessionId"`
	ToolName    string         `json:"toolName"`
	Touches     []Touch        `json:"touches"`
	Reason      string         `json:"reason"`
	Detail      string         `json:"detail"`
	ArgsSHA3    string         `json:"argsSha3_512"`
	NeedsDevice bool           `json:"needsDevice"`
	CanGrant1h  bool           `json:"canGrant1h"`
	TargetScope []string       `json:"targetScope,omitempty"`
	Status      ApprovalStatus `json:"status"`
	CreatedAt   int64          `json:"createdAt"`
	ExpiresAt   int64          `json:"expiresAt"`
	DecidedBy   string         `json:"decidedBy,omitempty"`
}

// WorkspaceTarget is verified through nyx-sandbox inside the execution root (fixes the 5.1 VPS ENOENT bug!).
type WorkspaceTarget struct {
	Root           string `json:"root"`
	WorkspaceID    string `json:"workspaceId"`
	OfflineCapable bool   `json:"offlineCapable"`
}

type WorkScopeGrant struct {
	SessionID   string       `json:"sessionId"`
	WorkspaceID string       `json:"workspaceId"`
	Root        string       `json:"root"`
	Mode        AutonomyMode `json:"mode,omitempty"`
	ExpiresAt   int64        `json:"expiresAt"` // 0 means 24/7 autonomous until revoked
}

type TargetScopeGrant struct {
	ProjectID      string   `json:"projectId"`
	AllowedTargets []string `json:"allowedTargets"`
	ViaProxy       string   `json:"viaProxy,omitempty"`
	ExpiresAt      int64    `json:"expiresAt"`
}

type Gate struct {
	mu            sync.Mutex
	store         *store.Store
	auth          *auth.Service
	sandboxBin    string
	workspaceRoot string

	approvals    map[string]*Approval
	waiters      map[string]chan ApprovalStatus
	workScopes   map[string]WorkScopeGrant
	taskLeases   map[string]TaskLease
	policy       persistedPolicy
	targetScope  map[string]TargetScopeGrant
	tainted      map[string]int64    // CaMeL untrusted external content tracking per session (persisted)
	fileTaint    map[string]int64    // files, notes or recon of unproven origin were read in this session (persisted)
	privateReads map[string]int64    // Private owner data reads per session (persisted)
	allowedDoms  map[string][]string // Owner-explicitly-mentioned or approved domains per session (persisted)
	taintedReqs  map[string]int      // per-session external request counter while tainted
	cachedWS     *WorkspaceTarget
	cachedWSAt   time.Time
	onEvent      func(kind string, payload any)
}

func New(st *store.Store, authSvc *auth.Service, sandboxBin, workspaceRoot string) *Gate {
	g := &Gate{
		store:         st,
		auth:          authSvc,
		sandboxBin:    sandboxBin,
		workspaceRoot: workspaceRoot,
		approvals:     make(map[string]*Approval),
		waiters:       make(map[string]chan ApprovalStatus),
		workScopes:    make(map[string]WorkScopeGrant),
		taskLeases:    make(map[string]TaskLease),
		policy:        persistedPolicy{Mode: ModeAsk},
		targetScope:   make(map[string]TargetScopeGrant),
		tainted:       make(map[string]int64),
		fileTaint:     make(map[string]int64),
		privateReads:  make(map[string]int64),
		allowedDoms:   make(map[string][]string),
		taintedReqs:   make(map[string]int),
	}
	if st != nil {
		var saved persistedPolicy
		if ok, err := st.LoadJSON(policyStateFile, &saved); err == nil && ok {
			if saved.Mode == ModeAutonomous {
				g.policy = saved
			} else if saved.Mode == ModeWindow && saved.ExpiresAt > time.Now().UnixMilli() {
				g.policy = saved
				g.workScopes["main"] = WorkScopeGrant{
					SessionID:   "main",
					WorkspaceID: saved.WorkspaceID,
					Root:        saved.Root,
					Mode:        ModeWindow,
					ExpiresAt:   saved.ExpiresAt,
				}
			}
		}
		var ts persistedTaintState
		if ok, err := st.LoadJSON(taintStateFile, &ts); err == nil && ok {
			if ts.TaintedSessions != nil {
				g.tainted = ts.TaintedSessions
			}
			if ts.FileTaintSessions != nil {
				g.fileTaint = ts.FileTaintSessions
			}
			if ts.PrivateReadSessions != nil {
				g.privateReads = ts.PrivateReadSessions
			}
			if ts.AllowedDomains != nil {
				g.allowedDoms = ts.AllowedDomains
			}
		}
	}
	return g
}

func (g *Gate) SetEventSink(fn func(kind string, payload any)) {
	g.mu.Lock()
	g.onEvent = fn
	g.mu.Unlock()
}

func (g *Gate) saveTaintLocked() {
	if g.store == nil {
		return
	}
	_ = g.store.SaveJSON(taintStateFile, persistedTaintState{
		TaintedSessions:     g.tainted,
		FileTaintSessions:   g.fileTaint,
		PrivateReadSessions: g.privateReads,
		AllowedDomains:      g.allowedDoms,
	})
}

func normalizeURLHost(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" {
		return ""
	}
	return strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
}

func (g *Gate) NoteUntrusted(sessionID string) {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	g.tainted[sessionID] = time.Now().UnixMilli()
	g.saveTaintLocked()
	g.mu.Unlock()
}

func (g *Gate) IsTainted(sessionID string) bool {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.tainted[sessionID] > 0
}

// NoteUntrustedFile records that the session read a file, note or stored finding whose text Nyx cannot vouch
// for. Such text may carry injected instructions, so everything that could leave the machine (URLs, mail, page
// and desktop input) and every memory write needs the owner. Local workspace edits and offline commands stay
// under the normal autonomy mode: they are confined, and gating them would stall every unattended coding job.
func (g *Gate) NoteUntrustedFile(sessionID string) {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.fileTaint[sessionID] > 0 {
		return
	}
	g.fileTaint[sessionID] = time.Now().UnixMilli()
	g.saveTaintLocked()
}

// HasUntrustedData reports whether the session holds any text of external or unproven origin.
func (g *Gate) HasUntrustedData(sessionID string) bool {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.tainted[sessionID] > 0 || g.fileTaint[sessionID] > 0
}

func (g *Gate) NotePrivateRead(sessionID string) {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	g.privateReads[sessionID] = time.Now().UnixMilli()
	g.saveTaintLocked()
	g.mu.Unlock()
}

func (g *Gate) HasPrivateRead(sessionID string) bool {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.privateReads[sessionID] > 0
}

func (g *Gate) AllowDomain(sessionID, rawURL string) {
	host := normalizeURLHost(rawURL)
	if host == "" {
		return
	}
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, existing := range g.allowedDoms[sessionID] {
		if existing == host {
			return
		}
	}
	g.allowedDoms[sessionID] = append(g.allowedDoms[sessionID], host)
	g.saveTaintLocked()
}

// NoteOwnerPromptURLs allowlists domains explicitly typed by the owner so owner-requested browsing
// works smoothly while unmentioned third-party exfiltration URLs remain blocked in tainted sessions.
func (g *Gate) NoteOwnerPromptURLs(sessionID, prompt string) {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	g.taintedReqs[sessionID] = 0
	g.mu.Unlock()
	if strings.TrimSpace(prompt) == "" {
		return
	}
	for _, raw := range reOwnerPromptURL.FindAllString(prompt, -1) {
		cand := strings.TrimRight(raw, ".,;:!?")
		g.AllowDomain(sessionID, cand)
	}
}

// NoteTaintedExternalRequest records an external fetch/navigation inside a tainted session.
func (g *Gate) NoteTaintedExternalRequest(sessionID string) {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	if g.tainted[sessionID] > 0 || g.fileTaint[sessionID] > 0 {
		g.taintedReqs[sessionID]++
	}
	g.mu.Unlock()
}

// RequiresExfilApproval returns true when a tainted session attempts to fetch/navigate to an unapproved
// external host (exact host match, blocking wildcard subdomain exfil), exceeds per-turn request budget,
// or sends suspiciously long query/path/fragment data after reading private owner data.
func (g *Gate) RequiresExfilApproval(sessionID, rawURL string) bool {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	tainted := g.tainted[sessionID] > 0 || g.fileTaint[sessionID] > 0
	hasPriv := g.privateReads[sessionID] > 0
	reqCount := g.taintedReqs[sessionID]
	allowed := append([]string(nil), g.allowedDoms[sessionID]...)
	g.mu.Unlock()
	if !tainted {
		return false
	}
	if reqCount >= 6 {
		return true
	}
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" {
		return true
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	matched := false
	for _, dom := range allowed {
		if host == dom {
			matched = true
			break
		}
	}
	if !matched {
		return true
	}
	if hasPriv && (len(u.RawQuery) > 64 || len(u.Path) > 128 || len(u.Fragment) > 64) {
		return true
	}
	return false
}

func (g *Gate) ClearSession(sessionID string) {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	g.mu.Lock()
	delete(g.tainted, sessionID)
	delete(g.fileTaint, sessionID)
	delete(g.privateReads, sessionID)
	delete(g.allowedDoms, sessionID)
	delete(g.taintedReqs, sessionID)
	g.saveTaintLocked()
	g.mu.Unlock()
}

// AutonomousChallengeSHA3 computes the canonical SHA3-512 challenge signed by a browser or CLI device
// when activating persistent 24/7 autonomous mode (P4 explicit owner authority).
func (g *Gate) AutonomousChallengeSHA3(sessionID, workspaceID string) string {
	if strings.TrimSpace(sessionID) == "" {
		sessionID = "main"
	}
	return pqcrypto.Sum512Hex([]byte("autonomous|" + sessionID + "|" + strings.TrimSpace(workspaceID)))
}

// ProbeWorkspace queries nyx-sandbox to obtain the real execution workspace identity (dev/ino) & offline status.
// Cached for 5 minutes so health probes do not repeatedly fork nyx-sandbox.
func (g *Gate) ProbeWorkspace() (*WorkspaceTarget, error) {
	return g.probeWorkspace(false)
}

func (g *Gate) probeWorkspace(force bool) (*WorkspaceTarget, error) {
	if !force {
		g.mu.Lock()
		if g.cachedWS != nil && time.Since(g.cachedWSAt) < 5*time.Minute {
			cp := *g.cachedWS
			g.mu.Unlock()
			return &cp, nil
		}
		g.mu.Unlock()
	}
	if g.workspaceRoot == "" {
		return nil, errors.New("workspace root is not configured")
	}
	if g.sandboxBin == "" {
		return nil, errors.New("nyx-sandbox binary not configured")
	}
	out, err := exec.Command(g.sandboxBin, "check", "--root", g.workspaceRoot).Output()
	if err != nil {
		return nil, fmt.Errorf("nyx-sandbox check failed: %w", err)
	}
	var parsed struct {
		OK             bool `json:"ok"`
		OfflineCapable bool `json:"offline_capable"`
		Workspace      *struct {
			Root string `json:"root"`
			Dev  uint64 `json:"dev"`
			Ino  uint64 `json:"ino"`
		} `json:"workspace"`
		WorkspaceError string `json:"workspace_error"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return nil, err
	}
	if !parsed.OK || parsed.Workspace == nil {
		return nil, fmt.Errorf("workspace unavailable: %s", parsed.WorkspaceError)
	}
	id := pqcrypto.Sum512Hex([]byte(fmt.Sprintf("%s|%d|%d", parsed.Workspace.Root, parsed.Workspace.Dev, parsed.Workspace.Ino)))[:32]
	wt := &WorkspaceTarget{
		Root:           parsed.Workspace.Root,
		WorkspaceID:    id,
		OfflineCapable: parsed.OfflineCapable,
	}
	g.mu.Lock()
	cp := *wt
	g.cachedWS = &cp
	g.cachedWSAt = time.Now()
	g.mu.Unlock()
	return wt, nil
}

// GrantWorkspace grants 1, 8, or 24 hours (or 0 for persistent 24/7 autonomous) of autonomous local edits + offline sandbox commands.
func (g *Gate) GrantWorkspace(sessionID, workspaceID string, hours int) (WorkScopeGrant, error) {
	if hours == 0 {
		return g.SetAutonomy(sessionID, workspaceID, ModeAutonomous, 0)
	}
	return g.SetAutonomy(sessionID, workspaceID, ModeWindow, hours)
}

// SetAutonomy switches the owner's workspace autonomy mode ("ask" | "window" | "autonomous").
// ModeAutonomous persists across restarts (24/7 unattended work) without ever expiring mid-job.
func (g *Gate) SetAutonomy(sessionID, workspaceID string, mode AutonomyMode, hours int) (WorkScopeGrant, error) {
	if sessionID == "" {
		sessionID = "main"
	}
	switch mode {
	case ModeAsk:
		g.RevokeWorkspace(sessionID)
		return WorkScopeGrant{SessionID: sessionID, Mode: ModeAsk}, nil
	case ModeWindow:
		if hours != 1 && hours != 8 && hours != 24 {
			return WorkScopeGrant{}, errors.New("workspace window duration must be 1, 8, or 24 hours")
		}
	case ModeAutonomous:
		hours = 0
	default:
		return WorkScopeGrant{}, errors.New("autonomy mode must be ask, window, or autonomous")
	}

	var target *WorkspaceTarget
	if g.sandboxBin != "" && g.workspaceRoot != "" {
		var err error
		target, err = g.probeWorkspace(true)
		if err != nil {
			return WorkScopeGrant{}, err
		}
		if workspaceID != "" && target.WorkspaceID != workspaceID {
			return WorkScopeGrant{}, errors.New("workspace identity changed; refresh and verify directory")
		}
	} else {
		target = &WorkspaceTarget{Root: g.workspaceRoot, WorkspaceID: workspaceID}
	}

	var exp int64
	if mode == ModeWindow {
		exp = time.Now().Add(time.Duration(hours) * time.Hour).UnixMilli()
	}
	grant := WorkScopeGrant{
		SessionID:   sessionID,
		WorkspaceID: target.WorkspaceID,
		Root:        target.Root,
		Mode:        mode,
		ExpiresAt:   exp,
	}
	pol := persistedPolicy{
		Mode:        mode,
		WorkspaceID: target.WorkspaceID,
		Root:        target.Root,
		ExpiresAt:   exp,
		UpdatedAt:   time.Now().UnixMilli(),
	}

	g.mu.Lock()
	g.policy = pol
	if mode == ModeWindow {
		g.workScopes[sessionID] = grant
	} else {
		g.workScopes[sessionID] = grant
	}
	// Auto-approve matching pending local workspace approvals.
	for _, a := range g.approvals {
		if a.Status == StatusPending && a.CanGrant1h && !a.NeedsDevice && (mode == ModeAutonomous || a.SessionID == sessionID) {
			a.Status = StatusApproved
			a.DecidedBy = "workspace-grant"
			if ch := g.waiters[a.Code]; ch != nil {
				select {
				case ch <- StatusApproved:
				default:
				}
			}
		}
	}
	sink := g.onEvent
	g.mu.Unlock()

	if g.store != nil {
		_ = g.store.SaveJSON(policyStateFile, pol)
		detail := fmt.Sprintf("mode=%s root=%s id=%s", mode, target.Root, target.WorkspaceID)
		if hours > 0 {
			detail = fmt.Sprintf("mode=window %dh root=%s id=%s", hours, target.Root, target.WorkspaceID)
		}
		_, _ = g.store.AppendAudit("owner", "sentinel.work_scope_grant", sessionID, "allowed", detail)
	}
	if sink != nil {
		sink("workspace-grant", g.PolicyStatus())
	}
	return grant, nil
}

func (g *Gate) RevokeWorkspace(sessionID string) {
	g.mu.Lock()
	// The policy is global, so a revocation ends every grant and every in-flight lease with it: the next
	// write or command of a running turn asks again.
	g.workScopes = make(map[string]WorkScopeGrant)
	g.taskLeases = make(map[string]TaskLease)
	g.policy = persistedPolicy{Mode: ModeAsk, UpdatedAt: time.Now().UnixMilli()}
	pol := g.policy
	sink := g.onEvent
	g.mu.Unlock()
	if g.store != nil {
		_ = g.store.SaveJSON(policyStateFile, pol)
		_, _ = g.store.AppendAudit("owner", "sentinel.work_scope_revoke", sessionID, "allowed", "mode=ask")
	}
	if sink != nil {
		sink("workspace-grant", g.PolicyStatus())
	}
}

// AcquireTaskLease guarantees an active owner-initiated task/goal/turn is NEVER locked out mid-execution
// if a timed workspace window expires while the job is running.
func (g *Gate) AcquireTaskLease(sessionID, label string) string {
	if strings.TrimSpace(sessionID) == "" {
		return ""
	}
	rnd, _ := pqcrypto.RandomHex(6)
	id := "lease_" + rnd
	g.mu.Lock()
	g.taskLeases[id] = TaskLease{
		ID:        id,
		SessionID: sessionID,
		Label:     label,
		StartedAt: time.Now().UnixMilli(),
	}
	g.mu.Unlock()
	return id
}

func (g *Gate) ReleaseTaskLease(leaseID string) {
	if leaseID == "" {
		return
	}
	g.mu.Lock()
	delete(g.taskLeases, leaseID)
	g.mu.Unlock()
}

func (g *Gate) PolicyStatus() AutonomyPolicyStatus {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now().UnixMilli()
	if g.policy.Mode == ModeWindow && g.policy.ExpiresAt > 0 && now >= g.policy.ExpiresAt {
		g.policy = persistedPolicy{Mode: ModeAsk, UpdatedAt: now}
	}
	return AutonomyPolicyStatus{
		Mode:         g.policy.Mode,
		WorkspaceID:  g.policy.WorkspaceID,
		Root:         g.policy.Root,
		ExpiresAt:    g.policy.ExpiresAt,
		ActiveLeases: len(g.taskLeases),
	}
}

func (g *Gate) HasWorkspaceGrant(sessionID string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now().UnixMilli()
	// 1. 24/7 persistent autonomous mode covers all sessions until owner explicitly locks.
	if g.policy.Mode == ModeAutonomous {
		return true
	}
	// 2. Active in-flight task lease prevents mid-job lockout even after a timed window hits zero.
	for _, l := range g.taskLeases {
		if l.SessionID == sessionID {
			return true
		}
	}
	// 3. Global timed window covers interactive sessions cleanly.
	if g.policy.Mode == ModeWindow && g.policy.ExpiresAt > 0 && now < g.policy.ExpiresAt {
		return true
	}
	// 4. Per-session grant fallback.
	gr, ok := g.workScopes[sessionID]
	if !ok {
		return false
	}
	if gr.ExpiresAt > 0 && now >= gr.ExpiresAt {
		delete(g.workScopes, sessionID)
		return false
	}
	return true
}

// HasPolicyGrant is HasWorkspaceGrant without task leases. New leases must be based on this, otherwise one
// running turn could hand its lease on to the next turn forever after the window has closed.
func (g *Gate) HasPolicyGrant(sessionID string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now().UnixMilli()
	switch g.policy.Mode {
	case ModeAutonomous:
		return true
	case ModeWindow:
		return g.policy.ExpiresAt > now
	}
	gr, ok := g.workScopes[sessionID]
	return ok && (gr.ExpiresAt == 0 || gr.ExpiresAt > now)
}

func (g *Gate) ListWorkspaceGrants() []WorkScopeGrant {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now().UnixMilli()
	var out []WorkScopeGrant
	if g.policy.Mode == ModeAutonomous {
		out = append(out, WorkScopeGrant{
			SessionID:   "main",
			WorkspaceID: g.policy.WorkspaceID,
			Root:        g.policy.Root,
			Mode:        ModeAutonomous,
			ExpiresAt:   0,
		})
		return out
	}
	for k, v := range g.workScopes {
		if v.ExpiresAt > 0 && now >= v.ExpiresAt {
			delete(g.workScopes, k)
			continue
		}
		out = append(out, v)
	}
	return out
}

// MaxTargetScopeHours caps one signed live-target grant.
const MaxTargetScopeHours = 24

// GrantTargetScope authorizes a Cairn assessment project to probe explicit allowedTargets via egress proxy.
func (g *Gate) GrantTargetScope(projectID string, targets []string, viaProxy string, hours int) TargetScopeGrant {
	if hours <= 0 {
		hours = 1
	}
	if hours > MaxTargetScopeHours {
		hours = MaxTargetScopeHours
	}
	gr := TargetScopeGrant{
		ProjectID:      projectID,
		AllowedTargets: append([]string(nil), targets...),
		ViaProxy:       viaProxy,
		ExpiresAt:      time.Now().Add(time.Duration(hours) * time.Hour).UnixMilli(),
	}
	g.mu.Lock()
	g.targetScope[projectID] = gr
	g.mu.Unlock()
	if g.store != nil {
		_, _ = g.store.AppendAudit("owner", "sentinel.target_scope_grant", projectID, "allowed", strings.Join(targets, ","))
	}
	return gr
}

func (g *Gate) TargetScopeFor(projectID string) (TargetScopeGrant, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	gr, ok := g.targetScope[projectID]
	if !ok || time.Now().UnixMilli() >= gr.ExpiresAt {
		delete(g.targetScope, projectID)
		return TargetScopeGrant{}, false
	}
	return gr, true
}

// Evaluate decides whether an action executes immediately or blocks for explicit owner approval.
func (g *Gate) Evaluate(ctx context.Context, sessionID, toolName, reason, detail string, argsJSON []byte, touches []Touch) error {
	needsApproval := false
	needsDevice := false
	canGrant1h := true
	tainted := g.IsTainted(sessionID)
	untrusted := g.HasUntrustedData(sessionID)

	for _, t := range touches {
		switch t {
		case TouchRead:
			// allowed by default
		case TouchMemoryWrite:
			if untrusted {
				needsApproval = true
				canGrant1h = false
				if !strings.Contains(reason, "P4 taint guard") {
					reason += " [P4 taint guard: session ingested untrusted external content]"
				}
			}
		case TouchWorkspaceWrite, TouchOfflineExec:
			if !g.HasWorkspaceGrant(sessionID) || tainted {
				needsApproval = true
				if tainted {
					canGrant1h = false
					if !strings.Contains(reason, "P4 taint guard") {
						reason += " [P4 taint guard: session ingested untrusted external content]"
					}
				}
			}
		case TouchNetworkTarget:
			needsApproval = true
			needsDevice = true
			canGrant1h = false
		case TouchExternalSend:
			needsApproval = true
			canGrant1h = false
			if untrusted {
				needsDevice = true
			}
		case TouchHostAdmin:
			needsApproval = true
			needsDevice = true
			canGrant1h = false
		}
	}

	if !needsApproval {
		return nil
	}
	return g.RequestAndWait(ctx, sessionID, toolName, reason, detail, argsJSON, touches, needsDevice, canGrant1h, nil)
}

func (g *Gate) RequestAndWait(
	ctx context.Context,
	sessionID, toolName, reason, detail string,
	argsJSON []byte,
	touches []Touch,
	needsDevice, canGrant1h bool,
	targetScope []string,
) error {
	rawCode, _ := pqcrypto.RandomHex(4)
	code := strings.ToUpper(rawCode)
	now := time.Now()
	app := &Approval{
		Code:        code,
		SessionID:   sessionID,
		ToolName:    toolName,
		Touches:     touches,
		Reason:      reason,
		Detail:      detail,
		ArgsSHA3:    pqcrypto.Sum512Hex(argsJSON),
		NeedsDevice: needsDevice,
		CanGrant1h:  canGrant1h,
		TargetScope: targetScope,
		Status:      StatusPending,
		CreatedAt:   now.UnixMilli(),
		ExpiresAt:   now.Add(10 * time.Minute).UnixMilli(),
	}
	ch := make(chan ApprovalStatus, 1)
	g.mu.Lock()
	g.sweepApprovalsLocked(now.UnixMilli())
	g.approvals[code] = app
	g.waiters[code] = ch
	sink := g.onEvent
	g.mu.Unlock()

	if sink != nil {
		sink("approval", *app)
	}
	if g.store != nil {
		_, _ = g.store.AppendAudit("sentinel", "approval.requested", toolName, "pending", code+" "+reason)
	}

	defer func() {
		g.mu.Lock()
		delete(g.waiters, code)
		g.mu.Unlock()
	}()

	timer := time.NewTimer(10 * time.Minute)
	defer timer.Stop()

	select {
	case st := <-ch:
		if st == StatusApproved {
			return nil
		}
		return fmt.Errorf("owner declined action (%s)", st)
	case <-timer.C:
		if g.expire(app) {
			return errors.New("approval timed out")
		}
	case <-ctx.Done():
		if g.expire(app) {
			return ctx.Err()
		}
	}
	// The owner decided at the very moment the wait ended; that decision counts unless the run was stopped.
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if st := <-ch; st != StatusApproved {
		return fmt.Errorf("owner declined action (%s)", st)
	}
	return nil
}

// expire withdraws a request nobody waits for any more, so the owner never approves something that can no
// longer run. It returns false if a decision came first.
func (g *Gate) expire(app *Approval) bool {
	g.mu.Lock()
	if app.Status != StatusPending {
		g.mu.Unlock()
		return false
	}
	app.Status = StatusExpired
	cp := *app
	sink := g.onEvent
	g.mu.Unlock()
	if sink != nil {
		sink("approval-resolved", cp)
	}
	return true
}

// Proof carries a cryptographic post-quantum approval signature (browser HMAC-SHA-512 or CLI ML-DSA-87).
type Proof struct {
	DeviceID  string `json:"deviceId"`
	Algorithm string `json:"algorithm"` // "HMAC-SHA-512" | "ML-DSA-87"
	Timestamp int64  `json:"timestamp"`
	Signature string `json:"signature"`
}

// Decide resolves a pending approval. When app.NeedsDevice is true, cryptographic proof verification is MANDATORY.
func (g *Gate) Decide(code, decision, actor string, proof *Proof) (*Approval, error) {
	key := strings.ToUpper(strings.TrimSpace(code))
	g.mu.Lock()
	app, ok := g.approvals[key]
	if !ok {
		g.mu.Unlock()
		return nil, errors.New("approval request not found")
	}
	if app.Status != StatusPending {
		cp := *app
		g.mu.Unlock()
		return &cp, errors.New("approval was already decided")
	}
	if time.Now().UnixMilli() > app.ExpiresAt {
		app.Status = StatusExpired
		cp := *app
		g.mu.Unlock()
		return &cp, errors.New("approval expired")
	}
	needsDev := app.NeedsDevice
	argsSHA3 := app.ArgsSHA3
	g.mu.Unlock()

	var next ApprovalStatus
	switch decision {
	case "approve", "approved":
		if needsDev {
			if proof == nil || g.auth == nil {
				return nil, errors.New("cryptographic post-quantum device proof is required for this high-risk action")
			}
			if err := g.auth.VerifyApprovalProof(proof.DeviceID, key, argsSHA3, proof.Timestamp, proof.Algorithm, proof.Signature); err != nil {
				if g.store != nil {
					_, _ = g.store.AppendAudit(actor, "approval.invalid_proof", key, "denied", err.Error())
				}
				return nil, fmt.Errorf("device approval signature rejected: %w", err)
			}
		}
		next = StatusApproved
	case "deny", "denied":
		next = StatusDenied
	default:
		return nil, errors.New("decision must be approve or deny")
	}

	g.mu.Lock()
	if app.Status != StatusPending {
		cp := *app
		g.mu.Unlock()
		return &cp, errors.New("approval already resolved")
	}
	app.Status = next
	app.DecidedBy = actor
	cp := *app
	ch := g.waiters[key]
	sink := g.onEvent
	g.mu.Unlock()

	if ch != nil {
		select {
		case ch <- next:
		default:
		}
	}
	if sink != nil {
		sink("approval-resolved", cp)
	}
	if g.store != nil {
		_, _ = g.store.AppendAudit(actor, "approval."+string(next), app.ToolName, string(next), key)
	}
	return &cp, nil
}

func (g *Gate) sweepApprovalsLocked(nowMs int64) {
	const retainMs = 24 * 60 * 60 * 1000
	for k, a := range g.approvals {
		if nowMs-a.ExpiresAt > retainMs {
			delete(g.approvals, k)
		}
	}
}

func (g *Gate) ListPending() []Approval {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now().UnixMilli()
	g.sweepApprovalsLocked(now)
	var out []Approval
	for _, a := range g.approvals {
		if a.Status == StatusPending && now < a.ExpiresAt {
			out = append(out, *a)
		}
	}
	return out
}

// ResolveWorkspacePath resolves a relative or absolute path strictly inside workspaceRoot
// (preventing symlink / `..` host escapes while allowing ergonomic relative names like "demo-service").
func ResolveWorkspacePath(workspaceRoot, rawPath string, allowEmpty bool) (string, error) {
	ws := strings.TrimSpace(workspaceRoot)
	if ws == "" {
		return "", errors.New("workspace root is not configured")
	}
	absWS, err := filepath.Abs(ws)
	if err != nil {
		return "", fmt.Errorf("invalid workspace root: %w", err)
	}
	if realWS, err := filepath.EvalSymlinks(absWS); err == nil {
		absWS = realWS
	}
	raw := strings.TrimSpace(rawPath)
	if raw == "" || raw == "." {
		if allowEmpty {
			return absWS, nil
		}
		return "", errors.New("workspace path is required")
	}
	cand := raw
	if !filepath.IsAbs(cand) {
		cand = filepath.Join(absWS, cand)
	}
	absCand, err := filepath.Abs(cand)
	if err != nil {
		return "", fmt.Errorf("invalid path: %w", err)
	}
	// Resolve symlinks on the target or its deepest existing ancestor so non-existent deliverables work safely.
	resolved := absCand
	if realCand, err := filepath.EvalSymlinks(absCand); err == nil {
		resolved = realCand
	} else {
		cur := absCand
		var tail []string
		for {
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			tail = append([]string{filepath.Base(cur)}, tail...)
			cur = parent
			if realParent, perr := filepath.EvalSymlinks(cur); perr == nil {
				resolved = filepath.Join(append([]string{realParent}, tail...)...)
				break
			}
		}
	}
	if resolved != absWS && !strings.HasPrefix(resolved, absWS+string(os.PathSeparator)) {
		return "", fmt.Errorf("path %q escapes workspace root", rawPath)
	}
	return resolved, nil
}

// ClearOnRestore invalidates all pending approvals and temporary grants after a backup restore.
func (g *Gate) ClearOnRestore() {
	g.mu.Lock()
	defer g.mu.Unlock()
	for k, a := range g.approvals {
		if a.Status == StatusPending {
			a.Status = StatusExpired
			if ch := g.waiters[k]; ch != nil {
				select {
				case ch <- StatusExpired:
				default:
				}
			}
		}
	}
	g.workScopes = make(map[string]WorkScopeGrant)
	g.taskLeases = make(map[string]TaskLease)
	g.policy = persistedPolicy{Mode: ModeAsk}
	g.targetScope = make(map[string]TargetScopeGrant)
	g.tainted = make(map[string]int64)
	g.fileTaint = make(map[string]int64)
	g.privateReads = make(map[string]int64)
	g.allowedDoms = make(map[string][]string)
	g.taintedReqs = make(map[string]int)
	g.cachedWS = nil
	if g.store != nil {
		_ = g.store.SaveJSON(policyStateFile, g.policy)
		g.saveTaintLocked()
	}
}
