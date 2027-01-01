package router

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

const ledgerStateFile = "router_ledger.json"

type Role string

const (
	RolePlanner     Role = "planner"
	RoleExecutor    Role = "executor"
	RoleCairnWorker Role = "cairn_worker"
)

type ModelPrice struct {
	InputPerMillion      float64 `json:"inputPerMillion"`
	OutputPerMillion     float64 `json:"outputPerMillion"`
	CacheReadPerMillion  float64 `json:"cacheReadPerMillion"`
	CacheWritePerMillion float64 `json:"cacheWritePerMillion"`
}

type SpendHold struct {
	ID        string  `json:"id"`
	Day       string  `json:"day"`
	ProjectID string  `json:"projectId,omitempty"`
	Route     string  `json:"route"`
	HeldUSD   float64 `json:"heldUsd"`
	CreatedAt int64   `json:"createdAt"`
}

type UsageRecord struct {
	Day              string  `json:"day"`
	ProjectID        string  `json:"projectId,omitempty"`
	Route            string  `json:"route"`
	InputTokens      int     `json:"inputTokens"`
	OutputTokens     int     `json:"outputTokens"`
	CacheReadTokens  int     `json:"cacheReadTokens"`
	CacheWriteTokens int     `json:"cacheWriteTokens"`
	CostUSD          float64 `json:"costUsd"`
	Timestamp        int64   `json:"timestamp"`
}

type Config struct {
	Routes          map[Role]string       `json:"routes"`
	DailyLimitUSD   float64               `json:"dailyLimitUsd"`
	ReasoningEffort string                `json:"reasoningEffort,omitempty"`
	Prices          map[string]ModelPrice `json:"prices,omitempty"`
}

type persistedLedger struct {
	Config  Config        `json:"config"`
	Records []UsageRecord `json:"records,omitempty"`
	Holds   []SpendHold   `json:"holds,omitempty"`
}

type Summary struct {
	Day           string  `json:"day"`
	DailyLimitUSD float64 `json:"dailyLimitUsd"`
	SpentUSD      float64 `json:"spentUsd"`
	HeldUSD       float64 `json:"heldUsd"`
	ActiveHolds   int     `json:"activeHolds"`
	RequestCount  int     `json:"requestCount"`
}

type Router struct {
	mu         sync.Mutex
	store      *store.Store
	gateway    *llm.Gateway
	fallbackFn func() string
	state      persistedLedger
	loadErr    error // set while the ledger on disk is unreadable; blocks saves over it
}

func New(st *store.Store, gw *llm.Gateway) (*Router, error) {
	r := &Router{store: st, gateway: gw}
	if err := r.Reload(); err != nil {
		return nil, err
	}
	return r, nil
}

// Reload re-reads routes, limits, and the usage ledger from disk (boot and backup restore).
// An unreadable ledger returns an error, keeps the in-memory state, and blocks saves so the file on disk stays untouched.
func (r *Router) Reload() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	var loaded persistedLedger
	if r.store != nil {
		if _, err := r.store.LoadJSONStrict(ledgerStateFile, &loaded); err != nil {
			r.loadErr = fmt.Errorf("router: cannot read state/%s: %w", ledgerStateFile, err)
			return r.loadErr
		}
	}
	if loaded.Config.Routes == nil {
		loaded.Config.Routes = map[Role]string{}
	}
	if loaded.Config.Prices == nil {
		loaded.Config.Prices = map[string]ModelPrice{}
	}
	// Holds on disk belong to a process or a state that no longer exists; keeping them would block the budget forever.
	expired := len(loaded.Holds)
	loaded.Holds = nil
	r.state = loaded
	r.loadErr = nil
	if expired > 0 {
		_ = r.saveLocked()
		_, _ = r.store.AppendAudit("router", "spend_holds.boot_cleanup", "ledger", "allowed", fmt.Sprintf("released %d orphaned holds after restart", expired))
	}
	return nil
}

func (r *Router) saveLocked() error {
	if r.store == nil {
		return nil
	}
	if r.loadErr != nil {
		return r.loadErr
	}
	return r.store.SaveJSON(ledgerStateFile, &r.state)
}

// SetFallbackResolver supplies a live resolver that picks an active Code Plan or discovered API model
// whenever no explicit route has been configured yet (zero hardcoded stale models!).
func (r *Router) SetFallbackResolver(fn func() string) {
	r.mu.Lock()
	r.fallbackFn = fn
	r.mu.Unlock()
}

