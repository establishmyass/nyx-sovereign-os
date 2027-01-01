package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const discoveredModelsFile = "discovered_models.json"

// DiscoveredModel describes one live model dynamically fetched from a provider's Models API.
type DiscoveredModel struct {
	ID               string   `json:"id"`
	Label            string   `json:"label,omitempty"`
	CreatedAt        int64    `json:"createdAt,omitempty"`
	InputPerMillion  float64  `json:"inputPerMillion,omitempty"`
	OutputPerMillion float64  `json:"outputPerMillion,omitempty"`
	DefaultEffort    string   `json:"defaultEffort,omitempty"`
	SupportedEfforts []string `json:"supportedEfforts,omitempty"`
}

// ProviderDiscovery stores cached live discovery output for one API provider.
type ProviderDiscovery struct {
	Models       []DiscoveredModel `json:"models"`
	DiscoveredAt int64             `json:"discoveredAt,omitempty"`
	Error        string            `json:"error,omitempty"`
}

// StateStore abstracts atomic JSON persistence without creating import cycles with store.
type StateStore interface {
	LoadJSON(name string, dst any) (bool, error)
	SaveJSON(name string, v any) error
}

func (g *Gateway) SetStore(st StateStore) {
	g.mu.Lock()
	g.store = st
	g.mu.Unlock()
	if err := g.ReloadDiscovered(); err != nil {
		log.Printf("llm: saved model settings could not be loaded: %v", err)
	}
}

// ReloadDiscovered reads the owner's providers and the cached model lists from disk.
func (g *Gateway) ReloadDiscovered() error {
	if err := g.reloadProviders(); err != nil {
		return err
	}
	g.mu.RLock()
	st := g.store
	g.mu.RUnlock()
	if st == nil {
		return nil
	}
	var saved map[string]ProviderDiscovery
	ok, err := st.LoadJSON(discoveredModelsFile, &saved)
	if err != nil {
		return err
	}
	g.mu.Lock()
	if ok && saved != nil {
		g.discovered = saved
	} else {
		g.discovered = make(map[string]ProviderDiscovery)
	}
	g.mu.Unlock()
	return nil
}

func (g *Gateway) saveDiscoveredLocked() {
	if g.store == nil {
		return
	}
	cp := make(map[string]ProviderDiscovery, len(g.discovered))
	for k, v := range g.discovered {
		cp[k] = v
	}
	_ = g.store.SaveJSON(discoveredModelsFile, cp)
}

