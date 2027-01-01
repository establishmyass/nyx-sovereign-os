package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

// HTTPError preserves HTTP status codes and distinguishes pre-inference errors for SpendHold release.
type HTTPError struct {
	StatusCode int
	Endpoint   string
	Body       string
}

func (e *HTTPError) Error() string {
	return fmt.Sprintf("llm http %d from %s: %s", e.StatusCode, e.Endpoint, e.Body)
}

type CustomDriver func(ctx context.Context, req StreamRequest, onEvent func(StreamEvent)) (CompleteResult, error)

type Gateway struct {
	mu         sync.RWMutex
	vault      *pqcrypto.Vault
	store      StateStore
	providers  map[string]ProviderConfig
	discovered map[string]ProviderDiscovery
	custom     map[string]CustomDriver
	client     *http.Client
	tls        tlsReport

	providersErr error // the saved provider list exists but cannot be read
}

func DefaultProviders() []ProviderConfig {
	return []ProviderConfig{
		{ID: "anthropic", Label: "Anthropic (Claude)", Protocol: "anthropic", BaseURL: "https://api.anthropic.com", SecretKey: "ANTHROPIC_API_KEY"},
		{ID: "openai", Label: "OpenAI", Protocol: "openai-chat", BaseURL: "https://api.openai.com/v1", SecretKey: "OPENAI_API_KEY"},
		{ID: "openai-responses", Label: "OpenAI Responses API", Protocol: "openai-responses", BaseURL: "https://api.openai.com/v1", SecretKey: "OPENAI_API_KEY"},
		{ID: "xai", Label: "xAI (Grok)", Protocol: "openai-chat", BaseURL: "https://api.x.ai/v1", SecretKey: "XAI_API_KEY"},
		{ID: "gemini", Label: "Google Gemini", Protocol: "gemini", BaseURL: "https://generativelanguage.googleapis.com", SecretKey: "GEMINI_API_KEY"},
		{ID: "deepseek", Label: "DeepSeek", Protocol: "openai-chat", BaseURL: "https://api.deepseek.com/v1", SecretKey: "DEEPSEEK_API_KEY"},
		{ID: "openrouter", Label: "OpenRouter", Protocol: "openai-chat", BaseURL: "https://openrouter.ai/api/v1", SecretKey: "OPENROUTER_API_KEY"},
		{ID: "local", Label: "Local OpenAI-Compatible (Ollama/vLLM)", Protocol: "openai-chat", BaseURL: "http://127.0.0.1:11434/v1", SecretKey: "LOCAL_LLM_API_KEY", Local: true},
	}
}

func (g *Gateway) newClient(dialFn func(ctx context.Context, network, addr string) (net.Conn, error)) *http.Client {
	tr := &http.Transport{
		TLSClientConfig:       pqcrypto.ClientTLSConfig(),
		ResponseHeaderTimeout: 300 * time.Second,
		MaxIdleConnsPerHost:   16,
		DialContext:           dialFn,
	}
	return &http.Client{
		Transport: g.tls.wrap(tr),
		// Security P4: API keys MUST NEVER follow HTTP redirects.
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("llm: refusing HTTP redirect on authenticated model endpoint")
		},
	}
}

func NewGateway(vault *pqcrypto.Vault) *Gateway {
	g := &Gateway{
		vault:      vault,
		providers:  make(map[string]ProviderConfig),
		discovered: make(map[string]ProviderDiscovery),
		custom:     make(map[string]CustomDriver),
	}
	g.client = g.newClient(nil)
	for _, p := range DefaultProviders() {
		g.providers[p.ID] = p
	}
	return g
}

// SetDialContext injects a custom fail-closed dialer (such as egress.Router.SmartDialContext)
// into the Gateway's TLS 1.3 transport so AI API requests respect Kokoro outbound proxy policies.
func (g *Gateway) SetDialContext(fn func(ctx context.Context, network, addr string) (net.Conn, error)) {
	g.mu.Lock()
	g.client = g.newClient(fn)
	g.mu.Unlock()
}

func (g *Gateway) httpClient() *http.Client {
	g.mu.RLock()
	c := g.client
	g.mu.RUnlock()
	return c
}

func (g *Gateway) SetProvider(p ProviderConfig) error {
	if p.ID == "" || p.BaseURL == "" {
		return errors.New("llm: provider id and baseUrl required")
	}
	if p.SecretKey != "" && pqcrypto.IsReservedSystemKey(p.SecretKey) {
		return errors.New("llm: reserved system secret key cannot be bound to an LLM provider")
	}
	u, err := url.Parse(p.BaseURL)
	if err != nil || (u.Scheme != "https" && !isLoopback(u.Hostname())) {
		return errors.New("llm: remote providers must use HTTPS (plain HTTP allowed for loopback only)")
	}
	g.mu.Lock()
	prev, existed := g.providers[p.ID]
	// Prevent silently redirecting an existing API key to a different host without re-entering the key!
	if existed && g.vault != nil && prev.SecretKey != "" && prev.SecretKey == p.SecretKey && g.vault.Get(prev.SecretKey) != "" {
		prevU, _ := url.Parse(prev.BaseURL)
		if prevU != nil && !strings.EqualFold(prevU.Hostname(), u.Hostname()) {
			g.mu.Unlock()
			return fmt.Errorf("llm: cannot change BaseURL host of %q while %s is still saved in Vault; delete the key first or use a new provider ID", p.ID, prev.SecretKey)
		}
	}
	defer g.mu.Unlock()
	g.providers[p.ID] = p
	if err := g.saveProvidersLocked(); err != nil {
		if existed {
			g.providers[p.ID] = prev
		} else {
			delete(g.providers, p.ID)
		}
		return err
	}
	return nil
}

const providersFile = "llm_providers.json"

// saveProvidersLocked stores the providers that differ from the built-in list. Keys stay in the vault.
func (g *Gateway) saveProvidersLocked() error {
	if g.store == nil {
		return nil
	}
	if g.providersErr != nil {
		return fmt.Errorf("the saved AI providers cannot be read, so they were not replaced: %w", g.providersErr)
	}
	own := make(map[string]ProviderConfig)
	for id, p := range g.providers {
		own[id] = p
	}
	for _, p := range DefaultProviders() {
		if own[p.ID] == p {
			delete(own, p.ID)
		}
	}
	return g.store.SaveJSON(providersFile, own)
}

