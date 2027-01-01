package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/safe"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	idleTTL        = 15 * time.Minute
	maxNetworkLogs = 50
)

type State struct {
	Available        bool                `json:"available"`
	BinaryPath       string              `json:"binaryPath,omitempty"`
	KernelKind       string              `json:"kernelKind,omitempty"` // "fingerprint-chromium" | "standard-chromium"
	KernelVersion    string              `json:"kernelVersion,omitempty"`
	DisplayMode      string              `json:"displayMode,omitempty"` // "xvfb-headful" | "headless-fallback" | "mock"
	Running          bool                `json:"running"`
	SandboxMode      string              `json:"sandboxMode,omitempty"` // "standard" | "service-confined" | "mock"
	ActiveProfile    *FingerprintProfile `json:"activeProfile,omitempty"`
	ActiveTabID      string              `json:"activeTabId,omitempty"`
	Tabs             []TabInfo           `json:"tabs,omitempty"`
	URL              string              `json:"url,omitempty"`
	Title            string              `json:"title,omitempty"`
	TextExcerpt      string              `json:"textExcerpt,omitempty"`
	Elements         []Element           `json:"elements,omitempty"`
	TakeOverRequired bool                `json:"takeoverRequired"`
	TakeOverReason   string              `json:"takeoverReason,omitempty"`
	LastActivityAt   int64               `json:"lastActivityAt,omitempty"`
}

type NavigateOptions struct {
	ProfileID       string `json:"profileId,omitempty"`
	WaitFor         string `json:"waitFor,omitempty"`
	ExtractMarkdown bool   `json:"extractMarkdown,omitempty"`
}

type ActionRequest struct {
	Kind       string `json:"kind"` // "navigate"|"click_ref"|"hover_ref"|"type_ref"|"select_ref"|"press_key"|"scroll"|"wait_for"|"eval_js"
	Ref        int    `json:"ref,omitempty"`
	URL        string `json:"url,omitempty"`
	Text       string `json:"text,omitempty"`
	Value      string `json:"value,omitempty"`
	Key        string `json:"key,omitempty"`
	Selector   string `json:"selector,omitempty"`
	Clear      bool   `json:"clear,omitempty"`
	Submit     bool   `json:"submit,omitempty"`
	DeltaX     int    `json:"deltaX,omitempty"`
	DeltaY     int    `json:"deltaY,omitempty"`
	TimeoutMs  int    `json:"timeoutMs,omitempty"`
	Expression string `json:"expression,omitempty"`
	// ExpectedOrigin, if set, makes eval_js fail when the page is no longer on the origin (see
	// CurrentOrigin) that the owner approved the script for.
	ExpectedOrigin string `json:"expectedOrigin,omitempty"`
}

type BatchResult struct {
	Completed int    `json:"completed"`
	Total     int    `json:"total"`
	StoppedOn string `json:"stoppedOn,omitempty"`
	EvalOut   string `json:"evalOut,omitempty"`
	State     State  `json:"state"`
}

type InputRequest struct {
	Kind   string  `json:"kind"` // "click" | "move" | "wheel" | "text" | "key"
	X      float64 `json:"x,omitempty"`
	Y      float64 `json:"y,omitempty"`
	DeltaY float64 `json:"deltaY,omitempty"`
	Text   string  `json:"text,omitempty"`
	Key    string  `json:"key,omitempty"`
}

type BlindFillResult struct {
	OK     bool     `json:"ok"`
	Site   string   `json:"site"`
	Filled []string `json:"filled"`
}

