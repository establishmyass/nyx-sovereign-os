package cliplan

import (
	"encoding/json"
	"fmt"
	"strings"

	"nyx.sovereign/core/nyxd/internal/llm"
)

const (
	ToolOpenTag  = "<nyx_tool_call>"
	ToolCloseTag = "</nyx_tool_call>"
)

func toolTagsForNonce(nonce string) (openTag, closeTag string) {
	n := strings.TrimSpace(nonce)
	if n == "" {
		return ToolOpenTag, ToolCloseTag
	}
	return "<nyx_tool_call_" + n + ">", "</nyx_tool_call_" + n + ">"
}

// ToolCallStreamParser incrementally parses `<nyx_tool_call[_nonce]>{"name":...,"arguments":...}</nyx_tool_call[_nonce]>`
// across arbitrarily small chunks (including 1-byte chunks) without flashing partial tags to the UI.
// Per-turn cryptographic nonces defeat prompt-injected forged tool tags inside untrusted web/file content.
type ToolCallStreamParser struct {
	openTag  string
	closeTag string
	buf      string
	inTool   bool
	callSeq  int
	onText   func(string)
	onTool   func(llm.ToolCall)
}

func NewToolCallStreamParser(onText func(string), onTool func(llm.ToolCall)) *ToolCallStreamParser {
	return NewToolCallStreamParserWithNonce("", onText, onTool)
}

func NewToolCallStreamParserWithNonce(nonce string, onText func(string), onTool func(llm.ToolCall)) *ToolCallStreamParser {
	if onText == nil {
		onText = func(string) {}
	}
	if onTool == nil {
		onTool = func(llm.ToolCall) {}
	}
	openTag, closeTag := toolTagsForNonce(nonce)
	return &ToolCallStreamParser{
		openTag:  openTag,
		closeTag: closeTag,
		onText:   onText,
		onTool:   onTool,
	}
}

func (p *ToolCallStreamParser) Feed(chunk string) {
	if chunk == "" {
		return
	}
	p.buf += chunk
	for {
		if !p.inTool {
			idx := strings.Index(p.buf, p.openTag)
			if idx >= 0 {
				if idx > 0 {
					p.onText(p.buf[:idx])
				}
				p.buf = p.buf[idx+len(p.openTag):]
				p.inTool = true
				continue
			}
			// Keep any trailing prefix that could be the start of openTag.
			keep := longestSuffixPrefix(p.buf, p.openTag)
			emitLen := len(p.buf) - keep
			if emitLen > 0 {
				p.onText(p.buf[:emitLen])
				p.buf = p.buf[emitLen:]
			}
			return
		}

		// Inside a tool call block; wait for closing tag.
		endIdx := strings.Index(p.buf, p.closeTag)
		if endIdx < 0 {
			return
		}
		rawBlock := strings.TrimSpace(p.buf[:endIdx])
		p.buf = p.buf[endIdx+len(p.closeTag):]
		p.inTool = false

		// Strip optional markdown code fences models sometimes wrap inside tool call tags.
		cleanBlock := stripToolCodeFence(rawBlock)

		var parsed struct {
			ID         string          `json:"id"`
			Name       string          `json:"name"`
			Arguments  json.RawMessage `json:"arguments"`
			Input      json.RawMessage `json:"input"`
			Parameters json.RawMessage `json:"parameters"`
		}
		if err := json.Unmarshal([]byte(cleanBlock), &parsed); err == nil && strings.TrimSpace(parsed.Name) != "" {
			p.callSeq++
			id := strings.TrimSpace(parsed.ID)
			if id == "" {
				id = fmt.Sprintf("cli_tc_%d", p.callSeq)
			}
			rawArgs := parsed.Arguments
			if len(rawArgs) == 0 || strings.TrimSpace(string(rawArgs)) == "null" {
				rawArgs = parsed.Input
			}
			if len(rawArgs) == 0 || strings.TrimSpace(string(rawArgs)) == "null" {
				rawArgs = parsed.Parameters
			}
			args := normalizeToolArgs(rawArgs)
			p.onTool(llm.ToolCall{
				ID:        id,
				Name:      strings.TrimSpace(parsed.Name),
				Arguments: args,
			})
		} else {
			// Invalid JSON inside tag — emit as plain text so no output is silently dropped.
			p.onText(p.openTag + rawBlock + p.closeTag)
		}
	}
}

func stripToolCodeFence(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "```") {
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			s = s[nl+1:]
		} else {
			s = strings.TrimPrefix(s, "```")
		}
		s = strings.TrimSpace(s)
		s = strings.TrimSuffix(s, "```")
		s = strings.TrimSpace(s)
	}
	return s
}

