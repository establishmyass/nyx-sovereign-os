package llm

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

// captureGateway returns a gateway whose provider records request bodies. reply decides each answer.
func captureGateway(t *testing.T, id, protocol string, reply func(n int, w http.ResponseWriter)) (*Gateway, *[]map[string]any) {
	t.Helper()
	bodies := &[]map[string]any{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		*bodies = append(*bodies, b)
		reply(len(*bodies), w)
	}))
	t.Cleanup(srv.Close)
	vault, err := pqcrypto.OpenVault(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	gw := NewGateway(vault)
	if err := gw.SetProvider(ProviderConfig{ID: id, Protocol: protocol, BaseURL: srv.URL, SecretKey: "TEST_KEY"}); err != nil {
		t.Fatal(err)
	}
	if err := vault.Set("TEST_KEY", "sk-test"); err != nil {
		t.Fatal(err)
	}
	return gw, bodies
}

func anthropicOK(_ int, w http.ResponseWriter) {
	w.Header().Set("content-type", "text/event-stream")
	_, _ = io.WriteString(w, "data: {\"type\":\"message_stop\"}\n\n")
}

func TestAnthropicThinkingFormatPerModel(t *testing.T) {
	const (
		none     = "null"
		adaptive = `{"display":"summarized","type":"adaptive"}`
		disabled = `{"type":"disabled"}`
	)
	effort := func(e string) string { return `{"effort":"` + e + `"}` }
	for _, tc := range []struct{ model, effort, thinking, output string }{
		{"claude-opus-5-6", "high", adaptive, effort("high")},
		{"claude-opus-5-6", "max", adaptive, effort("max")},
		{"claude-opus-5-6", "none", none, effort("low")},
		{"claude-opus-5-6", "", adaptive, none},
		{"claude-fable-5-2", "xhigh", adaptive, effort("xhigh")},
		{"claude-fable-5-2", "none", none, effort("low")},
		{"claude-sonnet-5-5", "none", none, effort("low")},
		{"claude-opus-5", "low", adaptive, effort("low")},
		{"claude-opus-5", "none", none, effort("low")},
		{"claude-sonnet-5", "none", disabled, none},
		{"claude-haiku-5-5", "none", disabled, none},
		{"claude-opus-4-8", "xhigh", adaptive, effort("xhigh")},
		{"claude-opus-4-8", "none", none, none},
		{"claude-opus-4-8", "", none, none},
		{"claude-sonnet-4-6", "xhigh", adaptive, effort("high")},
		{"claude-sonnet-4-6", "max", adaptive, effort("max")},
		{"claude-haiku-4-5", "medium", `{"budget_tokens":4096,"type":"enabled"}`, none},
		{"claude-haiku-4-5-20251001", "none", none, none},
		{"claude-3-7-sonnet-20250219", "low", `{"budget_tokens":2048,"type":"enabled"}`, none},
		{"claude-sonnet-4-20250514", "high", `{"budget_tokens":10000,"type":"enabled"}`, none},
		{"claude-opus-4.5", "high", `{"budget_tokens":10000,"type":"enabled"}`, none},
		// Not released when this was written: must get the current format.
		{"claude-opus-4-10", "high", adaptive, effort("high")},
		{"claude-nova-7", "max", adaptive, effort("max")},
	} {
		t.Run(tc.model+"/"+tc.effort, func(t *testing.T) {
			gw, bodies := captureGateway(t, "anthropic", "anthropic", anthropicOK)
			if _, err := gw.Stream(context.Background(), StreamRequest{
				Route: "anthropic/" + tc.model, ReasoningEffort: tc.effort,
				Messages: []Message{{Role: "user", Content: "hi"}},
			}, nil); err != nil {
				t.Fatal(err)
			}
			body := (*bodies)[0]
			thinking, _ := json.Marshal(body["thinking"])
			output, _ := json.Marshal(body["output_config"])
			if string(thinking) != tc.thinking || string(output) != tc.output {
				t.Errorf("thinking=%s output_config=%s, want %s and %s", thinking, output, tc.thinking, tc.output)
			}
			if b, ok := body["thinking"].(map[string]any); ok && b["budget_tokens"] != nil {
				if body["max_tokens"].(float64) <= b["budget_tokens"].(float64) {
					t.Errorf("max_tokens %v leaves no room after the thinking budget", body["max_tokens"])
				}
			}
		})
	}
}

