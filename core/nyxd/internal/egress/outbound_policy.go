package egress

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

const (
	OutboundPolicyFile    = "outbound_policy.json"
	OutboundProxyVaultKey = "OUTBOUND_PROXY_PASSWORD"
	defaultProbeURL       = "https://ipinfo.io/json"
)

// OutboundPolicy controls Kokoro-inspired selective/global outbound proxying for AI & high-risk traffic.
// Upstream proxy passwords are NEVER persisted in outbound_policy.json; they live exclusively in Vault v4-PQ.
type OutboundPolicy struct {
	Enabled          bool     `json:"enabled"`
	Mode             string   `json:"mode"`     // "selective" | "all"
	Protocol         string   `json:"protocol"` // "socks5" | "http" | "https"
	Host             string   `json:"host"`
	Port             int      `json:"port"`
	Username         string   `json:"username,omitempty"`
	PasswordSet      bool     `json:"passwordSet"`
	Presets          []string `json:"presets"`
	CustomDomains    []string `json:"customDomains,omitempty"`
	BypassDomains    []string `json:"bypassDomains,omitempty"`
	BlockUDP         bool     `json:"blockUdp"`
	LastExitIP       string   `json:"lastExitIp,omitempty"`
	LastExitCountry  string   `json:"lastExitCountry,omitempty"`
	LastExitTimezone string   `json:"lastExitTimezone,omitempty"`
	LastVerifiedAt   int64    `json:"lastVerifiedAt,omitempty"`
}

// PresetInfo describes a built-in Kokoro-inspired outbound routing domain preset.
type PresetInfo struct {
	ID          string   `json:"id"`
	Label       string   `json:"label"`
	DomainCount int      `json:"domainCount"`
	Samples     []string `json:"samples"`
}

// ProxyTestResult reports the verified external exit IP observed through the configured upstream proxy.
type ProxyTestResult struct {
	OK        bool   `json:"ok"`
	IP        string `json:"ip,omitempty"`
	Country   string `json:"country,omitempty"`
	Timezone  string `json:"timezone,omitempty"`
	City      string `json:"city,omitempty"`
	Org       string `json:"org,omitempty"`
	LatencyMs int64  `json:"latencyMs"`
	Error     string `json:"error,omitempty"`
	// TLSGroup is the key exchange that the probe really negotiated, e.g. "X25519MLKEM768".
	TLSGroup string `json:"tlsGroup,omitempty"`
}

var builtinPresets = map[string][]string{
	"preset:ai": {
		// OpenAI / Codex
		"openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com",
		// Anthropic / Claude Code
		"anthropic.com", "claude.ai", "claude.com", "claudeusercontent.com",
		// xAI / Grok Build
		"x.ai", "grok.com",
		// Google Gemini / Antigravity
		"generativelanguage.googleapis.com", "ai.google.dev", "aistudio.google.com",
		"gemini.google.com", "antigravity.google", "accounts.google.com",
		"oauth2.googleapis.com", "storage.googleapis.com", "googleapis.com",
		// Multi-vendor AI APIs & inference endpoints
		"deepseek.com", "openrouter.ai", "perplexity.ai", "mistral.ai",
		"cohere.com", "groq.com", "huggingface.co", "together.xyz",
		"fireworks.ai", "poe.com", "githubcopilot.com", "copilot.github.com",
		"cursor.sh", "cursor.com",
	},
	"preset:high-risk": {
		// Anti-bot / WAF / Identity gateways
		"cloudflare.com", "challenges.cloudflare.com", "turnstile.com", "recaptcha.net",
		// Major tech, developer registries & social platforms sensitive to datacenter IPs
		"google.com", "gstatic.com", "youtube.com", "youtu.be", "googlevideo.com",
		"github.com", "githubusercontent.com", "npmjs.org", "registry.npmjs.org",
		"x.com", "twitter.com", "twimg.com", "t.co",
		"reddit.com", "redd.it", "linkedin.com", "instagram.com", "facebook.com",
		"tiktok.com", "discord.com", "discordapp.com",
		"amazon.com", "aws.amazon.com", "apple.com", "icloud.com",
		"microsoft.com", "live.com", "login.microsoftonline.com",
		"stripe.com", "paypal.com", "shopify.com", "binance.com", "coinbase.com", "kraken.com",
		// Exit IP diagnostic services
		"ipinfo.io", "ifconfig.me", "api.ipify.org",
	},
}