func (r *Router) Config() Config {
	r.mu.Lock()
	defer r.mu.Unlock()
	return cloneConfig(r.state.Config)
}

func cloneConfig(c Config) Config {
	c.Routes = maps.Clone(c.Routes)
	c.Prices = maps.Clone(c.Prices)
	return c
}

func (r *Router) UpdateConfig(routes map[Role]string, dailyLimitUSD float64) error {
	return r.PatchConfig(routes, &dailyLimitUSD, nil)
}

func (r *Router) UpdateConfigWithEffort(routes map[Role]string, dailyLimitUSD float64, effort string) error {
	return r.PatchConfig(routes, &dailyLimitUSD, &effort)
}

// PatchConfig updates only what is given: routes are merged per role (blank values are ignored),
// and a nil limit or effort leaves the current value. Nothing changes if the save fails.
func (r *Router) PatchConfig(routes map[Role]string, dailyLimitUSD *float64, effort *string) error {
	if dailyLimitUSD != nil && (*dailyLimitUSD < 0 || math.IsNaN(*dailyLimitUSD) || math.IsInf(*dailyLimitUSD, 0)) {
		return errors.New("router: dailyLimitUsd must be >= 0")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	prev := r.state.Config
	next := cloneConfig(prev)
	for k, v := range routes {
		if v = strings.TrimSpace(v); v != "" {
			next.Routes[k] = v
		}
	}
	if dailyLimitUSD != nil {
		next.DailyLimitUSD = *dailyLimitUSD
	}
	if effort != nil {
		next.ReasoningEffort = llm.NormalizeReasoningEffort(*effort)
	}
	r.state.Config = next
	if err := r.saveLocked(); err != nil {
		r.state.Config = prev
		return err
	}
	return nil
}

func (r *Router) RouteFor(role Role) string {
	r.mu.Lock()
	route := strings.TrimSpace(r.state.Config.Routes[role])
	if route == "" {
		route = strings.TrimSpace(r.state.Config.Routes[RoleExecutor])
	}
	fb := r.fallbackFn
	gw := r.gateway
	r.mu.Unlock()

	if route != "" {
		prov, _ := llm.SplitRoute(route)
		if gw == nil || gw.IsProviderConfigured(prov) {
			return route
		}
		// If saved route points to an unconfigured provider, transparently prefer a live configured fallback if available.
		if fb != nil {
			if alt := strings.TrimSpace(fb()); alt != "" {
				return alt
			}
		}
		return route
	}
	if fb != nil {
		if alt := strings.TrimSpace(fb()); alt != "" {
			return alt
		}
	}
	if gw != nil {
		if alt := gw.FirstConfiguredRoute(); alt != "" {
			return alt
		}
	}
	return ""
}

func (r *Router) priceForLocked(route string) ModelPrice {
	prov, _ := llm.SplitRoute(route)
	if prov == "local" || prov == "mock" || strings.HasSuffix(prov, "-plan") {
		return ModelPrice{}
	}
	if p, ok := r.state.Config.Prices[route]; ok {
		return p
	}
	if r.gateway != nil {
		if inP, outP, ok := r.gateway.DiscoveredPrice(route); ok {
			return ModelPrice{
				InputPerMillion:      inP,
				OutputPerMillion:     outP,
				CacheReadPerMillion:  inP * 0.25,
				CacheWritePerMillion: inP,
			}
		}
	}
	// Reasonable conservative fallback hold price for dynamically discovered paid API models.
	return ModelPrice{InputPerMillion: 3.0, OutputPerMillion: 15.0, CacheReadPerMillion: 0.30, CacheWritePerMillion: 3.75}
}

// EstimateHoldUSD sizes the reservation from actual estimated prompt tokens + maxOutputTokens
// (NOT a 1,000,000-token worst-case context window!).
func (r *Router) EstimateHoldUSD(req llm.StreamRequest) float64 {
	r.mu.Lock()
	price := r.priceForLocked(req.Route)
	r.mu.Unlock()
	if price.InputPerMillion == 0 && price.OutputPerMillion == 0 {
		return 0
	}
	inTok := llm.EstimatePromptTokens(req)
	outTok := req.MaxTokens
	if outTok <= 0 || outTok > 16384 {
		outTok = 4096
	}
	inRate := price.InputPerMillion
	if price.CacheWritePerMillion > inRate {
		inRate = price.CacheWritePerMillion
	}
	return (float64(inTok)*inRate + float64(outTok)*price.OutputPerMillion) / 1_000_000.0
}

func computeCostUSD(p ModelPrice, u llm.Usage) float64 {
	return (float64(u.InputTokens)*p.InputPerMillion +
		float64(u.CacheReadTokens)*p.CacheReadPerMillion +
		float64(u.CacheWriteTokens)*p.CacheWritePerMillion +
		float64(u.OutputTokens)*p.OutputPerMillion) / 1_000_000.0
}

func (r *Router) reserveHold(day, projectID, route string, holdUSD, projectLimitUSD float64) (*SpendHold, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if holdUSD <= 0 {
		return nil, nil
	}
	// Check daily budget
	if r.state.Config.DailyLimitUSD > 0 {
		spent, held := r.totalsLocked(day, "")
		if spent+held+holdUSD > r.state.Config.DailyLimitUSD {
			return nil, fmt.Errorf("MODEL_BUDGET_EXCEEDED: daily limit $%.2f reached (spent=$%.4f held=$%.4f need=$%.4f)",
				r.state.Config.DailyLimitUSD, spent, held, holdUSD)
		}
	}
	// Check project budget
	if projectID != "" && projectLimitUSD > 0 {
		spent, held := r.totalsLocked("", projectID)
		if spent+held+holdUSD > projectLimitUSD {
			return nil, fmt.Errorf("PROJECT_BUDGET_EXCEEDED: project limit $%.2f reached (spent=$%.4f held=$%.4f need=$%.4f)",
				projectLimitUSD, spent, held, holdUSD)
		}
	}
	id, _ := pqcrypto.RandomHex(8)
	h := SpendHold{
		ID:        "hold_" + id,
		Day:       day,
		ProjectID: projectID,
		Route:     route,
		HeldUSD:   holdUSD,
		CreatedAt: time.Now().UnixMilli(),
	}
	r.state.Holds = append(r.state.Holds, h)
	_ = r.saveLocked()
	return &h, nil
}

func (r *Router) cancelHold(holdID string) {
	if holdID == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := range r.state.Holds {
		if r.state.Holds[i].ID == holdID {
			r.state.Holds = append(r.state.Holds[:i], r.state.Holds[i+1:]...)
			_ = r.saveLocked()
			return
		}
	}
}

func (r *Router) settleHold(holdID, day, projectID, route string, usage llm.Usage) float64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if holdID != "" {
		for i := range r.state.Holds {
			if r.state.Holds[i].ID == holdID {
				r.state.Holds = append(r.state.Holds[:i], r.state.Holds[i+1:]...)
				break
			}
		}
	}
	price := r.priceForLocked(route)
	cost := computeCostUSD(price, usage)
	r.state.Records = append(r.state.Records, UsageRecord{
		Day:              day,
		ProjectID:        projectID,
		Route:            route,
		InputTokens:      usage.InputTokens,
		OutputTokens:     usage.OutputTokens,
		CacheReadTokens:  usage.CacheReadTokens,
		CacheWriteTokens: usage.CacheWriteTokens,
		CostUSD:          cost,
		Timestamp:        time.Now().UnixMilli(),
	})
	if len(r.state.Records) > 5000 {
		r.state.Records = r.state.Records[len(r.state.Records)-5000:]
	}
	_ = r.saveLocked()
	return cost
}