func TestAnthropicKeepsEffortInsideToolLoopWithoutThinkingBlocks(t *testing.T) {
	gw, bodies := captureGateway(t, "anthropic", "anthropic", anthropicOK)
	_, err := gw.Stream(context.Background(), StreamRequest{
		Route: "anthropic/claude-opus-5-6", ReasoningEffort: "high",
		Messages: []Message{
			{Role: "user", Content: "hi"},
			{Role: "assistant", ToolCalls: []ToolCall{{ID: "t1", Name: "x", Arguments: json.RawMessage(`{}`)}}},
			{Role: "tool", ToolCallID: "t1", Content: "ok"},
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if out, _ := json.Marshal((*bodies)[0]["output_config"]); string(out) != `{"effort":"high"}` {
		t.Fatalf("output_config = %s", out)
	}
}

func TestAnthropicRejectionIsNotRetriedWithoutEffort(t *testing.T) {
	gw, bodies := captureGateway(t, "anthropic", "anthropic", func(_ int, w http.ResponseWriter) {
		http.Error(w, `{"error":{"message":"effort: unsupported level"}}`, http.StatusBadRequest)
	})
	_, err := gw.Stream(context.Background(), StreamRequest{
		Route: "anthropic/claude-opus-5-6", ReasoningEffort: "max",
		Messages: []Message{{Role: "user", Content: "hi"}},
	}, nil)
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || !strings.Contains(httpErr.Body, "unsupported level") || len(*bodies) != 1 {
		t.Fatalf("err=%v requests=%d", err, len(*bodies))
	}
}

func TestOpenAIEffortFallbackIsVisibleAndOnlyForEffortErrors(t *testing.T) {
	ask := StreamRequest{Route: "oai/m", ReasoningEffort: "high", Messages: []Message{{Role: "user", Content: "hi"}}}

	gw, bodies := captureGateway(t, "oai", "openai-chat", func(n int, w http.ResponseWriter) {
		if n == 1 {
			http.Error(w, `{"error":"unsupported parameter reasoning_effort"}`, http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	})
	notices := 0
	res, err := gw.Stream(context.Background(), ask, func(ev StreamEvent) {
		if ev.Type == "notice" && strings.Contains(ev.Delta, "high") {
			notices++
		}
	})
	if err != nil || !res.EffortIgnored || notices != 1 || len(*bodies) != 2 {
		t.Fatalf("err=%v ignored=%v notices=%d requests=%d", err, res.EffortIgnored, notices, len(*bodies))
	}

	gw, bodies = captureGateway(t, "oai", "openai-chat", func(_ int, w http.ResponseWriter) {
		http.Error(w, `{"error":"context length exceeded"}`, http.StatusBadRequest)
	})
	if _, err := gw.Stream(context.Background(), ask, nil); err == nil || !strings.Contains(err.Error(), "context length") || len(*bodies) != 1 {
		t.Fatalf("unrelated 400 must be reported as it is: err=%v requests=%d", err, len(*bodies))
	}
}

func TestImageBlockAcceptsBothFieldNames(t *testing.T) {
	for _, raw := range []string{
		`{"mimeType":"image/png","dataB64":"QUJD","name":"a.png"}`,
		`{"mediaType":"image/png","data":"QUJD","name":"a.png"}`,
		`{"data":"data:image/png;base64,QUJD","name":"a.png"}`,
	} {
		var msg Message
		if err := json.Unmarshal([]byte(`{"role":"user","images":[`+raw+`]}`), &msg); err != nil {
			t.Fatal(err)
		}
		if want := (ImageBlock{MimeType: "image/png", DataB64: "QUJD", Name: "a.png"}); msg.Images[0] != want {
			t.Errorf("%s -> %+v", raw, msg.Images[0])
		}
	}
	out, _ := json.Marshal(ImageBlock{MimeType: "image/png", DataB64: "QUJD"})
	if string(out) != `{"mimeType":"image/png","dataB64":"QUJD"}` {
		t.Errorf("marshalled form changed: %s", out)
	}
}