func DefaultOutboundPolicy() OutboundPolicy {
	return OutboundPolicy{
		Enabled:       false,
		Mode:          "selective",
		Protocol:      "socks5",
		Presets:       []string{"preset:ai", "preset:high-risk"},
		CustomDomains: []string{},
		BypassDomains: []string{},
		BlockUDP:      true,
	}
}

func AvailablePresets() []PresetInfo {
	return []PresetInfo{
		{
			ID:          "preset:ai",
			Label:       "AI APIs & Code Plans (OpenAI, Claude, Grok, Gemini, Antigravity)",
			DomainCount: len(builtinPresets["preset:ai"]),
			Samples:     []string{"openai.com", "anthropic.com", "claude.ai", "x.ai", "grok.com", "antigravity.google"},
		},
		{
			ID:          "preset:high-risk",
			Label:       "High Anti-Bot Risk Sites (Cloudflare, Google, GitHub, X, Reddit, Payments)",
			DomainCount: len(builtinPresets["preset:high-risk"]),
			Samples:     []string{"cloudflare.com", "google.com", "github.com", "x.com", "reddit.com", "stripe.com"},
		},
	}
}

func (r *Router) SetVault(v *pqcrypto.Vault) {
	r.mu.Lock()
	r.vault = v
	r.mu.Unlock()
}

// Reload refreshes the persisted outbound proxy policy from store (e.g., on boot or backup restore).
// When a stored policy exists but cannot be read, the owner may have required a proxy that is now
// unknown. The router then refuses external connections until a policy loads or the owner saves one.
func (r *Router) Reload() error {
	pol := DefaultOutboundPolicy()
	if r.store != nil {
		var saved OutboundPolicy
		ok, err := r.store.LoadJSONStrict(OutboundPolicyFile, &saved)
		if err != nil {
			r.mu.Lock()
			r.policyErr = "the saved outbound proxy policy cannot be read: " + err.Error()
			r.mu.Unlock()
			_, _ = r.store.AppendAudit("egress", "outbound_policy.load", OutboundPolicyFile, "error", err.Error())
			return err
		}
		if ok {
			pol = normalizeOutboundPolicy(saved)
		}
	}
	r.mu.Lock()
	r.outbound = pol
	r.policyErr = ""
	r.mu.Unlock()
	return nil
}

// PolicyError is non-empty while external connections are blocked because the saved outbound policy
// could not be read. Saving a policy clears it.
func (r *Router) PolicyError() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.policyErr
}

// activePolicy returns the policy that a dialer must follow, or an error when it is unknown.
func (r *Router) activePolicy() (OutboundPolicy, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.policyErr != "" {
		return OutboundPolicy{}, fmt.Errorf("egress fail-closed: %s; save the outbound proxy settings again to restore connections", r.policyErr)
	}
	return cloneOutboundPolicy(r.outbound), nil
}

func (r *Router) SmartProxyURL() string {
	if r.smartLn == nil {
		return ""
	}
	if r.localProxySecret != "" {
		return fmt.Sprintf("http://nyx-smart:%s@%s", r.localProxySecret, r.smartLn.Addr().String())
	}
	return "http://" + r.smartLn.Addr().String()
}

// AllTrafficProxyURL returns a per-boot authenticated loopback HTTP/CONNECT proxy that routes
// 100% of external destinations (including CLI telemetry/feature flags) through the owner's upstream proxy
// whenever outbound proxy is enabled, with remote DNS and zero direct VPS IP fallback.
func (r *Router) AllTrafficProxyURL() string {
	if r.allLn == nil {
		return ""
	}
	if r.localProxySecret != "" {
		return fmt.Sprintf("http://nyx-local:%s@%s", r.localProxySecret, r.allLn.Addr().String())
	}
	return "http://" + r.allLn.Addr().String()
}