// reloadProviders starts from the built-in list and adds the owner's own providers from disk.
func (g *Gateway) reloadProviders() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.store == nil {
		return nil
	}
	var own map[string]ProviderConfig
	_, g.providersErr = g.store.LoadJSON(providersFile, &own)
	if g.providersErr != nil {
		return g.providersErr
	}
	all := make(map[string]ProviderConfig)
	for _, p := range DefaultProviders() {
		all[p.ID] = p
	}
	for id, p := range own {
		p.ID = id
		all[id] = p
	}
	g.providers = all
	return nil
}

func (g *Gateway) RegisterDriver(providerID string, fn CustomDriver) {
	g.mu.Lock()
	g.custom[providerID] = fn
	g.mu.Unlock()
}

func (g *Gateway) ListProviders() []map[string]any {
	g.mu.RLock()
	defer g.mu.RUnlock()
	ids := make([]string, 0, len(g.providers))
	for id := range g.providers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		p := g.providers[id]
		configured := p.Local || (g.vault != nil && g.vault.Get(p.SecretKey) != "")
		disc := g.discovered[id]
		defMod := strings.TrimSpace(p.DefaultMod)
		if defMod == "" && len(disc.Models) > 0 {
			defMod = disc.Models[0].ID
		}
		models := disc.Models
		if models == nil {
			models = []DiscoveredModel{}
		}
		tlsGroup, tlsPQ := "", false
		if u, err := url.Parse(p.BaseURL); err == nil {
			tlsGroup, tlsPQ = g.tls.lookup(u.Host)
		}
		out = append(out, map[string]any{
			// Key exchange of the last connection; empty before the first one.
			"tlsGroup":       tlsGroup,
			"tlsPostQuantum": tlsPQ,

			"id":            p.ID,
			"label":         p.Label,
			"protocol":      p.Protocol,
			"baseUrl":       p.BaseURL,
			"secretKey":     p.SecretKey,
			"defaultModel":  defMod,
			"models":        models,
			"discoveredAt":  disc.DiscoveredAt,
			"discoverError": disc.Error,
			"configured":    configured,
			"local":         p.Local,
		})
	}
	return out
}

