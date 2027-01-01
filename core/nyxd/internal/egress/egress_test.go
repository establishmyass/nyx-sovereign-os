package egress

import (
	"context"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestDualStackLocalhostListenerAndScopeAllowlist(t *testing.T) {
	// Must succeed even on dual-stack hosts where /etc/hosts has both 127.0.0.1 and ::1 for localhost!
	r, err := New("localhost:0", nil)
	if err != nil {
		t.Fatalf("failed to open egress on localhost:0: %v", err)
	}
	defer r.Close()

	// Start a local test HTTP server acting as an authorized private lab target.
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_, _ = io.WriteString(w, "TARGET_REACHED")
	}))
	defer targetSrv.Close()
	u, _ := url.Parse(targetSrv.URL)

	// Issue a scope ONLY for targetSrv's IP.
	proxyRaw, _, err := r.IssueScope("task-sec-1", []string{u.Hostname()}, "", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	proxyU, _ := url.Parse(proxyRaw)
	client := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(proxyU)},
		Timeout:   5 * time.Second,
	}

	// 1. Authorized target MUST succeed.
	resp, err := client.Get(targetSrv.URL)
	if err != nil {
		t.Fatalf("authorized target failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != "TARGET_REACHED" {
		t.Fatalf("unexpected response: %d %q", resp.StatusCode, body)
	}

	// 2. Unauthorized external host MUST be blocked (403 fail-closed).
	resp2, err := client.Get("http://unauthorized.example.com/")
	if err == nil {
		_ = resp2.Body.Close()
		if resp2.StatusCode != http.StatusForbidden {
			t.Fatalf("unauthorized target should be 403, got %d", resp2.StatusCode)
		}
	}

	// 3. Cloud IMDS (169.254.169.254) MUST be blocked by SafeExternalClient SSRF guard.
	safe := NewSafeExternalClient(2 * time.Second)
	if _, err := safe.Get("http://169.254.169.254/latest/meta-data/"); err == nil || !strings.Contains(err.Error(), "ssrf guard") {
		t.Fatalf("expected SSRF block on IMDS, got: %v", err)
	}

	// 4. Fail-closed when assigned upstream proxy is unreachable (never fall back direct!).
	_ = r.SetProxy(UpstreamProxy{Name: "dead-proxy", Kind: "socks5", Host: "127.0.0.1", Port: 1})
	proxyDeadRaw, _, err := r.IssueScope("task-sec-2", []string{u.Hostname()}, "dead-proxy", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	proxyDeadU, _ := url.Parse(proxyDeadRaw)
	deadClient := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(proxyDeadU)},
		Timeout:   5 * time.Second,
	}
	resp3, err := deadClient.Get(targetSrv.URL)
	if err == nil {
		b3, _ := io.ReadAll(resp3.Body)
		_ = resp3.Body.Close()
		if resp3.StatusCode == 200 {
			t.Fatalf("FAIL-OPEN BUG: dead proxy fell back to direct connection! body=%q", b3)
		}
	}
}