// BrowserProxyURL returns a dedicated loopback proxy for the C++ Fingerprint AI Browser.
// Whenever outbound proxy is enabled, ALL browser traffic traverses the upstream proxy (remote DNS,
// zero direct VPS IP fallback) regardless of selective vs all mode, eliminating IP-vs-timezone leaks.
func (r *Router) BrowserProxyURL() string {
	if r.browserLn == nil {
		return ""
	}
	return "http://" + r.browserLn.Addr().String()
}

func (r *Router) IsOutboundEnabled() bool {
	pol, err := r.activePolicy()
	if err != nil {
		return true
	}
	return pol.Enabled && pol.Host != "" && pol.Port > 0
}

func (r *Router) GetOutboundPolicy() OutboundPolicy {
	r.mu.RLock()
	cp := cloneOutboundPolicy(r.outbound)
	v := r.vault
	r.mu.RUnlock()
	cp.PasswordSet = v != nil && v.Get(OutboundProxyVaultKey) != ""
	return cp
}

func (r *Router) SaveOutboundPolicy(in OutboundPolicy, plainPassword string, clearPassword bool) (OutboundPolicy, error) {
	pol := normalizeOutboundPolicy(in)
	if pol.Protocol != "socks5" && pol.Protocol != "http" && pol.Protocol != "https" {
		return OutboundPolicy{}, errors.New("egress: protocol must be socks5, http, or https")
	}
	if pol.Mode != "selective" && pol.Mode != "all" {
		return OutboundPolicy{}, errors.New("egress: mode must be selective or all")
	}
	if pol.Port < 0 || pol.Port > 65535 {
		return OutboundPolicy{}, errors.New("egress: port must be between 1 and 65535")
	}
	if pol.Enabled && (pol.Host == "" || pol.Port <= 0) {
		return OutboundPolicy{}, errors.New("egress: host and port are required when outbound proxy is enabled")
	}

	r.mu.Lock()
	v := r.vault
	prev := r.outbound
	r.mu.Unlock()

	if clearPassword && v != nil {
		if err := v.Delete(OutboundProxyVaultKey); err != nil {
			return OutboundPolicy{}, fmt.Errorf("egress: failed to clear proxy password: %w", err)
		}
	} else if plainPassword != "" {
		if v == nil {
			return OutboundPolicy{}, errors.New("egress: vault unavailable to seal proxy password")
		}
		if err := v.Set(OutboundProxyVaultKey, plainPassword); err != nil {
			return OutboundPolicy{}, fmt.Errorf("egress: failed to seal proxy password in vault: %w", err)
		}
	}

	if !pol.Enabled || pol.Host != prev.Host || pol.Port != prev.Port || pol.Protocol != prev.Protocol {
		pol.LastExitIP = ""
		pol.LastExitCountry = ""
		pol.LastExitTimezone = ""
		pol.LastVerifiedAt = 0
	} else {
		if pol.LastExitIP == "" {
			pol.LastExitIP = prev.LastExitIP
		}
		if pol.LastExitCountry == "" {
			pol.LastExitCountry = prev.LastExitCountry
		}
		if pol.LastExitTimezone == "" {
			pol.LastExitTimezone = prev.LastExitTimezone
		}
		if pol.LastVerifiedAt == 0 {
			pol.LastVerifiedAt = prev.LastVerifiedAt
		}
	}

	pol.PasswordSet = false // never stored as truth in JSON; always derived from Vault
	if r.store != nil {
		if err := r.store.SaveJSON(OutboundPolicyFile, pol); err != nil {
			return OutboundPolicy{}, err
		}
	}
	r.mu.Lock()
	r.outbound = cloneOutboundPolicy(pol)
	r.policyErr = ""
	r.mu.Unlock()

	if r.store != nil {
		status := "disabled"
		if pol.Enabled {
			status = fmt.Sprintf("enabled mode=%s %s://%s:%d presets=%s", pol.Mode, pol.Protocol, pol.Host, pol.Port, strings.Join(pol.Presets, ","))
		}
		_, _ = r.store.AppendAudit("owner", "egress.outbound_policy", pol.Host, "allowed", status)
	}
	return r.GetOutboundPolicy(), nil
}