// DiscoveredPrice returns dynamically discovered per-million USD rates (e.g. from OpenRouter), if present.
func (g *Gateway) DiscoveredPrice(route string) (inPerM, outPerM float64, ok bool) {
	prov, model := SplitRoute(route)
	if prov == "" || model == "" {
		return 0, 0, false
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	disc, exists := g.discovered[prov]
	if !exists {
		return 0, 0, false
	}
	for _, m := range disc.Models {
		if m.ID == model && (m.InputPerMillion > 0 || m.OutputPerMillion > 0) {
			return m.InputPerMillion, m.OutputPerMillion, true
		}
	}
	return 0, 0, false
}

// FirstConfiguredRoute picks the first configured API provider's top live discovered model (or explicit DefaultMod).
func (g *Gateway) FirstConfiguredRoute() string {
	g.mu.RLock()
	defer g.mu.RUnlock()
	// Prefer hosted providers over loopback local unless local is the only discovered one.
	ids := make([]string, 0, len(g.providers))
	for id := range g.providers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, passLocal := range []bool{false, true} {
		for _, id := range ids {
			p := g.providers[id]
			if p.Local != passLocal {
				continue
			}
			configured := p.Local || (g.vault != nil && g.vault.Get(p.SecretKey) != "")
			if !configured {
				continue
			}
			if disc := g.discovered[id]; len(disc.Models) > 0 {
				return id + "/" + disc.Models[0].ID
			}
			if strings.TrimSpace(p.DefaultMod) != "" {
				return id + "/" + strings.TrimSpace(p.DefaultMod)
			}
		}
	}
	return ""
}

// IsProviderConfigured reports whether a provider ID has credentials (or a custom driver such as *-plan).
func (g *Gateway) IsProviderConfigured(providerID string) bool {
	g.mu.RLock()
	defer g.mu.RUnlock()
	if _, hasCustom := g.custom[providerID]; hasCustom {
		return true
	}
	p, ok := g.providers[providerID]
	if !ok {
		return false
	}
	return p.Local || (g.vault != nil && g.vault.Get(p.SecretKey) != "")
}

// DiscoverAll queries live model catalogs concurrently across all configured API providers.
func (g *Gateway) DiscoverAll(ctx context.Context) map[string]ProviderDiscovery {
	g.mu.RLock()
	ids := make([]string, 0, len(g.providers))
	for id, p := range g.providers {
		configured := p.Local || (g.vault != nil && g.vault.Get(p.SecretKey) != "")
		if configured {
			ids = append(ids, id)
		}
	}
	g.mu.RUnlock()

	var wg sync.WaitGroup
	for _, id := range ids {
		pid := id
		wg.Add(1)
		go func() {
			defer wg.Done()
			pctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			_, _ = g.DiscoverProvider(pctx, pid)
		}()
	}
	wg.Wait()

	g.mu.RLock()
	defer g.mu.RUnlock()
	out := make(map[string]ProviderDiscovery, len(g.discovered))
	for k, v := range g.discovered {
		out[k] = v
	}
	return out
}

// DiscoverProvider fetches the live model catalog directly from the upstream provider API.
func (g *Gateway) DiscoverProvider(ctx context.Context, providerID string) ([]DiscoveredModel, error) {
	g.mu.RLock()
	cfg, ok := g.providers[providerID]
	g.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("llm: unknown provider %q", providerID)
	}
	secret := ""
	if g.vault != nil && cfg.SecretKey != "" {
		secret = g.vault.Get(cfg.SecretKey)
	}
	if !cfg.Local && secret == "" {
		return nil, fmt.Errorf("llm: %s is not configured yet", cfg.SecretKey)
	}

	var models []DiscoveredModel
	var err error
	switch cfg.Protocol {
	case "anthropic":
		models, err = g.discoverAnthropic(ctx, cfg, secret)
	case "gemini":
		models, err = g.discoverGemini(ctx, cfg, secret)
	case "openai-chat", "openai-responses":
		models, err = g.discoverOpenAICompat(ctx, cfg, secret)
	default:
		return nil, fmt.Errorf("llm: unsupported protocol %q for model discovery", cfg.Protocol)
	}

	now := time.Now().UnixMilli()
	g.mu.Lock()
	if err != nil {
		prev := g.discovered[providerID]
		prev.DiscoveredAt = now
		prev.Error = err.Error()
		g.discovered[providerID] = prev
	} else {
		g.discovered[providerID] = ProviderDiscovery{
			Models:       models,
			DiscoveredAt: now,
			Error:        "",
		}
		// Keep openai and openai-responses synchronized when sharing OPENAI_API_KEY
		if providerID == "openai" || providerID == "openai-responses" {
			other := "openai-responses"
			if providerID == "openai-responses" {
				other = "openai"
			}
			if oc, hasOther := g.providers[other]; hasOther && oc.SecretKey == cfg.SecretKey {
				g.discovered[other] = ProviderDiscovery{
					Models:       append([]DiscoveredModel(nil), models...),
					DiscoveredAt: now,
				}
			}
		}
	}
	g.saveDiscoveredLocked()
	g.mu.Unlock()
	return models, err
}

func (g *Gateway) discoverAnthropic(ctx context.Context, cfg ProviderConfig, apiKey string) ([]DiscoveredModel, error) {
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/v1/models?limit=100"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-api-key", apiKey)
	req.Header.Set("anthropic-version", "2023-06-01")
	req.Header.Set("accept", "application/json")

	raw, err := g.doDiscoveryRequest(req)
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Data []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
			CreatedAt   string `json:"created_at"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("anthropic models JSON decode failed: %w", err)
	}
	out := make([]DiscoveredModel, 0, len(parsed.Data))
	for _, m := range parsed.Data {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			continue
		}
		var ts int64
		if t, err := time.Parse(time.RFC3339, m.CreatedAt); err == nil {
			ts = t.Unix()
		}
		out = append(out, DiscoveredModel{
			ID:        id,
			Label:     strings.TrimSpace(m.DisplayName),
			CreatedAt: ts,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (g *Gateway) discoverGemini(ctx context.Context, cfg ProviderConfig, apiKey string) ([]DiscoveredModel, error) {
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/v1beta/models?pageSize=100"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-goog-api-key", apiKey)
	req.Header.Set("accept", "application/json")

	raw, err := g.doDiscoveryRequest(req)
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Models []struct {
			Name                       string   `json:"name"`
			DisplayName                string   `json:"displayName"`
			SupportedGenerationMethods []string `json:"supportedGenerationMethods"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("gemini models JSON decode failed: %w", err)
	}
	out := make([]DiscoveredModel, 0, len(parsed.Models))
	for _, m := range parsed.Models {
		canGen := false
		for _, meth := range m.SupportedGenerationMethods {
			if meth == "generateContent" {
				canGen = true
				break
			}
		}
		if !canGen {
			continue
		}
		id := strings.TrimPrefix(strings.TrimSpace(m.Name), "models/")
		if id == "" || isNonChatModel(id) {
			continue
		}
		out = append(out, DiscoveredModel{
			ID:    id,
			Label: strings.TrimSpace(m.DisplayName),
		})
	}
	// Prefer newer Gemini families first (higher version strings naturally sort descending).
	sort.Slice(out, func(i, j int) bool {
		return out[i].ID > out[j].ID
	})
	return out, nil
}

