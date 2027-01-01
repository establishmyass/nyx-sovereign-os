package llm

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

func TestAnthropicPreservesThinkingAndCacheBreakpoints(t *testing.T) {
	var seenBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &seenBody)
		w.Header().Set("content-type", "text/event-stream")
		_, _ = io.WriteString(w, ""+
			"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":50,\"cache_read_input_tokens\":40}}}\n\n"+
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\"}}\n\n"+
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"checking\"}}\n\n"+
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig_abc\"}}\n\n"+
			"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n"+
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\"}}\n\n"+
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"All clear.\"}}\n\n"+
			"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n"+
			"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":10}}\n\n"+
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	defer srv.Close()

	vault, _ := pqcrypto.OpenVault(t.TempDir())
	gw := NewGateway(vault)
	if err := gw.SetProvider(ProviderConfig{
		ID: "anthropic", Protocol: "anthropic", BaseURL: srv.URL, SecretKey: "ANTHROPIC_API_KEY", DefaultMod: "claude-sonnet-4-6",
	}); err != nil {
		t.Fatal(err)
	}
	_ = vault.Set("ANTHROPIC_API_KEY", "sk-ant-test")
	// Verify anti-exfil guard: redirecting BaseURL host while key is saved MUST fail!
	if err := gw.SetProvider(ProviderConfig{
		ID: "anthropic", Protocol: "anthropic", BaseURL: "https://evil.example.com", SecretKey: "ANTHROPIC_API_KEY",
	}); err == nil {
		t.Fatal("expected SetProvider to block BaseURL host redirect while secret is saved")
	}
	// Verify reserved Vault keys cannot be bound to an LLM provider!
	if err := gw.SetProvider(ProviderConfig{
		ID: "bad", Protocol: "openai-chat", BaseURL: "https://api.example.com/v1", SecretKey: "NYX_OWNER_TOTP_SECRET",
	}); err == nil {
		t.Fatal("expected SetProvider to reject reserved system Vault key")
	}

	prevThinking := json.RawMessage(`{"type":"thinking","thinking":"step1","signature":"sig_step1"}`)
	res, err := gw.Stream(context.Background(), StreamRequest{
		Route:        "anthropic/claude-sonnet-4-6",
		SystemPrompt: "You are Nyx.",
		Messages: []Message{
			{Role: "user", Content: "Inspect repo"},
			{
				Role:          "assistant",
				ToolCalls:     []ToolCall{{ID: "tc_1", Name: "fs_read", Arguments: json.RawMessage(`{"path":"a.go"}`)}},
				ProviderParts: []ProviderPart{{Provider: "anthropic", Kind: "thinking", Raw: prevThinking}},
			},
			{Role: "tool", ToolCallID: "tc_1", ToolName: "fs_read", Content: "package main"},
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Text != "All clear." || len(res.ProviderParts) != 1 || res.Usage.CacheReadTokens != 40 {
		t.Fatalf("unexpected anthropic result: %+v", res)
	}
	// Verify step1 sealed thinking block WAS preserved in the active-turn payload!
	rawSent, _ := json.Marshal(seenBody)
	if !strings.Contains(string(rawSent), `"sig_step1"`) {
		t.Fatalf("sealed thinking signature dropped from active-turn payload: %s", rawSent)
	}
}

func TestOpenAIRejectsTruncatedStreamWithoutDone(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		// Sends finish_reason then drops connection BEFORE usage and [DONE]!
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"half\"},\"finish_reason\":\"stop\"}]}\n\n")
	}))
	defer srv.Close()

	vault, _ := pqcrypto.OpenVault(t.TempDir())
	gw := NewGateway(vault)
	_ = gw.SetProvider(ProviderConfig{ID: "local", Protocol: "openai-chat", BaseURL: srv.URL, Local: true})

	_, err := gw.Stream(context.Background(), StreamRequest{
		Route:    "local/test-model",
		Messages: []Message{{Role: "user", Content: "hi"}},
	}, nil)
	if err == nil || !strings.Contains(err.Error(), "[DONE]") {
		t.Fatalf("expected truncated stream rejection, got: %v", err)
	}
}