func normalizeOutboundPolicy(p OutboundPolicy) OutboundPolicy {
	p.Mode = strings.ToLower(strings.TrimSpace(p.Mode))
	if p.Mode == "" {
		p.Mode = "selective"
	}
	p.Protocol = strings.ToLower(strings.TrimSpace(p.Protocol))
	if p.Protocol == "" {
		p.Protocol = "socks5"
	}
	p.Host = strings.TrimSpace(p.Host)
	p.Username = strings.TrimSpace(p.Username)

	seenPreset := make(map[string]bool)
	presets := make([]string, 0, len(p.Presets))
	for _, pr := range p.Presets {
		pr = strings.ToLower(strings.TrimSpace(pr))
		if _, ok := builtinPresets[pr]; ok && !seenPreset[pr] {
			seenPreset[pr] = true
			presets = append(presets, pr)
		}
	}
	p.Presets = presets
	p.CustomDomains = cleanDomainList(p.CustomDomains)
	p.BypassDomains = cleanDomainList(p.BypassDomains)
	return p
}

func cloneOutboundPolicy(p OutboundPolicy) OutboundPolicy {
	cp := p
	cp.Presets = append([]string(nil), p.Presets...)
	cp.CustomDomains = append([]string(nil), p.CustomDomains...)
	cp.BypassDomains = append([]string(nil), p.BypassDomains...)
	return cp
}

func cleanDomainList(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		d := normalizeDomainPattern(raw)
		if d == "" || seen[d] {
			continue
		}
		seen[d] = true
		out = append(out, d)
	}
	return out
}

func normalizeDomainPattern(raw string) string {
	d := strings.ToLower(strings.TrimSpace(raw))
	if d == "" {
		return ""
	}
	if strings.Contains(d, "://") {
		if u, err := url.Parse(d); err == nil && u.Hostname() != "" {
			d = strings.ToLower(u.Hostname())
		}
	}
	if i := strings.IndexByte(d, '/'); i >= 0 {
		d = d[:i]
	}
	if h, _, err := net.SplitHostPort(d); err == nil {
		d = h
	}
	d = strings.TrimPrefix(d, "*.")
	d = strings.TrimPrefix(d, ".")
	d = strings.TrimSuffix(d, ".")
	return d
}

func cleanTargetHost(host string) string {
	h := strings.TrimSpace(host)
	if splitH, _, err := net.SplitHostPort(h); err == nil {
		h = splitH
	}
	h = strings.Trim(h, "[]")
	h = strings.TrimSuffix(strings.ToLower(h), ".")
	return h
}

func isLoopbackHost(host string) bool {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Unmap().IsLoopback()
	}
	return false
}

func isBlockedInternalHostname(host string) bool {
	if isLoopbackHost(host) || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return true
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return IsBlockedPrivateIP(ip)
	}
	return false
}

func domainMatches(host, pattern string) bool {
	pat := normalizeDomainPattern(pattern)
	if host == "" || pat == "" {
		return false
	}
	return host == pat || strings.HasSuffix(host, "."+pat)
}

// ShouldProxyHost reports whether outbound traffic to host must traverse the owner's upstream proxy.
func (r *Router) ShouldProxyHost(host string) bool {
	clean := cleanTargetHost(host)
	if clean == "" || isLoopbackHost(clean) {
		return false
	}
	pol, err := r.activePolicy()
	if err != nil {
		return true
	}
	if !pol.Enabled || pol.Host == "" || pol.Port <= 0 {
		return false
	}
	for _, bypass := range pol.BypassDomains {
		if domainMatches(clean, bypass) {
			return false
		}
	}
	if pol.Mode == "all" {
		return true
	}
	for _, presetID := range pol.Presets {
		for _, d := range builtinPresets[presetID] {
			if domainMatches(clean, d) {
				return true
			}
		}
	}
	for _, custom := range pol.CustomDomains {
		if domainMatches(clean, custom) {
			return true
		}
	}
	return false
}

func (r *Router) upstreamFromOutbound() (UpstreamProxy, OutboundPolicy, error) {
	pol, err := r.activePolicy()
	if err != nil {
		return UpstreamProxy{}, pol, err
	}
	r.mu.RLock()
	v := r.vault
	r.mu.RUnlock()
	if pol.Host == "" || pol.Port <= 0 {
		return UpstreamProxy{}, pol, errors.New("egress fail-closed: outbound proxy host/port not configured")
	}
	pass := ""
	if v != nil {
		pass = v.Get(OutboundProxyVaultKey)
	}
	return UpstreamProxy{
		Name:     "outbound-policy",
		Kind:     pol.Protocol,
		Host:     pol.Host,
		Port:     pol.Port,
		User:     pol.Username,
		Password: pass,
	}, pol, nil
}