func isLoopback(host string) bool {
	h := strings.ToLower(strings.Trim(host, "[]"))
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

func SplitRoute(route string) (provider, model string) {
	p, m, ok := strings.Cut(strings.TrimSpace(route), "/")
	if !ok {
		return strings.TrimSpace(route), ""
	}
	return p, m
}

func (g *Gateway) Stream(ctx context.Context, req StreamRequest, onEvent func(StreamEvent)) (CompleteResult, error) {
	if onEvent == nil {
		onEvent = func(StreamEvent) {}
	}
	providerID, model := SplitRoute(req.Route)
	g.mu.RLock()
	drv := g.custom[providerID]
	cfg, hasCfg := g.providers[providerID]
	disc := g.discovered[providerID]
	g.mu.RUnlock()

	if drv != nil {
		return drv(ctx, req, onEvent)
	}
	if !hasCfg {
		return CompleteResult{}, fmt.Errorf("llm: unknown provider %q", providerID)
	}
	if model == "" || model == "default" {
		if strings.TrimSpace(cfg.DefaultMod) != "" {
			model = strings.TrimSpace(cfg.DefaultMod)
		} else if len(disc.Models) > 0 {
			model = disc.Models[0].ID
		} else {
			return CompleteResult{}, fmt.Errorf("llm: no model selected for %s — run Sync Live Models or specify %s/<model-id>", providerID, providerID)
		}
	}
	apiKey := ""
	if g.vault != nil && cfg.SecretKey != "" {
		apiKey = g.vault.Get(cfg.SecretKey)
	}
	if apiKey == "" && !cfg.Local {
		return CompleteResult{}, fmt.Errorf("llm: API key %s is not configured in Vault", cfg.SecretKey)
	}
	// Stable alphabetical tool ordering for provider prompt-cache stability.
	if len(req.Tools) > 1 {
		sorted := append([]ToolSchema(nil), req.Tools...)
		sort.Slice(sorted, func(i, j int) bool { return sorted[i].Name < sorted[j].Name })
		req.Tools = sorted
	}
	switch cfg.Protocol {
	case "anthropic":
		return g.streamAnthropic(ctx, cfg, apiKey, model, req, onEvent)
	case "openai-responses":
		return g.streamOpenAIResponses(ctx, cfg, apiKey, model, req, onEvent)
	case "gemini":
		return g.streamGemini(ctx, cfg, apiKey, model, req, onEvent)
	default:
		return g.streamOpenAIChat(ctx, cfg, apiKey, model, req, onEvent)
	}
}

func (g *Gateway) streamAnthropic(ctx context.Context, cfg ProviderConfig, apiKey, model string, req StreamRequest, onEvent func(StreamEvent)) (CompleteResult, error) {
	turnStart := ActiveTurnStart(req.Messages)
	var msgs []map[string]any
	for i, m := range req.Messages {
		switch m.Role {
		case "user":
			parts := make([]map[string]any, 0, 1+len(m.Images))
			for _, img := range m.Images {
				if img.DataB64 == "" {
					continue
				}
				mt := img.MimeType
				if mt == "" {
					mt = "image/jpeg"
				}
				parts = append(parts, map[string]any{
					"type": "image",
					"source": map[string]any{
						"type":       "base64",
						"media_type": mt,
						"data":       img.DataB64,
					},
				})
			}
			parts = append(parts, map[string]any{"type": "text", "text": m.Content})
			msgs = append(msgs, map[string]any{
				"role":    "user",
				"content": parts,
			})
		case "assistant":
			var blocks []any
			// Preserve sealed thinking/redacted_thinking blocks for active turn!
			if i >= turnStart {
				for _, pp := range m.ProviderParts {
					if pp.Provider == "anthropic" {
						blocks = append(blocks, pp.Raw)
					}
				}
			}
			if m.Content != "" {
				blocks = append(blocks, map[string]any{"type": "text", "text": m.Content})
			}
			for _, tc := range m.ToolCalls {
				var inp any
				_ = json.Unmarshal(tc.Arguments, &inp)
				if inp == nil {
					inp = map[string]any{}
				}
				blocks = append(blocks, map[string]any{
					"type": "tool_use", "id": tc.ID, "name": tc.Name, "input": inp,
				})
			}
			if len(blocks) > 0 {
				msgs = append(msgs, map[string]any{"role": "assistant", "content": blocks})
			}
		case "tool":
			var toolContent any = m.Content
			if len(m.Images) > 0 {
				tParts := []map[string]any{{"type": "text", "text": m.Content}}
				for _, img := range m.Images {
					if img.DataB64 == "" {
						continue
					}
					mt := img.MimeType
					if mt == "" {
						mt = "image/jpeg"
					}
					tParts = append(tParts, map[string]any{
						"type": "image",
						"source": map[string]any{
							"type":       "base64",
							"media_type": mt,
							"data":       img.DataB64,
						},
					})
				}
				toolContent = tParts
			}
			block := map[string]any{
				"type": "tool_result", "tool_use_id": m.ToolCallID, "content": toolContent,
			}
			// Merge consecutive tool results into one Anthropic user message.
			if len(msgs) > 0 && msgs[len(msgs)-1]["role"] == "user" {
				if arr, ok := msgs[len(msgs)-1]["content"].([]map[string]any); ok && len(arr) > 0 && arr[0]["type"] == "tool_result" {
					msgs[len(msgs)-1]["content"] = append(arr, block)
					continue
				}
			}
			msgs = append(msgs, map[string]any{"role": "user", "content": []map[string]any{block}})
		}
	}
	// Place ephemeral cache breakpoint on the last persisted user/tool message (never transient text).
	if len(msgs) > 0 {
		last := msgs[len(msgs)-1]
		if arr, ok := last["content"].([]map[string]any); ok && len(arr) > 0 {
			arr[len(arr)-1]["cache_control"] = map[string]string{"type": "ephemeral"}
		}
	}
	maxTok := req.MaxTokens
	if maxTok <= 0 {
		maxTok = 8192
	}
	payload := map[string]any{
		"model":      model,
		"max_tokens": maxTok,
		"stream":     true,
		"messages":   msgs,
	}
	if req.SystemPrompt != "" {
		payload["system"] = []map[string]any{
			{"type": "text", "text": req.SystemPrompt, "cache_control": map[string]string{"type": "ephemeral"}},
		}
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, len(req.Tools))
		for i, t := range req.Tools {
			tools[i] = map[string]any{
				"name": t.Name, "description": t.Description, "input_schema": t.Parameters,
			}
		}
		tools[len(tools)-1]["cache_control"] = map[string]string{"type": "ephemeral"}
		payload["tools"] = tools
	}
	thinking, outputConfig, minTokens := anthropicThinking(model, NormalizeReasoningEffort(req.ReasoningEffort), allActiveAssistantsHaveAnthropicThinking(req.Messages, turnStart))
	if thinking != nil {
		payload["thinking"] = thinking
	}
	if outputConfig != nil {
		payload["output_config"] = outputConfig
	}
	if maxTok < minTokens {
		payload["max_tokens"] = minTokens
	}

	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/v1/messages"
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return CompleteResult{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return CompleteResult{}, err
	}
	httpReq.Header.Set("content-type", "application/json")
	httpReq.Header.Set("x-api-key", apiKey)
	httpReq.Header.Set("anthropic-version", "2023-06-01")
	// A rejected request is reported as it is. A retry without the effort setting would hide from the
	// owner that the selected level was not used.
	resp, err := g.httpClient().Do(httpReq)
	if err != nil {
		return CompleteResult{}, fmt.Errorf("anthropic request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return CompleteResult{}, &HTTPError{StatusCode: resp.StatusCode, Endpoint: endpoint, Body: string(errBody)}
	}

	res := CompleteResult{RouteUsed: cfg.ID + "/" + model}
	type blockState struct {
		kind      string
		id        string
		name      string
		thinking  strings.Builder
		signature strings.Builder
		inputJSON strings.Builder
		rawData   string
	}
	blocks := make(map[int]*blockState)
	sawStop := false

	err = readSSE(resp.Body, func(_, data string) error {
		var ev struct {
			Type    string `json:"type"`
			Index   int    `json:"index"`
			Message *struct {
				Usage *struct {
					InputTokens         int `json:"input_tokens"`
					CacheReadTokens     int `json:"cache_read_input_tokens"`
					CacheCreationTokens int `json:"cache_creation_input_tokens"`
				} `json:"usage"`
			} `json:"message"`
			ContentBlock *struct {
				Type string `json:"type"`
				ID   string `json:"id"`
				Name string `json:"name"`
				Data string `json:"data"`
			} `json:"content_block"`
			Delta *struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				Thinking    string `json:"thinking"`
				Signature   string `json:"signature"`
				PartialJSON string `json:"partial_json"`
				StopReason  string `json:"stop_reason"`
			} `json:"delta"`
			Usage *struct {
				OutputTokens int `json:"output_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(data), &ev) != nil {
			return nil
		}
		switch ev.Type {
		case "message_start":
			if ev.Message != nil && ev.Message.Usage != nil {
				res.Usage.InputTokens += ev.Message.Usage.InputTokens
				res.Usage.CacheReadTokens += ev.Message.Usage.CacheReadTokens
				res.Usage.CacheWriteTokens += ev.Message.Usage.CacheCreationTokens
			}
		case "content_block_start":
			if ev.ContentBlock != nil {
				blocks[ev.Index] = &blockState{
					kind:    ev.ContentBlock.Type,
					id:      ev.ContentBlock.ID,
					name:    ev.ContentBlock.Name,
					rawData: ev.ContentBlock.Data,
				}
			}
		case "content_block_delta":
			if ev.Delta == nil {
				return nil
			}
			bs := blocks[ev.Index]
			switch ev.Delta.Type {
			case "text_delta":
				res.Text += ev.Delta.Text
				onEvent(StreamEvent{Type: "text-delta", Delta: ev.Delta.Text})
			case "thinking_delta":
				res.Thinking += ev.Delta.Thinking
				if bs != nil {
					bs.thinking.WriteString(ev.Delta.Thinking)
				}
				onEvent(StreamEvent{Type: "thinking-delta", Delta: ev.Delta.Thinking})
			case "signature_delta":
				if bs != nil {
					bs.signature.WriteString(ev.Delta.Signature)
				}
			case "input_json_delta":
				if bs != nil {
					bs.inputJSON.WriteString(ev.Delta.PartialJSON)
				}
			}
		case "content_block_stop":
			bs := blocks[ev.Index]
			if bs == nil {
				return nil
			}
			if bs.kind == "tool_use" {
				rawArgs := strings.TrimSpace(bs.inputJSON.String())
				if rawArgs == "" {
					rawArgs = "{}"
				}
				tc := ToolCall{ID: bs.id, Name: bs.name, Arguments: json.RawMessage(rawArgs)}
				res.ToolCalls = append(res.ToolCalls, tc)
				onEvent(StreamEvent{Type: "tool-call", ToolCall: &tc})
			} else if bs.kind == "thinking" && bs.signature.Len() > 0 {
				raw, _ := json.Marshal(map[string]any{
					"type": "thinking", "thinking": bs.thinking.String(), "signature": bs.signature.String(),
				})
				pp := ProviderPart{Provider: "anthropic", Kind: "thinking", Raw: raw}
				res.ProviderParts = append(res.ProviderParts, pp)
				onEvent(StreamEvent{Type: "provider-part", ProviderPart: &pp})
			} else if bs.kind == "redacted_thinking" && bs.rawData != "" {
				raw, _ := json.Marshal(map[string]any{"type": "redacted_thinking", "data": bs.rawData})
				pp := ProviderPart{Provider: "anthropic", Kind: "redacted_thinking", Raw: raw}
				res.ProviderParts = append(res.ProviderParts, pp)
				onEvent(StreamEvent{Type: "provider-part", ProviderPart: &pp})
			}
		case "message_delta":
			if ev.Delta != nil && ev.Delta.StopReason != "" {
				res.StopReason = ev.Delta.StopReason
			}
			if ev.Usage != nil {
				res.Usage.OutputTokens += ev.Usage.OutputTokens
			}
		case "message_stop":
			sawStop = true
		}
		return nil
	})
	if err != nil {
		return res, fmt.Errorf("anthropic stream error: %w", err)
	}
	if !sawStop {
		return res, errors.New("anthropic stream ended prematurely without message_stop")
	}
	onEvent(StreamEvent{Type: "usage", Usage: &res.Usage})
	onEvent(StreamEvent{Type: "done", StopReason: res.StopReason, RouteUsed: res.RouteUsed})
	return res, nil
}

func allActiveAssistantsHaveAnthropicThinking(msgs []Message, turnStart int) bool {
	for i := turnStart; i < len(msgs); i++ {
		if msgs[i].Role != "assistant" {
			continue
		}
		hasThinking := false
		for _, pp := range msgs[i].ProviderParts {
			if pp.Provider == "anthropic" && (pp.Kind == "thinking" || pp.Kind == "redacted_thinking") {
				hasThinking = true
				break
			}
		}
		if !hasThinking {
			return false
		}
	}
	return true
}

// rejectsEffort reports whether a provider refused a request because of its reasoning setting. Any
// other 400 must reach the owner unchanged, so the body stays readable.
func rejectsEffort(resp *http.Response) bool {
	if resp.StatusCode != http.StatusBadRequest {
		return false
	}
	head, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	resp.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(head), resp.Body), resp.Body}
	text := strings.ToLower(string(head))
	return strings.Contains(text, "reasoning") || strings.Contains(text, "thinking") || strings.Contains(text, "effort")
}

func effortIgnoredEvent(provider, model, effort string) StreamEvent {
	return StreamEvent{Type: "notice", Delta: fmt.Sprintf("%s/%s does not accept thinking effort %q; the request ran without it", provider, model, effort)}
}

func clampMaxToXHigh(eff string) string {
	if eff == "max" {
		return "xhigh"
	}
	return eff
}

func (g *Gateway) streamOpenAIChat(ctx context.Context, cfg ProviderConfig, apiKey, model string, req StreamRequest, onEvent func(StreamEvent)) (CompleteResult, error) {
	turnStart := ActiveTurnStart(req.Messages)
	isDeepSeek := cfg.ID == "deepseek" || strings.Contains(strings.ToLower(cfg.BaseURL), "deepseek.com") || strings.Contains(strings.ToLower(model), "reasoner")
	isOpenRouter := cfg.ID == "openrouter" || strings.Contains(strings.ToLower(cfg.BaseURL), "openrouter.ai")
	isOfficialOpenAI := cfg.ID == "openai" || strings.Contains(strings.ToLower(cfg.BaseURL), "api.openai.com")

	var msgs []map[string]any
	if req.SystemPrompt != "" {
		msgs = append(msgs, map[string]any{"role": "system", "content": req.SystemPrompt})
	}
	for i, m := range req.Messages {
		switch m.Role {
		case "user":
			if len(m.Images) > 0 {
				parts := make([]map[string]any, 0, 1+len(m.Images))
				parts = append(parts, map[string]any{"type": "text", "text": m.Content})
				for _, img := range m.Images {
					if img.DataB64 == "" {
						continue
					}
					mt := img.MimeType
					if mt == "" {
						mt = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"type":      "image_url",
						"image_url": map[string]any{"url": "data:" + mt + ";base64," + img.DataB64},
					})
				}
				msgs = append(msgs, map[string]any{"role": "user", "content": parts})
			} else {
				msgs = append(msgs, map[string]any{"role": "user", "content": m.Content})
			}
		case "assistant":
			entry := map[string]any{"role": "assistant", "content": m.Content}
			// DeepSeek reasoner REQUIRES reasoning_content on active-turn assistant tool messages!
			if isDeepSeek && i >= turnStart && m.Thinking != "" {
				entry["reasoning_content"] = m.Thinking
			}
			if len(m.ToolCalls) > 0 {
				tcs := make([]map[string]any, len(m.ToolCalls))
				for idx, tc := range m.ToolCalls {
					tcs[idx] = map[string]any{
						"id": tc.ID, "type": "function",
						"function": map[string]any{"name": tc.Name, "arguments": string(tc.Arguments)},
					}
				}
				entry["tool_calls"] = tcs
			}
			msgs = append(msgs, entry)
		case "tool":
			msgs = append(msgs, map[string]any{
				"role": "tool", "tool_call_id": m.ToolCallID, "content": m.Content,
			})
			if len(m.Images) > 0 {
				parts := []map[string]any{{"type": "text", "text": "[Visual observation attached from tool " + m.ToolName + "]"}}
				for _, img := range m.Images {
					if img.DataB64 == "" {
						continue
					}
					mt := img.MimeType
					if mt == "" {
						mt = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"type":      "image_url",
						"image_url": map[string]any{"url": "data:" + mt + ";base64," + img.DataB64},
					})
				}
				if len(parts) > 1 {
					msgs = append(msgs, map[string]any{"role": "user", "content": parts})
				}
			}
		}
	}
	maxTok := req.MaxTokens
	if maxTok <= 0 {
		maxTok = 8192
	}
	payload := map[string]any{
		"model":          model,
		"messages":       msgs,
		"stream":         true,
		"stream_options": map[string]any{"include_usage": true},
	}
	if isOfficialOpenAI {
		payload["max_completion_tokens"] = maxTok
	} else {
		payload["max_tokens"] = maxTok
	}
	eff := NormalizeReasoningEffort(req.ReasoningEffort)
	effortField := ""
	if eff != "" {
		switch {
		case isDeepSeek:
			mode := "enabled"
			if eff == "none" {
				mode = "disabled"
			}
			payload["thinking"] = map[string]string{"type": mode}
			effortField = "thinking"
		case isOpenRouter:
			payload["reasoning"] = map[string]any{"effort": clampMaxToXHigh(eff)}
			effortField = "reasoning"
		default:
			payload["reasoning_effort"] = clampMaxToXHigh(eff)
			effortField = "reasoning_effort"
		}
	}
	if req.JSONMode {
		payload["response_format"] = map[string]string{"type": "json_object"}
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, len(req.Tools))
		for i, t := range req.Tools {
			tools[i] = map[string]any{
				"type": "function",
				"function": map[string]any{
					"name": t.Name, "description": t.Description, "parameters": t.Parameters,
				},
			}
		}
		payload["tools"] = tools
	}

	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/chat/completions"
	doOpenAIPost := func(pl map[string]any) (*http.Response, error) {
		bodyBytes, err := json.Marshal(pl)
		if err != nil {
			return nil, err
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("content-type", "application/json")
		if apiKey != "" {
			httpReq.Header.Set("authorization", "Bearer "+apiKey)
		}
		return g.httpClient().Do(httpReq)
	}

	resp, err := doOpenAIPost(payload)
	if err != nil {
		return CompleteResult{}, fmt.Errorf("openai-chat request failed: %w", err)
	}
	effortIgnored := false
	if effortField != "" && rejectsEffort(resp) {
		_ = resp.Body.Close()
		effortIgnored = true
		onEvent(effortIgnoredEvent(cfg.ID, model, eff))
		delete(payload, effortField)
		resp, err = doOpenAIPost(payload)
		if err != nil {
			return CompleteResult{}, fmt.Errorf("openai-chat retry failed: %w", err)
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return CompleteResult{}, &HTTPError{StatusCode: resp.StatusCode, Endpoint: endpoint, Body: string(errBody)}
	}

	res := CompleteResult{RouteUsed: cfg.ID + "/" + model, EffortIgnored: effortIgnored}
	type pendingCall struct {
		id   string
		name string
		args strings.Builder
	}
	calls := make(map[int]*pendingCall)
	sawDone := false

	err = readSSE(resp.Body, func(_, data string) error {
		if data == "[DONE]" {
			sawDone = true
			return nil
		}
		var chunk struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Delta        struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens        int `json:"prompt_tokens"`
				CompletionTokens    int `json:"completion_tokens"`
				PromptTokensDetails *struct {
					CachedTokens int `json:"cached_tokens"`
				} `json:"prompt_tokens_details"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(data), &chunk) != nil {
			return nil
		}
		if chunk.Usage != nil {
			cached := 0
			if chunk.Usage.PromptTokensDetails != nil {
				cached = chunk.Usage.PromptTokensDetails.CachedTokens
			}
			uncachedIn := chunk.Usage.PromptTokens - cached
			if uncachedIn < 0 {
				uncachedIn = 0
			}
			res.Usage.InputTokens = uncachedIn
			res.Usage.OutputTokens = chunk.Usage.CompletionTokens
			res.Usage.CacheReadTokens = cached
		}
		for _, ch := range chunk.Choices {
			if ch.FinishReason != "" {
				res.StopReason = ch.FinishReason
			}
			thinkDelta := ch.Delta.ReasoningContent
			if thinkDelta == "" {
				thinkDelta = ch.Delta.Reasoning
			}
			if thinkDelta != "" {
				res.Thinking += thinkDelta
				onEvent(StreamEvent{Type: "thinking-delta", Delta: thinkDelta})
			}
			if ch.Delta.Content != "" {
				res.Text += ch.Delta.Content
				onEvent(StreamEvent{Type: "text-delta", Delta: ch.Delta.Content})
			}
			for _, tc := range ch.Delta.ToolCalls {
				p := calls[tc.Index]
				if p == nil {
					p = &pendingCall{}
					calls[tc.Index] = p
				}
				if tc.ID != "" {
					p.id = tc.ID
				}
				if tc.Function.Name != "" {
					p.name = tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					p.args.WriteString(tc.Function.Arguments)
				}
			}
		}
		return nil
	})
	if err != nil {
		return res, fmt.Errorf("openai-chat stream error: %w", err)
	}
	// Fix 5.1 MEDIUM-01 bug: require explicit [DONE] sentinel so premature EOF after finish_reason is caught!
	if !sawDone {
		return res, errors.New("openai-chat stream truncated before [DONE]")
	}
	idxs := make([]int, 0, len(calls))
	for i := range calls {
		idxs = append(idxs, i)
	}
	sort.Ints(idxs)
	for _, i := range idxs {
		p := calls[i]
		raw := strings.TrimSpace(p.args.String())
		if raw == "" {
			raw = "{}"
		}
		tc := ToolCall{ID: p.id, Name: p.name, Arguments: json.RawMessage(raw)}
		res.ToolCalls = append(res.ToolCalls, tc)
		onEvent(StreamEvent{Type: "tool-call", ToolCall: &tc})
	}
	onEvent(StreamEvent{Type: "usage", Usage: &res.Usage})
	onEvent(StreamEvent{Type: "done", StopReason: res.StopReason, RouteUsed: res.RouteUsed})
	return res, nil
}

func (g *Gateway) streamOpenAIResponses(ctx context.Context, cfg ProviderConfig, apiKey, model string, req StreamRequest, onEvent func(StreamEvent)) (CompleteResult, error) {
	turnStart := ActiveTurnStart(req.Messages)
	var inputItems []any
	for i, m := range req.Messages {
		switch m.Role {
		case "user":
			if len(m.Images) > 0 {
				parts := []map[string]any{{"type": "input_text", "text": m.Content}}
				for _, img := range m.Images {
					if img.DataB64 == "" {
						continue
					}
					mt := img.MimeType
					if mt == "" {
						mt = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"type":      "input_image",
						"image_url": "data:" + mt + ";base64," + img.DataB64,
					})
				}
				inputItems = append(inputItems, map[string]any{
					"type":    "message",
					"role":    "user",
					"content": parts,
				})
			} else {
				inputItems = append(inputItems, map[string]any{
					"type":    "message",
					"role":    "user",
					"content": m.Content,
				})
			}
		case "assistant":
			if i >= turnStart {
				for _, pp := range m.ProviderParts {
					if pp.Provider == "openai-responses" {
						inputItems = append(inputItems, pp.Raw)
					}
				}
			}
			if m.Content != "" {
				inputItems = append(inputItems, map[string]any{
					"type":    "message",
					"role":    "assistant",
					"content": m.Content,
				})
			}
			for _, tc := range m.ToolCalls {
				argsStr := strings.TrimSpace(string(tc.Arguments))
				if argsStr == "" {
					argsStr = "{}"
				}
				inputItems = append(inputItems, map[string]any{
					"type":      "function_call",
					"call_id":   tc.ID,
					"name":      tc.Name,
					"arguments": argsStr,
				})
			}
		case "tool":
			var outBody any = m.Content
			if len(m.Images) > 0 {
				parts := []map[string]any{{"type": "input_text", "text": m.Content}}
				for _, img := range m.Images {
					if img.DataB64 == "" {
						continue
					}
					mt := img.MimeType
					if mt == "" {
						mt = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"type":      "input_image",
						"image_url": "data:" + mt + ";base64," + img.DataB64,
					})
				}
				outBody = parts
			}
			inputItems = append(inputItems, map[string]any{
				"type":    "function_call_output",
				"call_id": m.ToolCallID,
				"output":  outBody,
			})
		}
	}

	maxTok := req.MaxTokens
	if maxTok <= 0 {
		maxTok = 8192
	}
	payload := map[string]any{
		"model":             model,
		"input":             inputItems,
		"stream":            true,
		"store":             false,
		"max_output_tokens": maxTok,
		// Always preserve encrypted reasoning continuity across multi-step tool calls when store=false!
		"include": []string{"reasoning.encrypted_content"},
	}
	if req.SystemPrompt != "" {
		payload["instructions"] = req.SystemPrompt
	}
	eff := NormalizeReasoningEffort(req.ReasoningEffort)
	if eff != "" {
		payload["reasoning"] = map[string]any{"effort": clampMaxToXHigh(eff), "summary": "auto"}
	}
	if req.JSONMode {
		payload["text"] = map[string]any{"format": map[string]string{"type": "json_object"}}
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, len(req.Tools))
		for i, t := range req.Tools {
			tools[i] = map[string]any{
				"type":        "function",
				"name":        t.Name,
				"description": t.Description,
				"parameters":  t.Parameters,
			}
		}
		payload["tools"] = tools
	}

	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/responses"
	doRespPost := func(pl map[string]any) (*http.Response, error) {
		bodyBytes, err := json.Marshal(pl)
		if err != nil {
			return nil, err
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("content-type", "application/json")
		if apiKey != "" {
			httpReq.Header.Set("authorization", "Bearer "+apiKey)
		}
		return g.httpClient().Do(httpReq)
	}

	resp, err := doRespPost(payload)
	if err != nil {
		return CompleteResult{}, fmt.Errorf("openai-responses request failed: %w", err)
	}
	effortIgnored := false
	if eff != "" && rejectsEffort(resp) {
		_ = resp.Body.Close()
		effortIgnored = true
		onEvent(effortIgnoredEvent(cfg.ID, model, eff))
		delete(payload, "reasoning")
		resp, err = doRespPost(payload)
		if err != nil {
			return CompleteResult{}, fmt.Errorf("openai-responses retry failed: %w", err)
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return CompleteResult{}, &HTTPError{StatusCode: resp.StatusCode, Endpoint: endpoint, Body: string(errBody)}
	}

	res := CompleteResult{RouteUsed: cfg.ID + "/" + model, EffortIgnored: effortIgnored}
	sawCompleted := false
	callIdx := 0

	err = readSSE(resp.Body, func(eventName, data string) error {
		if data == "[DONE]" {
			return nil
		}
		var ev struct {
			Type     string          `json:"type"`
			Delta    string          `json:"delta"`
			Item     json.RawMessage `json:"item"`
			Response *struct {
				Status string `json:"status"`
				Error  *struct {
					Message string `json:"message"`
				} `json:"error"`
				Usage *struct {
					InputTokens        int `json:"input_tokens"`
					OutputTokens       int `json:"output_tokens"`
					InputTokensDetails *struct {
						CachedTokens int `json:"cached_tokens"`
					} `json:"input_tokens_details"`
				} `json:"usage"`
			} `json:"response"`
			Message string `json:"message"`
		}
		if json.Unmarshal([]byte(data), &ev) != nil {
			return nil
		}
		kind := ev.Type
		if kind == "" {
			kind = eventName
		}
		switch kind {
		case "response.output_text.delta":
			if ev.Delta != "" {
				res.Text += ev.Delta
				onEvent(StreamEvent{Type: "text-delta", Delta: ev.Delta})
			}
		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
			if ev.Delta != "" {
				res.Thinking += ev.Delta
				onEvent(StreamEvent{Type: "thinking-delta", Delta: ev.Delta})
			}
		case "response.output_item.done":
			if len(ev.Item) == 0 {
				return nil
			}
			var item struct {
				Type             string `json:"type"`
				ID               string `json:"id"`
				CallID           string `json:"call_id"`
				Name             string `json:"name"`
				Arguments        string `json:"arguments"`
				EncryptedContent string `json:"encrypted_content"`
			}
			if json.Unmarshal(ev.Item, &item) != nil {
				return nil
			}
			switch item.Type {
			case "function_call":
				callID := item.CallID
				if callID == "" {
					callID = item.ID
				}
				if callID == "" {
					callIdx++
					callID = fmt.Sprintf("resp_call_%d", callIdx)
				}
				rawArgs := strings.TrimSpace(item.Arguments)
				if rawArgs == "" {
					rawArgs = "{}"
				}
				tc := ToolCall{ID: callID, Name: item.Name, Arguments: json.RawMessage(rawArgs)}
				res.ToolCalls = append(res.ToolCalls, tc)
				onEvent(StreamEvent{Type: "tool-call", ToolCall: &tc})
			case "reasoning":
				if item.EncryptedContent != "" {
					pp := ProviderPart{Provider: "openai-responses", Kind: "reasoning", Raw: ev.Item}
					res.ProviderParts = append(res.ProviderParts, pp)
					onEvent(StreamEvent{Type: "provider-part", ProviderPart: &pp})
				}
			}
		case "response.completed", "response.incomplete":
			sawCompleted = true
			if ev.Response != nil {
				if ev.Response.Status != "" {
					res.StopReason = ev.Response.Status
				}
				if ev.Response.Usage != nil {
					cached := 0
					if ev.Response.Usage.InputTokensDetails != nil {
						cached = ev.Response.Usage.InputTokensDetails.CachedTokens
					}
					uncachedIn := ev.Response.Usage.InputTokens - cached
					if uncachedIn < 0 {
						uncachedIn = 0
					}
					res.Usage.InputTokens = uncachedIn
					res.Usage.OutputTokens = ev.Response.Usage.OutputTokens
					res.Usage.CacheReadTokens = cached
				}
			}
		case "response.failed", "error":
			msg := ev.Message
			if msg == "" && ev.Response != nil && ev.Response.Error != nil {
				msg = ev.Response.Error.Message
			}
			if msg == "" {
				msg = "upstream responses stream error"
			}
			return errors.New(msg)
		}
		return nil
	})
	if err != nil {
		return res, fmt.Errorf("openai-responses stream error: %w", err)
	}
	if !sawCompleted {
		return res, errors.New("openai-responses stream truncated before response.completed")
	}
	onEvent(StreamEvent{Type: "usage", Usage: &res.Usage})
	onEvent(StreamEvent{Type: "done", StopReason: res.StopReason, RouteUsed: res.RouteUsed})
	return res, nil
}

func (g *Gateway) streamGemini(ctx context.Context, cfg ProviderConfig, apiKey, model string, req StreamRequest, onEvent func(StreamEvent)) (CompleteResult, error) {
	turnStart := ActiveTurnStart(req.Messages)
	var contents []map[string]any
	for i, m := range req.Messages {
		switch m.Role {
		case "user":
			parts := make([]map[string]any, 0, 1+len(m.Images))
			for _, img := range m.Images {
				if img.DataB64 == "" {
					continue
				}
				mt := img.MimeType
				if mt == "" {
					mt = "image/jpeg"
				}
				parts = append(parts, map[string]any{
					"inlineData": map[string]any{"mimeType": mt, "data": img.DataB64},
				})
			}
			parts = append(parts, map[string]any{"text": m.Content})
			contents = append(contents, map[string]any{
				"role":  "user",
				"parts": parts,
			})
		case "assistant":
			// Replay consolidated raw model_turn parts verbatim (preserving thoughtSignature without duplicating functionCalls!).
			replayedTurn := false
			if i >= turnStart {
				for _, pp := range m.ProviderParts {
					if pp.Provider == "gemini" && pp.Kind == "model_turn" && len(pp.Raw) > 0 {
						var rawParts []json.RawMessage
						if json.Unmarshal(pp.Raw, &rawParts) == nil && len(rawParts) > 0 {
							contents = append(contents, map[string]any{"role": "model", "parts": rawParts})
							replayedTurn = true
							break
						}
					}
				}
			}
			if replayedTurn {
				continue
			}
			var parts []any
			if m.Content != "" {
				parts = append(parts, map[string]any{"text": m.Content})
			}
			for _, tc := range m.ToolCalls {
				var args any
				_ = json.Unmarshal(tc.Arguments, &args)
				if args == nil {
					args = map[string]any{}
				}
				parts = append(parts, map[string]any{
					"functionCall": map[string]any{"name": tc.Name, "args": args},
				})
			}
			if len(parts) > 0 {
				contents = append(contents, map[string]any{"role": "model", "parts": parts})
			}
		case "tool":
			frPart := map[string]any{
				"functionResponse": map[string]any{
					"name":     m.ToolName,
					"response": map[string]any{"output": m.Content},
				},
			}
			var imgParts []map[string]any
			for _, img := range m.Images {
				if img.DataB64 == "" {
					continue
				}
				mt := img.MimeType
				if mt == "" {
					mt = "image/jpeg"
				}
				imgParts = append(imgParts, map[string]any{
					"inlineData": map[string]any{"mimeType": mt, "data": img.DataB64},
				})
			}
			// Merge consecutive tool responses into a single Gemini user turn matching parallel functionCalls!
			if len(contents) > 0 && contents[len(contents)-1]["role"] == "user" {
				if arr, ok := contents[len(contents)-1]["parts"].([]map[string]any); ok && len(arr) > 0 {
					if _, isFR := arr[0]["functionResponse"]; isFR {
						arr = append(arr, frPart)
						arr = append(arr, imgParts...)
						contents[len(contents)-1]["parts"] = arr
						continue
					}
				}
			}
			allParts := append([]map[string]any{frPart}, imgParts...)
			contents = append(contents, map[string]any{
				"role":  "user",
				"parts": allParts,
			})
		}
	}
	payload := map[string]any{"contents": contents}
	genCfg := map[string]any{}
	if req.MaxTokens > 0 {
		genCfg["maxOutputTokens"] = req.MaxTokens
	}
	if req.JSONMode {
		genCfg["responseMimeType"] = "application/json"
	}
	eff := NormalizeReasoningEffort(req.ReasoningEffort)
	lowMod := strings.ToLower(model)
	if eff != "" {
		if strings.Contains(lowMod, "gemini-3") || strings.Contains(lowMod, "gemini-4") {
			lvl := "MEDIUM"
			switch eff {
			case "none":
				lvl = "MINIMAL"
			case "low":
				lvl = "LOW"
			case "medium":
				lvl = "MEDIUM"
			case "high", "xhigh", "max":
				lvl = "HIGH"
			}
			genCfg["thinkingConfig"] = map[string]any{
				"includeThoughts": eff != "none",
				"thinkingLevel":   lvl,
			}
		} else if strings.Contains(lowMod, "gemini-2.5") || strings.Contains(lowMod, "thinking") {
			budget := 4096
			switch eff {
			case "none":
				if strings.Contains(lowMod, "2.5-pro") {
					budget = 128 // 2.5-pro requires non-zero budget
				} else {
					budget = 0
				}
			case "low":
				budget = 1024
			case "medium":
				budget = 4096
			case "high":
				budget = 16384
			case "xhigh", "max":
				budget = 24576
			}
			genCfg["thinkingConfig"] = map[string]any{
				"includeThoughts": eff != "none",
				"thinkingBudget":  budget,
			}
		}
	}
	if len(genCfg) > 0 {
		payload["generationConfig"] = genCfg
	}
	if req.SystemPrompt != "" {
		payload["systemInstruction"] = map[string]any{"parts": []map[string]any{{"text": req.SystemPrompt}}}
	}
	if len(req.Tools) > 0 {
		decls := make([]map[string]any, len(req.Tools))
		for i, t := range req.Tools {
			decls[i] = map[string]any{"name": t.Name, "description": t.Description, "parameters": t.Parameters}
		}
		payload["tools"] = []map[string]any{{"functionDeclarations": decls}}
	}
	endpoint := fmt.Sprintf("%s/v1beta/models/%s:streamGenerateContent?alt=sse", strings.TrimRight(cfg.BaseURL, "/"), url.PathEscape(model))
	doGeminiPost := func(pl map[string]any) (*http.Response, error) {
		bodyBytes, err := json.Marshal(pl)
		if err != nil {
			return nil, err
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("content-type", "application/json")
		httpReq.Header.Set("x-goog-api-key", apiKey)
		return g.httpClient().Do(httpReq)
	}

	resp, err := doGeminiPost(payload)
	if err != nil {
		return CompleteResult{}, fmt.Errorf("gemini request failed: %w", err)
	}
	effortIgnored := false
	if genCfg["thinkingConfig"] != nil && rejectsEffort(resp) {
		_ = resp.Body.Close()
		effortIgnored = true
		onEvent(effortIgnoredEvent(cfg.ID, model, eff))
		delete(genCfg, "thinkingConfig")
		if len(genCfg) == 0 {
			delete(payload, "generationConfig")
		}
		resp, err = doGeminiPost(payload)
		if err != nil {
			return CompleteResult{}, fmt.Errorf("gemini retry failed: %w", err)
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return CompleteResult{}, &HTTPError{StatusCode: resp.StatusCode, Endpoint: endpoint, Body: string(errBody)}
	}
	res := CompleteResult{RouteUsed: cfg.ID + "/" + model, EffortIgnored: effortIgnored}
	callIdx := 0
	var turnRawParts []json.RawMessage
	hasSignedOrThought := false
	err = readSSE(resp.Body, func(_, data string) error {
		var chunk struct {
			Candidates []struct {
				FinishReason string `json:"finishReason"`
				Content      struct {
					Parts []json.RawMessage `json:"parts"`
				} `json:"content"`
			} `json:"candidates"`
			UsageMetadata *struct {
				PromptTokenCount     int `json:"promptTokenCount"`
				CandidatesTokenCount int `json:"candidatesTokenCount"`
				ThoughtsTokenCount   int `json:"thoughtsTokenCount"`
				CachedContentTokens  int `json:"cachedContentTokenCount"`
			} `json:"usageMetadata"`
		}
		if json.Unmarshal([]byte(data), &chunk) != nil {
			return nil
		}
		if chunk.UsageMetadata != nil {
			cached := chunk.UsageMetadata.CachedContentTokens
			uncachedIn := chunk.UsageMetadata.PromptTokenCount - cached
			if uncachedIn < 0 {
				uncachedIn = 0
			}
			res.Usage.InputTokens = uncachedIn
			res.Usage.OutputTokens = chunk.UsageMetadata.CandidatesTokenCount + chunk.UsageMetadata.ThoughtsTokenCount
			res.Usage.CacheReadTokens = cached
		}
		for _, cand := range chunk.Candidates {
			if cand.FinishReason != "" {
				res.StopReason = cand.FinishReason
			}
			for _, rawPart := range cand.Content.Parts {
				turnRawParts = append(turnRawParts, append(json.RawMessage(nil), rawPart...))
				var p struct {
					Text             string `json:"text"`
					Thought          bool   `json:"thought"`
					ThoughtSignature string `json:"thoughtSignature"`
					FunctionCall     *struct {
						Name string          `json:"name"`
						Args json.RawMessage `json:"args"`
					} `json:"functionCall"`
				}
				if json.Unmarshal(rawPart, &p) != nil {
					continue
				}
				if p.ThoughtSignature != "" || p.Thought {
					hasSignedOrThought = true
				}
				if p.Thought && p.Text != "" {
					res.Thinking += p.Text
					onEvent(StreamEvent{Type: "thinking-delta", Delta: p.Text})
				} else if p.Text != "" {
					res.Text += p.Text
					onEvent(StreamEvent{Type: "text-delta", Delta: p.Text})
				}
				if p.FunctionCall != nil {
					callIdx++
					args := p.FunctionCall.Args
					if len(args) == 0 {
						args = json.RawMessage(`{}`)
					}
					tc := ToolCall{ID: fmt.Sprintf("gem_%d", callIdx), Name: p.FunctionCall.Name, Arguments: args}
					res.ToolCalls = append(res.ToolCalls, tc)
					onEvent(StreamEvent{Type: "tool-call", ToolCall: &tc})
				}
			}
		}
		return nil
	})
	if err != nil {
		return res, fmt.Errorf("gemini stream error: %w", err)
	}
	if hasSignedOrThought && len(turnRawParts) > 0 {
		if rawArr, merr := json.Marshal(turnRawParts); merr == nil {
			pp := ProviderPart{Provider: "gemini", Kind: "model_turn", Raw: rawArr}
			res.ProviderParts = append(res.ProviderParts, pp)
			onEvent(StreamEvent{Type: "provider-part", ProviderPart: &pp})
		}
	}
	onEvent(StreamEvent{Type: "usage", Usage: &res.Usage})
	onEvent(StreamEvent{Type: "done", StopReason: res.StopReason, RouteUsed: res.RouteUsed})
	return res, nil
}

func readSSE(r io.Reader, handle func(event, data string) error) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	var eventName string
	var dataLines []string
	flush := func() error {
		if len(dataLines) == 0 {
			eventName = ""
			return nil
		}
		data := strings.Join(dataLines, "\n")
		ev := eventName
		eventName = ""
		dataLines = dataLines[:0]
		return handle(ev, data)
	}
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if line == "" {
			if err := flush(); err != nil {
				return err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if v, ok := strings.CutPrefix(line, "event:"); ok {
			eventName = strings.TrimSpace(v)
		} else if v, ok := strings.CutPrefix(line, "data:"); ok {
			dataLines = append(dataLines, strings.TrimPrefix(v, " "))
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}
	return flush()
}