func TestOpenAIResponsesStreamingAndTools(t *testing.T) {
	var seenPath string
	var seenBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &seenBody)
		w.Header().Set("content-type", "text/event-stream")
		_, _ = io.WriteString(w, ""+
			"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"thinking...\"}\n\n"+
			"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"encrypted_content\":\"enc_blob_1\"}}\n\n"+
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Checked \"}\n\n"+
			"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"repo.\"}\n\n"+
			"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"function_call\",\"call_id\":\"call_42\",\"name\":\"fs_list\",\"arguments\":\"{\\\"path\\\":\\\".\\\"}\"}}\n\n"+
			"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":120,\"output_tokens\":25,\"input_tokens_details\":{\"cached_tokens\":80}}}}\n\n")
	}))
	defer srv.Close()

	vault, _ := pqcrypto.OpenVault(t.TempDir())
	gw := NewGateway(vault)
	if err := gw.SetProvider(ProviderConfig{
		ID: "openai-responses", Protocol: "openai-responses", BaseURL: srv.URL + "/v1", SecretKey: "OPENAI_API_KEY", DefaultMod: "gpt-5",
	}); err != nil {
		t.Fatal(err)
	}
	_ = vault.Set("OPENAI_API_KEY", "sk-openai-test")

	res, err := gw.Stream(context.Background(), StreamRequest{
		Route:           "openai-responses/gpt-5",
		SystemPrompt:    "You are Nyx.",
		ReasoningEffort: "medium",
		Messages:        []Message{{Role: "user", Content: "List files"}},
		Tools:           []ToolSchema{{Name: "fs_list", Description: "List files", Parameters: map[string]any{"type": "object"}}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if seenPath != "/v1/responses" {
		t.Fatalf("expected /v1/responses endpoint, got %q", seenPath)
	}
	if res.Text != "Checked repo." || res.Thinking != "thinking..." || len(res.ToolCalls) != 1 || res.ToolCalls[0].ID != "call_42" {
		t.Fatalf("unexpected responses result: %+v", res)
	}
	if len(res.ProviderParts) != 1 || res.ProviderParts[0].Provider != "openai-responses" {
		t.Fatalf("expected encrypted reasoning provider part preserved: %+v", res.ProviderParts)
	}
	if res.Usage.InputTokens != 40 || res.Usage.OutputTokens != 25 || res.Usage.CacheReadTokens != 80 {
		t.Fatalf("unexpected usage (InputTokens must be uncached 120-80=40): %+v", res.Usage)
	}
	// Verify default providers include xai and openai-responses.
	provs := gw.ListProviders()
	foundXAI, foundResp := false, false
	for _, p := range provs {
		if p["id"] == "xai" {
			foundXAI = true
		}
		if p["id"] == "openai-responses" {
			foundResp = true
		}
	}
	if !foundXAI || !foundResp {
		t.Fatalf("expected xai and openai-responses in default providers: xai=%v resp=%v", foundXAI, foundResp)
	}
}

func TestDynamicModelDiscoveryAllProtocols(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			if r.Header.Get("x-api-key") != "" {
				// Anthropic format
				_, _ = io.WriteString(w, `{"data":[{"id":"claude-opus-4-9","display_name":"Claude Opus 4.9","created_at":"2026-12-01T00:00:00Z"},{"id":"claude-sonnet-4-8","display_name":"Claude Sonnet 4.8","created_at":"2026-11-01T00:00:00Z"}]}`)
				return
			}
			// OpenAI / OpenRouter format (with non-chat utility models filtered out + live pricing)
			_, _ = io.WriteString(w, `{"data":[{"id":"gpt-5.6","created":1790000000,"pricing":{"prompt":"0.000002","completion":"0.000008"}},{"id":"text-embedding-3-large","created":1790000005},{"id":"whisper-1","created":1790000006},{"id":"gpt-5.5-mini","created":1780000000}]}`)
		case "/v1beta/models":
			_, _ = io.WriteString(w, `{"models":[{"name":"models/gemini-3.0-pro","displayName":"Gemini 3.0 Pro","supportedGenerationMethods":["generateContent"]},{"name":"models/text-embedding-004","displayName":"Embed","supportedGenerationMethods":["embedContent"]}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	vault, _ := pqcrypto.OpenVault(t.TempDir())
	gw := NewGateway(vault)
	// Default providers MUST NOT hardcode stale DefaultMod presets.
	for _, p := range DefaultProviders() {
		if p.DefaultMod != "" {
			t.Fatalf("expected empty static DefaultMod for %s, got %q", p.ID, p.DefaultMod)
		}
	}

	if err := gw.SetProvider(ProviderConfig{ID: "anthropic", Protocol: "anthropic", BaseURL: srv.URL, SecretKey: "ANTHROPIC_API_KEY"}); err != nil {
		t.Fatal(err)
	}
	if err := gw.SetProvider(ProviderConfig{ID: "openai", Protocol: "openai-chat", BaseURL: srv.URL + "/v1", SecretKey: "OPENAI_API_KEY"}); err != nil {
		t.Fatal(err)
	}
	if err := gw.SetProvider(ProviderConfig{ID: "gemini", Protocol: "gemini", BaseURL: srv.URL, SecretKey: "GEMINI_API_KEY"}); err != nil {
		t.Fatal(err)
	}
	_ = vault.Set("ANTHROPIC_API_KEY", "sk-ant-live")
	_ = vault.Set("OPENAI_API_KEY", "sk-openai-live")
	_ = vault.Set("GEMINI_API_KEY", "gm-live")

	antModels, err := gw.DiscoverProvider(context.Background(), "anthropic")
	if err != nil || len(antModels) != 2 || antModels[0].ID != "claude-opus-4-9" {
		t.Fatalf("unexpected anthropic discovery: %+v err=%v", antModels, err)
	}
	oaiModels, err := gw.DiscoverProvider(context.Background(), "openai")
	if err != nil || len(oaiModels) != 2 || oaiModels[0].ID != "gpt-5.6" {
		t.Fatalf("unexpected openai discovery (should filter embeddings/whisper): %+v err=%v", oaiModels, err)
	}
	inP, outP, ok := gw.DiscoveredPrice("openai/gpt-5.6")
	if !ok || inP != 2.0 || outP != 8.0 {
		t.Fatalf("expected OpenRouter-style dynamic pricing 2/8, got %v/%v ok=%v", inP, outP, ok)
	}
	gemModels, err := gw.DiscoverProvider(context.Background(), "gemini")
	if err != nil || len(gemModels) != 1 || gemModels[0].ID != "gemini-3.0-pro" {
		t.Fatalf("unexpected gemini discovery: %+v err=%v", gemModels, err)
	}
}

func TestGeminiThoughtSignatureNoDuplicateAndEffortAndOpenAI400Fallback(t *testing.T) {
	// 1. Gemini multi-turn tool call: consolidated model_turn prevents duplicate functionCall & merges parallel functionResponses!
	var gemReq2 map[string]any
	gemCalls := 0
	gemSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gemCalls++
		raw, _ := io.ReadAll(r.Body)
		if gemCalls == 2 {
			_ = json.Unmarshal(raw, &gemReq2)
		}
		w.Header().Set("content-type", "text/event-stream")
		if gemCalls == 1 {
			_, _ = io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"thinking\",\"thought\":true,\"thoughtSignature\":\"sig_g1\"},{\"functionCall\":{\"name\":\"fs_list\",\"args\":{\"path\":\".\"}},\"thoughtSignature\":\"sig_fc1\"}]}}],\"usageMetadata\":{\"promptTokenCount\":100,\"candidatesTokenCount\":10,\"thoughtsTokenCount\":25,\"cachedContentTokenCount\":30}}\n\n")
			return
		}
		_, _ = io.WriteString(w, "data: {\"candidates\":[{\"finishReason\":\"STOP\",\"content\":{\"parts\":[{\"text\":\"Done.\"}]}}]}\n\n")
	}))
	defer gemSrv.Close()

	vault, _ := pqcrypto.OpenVault(t.TempDir())
	gw := NewGateway(vault)
	_ = gw.SetProvider(ProviderConfig{ID: "gemini", Protocol: "gemini", BaseURL: gemSrv.URL, SecretKey: "GEMINI_API_KEY"})
	_ = vault.Set("GEMINI_API_KEY", "gm-test")

	r1, err := gw.Stream(context.Background(), StreamRequest{
		Route: "gemini/gemini-3-pro", ReasoningEffort: "high",
		Messages: []Message{{Role: "user", Content: "check"}},
	}, nil)
	if err != nil || len(r1.ProviderParts) != 1 || r1.ProviderParts[0].Kind != "model_turn" || r1.Usage.InputTokens != 70 || r1.Usage.OutputTokens != 35 {
		t.Fatalf("unexpected gemini turn 1: %+v err=%v", r1, err)
	}
	_, err = gw.Stream(context.Background(), StreamRequest{
		Route: "gemini/gemini-3-pro", ReasoningEffort: "high",
		Messages: []Message{
			{Role: "user", Content: "check"},
			{Role: "assistant", Content: r1.Text, ToolCalls: r1.ToolCalls, ProviderParts: r1.ProviderParts},
			{Role: "tool", ToolCallID: "gem_1", ToolName: "fs_list", Content: "a.go"},
			{Role: "tool", ToolCallID: "gem_2", ToolName: "fs_read", Content: "pkg"},
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	rawGem2, _ := json.Marshal(gemReq2)
	if strings.Count(string(rawGem2), `"functionCall"`) != 1 {
		t.Fatalf("Gemini duplicated functionCall on turn 2: %s", rawGem2)
	}
	contents, _ := gemReq2["contents"].([]any)
	if len(contents) != 3 {
		t.Fatalf("expected consecutive Gemini tool messages merged into 1 user turn (3 contents total), got %d: %s", len(contents), rawGem2)
	}

	// 2. OpenAI Chat uses max_completion_tokens & transparently retries HTTP 400 if reasoning_effort unsupported!
	var oaiAttempts int
	var oaiBodies []map[string]any
	oaiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		oaiAttempts++
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		oaiBodies = append(oaiBodies, b)
		if oaiAttempts == 1 && b["reasoning_effort"] != nil {
			http.Error(w, `{"error":"unsupported parameter reasoning_effort"}`, http.StatusBadRequest)
			return
		}
		w.Header().Set("content-type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer oaiSrv.Close()
	_ = gw.SetProvider(ProviderConfig{ID: "openai", Protocol: "openai-chat", BaseURL: oaiSrv.URL + "/v1", SecretKey: "OPENAI_API_KEY"})
	_ = vault.Set("OPENAI_API_KEY", "sk-test")
	resOAI, err := gw.Stream(context.Background(), StreamRequest{
		Route: "openai/gpt-5", ReasoningEffort: "high",
		Messages: []Message{{Role: "user", Content: "hi"}},
	}, nil)
	if err != nil || resOAI.Text != "OK" || oaiAttempts != 2 {
		t.Fatalf("expected 400 effort fallback retry to succeed, attempts=%d res=%+v err=%v", oaiAttempts, resOAI, err)
	}
	if _, hasMCT := oaiBodies[0]["max_completion_tokens"]; !hasMCT {
		t.Fatalf("expected max_completion_tokens for official openai provider, got: %+v", oaiBodies[0])
	}
}
