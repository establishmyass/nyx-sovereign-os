package llm

import "strings"

// anthropicThinking returns the thinking and output_config values for a request, and the smallest
// max_tokens that leaves room for an answer after thinking. Nil values are left out of the request.
//
// Checked against the Anthropic model documentation in December 2026:
//   - Since Claude 4.6 thinking is adaptive and output_config.effort controls its depth.
//     budget_tokens is an error on 4.7 and later. Older models know only budget_tokens.
//   - Claude Fable, Claude Opus 5.5 and later, and Claude Sonnet 5.5 and later always think and
//     reject {"type":"disabled"}. Their lowest setting is effort "low".
//   - Claude Opus 4.6 and Claude Sonnet 4.6 know every effort level except "xhigh".
//
// Unknown models get the current format, so a new release works without a change here.
func anthropicThinking(model, effort string, historyHasThinking bool) (thinking, outputConfig map[string]any, minTokens int) {
	id := claudeModelID(model)
	budgets := map[string]int{"low": 2048, "medium": 4096, "high": 10000, "xhigh": 16000, "max": 24000}

	if usesThinkingBudget(id) {
		// These models do not think unless asked. They also reject thinking when an assistant step
		// of the running tool loop has no thinking block.
		budget, ok := budgets[effort]
		if !ok || !historyHasThinking {
			return nil, nil, 0
		}
		return map[string]any{"type": "enabled", "budget_tokens": budget}, nil, budget + 4096
	}

	is := func(names ...string) bool {
		for _, n := range names {
			if id == n || strings.HasPrefix(id, n+"-20") {
				return true
			}
		}
		return false
	}
	thinksOnlyWhenAsked := is("claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-7", "claude-opus-4-8")
	adaptive := map[string]any{"type": "adaptive", "display": "summarized"}

	switch effort {
	case "":
		// Provider default. Models that think by default hide it unless a summary is requested.
		if thinksOnlyWhenAsked || !strings.HasPrefix(id, "claude-") {
			return nil, nil, 0
		}
		return adaptive, nil, 0
	case "none":
		switch {
		case thinksOnlyWhenAsked:
			return nil, nil, 0
		case is("claude-sonnet-5", "claude-haiku-5-5"):
			return map[string]any{"type": "disabled"}, nil, 0
		}
		// The rest cannot switch thinking off, or (Claude Opus 5) may write tool calls into its text
		// without it. Low effort without an explicit thinking block is the closest setting.
		return nil, map[string]any{"effort": "low"}, 0
	case "xhigh":
		if is("claude-opus-4-6", "claude-sonnet-4-6") {
			effort = "high"
		}
	}
	return adaptive, map[string]any{"effort": effort}, budgets[effort] + 4096
}

// claudeModelID removes the prefixes that gateways put in front of a model name and writes versions
// with dashes: "anthropic/claude-opus-4.6" becomes "claude-opus-4-6".
func claudeModelID(model string) string {
	id := strings.ToLower(strings.TrimSpace(model))
	if i := strings.Index(id, "claude-"); i > 0 {
		id = id[i:]
	}
	return strings.NewReplacer(".", "-", "@", "-").Replace(id)
}

func usesThinkingBudget(id string) bool {
	for _, exact := range []string{"claude-opus-4", "claude-sonnet-4"} {
		if id == exact || strings.HasPrefix(id, exact+"-20") {
			return true
		}
	}
	for _, old := range []string{
		"claude-2", "claude-3", "claude-instant",
		"claude-opus-4-0", "claude-opus-4-1", "claude-opus-4-5",
		"claude-sonnet-4-0", "claude-sonnet-4-5", "claude-haiku-4-5",
	} {
		if id == old || strings.HasPrefix(id, old+"-") {
			return true
		}
	}
	return false
}