// SmartDialContext routes matching AI / high-risk domains through the configured upstream proxy (fail-closed),
// while allowing loopback connections (such as local Ollama/vLLM) to connect directly and blocking private/IMDS SSRF.
func (r *Router) SmartDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	if h, _, err := net.SplitHostPort(addr); err == nil && isLoopbackHost(cleanTargetHost(h)) && !strings.HasPrefix(strings.ToLower(network), "udp") {
		d := &net.Dialer{Timeout: 15 * time.Second}
		return d.DialContext(ctx, network, addr)
	}
	pol, err := r.activePolicy()
	if err != nil {
		return nil, err
	}
	if pol.Enabled && pol.BlockUDP && strings.HasPrefix(strings.ToLower(network), "udp") {
		return nil, errors.New("egress fail-closed: UDP/QUIC blocked by outbound proxy policy")
	}
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		return nil, fmt.Errorf("egress: invalid port %q", portStr)
	}
	clean := cleanTargetHost(host)
	if r.ShouldProxyHost(clean) {
		up, _, err := r.upstreamFromOutbound()
		if err != nil {
			return nil, err
		}
		// Fail-closed: NEVER fall back to direct VPS IP when outbound proxy is unreachable!
		return dialViaUpstream(ctx, up, clean, port)
	}
	if isBlockedInternalHostname(clean) {
		return nil, fmt.Errorf("ssrf guard: blocked internal/private/IMDS host %q", clean)
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", clean)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("ssrf guard: cannot resolve %s", clean)
	}
	for _, ip := range ips {
		if IsBlockedPrivateIP(ip) {
			return nil, fmt.Errorf("ssrf guard: blocked private/IMDS IP %s for host %s", ip.String(), clean)
		}
	}
	return dialFirstReachable(ctx, network, ips, port)
}

// LLMDialContext dials LLM API endpoints: loopback (Ollama/vLLM) connects directly; any external host
// traverses the owner's upstream proxy whenever OutboundPolicy.Enabled is true (even custom third-party
// BaseURLs outside preset:ai), unless explicitly listed in BypassDomains, and always blocks private/IMDS SSRF.
func (r *Router) LLMDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if isLoopbackHost(cleanTargetHost(host)) {
		d := &net.Dialer{Timeout: 15 * time.Second}
		return d.DialContext(ctx, network, addr)
	}
	return r.AllTrafficExternalDialContext(ctx, network, addr)
}

// SmartExternalDialContext enforces BOTH SSRF/private/IMDS blocking AND Kokoro fail-closed selective proxying.
// Used for web_fetch, AI Isolated Browser, and Code Plan CLIs.
func (r *Router) SmartExternalDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	pol, err := r.activePolicy()
	if err != nil {
		return nil, err
	}
	if pol.Enabled && pol.BlockUDP && strings.HasPrefix(strings.ToLower(network), "udp") {
		return nil, errors.New("egress fail-closed: UDP/QUIC blocked by outbound proxy policy")
	}
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		return nil, fmt.Errorf("egress: invalid port %q", portStr)
	}
	clean := cleanTargetHost(host)
	if isBlockedInternalHostname(clean) {
		return nil, fmt.Errorf("ssrf guard: blocked internal/private/IMDS host %q", clean)
	}
	if r.ShouldProxyHost(clean) {
		up, _, err := r.upstreamFromOutbound()
		if err != nil {
			return nil, err
		}
		// Resolve DNS remotely at the upstream proxy by passing clean hostname; fail-closed if proxy is down.
		return dialViaUpstream(ctx, up, clean, port)
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", clean)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("ssrf guard: cannot resolve %s", clean)
	}
	for _, ip := range ips {
		if IsBlockedPrivateIP(ip) {
			return nil, fmt.Errorf("ssrf guard: blocked private/IMDS IP %s for host %s", ip.String(), clean)
		}
	}
	return dialFirstReachable(ctx, network, ips, port)
}

