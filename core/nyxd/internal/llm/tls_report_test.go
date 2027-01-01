package llm

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

func TestProviderListReportsNegotiatedKeyExchange(t *testing.T) {
	for _, tc := range []struct {
		curve tls.CurveID
		pq    bool
	}{{tls.X25519MLKEM768, true}, {tls.X25519, false}} {
		srv := httptest.NewUnstartedServer(http.NotFoundHandler())
		srv.TLS = &tls.Config{MinVersion: tls.VersionTLS13, CurvePreferences: []tls.CurveID{tc.curve}}
		srv.StartTLS()
		defer srv.Close()

		vault, err := pqcrypto.OpenVault(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		gw := NewGateway(vault)
		if err := gw.SetProvider(ProviderConfig{ID: "p", Protocol: "openai-chat", BaseURL: srv.URL, Local: true}); err != nil {
			t.Fatal(err)
		}
		entry := func() map[string]any {
			for _, p := range gw.ListProviders() {
				if p["id"] == "p" {
					return p
				}
			}
			t.Fatal("provider missing")
			return nil
		}
		if got := entry()["tlsGroup"]; got != "" {
			t.Errorf("group reported before any connection: %v", got)
		}
		// The client offers the same groups as production; only the test certificate is trusted.
		cfg := pqcrypto.ClientTLSConfig()
		cfg.RootCAs = srv.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs
		client := &http.Client{Transport: gw.tls.wrap(&http.Transport{TLSClientConfig: cfg})}
		resp, err := client.Get(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if p := entry(); p["tlsGroup"] != tc.curve.String() || p["tlsPostQuantum"] != tc.pq {
			t.Errorf("negotiated %v, reported %v (post-quantum %v)", tc.curve, p["tlsGroup"], p["tlsPostQuantum"])
		}
	}
}