func (r *Router) totalsLocked(day, projectID string) (spent, held float64) {
	for _, rec := range r.state.Records {
		if day != "" && rec.Day != day {
			continue
		}
		if projectID != "" && rec.ProjectID != projectID {
			continue
		}
		spent += rec.CostUSD
	}
	for _, h := range r.state.Holds {
		if day != "" && h.Day != day {
			continue
		}
		if projectID != "" && h.ProjectID != projectID {
			continue
		}
		held += h.HeldUSD
	}
	return spent, held
}

func (r *Router) DailySummary() Summary {
	r.mu.Lock()
	defer r.mu.Unlock()
	day := time.Now().UTC().Format("2006-01-02")
	spent, held := r.totalsLocked(day, "")
	reqs := 0
	for _, rec := range r.state.Records {
		if rec.Day == day {
			reqs++
		}
	}
	return Summary{
		Day:           day,
		DailyLimitUSD: r.state.Config.DailyLimitUSD,
		SpentUSD:      spent,
		HeldUSD:       held,
		ActiveHolds:   len(r.state.Holds),
		RequestCount:  reqs,
	}
}

func (r *Router) ProjectSpentUSD(projectID string) float64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	spent, held := r.totalsLocked("", projectID)
	return spent + held
}

// RunProjectID is the ledger ID for a budget that covers one run of a session, not the session's lifetime.
func RunProjectID(sessionID, runID string) string { return sessionID + "#" + runID }

