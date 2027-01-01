package llm

import (
	"os"
	"path/filepath"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestOwnProvidersSurviveARestart(t *testing.T) {
	dir := t.TempDir()
	vault, _ := pqcrypto.OpenVault(dir)
	open := func() *Gateway {
		st, err := store.Open(dir, nil)
		if err != nil {
			t.Fatal(err)
		}
		g := NewGateway(vault)
		g.SetStore(st)
		return g
	}
	g := open()
	for _, p := range []ProviderConfig{
		{ID: "mine", Protocol: "openai-chat", BaseURL: "https://llm.example/v1", DefaultMod: "m"},
		{ID: "local", Protocol: "openai-chat", BaseURL: "http://127.0.0.1:9999/v1", Local: true},
	} {
		if err := g.SetProvider(p); err != nil {
			t.Fatal(err)
		}
	}
	g = open()
	if g.providers["mine"].BaseURL != "https://llm.example/v1" || g.providers["local"].BaseURL != "http://127.0.0.1:9999/v1" {
		t.Fatalf("providers lost after a restart: %+v", g.providers)
	}
	if g.providers["anthropic"].BaseURL == "" {
		t.Fatal("built-in providers are missing")
	}
	path := filepath.Join(dir, "state", providersFile)
	_ = os.WriteFile(path, []byte("{broken"), 0o600)
	g = open()
	if err := g.SetProvider(ProviderConfig{ID: "x", BaseURL: "https://x.example"}); err == nil {
		t.Fatal("an unreadable provider list was overwritten")
	}
	if raw, _ := os.ReadFile(path); string(raw) != "{broken" {
		t.Fatal("damaged file changed")
	}
}
