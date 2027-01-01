package llm

import (
	"encoding/json"
	"strings"
)

// NormalizeReasoningEffort canonicalizes owner-selected reasoning/thinking effort levels.
// Valid canonical values: "" (auto/default), "none", "low", "medium", "high", "xhigh", "max".
func NormalizeReasoningEffort(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "auto", "default":
		return ""
	case "none", "off", "disabled", "0":
		return "none"
	case "low", "minimal", "min":
		return "low"
	case "medium", "med", "normal":
		return "medium"
	case "high":
		return "high"
	case "xhigh", "extra-high", "extra_high":
		return "xhigh"
	case "max", "ultra":
		return "max"
	default:
		return ""
	}
}

type ToolCall struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

// ProviderPart preserves provider-native sealed reasoning blocks (Anthropic thinking+signature,
// OpenAI Responses encrypted_content, Gemini thoughtSignature) untouched across active-turn tool steps.
type ProviderPart struct {
	Provider string          `json:"provider"`
	Kind     string          `json:"kind"`
	Raw      json.RawMessage `json:"raw"`
}

// ImageBlock carries a base64-encoded image attachment or live visual tool frame (Browser/Skydive/Drive)
// for native multimodal vision across Anthropic, OpenAI, Gemini, and Code Plan CLIs.
type ImageBlock struct {
	MimeType string `json:"mimeType"`           // "image/jpeg" | "image/png" | "image/webp" | "image/gif"
	DataB64  string `json:"dataB64,omitempty"`  // raw base64 (without data: prefix)
	Name     string `json:"name,omitempty"`     // display filename or frame label
	BlobID   string `json:"blobId,omitempty"`   // sealed copy outside the session file (see store.SaveSessionBlob)
	DriveRef string `json:"driveRef,omitempty"` // optional Drive path for lightweight UI/history reference
	BlobID   string `json:"blobId,omitempty"`   // stored image payload, when dataB64 is kept outside the session
}

// UnmarshalJSON also accepts the field names mediaType and data, which older clients send.
func (b *ImageBlock) UnmarshalJSON(raw []byte) error {
	type plain ImageBlock
	aux := struct {
		*plain
		MediaType string `json:"mediaType"`
		Data      string `json:"data"`
	}{plain: (*plain)(b)}
	if err := json.Unmarshal(raw, &aux); err != nil {
		return err
	}
	if b.MimeType == "" {
		b.MimeType = aux.MediaType
	}
	if b.DataB64 == "" {
		b.DataB64 = aux.Data
	}
	// Browsers produce data URLs; providers want the media type and the payload apart.
	if rest, ok := strings.CutPrefix(b.DataB64, "data:"); ok {
		if meta, payload, ok := strings.Cut(rest, ";base64,"); ok {
			b.DataB64 = payload
			if b.MimeType == "" {
				b.MimeType = meta
			}
		}
	}
	return nil
}

type Message struct {
	Role          string         `json:"role"` // "user" | "assistant" | "tool"
	Content       string         `json:"content"`
	Thinking      string         `json:"thinking,omitempty"`
	Images        []ImageBlock   `json:"images,omitempty"`
	ToolCalls     []ToolCall     `json:"toolCalls,omitempty"`
	ToolCallID    string         `json:"toolCallId,omitempty"`
	ToolName      string         `json:"toolName,omitempty"`
	ProviderParts []ProviderPart `json:"providerParts,omitempty"`
}

type ToolSchema struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

type Usage struct {
	InputTokens      int `json:"inputTokens"`
	OutputTokens     int `json:"outputTokens"`
	CacheReadTokens  int `json:"cacheReadTokens"`
	CacheWriteTokens int `json:"cacheWriteTokens"`
}

type StreamEvent struct {
	Type         string        `json:"type"` // "thinking-delta" | "text-delta" | "tool-call" | "provider-part" | "usage" | "notice" | "done"
	Delta        string        `json:"delta,omitempty"`
	ToolCall     *ToolCall     `json:"toolCall,omitempty"`
	ProviderPart *ProviderPart `json:"providerPart,omitempty"`
	Usage        *Usage        `json:"usage,omitempty"`
	StopReason   string        `json:"stopReason,omitempty"`
	RouteUsed    string        `json:"routeUsed,omitempty"`
}

type StreamRequest struct {
	Route           string       `json:"route"` // "provider/model", e.g. "anthropic/claude-sonnet-4-6"
	SystemPrompt    string       `json:"systemPrompt"`
	Messages        []Message    `json:"messages"`
	Tools           []ToolSchema `json:"tools,omitempty"`
	MaxTokens       int          `json:"maxTokens,omitempty"`
	ReasoningEffort string       `json:"reasoningEffort,omitempty"` // "" | "none" | "low" | "medium" | "high" | "xhigh" | "max"
	JSONMode        bool         `json:"jsonMode,omitempty"`
	SessionID       string       `json:"sessionId,omitempty"`
	ProjectID       string       `json:"projectId,omitempty"`
}

type CompleteResult struct {
	Text          string
	Thinking      string
	ToolCalls     []ToolCall
	ProviderParts []ProviderPart
	Usage         Usage
	StopReason    string
	RouteUsed     string
	// EffortIgnored is true when the provider refused the selected effort and ran without it.
	EffortIgnored bool
}

type ProviderConfig struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	Protocol   string `json:"protocol"` // "anthropic" | "openai-chat" | "openai-responses" | "gemini"
	BaseURL    string `json:"baseUrl"`
	SecretKey  string `json:"secretKey"` // Vault key name, e.g. "ANTHROPIC_API_KEY"
	DefaultMod string `json:"defaultModel"`
	Local      bool   `json:"local,omitempty"`
}

// ActiveTurnStart returns the message index right after the last user message.
// Because Nyx NEVER appends synthetic trailing user messages after tool results,
// every active-turn assistant step retains its sealed ProviderParts cleanly!
func ActiveTurnStart(messages []Message) int {
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role == "user" {
			return i + 1
		}
	}
	return 0
}

// EstimatePromptTokens returns a conservative token estimate for SpendHold sizing without
// reserving a 1,000,000-token worst-case context window.
func EstimatePromptTokens(req StreamRequest) int {
	bytes := len(req.SystemPrompt)
	for _, t := range req.Tools {
		raw, _ := json.Marshal(t)
		bytes += len(raw)
	}
	for _, m := range req.Messages {
		bytes += len(m.Content) + len(m.Thinking) + 16
		for _, tc := range m.ToolCalls {
			bytes += len(tc.Name) + len(tc.Arguments) + 12
		}
		for _, pp := range m.ProviderParts {
			bytes += len(pp.Raw)
		}
		// Count ~1100 tokens per attached multimodal image frame.
		bytes += len(m.Images) * 3300
	}
	// ~3 bytes per token is conservative for mixed English/Chinese/code; add 1.25x safety margin.
	est := (bytes/3 + 64) * 5 / 4
	if est < 128 {
		est = 128
	}
	return est
}