// NewSmartExternalClient returns an SSRF-guarded TLS 1.3 HTTP client honoring OutboundPolicy.
func (r *Router) NewSmartExternalClient(timeout time.Duration) *http.Client {
	if r == nil {
		return NewSafeExternalClient(timeout)
	}
	tr := &http.Transport{
		TLSClientConfig: pqcrypto.ClientTLSConfig(),
		DialContext:     r.SmartExternalDialContext,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if len(via) > 0 && r.ShouldProxyHost(via[0].URL.Hostname()) && !r.ShouldProxyHost(req.URL.Hostname()) {
				return fmt.Errorf("egress fail-closed: refusing cross-domain redirect from proxied host %s to direct host %s", via[0].URL.Hostname(), req.URL.Hostname())
			}
			if len(via) > 0 && !strings.EqualFold(req.URL.Host, via[0].URL.Host) {
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
				req.Header.Del("x-api-key")
			}
			return nil
		},
	}
}

// TestOutboundProxy probes an external IP check endpoint strictly through the configured upstream proxy
// so the owner can verify the clean residential/exit IP, country, IANA timezone, and latency.
func (r *Router) TestOutboundProxy(ctx context.Context) ProxyTestResult {
	up, _, err := r.upstreamFromOutbound()
	if err != nil {
		return ProxyTestResult{OK: false, Error: err.Error()}
	}
	return r.testUpstreamProxy(ctx, up, true)
}

// TestOutboundPolicyCandidate probes an unsaved candidate proxy configuration (falling back to the saved
// Vault password if plainPassword is empty). Persists verified geo/timezone if host/port match saved policy.
func (r *Router) TestOutboundPolicyCandidate(ctx context.Context, cand OutboundPolicy, plainPassword string) ProxyTestResult {
	pol := normalizeOutboundPolicy(cand)
	if pol.Host == "" || pol.Port <= 0 || pol.Port > 65535 {
		return r.TestOutboundProxy(ctx)
	}
	if pol.Protocol != "socks5" && pol.Protocol != "http" && pol.Protocol != "https" {
		return ProxyTestResult{OK: false, Error: "egress: protocol must be socks5, http, or https"}
	}
	r.mu.RLock()
	saved := r.outbound
	readable := r.policyErr == ""
	v := r.vault
	r.mu.RUnlock()
	pass := plainPassword
	if pass == "" && v != nil {
		pass = v.Get(OutboundProxyVaultKey)
	}
	up := UpstreamProxy{
		Name:     "outbound-candidate",
		Kind:     pol.Protocol,
		Host:     pol.Host,
		Port:     pol.Port,
		User:     pol.Username,
		Password: pass,
	}
	persist := readable && saved.Host == pol.Host && saved.Port == pol.Port && saved.Protocol == pol.Protocol
	return r.testUpstreamProxy(ctx, up, persist)
}