type Manager struct {
	op              chan struct{} // see ops.go for the locking model
	mu              sync.Mutex
	opCancel        context.CancelCauseFunc
	opIsAI          bool
	homeDir         string
	store           *store.Store
	safe            *safe.Safe
	sentinel        *sentinel.Gate
	onEvent         func(kind string, payload any)
	binaryPath      string
	kernelKind      string
	kernelVersion   string
	displayMode     string
	sandboxMode     string
	proxyServer     string
	proxyUser       string
	proxySecret     string
	proxyEnabledFn  func() bool
	geoResolver     func() string
	tzResolver      func() string
	profiles        map[string]FingerprintProfile
	activeProfileID string

	xvfb              *xvfbHandle
	cmd               *childProc
	runDir            string
	cdp               *cdpClient
	debugPort         int
	activeTabID       string
	networkLog        []NetworkEntry
	state             State
	lastActivity      time.Time
	stopCh            chan struct{}
	screencastActive  bool
	screencastClients atomic.Int32
	lastFrameAt       atomic.Int64
	allowTestLoopback bool
	dialTargetFn      func(ctx context.Context) (*cdpClient, error) // test seam

	filledSecrets []string  // values typed by blind-fill since launch; scrubbed from everything we return
	filledDocs    []docMark // documents holding secrets: eval_js is refused there
	evaledDocs    []docMark // documents the AI ran JavaScript in: blind-fill is refused there
}

func New(homeDir string, st *store.Store, sf *safe.Safe, gate *sentinel.Gate) *Manager {
	bin, kind, ver := discoverBrowserKernel()
	m := &Manager{
		op:            make(chan struct{}, 1),
		homeDir:       homeDir,
		store:         st,
		safe:          sf,
		sentinel:      gate,
		binaryPath:    bin,
		kernelKind:    kind,
		kernelVersion: ver,
		stopCh:        make(chan struct{}),
	}
	m.loadProfilesLocked()
	prof := m.activeProfileLocked()
	m.state.Available = bin != ""
	m.state.BinaryPath = bin
	m.state.KernelKind = kind
	m.state.KernelVersion = ver
	m.state.ActiveProfile = &prof
	go m.reapLoop()
	return m
}

func (m *Manager) SetEventSink(fn func(kind string, payload any)) {
	m.mu.Lock()
	m.onEvent = fn
	m.mu.Unlock()
}

// SetProxyServer configures the local loopback browser proxy URL for Chromium
// (with QUIC/non-proxied UDP and local DNS disabled so browser traffic never leaks the real VPS IP).
func (m *Manager) SetProxyServer(proxyURL string) {
	m.mu.Lock()
	m.proxyServer = strings.TrimSpace(proxyURL)
	m.mu.Unlock()
}

// SetProxyAuth sets the credentials Chromium presents to Nyx's own loopback proxy (see SetProxyServer).
// An empty secret disables proxy authentication. It applies to tabs attached afterwards.
func (m *Manager) SetProxyAuth(user, secret string) {
	m.mu.Lock()
	m.proxyUser, m.proxySecret = user, secret
	m.mu.Unlock()
}

// SetProxyEnabledResolver tells ValidateURL when outbound proxying is active so it skips local VPS DNS resolution.
func (m *Manager) SetProxyEnabledResolver(fn func() bool) {
	m.mu.Lock()
	m.proxyEnabledFn = fn
	m.mu.Unlock()
}

// SetGeoResolver connects egress.Router.LastExitCountry so AutoGeoAlign profiles automatically
// align C++ --timezone and --lang with the verified outbound proxy exit country.
func (m *Manager) SetGeoResolver(fn func() string) {
	m.mu.Lock()
	m.geoResolver = fn
	m.mu.Unlock()
}

// SetTimezoneResolver connects egress.Router.LastExitTimezone so AutoGeoAlign profiles use the
// exact verified IANA timezone of the active proxy exit IP (e.g. "America/Chicago" vs country capital).
func (m *Manager) SetTimezoneResolver(fn func() string) {
	m.mu.Lock()
	m.tzResolver = fn
	m.mu.Unlock()
}

func (m *Manager) reapLoop() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-t.C:
			m.stopIfIdle()
		}
	}
}

func (m *Manager) Close() {
	select {
	case <-m.stopCh:
	default:
		close(m.stopCh)
	}
	m.Stop()
}

