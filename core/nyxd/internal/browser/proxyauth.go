package browser

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"sync"
	"time"
)

// proxyAuth answers HTTP proxy challenges from Nyx's own loopback proxy over CDP. Chromium has no
// command-line flag for proxy credentials. With the Fetch domain enabled every request is paused and
// has to be continued here.
type proxyAuth struct {
	host, user, secret string
	mu                 sync.Mutex
	tried              map[string]bool
}

// newProxyAuth returns nil when there is nothing to authenticate: no secret, no proxy, or a profile
// that uses its own proxy (which must never see Nyx's secret).
func newProxyAuth(prof FingerprintProfile, proxyServer, user, secret string) *proxyAuth {
	if secret == "" || strings.TrimSpace(prof.CustomProxy) != "" {
		return nil
	}
	u, err := url.Parse(proxyServer)
	if err != nil || u.Host == "" {
		return nil
	}
	return &proxyAuth{host: u.Host, user: user, secret: secret, tried: make(map[string]bool)}
}

func (a *proxyAuth) handle(c *cdpClient, method string, params json.RawMessage) {
	if a == nil {
		return
	}
	var ev struct {
		RequestID string `json:"requestId"`
		Challenge struct {
			Source string `json:"source"`
			Origin string `json:"origin"`
		} `json:"authChallenge"`
	}
	if json.Unmarshal(params, &ev) != nil || ev.RequestID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if method == "Fetch.requestPaused" {
		_ = c.Call(ctx, "Fetch.continueRequest", map[string]any{"requestId": ev.RequestID}, nil)
		return
	}
	resp := map[string]any{"response": "Default"}
	if o, err := url.Parse(ev.Challenge.Origin); err == nil && ev.Challenge.Source == "Proxy" && o.Host == a.host {
		a.mu.Lock()
		again := a.tried[ev.RequestID]
		if len(a.tried) > 4096 {
			a.tried = make(map[string]bool)
		}
		a.tried[ev.RequestID] = true
		a.mu.Unlock()
		if again {
			resp = map[string]any{"response": "CancelAuth"} // wrong secret: fail instead of looping
		} else {
			resp = map[string]any{"response": "ProvideCredentials", "username": a.user, "password": a.secret}
		}
	}
	_ = c.Call(ctx, "Fetch.continueWithAuth", map[string]any{"requestId": ev.RequestID, "authChallengeResponse": resp}, nil)
}
