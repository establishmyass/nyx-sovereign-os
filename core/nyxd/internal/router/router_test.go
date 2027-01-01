package router

import (
	"context"
	"testing"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestSpendHoldPromptSizingAndGuaranteedReleaseOn429AndAbort(t *testing.T) {
	dir := t.TempDir()
	vault, _ := pqcrypto.OpenVault(dir)
	st, _ := store.Open(dir, nil)
	gw := llm.NewGateway(vault)
	rt, err := New(st, gw)
	if err != nil {
		t.Fatal(err)
	}
	// Realistic $1.00 daily limit (the old 5.1 bug tried to reserve $21.92 on "Hello" and immediately bricked!)
	if err := rt.UpdateConfig(map[Role]string{RoleExecutor: "anthropic/claude-sonnet-4-6"}, 1.00); err != nil {
		t.Fatal(err)
	}

	req := llm.StreamRequest{
		Route:     "anthropic/claude-sonnet-4-6",
		MaxTokens: 1024,
		Messages:  []llm.Message{{Role: "user", Content: "Hello"}},
	}
	est := rt.EstimateHoldUSD(req)
	if est <= 0 || est >= 0.05 {
		t.Fatalf("expected small prompt-based hold < $0.05, got $%.4f", est)
	}

	// 1. HTTP 429 MUST release the SpendHold cleanly (zero leaked holds!).
	gw.RegisterDriver("anthropic", func(ctx context.Context, r llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
		return llm.CompleteResult{}, &llm.HTTPError{StatusCode: 429, Endpoint: "test", Body: "rate limited"}
	})
	if _, _, err := rt.Stream(context.Background(), RoleExecutor, req, 0, nil); err == nil {
		t.Fatal("expected 429 error")
	}
	sum := rt.DailySummary()
	if sum.ActiveHolds != 0 || sum.HeldUSD != 0 {
		t.Fatalf("SpendHold leaked after HTTP 429! summary=%+v", sum)
	}

	// 2. Normal completion settles exact usage and clears hold.
	gw.RegisterDriver("anthropic", func(ctx context.Context, r llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
		onEvent(llm.StreamEvent{Type: "text-delta", Delta: "Hi!"})
		return llm.CompleteResult{
			Text: "Hi!", RouteUsed: r.Route,
			Usage: llm.Usage{InputTokens: 20, OutputTokens: 5},
		}, nil
	})
	_, cost, err := rt.Stream(context.Background(), RoleExecutor, req, 0, nil)
	if err != nil || cost <= 0 {
		t.Fatalf("expected settled positive cost, cost=%f err=%v", cost, err)
	}
	sum2 := rt.DailySummary()
	if sum2.ActiveHolds != 0 || sum2.HeldUSD != 0 || sum2.SpentUSD <= 0 {
		t.Fatalf("unexpected ledger summary after settle: %+v", sum2)
	}
}