// Stream routes an LLM call through the SpendHold firewall, guaranteeing hold release on HTTP 429/5xx
// or settlement on mid-stream abort via `defer` (zero leaked holds!).
//
// projectLimitUSD caps everything ever booked under req.ProjectID, so the ID must cover exactly what the cap covers:
// a per-run cap needs a run-unique ID (see RunProjectID); a project-lifetime cap uses the plain project ID.
// The returned cost is the amount booked in the ledger, also when err != nil.
func (r *Router) Stream(ctx context.Context, role Role, req llm.StreamRequest, projectLimitUSD float64, onEvent func(llm.StreamEvent)) (llm.CompleteResult, float64, error) {
	if req.Route == "" {
		req.Route = r.RouteFor(role)
	}
	if strings.TrimSpace(req.Route) == "" {
		return llm.CompleteResult{}, 0, errors.New("no AI model or Code Plan subscription is configured yet — connect a subscription or API key in Settings -> AI & Plans")
	}
	if strings.TrimSpace(req.ReasoningEffort) == "" {
		req.ReasoningEffort = r.Config().ReasoningEffort
	} else {
		req.ReasoningEffort = llm.NormalizeReasoningEffort(req.ReasoningEffort)
	}
	day := time.Now().UTC().Format("2006-01-02")
	holdUSD := r.EstimateHoldUSD(req)
	var hold *SpendHold
	var err error
	if r.Config().DailyLimitUSD > 0 || (req.ProjectID != "" && projectLimitUSD > 0) {
		hold, err = r.reserveHold(day, req.ProjectID, req.Route, holdUSD, projectLimitUSD)
		if err != nil {
			return llm.CompleteResult{}, 0, err
		}
	}
	holdID := ""
	if hold != nil {
		holdID = hold.ID
	}

	streamedChars := 0
	settled := false
	defer func() {
		if !settled { // driver panic
			r.cancelHold(holdID)
		}
	}()

	res, err := r.gateway.Stream(ctx, req, func(ev llm.StreamEvent) {
		switch ev.Type {
		case "text-delta", "thinking-delta":
			streamedChars += len(ev.Delta)
		case "tool-call":
			if ev.ToolCall != nil {
				streamedChars += len(ev.ToolCall.Name) + len(ev.ToolCall.Arguments)
			}
		}
		if onEvent != nil {
			onEvent(ev)
		}
	})
	settled = true
	if err != nil {
		reported := res.Usage.InputTokens > 0 || res.Usage.OutputTokens > 0
		if streamedChars == 0 && !reported {
			// Nothing was generated (HTTP 429/5xx/DNS/cancel before any output): release the hold.
			r.cancelHold(holdID)
			return res, 0, err
		}
		// Aborted mid-stream: the provider bills what was generated, so book an estimate and tell the caller.
		usage := res.Usage
		if !reported {
			usage = llm.Usage{InputTokens: llm.EstimatePromptTokens(req), OutputTokens: streamedChars/3 + 1}
		}
		return res, r.settleHold(holdID, day, req.ProjectID, req.Route, usage), err
	}
	usage := res.Usage
	if usage.InputTokens == 0 && usage.OutputTokens == 0 {
		usage.InputTokens = llm.EstimatePromptTokens(req)
		usage.OutputTokens = (len(res.Text)+len(res.Thinking))/3 + 1
	}
	routeUsed := res.RouteUsed
	if routeUsed == "" {
		routeUsed = req.Route
	}
	cost := r.settleHold(holdID, day, req.ProjectID, routeUsed, usage)
	return res, cost, nil
}