func (r *Router) testUpstreamProxy(ctx context.Context, up UpstreamProxy, persistMeta bool) ProxyTestResult {
	probeURL := defaultProbeURL
	r.mu.RLock()
	if r.testProbeURL != "" {
		probeURL = r.testProbeURL
	}
	r.mu.RUnlock()

	tr := &http.Transport{
		TLSClientConfig: pqcrypto.ClientTLSConfig(),
		DialContext: func(dctx context.Context, _, addr string) (net.Conn, error) {
			h, pStr, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			p, err := strconv.Atoi(pStr)
			if err != nil {
				return nil, err
			}
			return dialViaUpstream(dctx, up, cleanTargetHost(h), p)
		},
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport: tr,
		Timeout:   15 * time.Second,
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, probeURL, nil)
	if err != nil {
		return ProxyTestResult{OK: false, Error: err.Error()}
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Nyx-Sovereign-OS/1.0")

	start := time.Now()
	resp, err := client.Do(req)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		return ProxyTestResult{OK: false, LatencyMs: latency, Error: err.Error()}
	}
	defer resp.Body.Close()
	tlsGroup := ""
	if resp.TLS != nil {
		tlsGroup = resp.TLS.CurveID.String()
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ProxyTestResult{
			OK:        false,
			LatencyMs: latency,
			Error:     fmt.Sprintf("probe returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body))),
		}
	}
	var parsed struct {
		IP       string `json:"ip"`
		Country  string `json:"country"`
		Timezone string `json:"timezone"`
		City     string `json:"city"`
		Org      string `json:"org"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return ProxyTestResult{OK: true, IP: strings.TrimSpace(string(body)), LatencyMs: latency, TLSGroup: tlsGroup}
	}
	country := strings.ToUpper(strings.TrimSpace(parsed.Country))
	tz := strings.TrimSpace(parsed.Timezone)
	if tz != "" {
		if _, err := time.LoadLocation(tz); err != nil {
			// Still keep valid-looking Region/City strings even if tzdata is minimal, reject control chars
			if !strings.Contains(tz, "/") || strings.ContainsAny(tz, " \t\r\n;") {
				tz = ""
			}
		}
	}
	if persistMeta && (parsed.IP != "" || country != "" || tz != "") {
		r.mu.Lock()
		if parsed.IP != "" {
			r.outbound.LastExitIP = strings.TrimSpace(parsed.IP)
		}
		if country != "" {
			r.outbound.LastExitCountry = country
		}
		if tz != "" {
			r.outbound.LastExitTimezone = tz
		}
		r.outbound.LastVerifiedAt = time.Now().UnixMilli()
		snap := cloneOutboundPolicy(r.outbound)
		snap.PasswordSet = false
		r.mu.Unlock()
		if r.store != nil {
			_ = r.store.SaveJSON(OutboundPolicyFile, snap)
		}
	}
	return ProxyTestResult{
		OK:        true,
		IP:        strings.TrimSpace(parsed.IP),
		Country:   country,
		Timezone:  tz,
		City:      parsed.City,
		Org:       parsed.Org,
		LatencyMs: latency,
		TLSGroup:  tlsGroup,
	}
}

// LastExitCountry returns the last verified ISO-3166 alpha-2 country code from the outbound proxy probe.
func (r *Router) LastExitCountry() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.outbound.LastExitCountry
}

// LastExitTimezone returns the last verified IANA timezone (e.g. "America/Chicago") from the outbound proxy probe.
func (r *Router) LastExitTimezone() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.outbound.LastExitTimezone
}

// AllTrafficExternalDialContext routes 100% of external destinations (CLI plans, telemetry, Mail, custom LLM APIs)
// through the owner's upstream proxy whenever outbound proxy is enabled (with remote DNS and fail-closed semantics),
// unless explicitly listed in BypassDomains, and always blocks internal/private/IMDS SSRF.
func (r *Router) AllTrafficExternalDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return r.BrowserDialContext(ctx, network, addr)
}

// BrowserDialContext routes 100% of AI Fingerprint Browser destinations through the owner's
// upstream proxy whenever outbound proxy is enabled (with remote DNS and fail-closed semantics),
// unless explicitly listed in BypassDomains, preventing IP-vs-timezone mismatch on non-preset sites.
func (r *Router) BrowserDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	pol, err := r.activePolicy()
	if err != nil {
		return nil, err
	}
	if pol.Enabled && pol.BlockUDP && strings.HasPrefix(strings.ToLower(network), "udp") {
		return nil, errors.New("egress fail-closed: UDP/QUIC blocked by outbound proxy policy")
	}
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		return nil, fmt.Errorf("egress: invalid port %q", portStr)
	}
	clean := cleanTargetHost(host)
	if isBlockedInternalHostname(clean) {
		return nil, fmt.Errorf("ssrf guard: blocked internal/private/IMDS host %q", clean)
	}
	bypassed := false
	for _, bypass := range pol.BypassDomains {
		if domainMatches(clean, bypass) {
			bypassed = true
			break
		}
	}
	if pol.Enabled && pol.Host != "" && pol.Port > 0 && !bypassed {
		up, _, err := r.upstreamFromOutbound()
		if err != nil {
			return nil, err
		}
		// Pass raw hostname to upstream SOCKS5/CONNECT for remote DNS resolution; fail-closed if down.
		return dialViaUpstream(ctx, up, clean, port)
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", clean)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("ssrf guard: cannot resolve %s", clean)
	}
	for _, ip := range ips {
		if IsBlockedPrivateIP(ip) {
			return nil, fmt.Errorf("ssrf guard: blocked private/IMDS IP %s for host %s", ip.String(), clean)
		}
	}
	return dialFirstReachable(ctx, network, ips, port)
}

func (r *Router) checkLocalProxyAuth(req *http.Request, expectedUser string) bool {
	if r.localProxySecret == "" {
		return true
	}
	raw := req.Header.Get("Proxy-Authorization")
	if !strings.HasPrefix(raw, "Basic ") {
		return false
	}
	dec, err := base64.StdEncoding.DecodeString(strings.TrimSpace(strings.TrimPrefix(raw, "Basic ")))
	if err != nil {
		return false
	}
	user, pass, ok := strings.Cut(string(dec), ":")
	return ok && user == expectedUser && pqcrypto.EqualConstantTime(pass, r.localProxySecret)
}

// RequireBrowserProxyAuth turns on password authentication for the browser proxy and returns the
// credentials. They change at every start of nyxd. Chromium takes no proxy password on its command
// line, so call this only when the browser answers CDP Fetch.authRequired events of source "Proxy".
func (r *Router) RequireBrowserProxyAuth() (user, password string) {
	r.browserAuth.Store(true)
	return "nyx-browser", r.localProxySecret
}

// handleBrowserProxy serves the browser. Other users of this server must not reach the owner's
// upstream proxy through it, so a client has to run under the user ID of nyxd.
func (r *Router) handleBrowserProxy(w http.ResponseWriter, req *http.Request) {
	if err := verifyPeer(req.Context()); err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	if r.browserAuth.Load() && !r.checkLocalProxyAuth(req, "nyx-browser") {
		w.Header().Set("Proxy-Authenticate", `Basic realm="nyx-browser"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	r.serveLoopbackProxy(w, req, r.BrowserDialContext)
}

// handleAllTrafficProxy serves an authenticated loopback HTTP/CONNECT proxy for Code Plan CLIs
// routing 100% of external domains through the owner's proxy when enabled.
func (r *Router) handleAllTrafficProxy(w http.ResponseWriter, req *http.Request) {
	if !r.checkLocalProxyAuth(req, "nyx-local") {
		w.Header().Set("Proxy-Authenticate", `Basic realm="nyx-local"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	r.serveLoopbackProxy(w, req, r.AllTrafficExternalDialContext)
}

// handleSmartProxy serves an authenticated loopback-only HTTP/CONNECT smart proxy for selective outbound routing
// without exposing upstream proxy passwords to child processes.
func (r *Router) handleSmartProxy(w http.ResponseWriter, req *http.Request) {
	if !r.checkLocalProxyAuth(req, "nyx-smart") {
		w.Header().Set("Proxy-Authenticate", `Basic realm="nyx-smart"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	r.serveLoopbackProxy(w, req, r.SmartExternalDialContext)
}

func (r *Router) serveLoopbackProxy(w http.ResponseWriter, req *http.Request, dialFn func(ctx context.Context, network, addr string) (net.Conn, error)) {
	remoteHost, _, err := net.SplitHostPort(req.RemoteAddr)
	if err != nil || !isLoopbackHost(cleanTargetHost(remoteHost)) {
		http.Error(w, "forbidden: loopback only", http.StatusForbidden)
		return
	}

	if req.Method == http.MethodConnect {
		host, portStr, err := net.SplitHostPort(req.Host)
		if err != nil {
			http.Error(w, "invalid CONNECT target", http.StatusBadRequest)
			return
		}
		upstream, err := dialFn(req.Context(), "tcp", net.JoinHostPort(host, portStr))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		tunnelHijackedConn(w, upstream)
		return
	}

	if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
		http.Error(w, "unsupported scheme", http.StatusForbidden)
		return
	}
	tr := &http.Transport{
		TLSClientConfig: pqcrypto.ClientTLSConfig(),
		DialContext:     dialFn,
	}
	defer tr.CloseIdleConnections()
	outReq := req.Clone(req.Context())
	outReq.RequestURI = ""
	outReq.Header.Del("Proxy-Authorization")
	outReq.Header.Del("Proxy-Connection")
	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	for k, vals := range resp.Header {
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(resp.Body, 32*1024*1024))
}