func TestKokoroOutboundPolicySelectiveFailClosedAndMockConnect(t *testing.T) {
	dir := t.TempDir()
	signer, err := pqcrypto.LoadOrCreateSigner(filepath.Join(dir, ".identity.mldsa87"))
	if err != nil {
		t.Fatal(err)
	}
	vault, err := pqcrypto.OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	r, err := New("127.0.0.1:0", st)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	r.SetVault(vault)

	// 1. Default policy is disabled with AI + high-risk presets preselected and UDP blocked.
	def := r.GetOutboundPolicy()
	if def.Enabled || !def.BlockUDP || len(def.Presets) != 2 || def.PasswordSet {
		t.Fatalf("unexpected default outbound policy: %+v", def)
	}
	if r.ShouldProxyHost("api.openai.com") {
		t.Fatal("disabled outbound policy must not proxy")
	}

	// 2. Enable selective policy against a dead proxy and verify fail-closed + UDP block + domain matching.
	pol, err := r.SaveOutboundPolicy(OutboundPolicy{
		Enabled:       true,
		Mode:          "selective",
		Protocol:      "http",
		Host:          "127.0.0.1",
		Port:          1,
		Username:      "nyx-user",
		Presets:       []string{"preset:ai", "preset:high-risk"},
		CustomDomains: []string{"*.custom-ai.example"},
		BypassDomains: []string{"bypass.openai.com"},
		BlockUDP:      true,
	}, "super-secret-proxy-pass", false)
	if err != nil {
		t.Fatal(err)
	}
	if !pol.PasswordSet {
		t.Fatal("expected PasswordSet=true after Vault seal")
	}
	if !r.ShouldProxyHost("api.openai.com") || !r.ShouldProxyHost("api.anthropic.com") || !r.ShouldProxyHost("api.x.ai") || !r.ShouldProxyHost("antigravity.google") {
		t.Fatal("expected preset:ai domains to match")
	}
	if !r.ShouldProxyHost("challenges.cloudflare.com") || !r.ShouldProxyHost("sub.custom-ai.example") {
		t.Fatal("expected preset:high-risk and custom wildcard domain to match")
	}
	if r.ShouldProxyHost("bypass.openai.com") || r.ShouldProxyHost("127.0.0.1") || r.ShouldProxyHost("example.org") {
		t.Fatal("expected bypass, loopback, and non-matching domains to stay direct")
	}
	if _, err := r.SmartDialContext(context.Background(), "udp", "1.1.1.1:443"); err == nil || !strings.Contains(err.Error(), "UDP/QUIC blocked") {
		t.Fatalf("expected UDP/QUIC block, got: %v", err)
	}
	if _, err := r.SmartDialContext(context.Background(), "tcp", "api.openai.com:443"); err == nil || !strings.Contains(err.Error(), "fail-closed") {
		t.Fatalf("expected fail-closed on dead proxy, got: %v", err)
	}

	// 3. Verify mock authenticated upstream HTTP CONNECT proxy with Vault-sealed password + SmartProxyURL + TestOutboundProxy.
	var gotAuth atomic.Bool
	var gotTarget atomic.Value
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ip":"203.0.113.42","country":"AT","city":"Vienna","org":"Clean Residential ISP"}`)
	}))
	defer backend.Close()
	backendU, _ := url.Parse(backend.URL)

	expectedAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("nyx-user:super-secret-proxy-pass"))
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodConnect {
			http.Error(w, "connect only", http.StatusMethodNotAllowed)
			return
		}
		if req.Header.Get("Proxy-Authorization") != expectedAuth {
			http.Error(w, "bad proxy auth", http.StatusProxyAuthRequired)
			return
		}
		gotAuth.Store(true)
		gotTarget.Store(req.Host)

		// Redirect tunnel to our local mock backend server for deterministic offline test!
		upConn, err := net.DialTimeout("tcp", backendU.Host, 3*time.Second)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		hj := w.(http.Hijacker)
		cConn, _, err := hj.Hijack()
		if err != nil {
			_ = upConn.Close()
			return
		}
		_, _ = io.WriteString(cConn, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go func() { _, _ = io.Copy(upConn, cConn); _ = upConn.Close() }()
		go func() { _, _ = io.Copy(cConn, upConn); _ = cConn.Close() }()
	}))
	defer mockUpstream.Close()

	mockU, _ := url.Parse(mockUpstream.URL)
	mockPort, _ := strconv.Atoi(mockU.Port())
	_, err = r.SaveOutboundPolicy(OutboundPolicy{
		Enabled:       true,
		Mode:          "selective",
		Protocol:      "http",
		Host:          mockU.Hostname(),
		Port:          mockPort,
		Username:      "nyx-user",
		Presets:       []string{"preset:ai", "preset:high-risk"},
		CustomDomains: []string{"api.openai.com"},
		BlockUDP:      true,
	}, "", false) // Keep existing Vault password without resending!
	if err != nil {
		t.Fatal(err)
	}

	// Verify loopback SmartProxyURL routes api.openai.com through our authenticated upstream!
	smartU, err := url.Parse(r.SmartProxyURL())
	if err != nil || smartU.Host == "" {
		t.Fatalf("invalid SmartProxyURL: %q %v", r.SmartProxyURL(), err)
	}
	client := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(smartU)},
		Timeout:   5 * time.Second,
	}
	resp, err := client.Get("http://api.openai.com/v1/test")
	if err != nil {
		t.Fatalf("smart proxy request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), "203.0.113.42") || !gotAuth.Load() {
		t.Fatalf("unexpected smart proxy response: status=%d auth=%v target=%v body=%q", resp.StatusCode, gotAuth.Load(), gotTarget.Load(), body)
	}

	// Verify TestOutboundProxy returns parsed clean exit IP.
	r.mu.Lock()
	r.testProbeURL = "http://ipinfo.io/json"
	r.mu.Unlock()
	probe := r.TestOutboundProxy(context.Background())
	if !probe.OK || probe.IP != "203.0.113.42" || probe.Country != "AT" {
		t.Fatalf("unexpected proxy test result: %+v", probe)
	}

	// Verify BrowserProxyURL routes non-preset domains (like browserleaks.com) through upstream even in selective mode!
	browserU, err := url.Parse(r.BrowserProxyURL())
	if err != nil || browserU.Host == "" {
		t.Fatalf("invalid BrowserProxyURL: %q %v", r.BrowserProxyURL(), err)
	}
	if r.ShouldProxyHost("browserleaks.com") {
		t.Fatal("sanity: browserleaks.com should not be in selective presets")
	}
	bClient := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(browserU)},
		Timeout:   5 * time.Second,
	}
	bResp, err := bClient.Get("http://browserleaks.com/canvas")
	if err != nil {
		t.Fatalf("browser proxy failed to route non-preset domain through upstream: %v", err)
	}
	bBody, _ := io.ReadAll(bResp.Body)
	_ = bResp.Body.Close()
	if bResp.StatusCode != 200 || !strings.Contains(string(bBody), "203.0.113.42") {
		t.Fatalf("browser proxy did not traverse upstream for non-preset site: status=%d body=%q", bResp.StatusCode, bBody)
	}
	// Browser proxy MUST still block IMDS 169.254.169.254 even when outbound proxy is active!
	if _, err := r.BrowserDialContext(context.Background(), "tcp", "169.254.169.254:80"); err == nil || !strings.Contains(err.Error(), "ssrf guard") {
		t.Fatalf("expected BrowserDialContext to block IMDS, got: %v", err)
	}

	// Verify Reload preserves policy without leaking password into JSON file.
	if err := r.Reload(); err != nil {
		t.Fatal(err)
	}
	reloaded := r.GetOutboundPolicy()
	if !reloaded.Enabled || !reloaded.PasswordSet || reloaded.Port != mockPort {
		t.Fatalf("reload lost state: %+v", reloaded)
	}
}