func (g *Gateway) discoverOpenAICompat(ctx context.Context, cfg ProviderConfig, apiKey string) ([]DiscoveredModel, error) {
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/models"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	req.Header.Set("accept", "application/json")

	raw, err := g.doDiscoveryRequest(req)
	if err != nil && cfg.Local {
		// Ollama native fallback: GET /api/tags
		base := strings.TrimSuffix(strings.TrimRight(cfg.BaseURL, "/"), "/v1")
		if altReq, rerr := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/tags", nil); rerr == nil {
			if altRaw, aerr := g.doDiscoveryRequest(altReq); aerr == nil {
				var tags struct {
					Models []struct {
						Name string `json:"name"`
					} `json:"models"`
				}
				if json.Unmarshal(altRaw, &tags) == nil {
					out := make([]DiscoveredModel, 0, len(tags.Models))
					for _, tm := range tags.Models {
						if id := strings.TrimSpace(tm.Name); id != "" {
							out = append(out, DiscoveredModel{ID: id, Label: id})
						}
					}
					return out, nil
				}
			}
		}
	}
	if err != nil {
		return nil, err
	}

	var parsed struct {
		Data []struct {
			ID      string `json:"id"`
			Name    string `json:"name"`
			Created int64  `json:"created"`
			Pricing *struct {
				Prompt     string `json:"prompt"`
				Completion string `json:"completion"`
			} `json:"pricing"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("models JSON decode failed: %w", err)
	}
	seen := make(map[string]bool, len(parsed.Data))
	out := make([]DiscoveredModel, 0, len(parsed.Data))
	for _, m := range parsed.Data {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] || isNonChatModel(id) {
			continue
		}
		seen[id] = true
		dm := DiscoveredModel{
			ID:        id,
			Label:     strings.TrimSpace(m.Name),
			CreatedAt: m.Created,
		}
		if m.Pricing != nil {
			if p, perr := strconv.ParseFloat(strings.TrimSpace(m.Pricing.Prompt), 64); perr == nil && p > 0 {
				dm.InputPerMillion = p * 1_000_000
			}
			if c, cerr := strconv.ParseFloat(strings.TrimSpace(m.Pricing.Completion), 64); cerr == nil && c > 0 {
				dm.OutputPerMillion = c * 1_000_000
			}
		}
		out = append(out, dm)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	// Cap huge aggregator catalogs (e.g. OpenRouter 300+ models) to top 150 newest/relevant entries.
	if len(out) > 150 {
		out = out[:150]
	}
	return out, nil
}

func (g *Gateway) doDiscoveryRequest(req *http.Request) ([]byte, error) {
	resp, err := g.httpClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(body))
		if len(msg) > 220 {
			msg = msg[:220] + "..."
		}
		return nil, errors.New(fmt.Sprintf("HTTP %d: %s", resp.StatusCode, msg))
	}
	return body, nil
}

func isNonChatModel(id string) bool {
	low := strings.ToLower(strings.TrimSpace(id))
	for _, bad := range []string{
		"embedding", "embed-", "text-embedding",
		"tts-", "whisper", "dall-e", "gpt-image", "imagen", "veo-",
		"moderation", "omni-moderation", "transcribe",
		"babbage-002", "davinci-002", "realtime", "audio-preview",
		"aqa", "gecko", "sora", "codex-edit",
	} {
		if strings.Contains(low, bad) {
			return true
		}
	}
	return false
}