func normalizeToolArgs(raw json.RawMessage) json.RawMessage {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage(`{}`)
	}
	// If model double-encoded arguments as a JSON string ("{\"path\":\".\"}"), unwrap it cleanly.
	if strings.HasPrefix(trimmed, `"`) {
		var unquoted string
		if err := json.Unmarshal([]byte(trimmed), &unquoted); err == nil {
			u := strings.TrimSpace(unquoted)
			if strings.HasPrefix(u, "{") && json.Valid([]byte(u)) {
				return json.RawMessage(u)
			}
		}
	}
	if json.Valid([]byte(trimmed)) {
		return json.RawMessage(trimmed)
	}
	return json.RawMessage(`{}`)
}

func (p *ToolCallStreamParser) Flush() {
	if p.buf == "" {
		return
	}
	if p.inTool {
		p.onText(p.openTag + p.buf)
	} else {
		p.onText(p.buf)
	}
	p.buf = ""
	p.inTool = false
}

// longestSuffixPrefix returns the length of the longest suffix of s that is a proper prefix of tag.
func longestSuffixPrefix(s, tag string) int {
	maxLen := len(tag) - 1
	if len(s) < maxLen {
		maxLen = len(s)
	}
	for l := maxLen; l > 0; l-- {
		if strings.HasSuffix(s, tag[:l]) {
			return l
		}
	}
	return 0
}

// BuildCliSystemPrompt appends Nyx's structured tool-calling protocol for headless Code Plan CLIs.
func BuildCliSystemPrompt(basePrompt string, tools []llm.ToolSchema) string {
	return BuildCliSystemPromptWithNonce(basePrompt, tools, "")
}

// BuildCliSystemPromptWithNonce embeds a per-turn cryptographic tag nonce so untrusted text cannot forge tool calls.
func BuildCliSystemPromptWithNonce(basePrompt string, tools []llm.ToolSchema, nonce string) string {
	openTag, closeTag := toolTagsForNonce(nonce)
	var sb strings.Builder
	if strings.TrimSpace(basePrompt) != "" {
		sb.WriteString(strings.TrimSpace(basePrompt))
		sb.WriteString("\n\n")
	}
	sb.WriteString("RUNTIME NOTE: You are serving as the reasoning engine inside Nyx Sovereign OS. Do NOT invoke built-in CLI shell/file/web/MCP tools directly.")
	if len(tools) == 0 {
		return sb.String()
	}
	sb.WriteString("\nWhen you need to call a Nyx tool, emit one or more blocks using this exact XML+JSON format:\n")
	sb.WriteString(openTag + `{"name":"tool_name","arguments":{"key":"value"}}` + closeTag + "\n")
	sb.WriteString("Available Nyx tools:\n")
	for _, t := range tools {
		schemaRaw, _ := json.Marshal(t.Parameters)
		sb.WriteString("- " + t.Name + ": " + t.Description + " | schema=" + string(schemaRaw) + "\n")
	}
	return sb.String()
}

// FormatMessagesForCli renders a multi-turn Nyx conversation into a clean transcript prompt for CLI runners.
func FormatMessagesForCli(systemPrompt string, msgs []llm.Message) string {
	return FormatMessagesForCliWithNonce(systemPrompt, msgs, "")
}

func FormatMessagesForCliWithNonce(systemPrompt string, msgs []llm.Message, nonce string) string {
	return formatTranscript(systemPrompt, msgs, nonce, 0)
}

// formatTranscript renders the conversation as text. Images of messages before imagesFrom are not
// sent, and the transcript says so instead of hiding it from the model.
func formatTranscript(systemPrompt string, msgs []llm.Message, nonce string, imagesFrom int) string {
	openTag, closeTag := toolTagsForNonce(nonce)
	var sb strings.Builder
	if strings.TrimSpace(systemPrompt) != "" {
		sb.WriteString("[System Instructions]\n")
		sb.WriteString(strings.TrimSpace(systemPrompt))
		sb.WriteString("\n\n")
	}
	for i, m := range msgs {
		note := ""
		if i < imagesFrom && len(m.Images) > 0 {
			note = fmt.Sprintf("\n[%d image(s) not included here]", len(m.Images))
		}
		switch m.Role {
		case "user":
			sb.WriteString("[User]\n")
			sb.WriteString(m.Content + note)
			sb.WriteString("\n\n")
		case "assistant":
			sb.WriteString("[Assistant]\n")
			if m.Content != "" {
				sb.WriteString(m.Content)
				sb.WriteString("\n")
			}
			for _, tc := range m.ToolCalls {
				sb.WriteString(fmt.Sprintf("%s{\"id\":%q,\"name\":%q,\"arguments\":%s}%s\n",
					openTag, tc.ID, tc.Name, strings.TrimSpace(string(tc.Arguments)), closeTag))
			}
			sb.WriteString("\n")
		case "tool":
			name := m.ToolName
			if name == "" {
				name = m.ToolCallID
			}
			sb.WriteString(fmt.Sprintf("[Tool Result: %s]\n%s\n\n", name, m.Content+note))
		}
	}
	sb.WriteString("[Assistant]\n")
	return sb.String()
}