// ValidateURL blocks non-HTTP(S) schemes, loopback, RFC1918 private IPs, and cloud IMDS 169.254.169.254.
func (m *Manager) ValidateURL(ctx context.Context, raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, fmt.Errorf("browser: invalid URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return nil, fmt.Errorf("browser: blocked scheme %q (only https/http allowed)", u.Scheme)
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return nil, errors.New("browser: URL missing host")
	}
	if m.allowTestLoopback && (host == "127.0.0.1" || host == "localhost") {
		return u, nil
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if egress.IsBlockedPrivateIP(ip) {
			return nil, fmt.Errorf("browser: SSRF guard blocked private/loopback/IMDS IP %s", ip.String())
		}
		return u, nil
	}
	if host == "localhost" || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return nil, fmt.Errorf("browser: SSRF guard blocked internal host %q", host)
	}
	// When outbound proxy is enabled, skip local VPS DNS lookup so DNS resolves remotely at the clean proxy exit.
	m.mu.Lock()
	proxied := (m.proxyEnabledFn != nil && m.proxyEnabledFn()) || strings.TrimSpace(m.activeProfileLocked().CustomProxy) != ""
	m.mu.Unlock()
	if proxied {
		return u, nil
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("browser: DNS lookup failed for %s", host)
	}
	for _, ip := range ips {
		if egress.IsBlockedPrivateIP(ip) {
			return nil, fmt.Errorf("browser: SSRF guard blocked %s resolving to private/IMDS IP %s", host, ip.String())
		}
	}
	return u, nil
}

// attachOp makes c the active tab connection and closes the previous one.
func (m *Manager) attachOp(ctx context.Context, c *cdpClient, tabID string) {
	m.mu.Lock()
	prev := m.cdp
	m.cdp = c
	m.activeTabID = tabID
	m.state.ActiveTabID = tabID
	profileDir := m.profileDirLocked(m.activeProfileID)
	prof := m.activeProfileLocked()
	geoCountry, geoTZ := m.geoLocked()
	auth := newProxyAuth(prof, m.proxyServer, m.proxyUser, m.proxySecret)
	m.mu.Unlock()
	if prev != nil {
		_ = prev.Close()
	}
	// Stealth CDP: enable ONLY Page & Network (NEVER global Runtime.enable!)
	c.SetEventHandler(func(method string, params json.RawMessage) {
		switch method {
		case "Network.responseReceived":
			var ev struct {
				Type     string `json:"type"`
				Response struct {
					URL    string `json:"url"`
					Status int    `json:"status"`
				} `json:"response"`
			}
			if json.Unmarshal(params, &ev) == nil && ev.Response.URL != "" {
				cleanURL := sanitizeNetworkURL(ev.Response.URL)
				m.mu.Lock()
				m.networkLog = append(m.networkLog, NetworkEntry{
					URL:       cleanURL,
					Type:      ev.Type,
					Status:    ev.Response.Status,
					Timestamp: time.Now().UnixMilli(),
				})
				if len(m.networkLog) > maxNetworkLogs {
					m.networkLog = m.networkLog[len(m.networkLog)-maxNetworkLogs:]
				}
				m.mu.Unlock()
			}
		case "Fetch.requestPaused", "Fetch.authRequired":
			auth.handle(c, method, params)
		case "Page.javascriptDialogOpening":
			// Auto-dismiss modal alert/confirm/prompt so dialogs never deadlock autonomous AI workflows.
			dctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = c.Call(dctx, "Page.handleJavaScriptDialog", map[string]any{"accept": false}, nil)
		case "Page.screencastFrame":
			var ev struct {
				Data      string `json:"data"`
				SessionID int    `json:"sessionId"`
				Metadata  struct {
					DeviceWidth  float64 `json:"deviceWidth"`
					DeviceHeight float64 `json:"deviceHeight"`
				} `json:"metadata"`
			}
			if json.Unmarshal(params, &ev) == nil && ev.SessionID > 0 {
				go func(sid int) {
					ackCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
					defer cancel()
					_ = c.Call(ackCtx, "Page.screencastFrameAck", map[string]any{"sessionId": sid}, nil)
				}(ev.SessionID)
				if ev.Data != "" && m.screencastClients.Load() > 0 {
					nowMs := time.Now().UnixMilli()
					prev := m.lastFrameAt.Load()
					if nowMs-prev >= 80 && m.lastFrameAt.CompareAndSwap(prev, nowMs) {
						m.mu.Lock()
						fn := m.onEvent
						u := m.state.URL
						title := m.state.Title
						m.mu.Unlock()
						if fn != nil {
							go fn("browser-frame", map[string]any{
								"data":   ev.Data,
								"width":  ev.Metadata.DeviceWidth,
								"height": ev.Metadata.DeviceHeight,
								"url":    u,
								"title":  title,
								"ts":     nowMs,
							})
						}
					}
				}
			}
		}
	})
	_ = c.Call(ctx, "Page.enable", nil, nil)
	_ = c.Call(ctx, "Network.enable", nil, nil)
	if auth != nil {
		_ = c.Call(ctx, "Fetch.enable", map[string]any{
			"handleAuthRequests": true,
			"patterns":           []any{map[string]any{"urlPattern": "*"}},
		}, nil)
	}
	if m.dialTargetFn == nil {
		dlDir := filepath.Join(profileDir, "downloads")
		_ = os.MkdirAll(dlDir, 0o700)
		_ = c.Call(ctx, "Browser.setDownloadBehavior", map[string]any{
			"behavior":      "allowAndName",
			"downloadPath":  dlDir,
			"eventsEnabled": true,
		}, nil)
		effTZ, effLocale, _ := resolveEffectiveGeo(prof, geoCountry, geoTZ)
		if effTZ != "" {
			_ = c.Call(ctx, "Emulation.setTimezoneOverride", map[string]any{"timezoneId": effTZ}, nil)
		}
		if effLocale != "" {
			_ = c.Call(ctx, "Emulation.setLocaleOverride", map[string]any{"locale": effLocale}, nil)
		}
	}
	if m.screencastClients.Load() > 0 {
		if err := c.Call(ctx, "Page.startScreencast", screencastParams, nil); err == nil {
			m.setScreencastActive(c, true)
		}
	}
}

func (m *Manager) geoLocked() (country, timezone string) {
	if m.geoResolver != nil {
		country = m.geoResolver()
	}
	if m.tzResolver != nil {
		timezone = m.tzResolver()
	}
	return country, timezone
}

func sanitizeNetworkURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		if len(raw) > 220 {
			return raw[:220]
		}
		return raw
	}
	if u.RawQuery != "" {
		lowQ := strings.ToLower(u.RawQuery)
		for _, sens := range []string{"token", "key", "secret", "pass", "auth", "sig", "code"} {
			if strings.Contains(lowQ, sens) {
				u.RawQuery = "REDACTED"
				break
			}
		}
	}
	s := u.String()
	if len(s) > 240 {
		s = s[:240]
	}
	return s
}

func freeLocalPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func hostMatchesSite(currentHost, savedSite string) bool {
	cur := strings.TrimPrefix(strings.ToLower(strings.TrimSuffix(strings.TrimSpace(currentHost), ".")), "www.")
	site := strings.ToLower(strings.TrimSpace(savedSite))
	if strings.Contains(site, "://") {
		if u, err := url.Parse(site); err == nil {
			site = strings.ToLower(u.Hostname())
		}
	}
	if i := strings.IndexByte(site, '/'); i >= 0 {
		site = site[:i]
	}
	if h, _, err := net.SplitHostPort(site); err == nil {
		site = h
	}
	site = strings.TrimPrefix(strings.TrimPrefix(strings.TrimSuffix(site, "."), "*."), "www.")
	if cur == "" || site == "" {
		return false
	}
	if !strings.Contains(site, ".") {
		return cur == site // never let an entry like "com" cover a whole top-level domain
	}
	return cur == site || strings.HasSuffix(cur, "."+site)
}
