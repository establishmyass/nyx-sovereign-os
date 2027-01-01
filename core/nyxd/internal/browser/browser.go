package browser

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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
	KernelKind       string              `json:"kernelKind,omitempty"`    // "fingerprint-chromium" | "standard-chromium"
	KernelVersion    string              `json:"kernelVersion,omitempty"`
	DisplayMode      string              `json:"displayMode,omitempty"`   // "xvfb-headful" | "headless-fallback" | "mock"
	Running          bool                `json:"running"`
	SandboxMode      string              `json:"sandboxMode,omitempty"`   // "standard" | "service-confined" | "mock"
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
	mu              sync.Mutex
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
	proxyEnabledFn  func() bool
	geoResolver     func() string
	tzResolver      func() string
	profiles        map[string]FingerprintProfile
	activeProfileID string

	xvfb              *xvfbHandle
	cmd               *exec.Cmd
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
}

func New(homeDir string, st *store.Store, sf *safe.Safe, gate *sentinel.Gate) *Manager {
	bin, kind, ver := discoverBrowserKernel()
	m := &Manager{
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

// OnNetworkPolicyChanged cleanly stops any running browser instance when proxy settings or verified
// exit geo/timezone change so the next launch picks up the fresh proxy, TZ, and locale.
func (m *Manager) OnNetworkPolicyChanged() {
	m.mu.Lock()
	if m.cdp != nil {
		m.stopLocked()
		m.emitStateLocked()
	}
	m.mu.Unlock()
}

func (m *Manager) emitStateLocked() {
	fn := m.onEvent
	cp := m.state
	if fn != nil {
		go fn("browser-state", cp)
	}
}

func (m *Manager) reapLoop() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-t.C:
			m.mu.Lock()
			stale := m.cdp != nil && !m.lastActivity.IsZero() && time.Since(m.lastActivity) > idleTTL && !m.state.TakeOverRequired
			m.mu.Unlock()
			if stale {
				m.Stop()
			}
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

func (m *Manager) Status() State {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := m.state
	cp.Available = m.binaryPath != "" || m.dialTargetFn != nil
	cp.BinaryPath = m.binaryPath
	cp.KernelKind = m.kernelKind
	cp.KernelVersion = m.kernelVersion
	cp.DisplayMode = m.displayMode
	prof := m.activeProfileLocked()
	cp.ActiveProfile = &prof
	cp.Elements = append([]Element(nil), m.state.Elements...)
	cp.Tabs = append([]TabInfo(nil), m.state.Tabs...)
	return cp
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

func (m *Manager) attachCDPLocked(ctx context.Context, c *cdpClient, tabID string) {
	m.cdp = c
	m.activeTabID = tabID
	m.state.ActiveTabID = tabID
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
	if m.dialTargetFn == nil {
		dlDir := filepath.Join(m.profileDirLocked(m.activeProfileID), "downloads")
		_ = os.MkdirAll(dlDir, 0o700)
		_ = c.Call(ctx, "Browser.setDownloadBehavior", map[string]any{
			"behavior":      "allowAndName",
			"downloadPath":  dlDir,
			"eventsEnabled": true,
		}, nil)
		geoCountry := ""
		if m.geoResolver != nil {
			geoCountry = m.geoResolver()
		}
		geoTZ := ""
		if m.tzResolver != nil {
			geoTZ = m.tzResolver()
		}
		effTZ, effLocale, _ := resolveEffectiveGeo(m.activeProfileLocked(), geoCountry, geoTZ)
		if effTZ != "" {
			_ = c.Call(ctx, "Emulation.setTimezoneOverride", map[string]any{"timezoneId": effTZ}, nil)
		}
		if effLocale != "" {
			_ = c.Call(ctx, "Emulation.setLocaleOverride", map[string]any{"locale": effLocale}, nil)
		}
	}
	if m.screencastClients.Load() > 0 {
		if err := c.Call(ctx, "Page.startScreencast", map[string]any{
			"format":        "jpeg",
			"quality":       72,
			"maxWidth":      1280,
			"maxHeight":     800,
			"everyNthFrame": 1,
		}, nil); err == nil {
			m.screencastActive = true
		}
	}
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

func (m *Manager) ensureRunningLocked(ctx context.Context) error {
	if m.cdp != nil && !m.cdp.closed.Load() {
		m.lastActivity = time.Now()
		return nil
	}
	m.stopLocked()
	prof := m.activeProfileLocked()
	m.state.ActiveProfile = &prof

	if m.dialTargetFn != nil {
		c, err := m.dialTargetFn(ctx)
		if err != nil {
			return err
		}
		m.sandboxMode = "mock"
		m.displayMode = "mock"
		m.state.Running = true
		m.state.SandboxMode = "mock"
		m.state.DisplayMode = "mock"
		m.attachCDPLocked(ctx, c, "mock-tab-1")
		m.lastActivity = time.Now()
		m.state.LastActivityAt = m.lastActivity.UnixMilli()
		return nil
	}
	if m.binaryPath == "" {
		m.binaryPath, m.kernelKind, m.kernelVersion = discoverBrowserKernel()
	}
	if m.binaryPath == "" {
		return errors.New("browser: fingerprint-chromium / Chrome binary not found on host")
	}

	profDir := m.profileDirLocked(prof.ID)
	if err := os.MkdirAll(filepath.Join(profDir, "xdg"), 0o700); err != nil {
		return err
	}
	_ = os.Chmod(profDir, 0o700)

	// Start isolated Xvfb headful virtual display if available (eliminates headless detection!).
	headful := false
	if xv, err := startXvfb(prof.ViewportW, prof.ViewportH, filepath.Join(profDir, "xdg")); err == nil {
		m.xvfb = xv
		headful = true
		m.displayMode = DisplayXvfbHeadful
	} else {
		m.displayMode = DisplayHeadlessFallback
	}

	// Attempt standard sandbox first; fall back to service-confined mode if systemd/kernel denies userns.
	err := m.launchChromeLocked(ctx, prof, profDir, headful, false)
	if err != nil {
		err2 := m.launchChromeLocked(ctx, prof, profDir, headful, true)
		if err2 != nil {
			if m.xvfb != nil {
				m.xvfb.Close()
				m.xvfb = nil
			}
			// Final fallback: retry headless if headful Xvfb launch failed inside restricted env
			if headful {
				m.displayMode = DisplayHeadlessFallback
				if err3 := m.launchChromeLocked(ctx, prof, profDir, false, true); err3 == nil {
					goto launched
				}
			}
			return fmt.Errorf("browser launch failed: %w (fallback: %v)", err, err2)
		}
	}
launched:
	m.lastActivity = time.Now()
	m.state.Running = true
	m.state.KernelKind = m.kernelKind
	m.state.KernelVersion = m.kernelVersion
	m.state.DisplayMode = m.displayMode
	m.state.SandboxMode = m.sandboxMode
	m.state.LastActivityAt = m.lastActivity.UnixMilli()
	m.refreshTabsLocked(ctx)
	return nil
}

func freeLocalPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func (m *Manager) launchChromeLocked(ctx context.Context, prof FingerprintProfile, profDir string, headful, noSandbox bool) error {
	port, err := freeLocalPort()
	if err != nil {
		return err
	}
	geoCountry := ""
	if m.geoResolver != nil {
		geoCountry = m.geoResolver()
	}
	geoTZ := ""
	if m.tzResolver != nil {
		geoTZ = m.tzResolver()
	}
	effTZ, _, _ := resolveEffectiveGeo(prof, geoCountry, geoTZ)
	args := buildLaunchArgsWithTZ(port, prof, profDir, m.proxyServer, m.kernelKind, geoCountry, geoTZ, headful, noSandbox)
	cmd := exec.Command(m.binaryPath, args...)
	xdg := filepath.Join(profDir, "xdg")
	env := []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=" + xdg,
		"XDG_CONFIG_HOME=" + xdg,
		"XDG_CACHE_HOME=" + xdg,
	}
	if effTZ != "" {
		env = append(env, "TZ="+effTZ)
	}
	if headful && m.xvfb != nil {
		env = append(env, "DISPLAY="+m.xvfb.display)
		if m.xvfb.authFile != "" {
			env = append(env, "XAUTHORITY="+m.xvfb.authFile)
		}
	}
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return err
	}

	client := &http.Client{Timeout: 1200 * time.Millisecond}
	deadline := time.Now().Add(10 * time.Second)
	var wsURL, tabID string
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			killProcessGroup(cmd)
			return ctx.Err()
		}
		resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/json/list", port))
		if err == nil {
			var targets []struct {
				ID                   string `json:"id"`
				Type                 string `json:"type"`
				WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&targets)
			_ = resp.Body.Close()
			for _, t := range targets {
				if t.Type == "page" && t.WebSocketDebuggerURL != "" {
					wsURL = t.WebSocketDebuggerURL
					tabID = t.ID
					break
				}
			}
			if wsURL != "" {
				break
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	if wsURL == "" {
		killProcessGroup(cmd)
		return errors.New("chrome did not open CDP target in time")
	}
	cdp, err := dialCDP(ctx, wsURL)
	if err != nil {
		killProcessGroup(cmd)
		return err
	}
	m.cmd = cmd
	m.debugPort = port
	if noSandbox {
		m.sandboxMode = "service-confined"
	} else {
		m.sandboxMode = "standard"
	}
	m.attachCDPLocked(ctx, cdp, tabID)
	return nil
}

func killProcessGroup(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	_, _ = cmd.Process.Wait()
}

func (m *Manager) Stop() {
	m.mu.Lock()
	m.stopLocked()
	m.emitStateLocked()
	m.mu.Unlock()
}

func (m *Manager) stopLocked() {
	if m.cdp != nil {
		_ = m.cdp.Close()
		m.cdp = nil
	}
	if m.cmd != nil {
		killProcessGroup(m.cmd)
		m.cmd = nil
	}
	if m.xvfb != nil {
		m.xvfb.Close()
		m.xvfb = nil
	}
	m.debugPort = 0
	m.activeTabID = ""
	m.networkLog = nil
	m.screencastActive = false
	m.state.Running = false
	m.state.ActiveTabID = ""
	m.state.Tabs = nil
	m.state.URL = ""
	m.state.Title = ""
	m.state.TextExcerpt = ""
	m.state.Elements = nil
	m.state.TakeOverRequired = false
	m.state.TakeOverReason = ""
}

func (m *Manager) refreshTabsLocked(ctx context.Context) []TabInfo {
	if m.debugPort == 0 {
		if m.cdp != nil {
			m.state.Tabs = []TabInfo{{ID: m.activeTabID, Title: m.state.Title, URL: m.state.URL, Active: true}}
		}
		return m.state.Tabs
	}
	client := &http.Client{Timeout: 2 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/json/list", m.debugPort), nil)
	if err != nil {
		return m.state.Tabs
	}
	resp, err := client.Do(req)
	if err != nil {
		return m.state.Tabs
	}
	defer resp.Body.Close()
	var targets []struct {
		ID    string `json:"id"`
		Type  string `json:"type"`
		Title string `json:"title"`
		URL   string `json:"url"`
	}
	if json.NewDecoder(resp.Body).Decode(&targets) != nil {
		return m.state.Tabs
	}
	tabs := make([]TabInfo, 0, len(targets))
	for _, t := range targets {
		if t.Type != "page" {
			continue
		}
		tabs = append(tabs, TabInfo{
			ID:     t.ID,
			Title:  t.Title,
			URL:    t.URL,
			Active: t.ID == m.activeTabID,
		})
	}
	m.state.Tabs = tabs
	return tabs
}

func (m *Manager) ListTabs(ctx context.Context) ([]TabInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cdp == nil {
		return nil, nil
	}
	return m.refreshTabsLocked(ctx), nil
}

func (m *Manager) NewTab(ctx context.Context, sessionID, rawURL string) (State, error) {
	targetURL := "about:blank"
	if strings.TrimSpace(rawURL) != "" {
		u, err := m.ValidateURL(ctx, rawURL)
		if err != nil {
			return m.Status(), err
		}
		targetURL = u.String()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.ensureRunningLocked(ctx); err != nil {
		return m.state, err
	}
	if m.debugPort == 0 {
		// Mock mode: navigate directly
		if targetURL != "about:blank" {
			_ = m.cdp.Call(ctx, "Page.navigate", map[string]any{"url": targetURL}, nil)
		}
		return m.snapshotLocked(ctx)
	}
	client := &http.Client{Timeout: 5 * time.Second}
	endpoint := fmt.Sprintf("http://127.0.0.1:%d/json/new?%s", m.debugPort, url.QueryEscape(targetURL))
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, nil)
	if err != nil {
		return m.state, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return m.state, err
	}
	defer resp.Body.Close()
	var created struct {
		ID                   string `json:"id"`
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil || created.WebSocketDebuggerURL == "" {
		return m.state, errors.New("browser: failed to open new tab")
	}
	newCDP, err := dialCDP(ctx, created.WebSocketDebuggerURL)
	if err != nil {
		return m.state, err
	}
	if m.cdp != nil {
		_ = m.cdp.Close()
	}
	m.attachCDPLocked(ctx, newCDP, created.ID)
	if targetURL != "about:blank" {
		if m.sentinel != nil && sessionID != "" {
			m.sentinel.NoteUntrusted(sessionID)
		}
		time.Sleep(700 * time.Millisecond)
	}
	m.refreshTabsLocked(ctx)
	return m.snapshotLocked(ctx)
}

func (m *Manager) SwitchTab(ctx context.Context, tabID string) (State, error) {
	tabID = strings.TrimSpace(tabID)
	if tabID == "" {
		return m.Status(), errors.New("browser: tabId is required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.debugPort == 0 {
		return m.state, errors.New("browser: multi-tab unavailable in mock/stopped state")
	}
	client := &http.Client{Timeout: 4 * time.Second}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/json/list", m.debugPort))
	if err != nil {
		return m.state, err
	}
	defer resp.Body.Close()
	var targets []struct {
		ID                   string `json:"id"`
		Type                 string `json:"type"`
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&targets); err != nil {
		return m.state, err
	}
	var wsURL string
	for _, t := range targets {
		if t.ID == tabID && t.Type == "page" {
			wsURL = t.WebSocketDebuggerURL
			break
		}
	}
	if wsURL == "" {
		return m.state, fmt.Errorf("browser: tab %q not found", tabID)
	}
	_, _ = client.Get(fmt.Sprintf("http://127.0.0.1:%d/json/activate/%s", m.debugPort, url.PathEscape(tabID)))
	newCDP, err := dialCDP(ctx, wsURL)
	if err != nil {
		return m.state, err
	}
	if m.cdp != nil {
		_ = m.cdp.Close()
	}
	m.attachCDPLocked(ctx, newCDP, tabID)
	m.refreshTabsLocked(ctx)
	return m.snapshotLocked(ctx)
}

func (m *Manager) CloseTab(ctx context.Context, tabID string) (State, error) {
	tabID = strings.TrimSpace(tabID)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.debugPort == 0 {
		return m.state, errors.New("browser: not running")
	}
	if tabID == "" {
		tabID = m.activeTabID
	}
	client := &http.Client{Timeout: 4 * time.Second}
	_, _ = client.Get(fmt.Sprintf("http://127.0.0.1:%d/json/close/%s", m.debugPort, url.PathEscape(tabID)))
	time.Sleep(150 * time.Millisecond)
	tabs := m.refreshTabsLocked(ctx)
	if len(tabs) == 0 {
		m.stopLocked()
		m.emitStateLocked()
		return m.state, nil
	}
	if tabID == m.activeTabID {
		nextID := tabs[0].ID
		resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/json/list", m.debugPort))
		if err == nil {
			var targets []struct {
				ID                   string `json:"id"`
				WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&targets)
			_ = resp.Body.Close()
			for _, t := range targets {
				if t.ID == nextID && t.WebSocketDebuggerURL != "" {
					if c, cerr := dialCDP(ctx, t.WebSocketDebuggerURL); cerr == nil {
						if m.cdp != nil {
							_ = m.cdp.Close()
						}
						m.attachCDPLocked(ctx, c, nextID)
					}
					break
				}
			}
		}
	}
	m.refreshTabsLocked(ctx)
	return m.snapshotLocked(ctx)
}

func (m *Manager) snapshotLocked(ctx context.Context) (State, error) {
	if m.cdp == nil {
		return m.state, errors.New("browser: not running")
	}
	var evalRes struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
	}
	var evalErr error
	for attempt := 0; attempt < 2; attempt++ {
		evalErr = m.cdp.Call(ctx, "Runtime.evaluate", map[string]any{
			"expression":    domSnapshotJS,
			"returnByValue": true,
		}, &evalRes)
		if evalErr == nil {
			break
		}
		if strings.Contains(evalErr.Error(), "Execution context was destroyed") || strings.Contains(evalErr.Error(), "Cannot find context") {
			select {
			case <-time.After(250 * time.Millisecond):
				continue
			case <-ctx.Done():
				return m.state, ctx.Err()
			}
		}
		break
	}
	if evalErr != nil {
		return m.state, evalErr
	}
	var snap struct {
		URL           string    `json:"url"`
		Title         string    `json:"title"`
		TextExcerpt   string    `json:"textExcerpt"`
		Elements      []Element `json:"elements"`
		HasChallenge  bool      `json:"hasChallenge"`
		ChallengeHint string    `json:"challengeHint"`
	}
	if err := json.Unmarshal(evalRes.Result.Value, &snap); err != nil {
		return m.state, err
	}
	m.state.URL = snap.URL
	m.state.Title = snap.Title
	m.state.TextExcerpt = snap.TextExcerpt
	m.state.Elements = snap.Elements
	m.lastActivity = time.Now()
	m.state.LastActivityAt = m.lastActivity.UnixMilli()
	m.refreshTabsLocked(ctx)

	// HARD SAFETY RULE: NEVER attempt to bypass CAPTCHA / anti-bot gates. Suspend for human Owner Take-Over!
	if snap.HasChallenge {
		m.state.TakeOverRequired = true
		m.state.TakeOverReason = "Human verification gate detected (" + snap.ChallengeHint + ") — Owner Take-Over required"
		if m.store != nil {
			_, _ = m.store.AppendAudit("browser", "browser.takeover_auto", snap.URL, "paused", m.state.TakeOverReason)
		}
	}
	m.emitStateLocked()
	return m.state, nil
}

func (m *Manager) Navigate(ctx context.Context, sessionID, rawURL string) (State, error) {
	st, _, err := m.NavigateWithOptions(ctx, sessionID, rawURL, NavigateOptions{})
	return st, err
}

func (m *Manager) NavigateWithOptions(ctx context.Context, sessionID, rawURL string, opts NavigateOptions) (State, string, error) {
	u, err := m.ValidateURL(ctx, rawURL)
	if err != nil {
		return m.Status(), "", err
	}
	if strings.TrimSpace(opts.ProfileID) != "" {
		if _, serr := m.SwitchProfile(ctx, opts.ProfileID); serr != nil {
			return m.Status(), "", serr
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.state.TakeOverRequired && sessionID != "" && sessionID != "owner" {
		return m.state, "", errors.New("TAKEOVER_REQUIRED: browser is paused for Owner Take-Over; click Resume AI in Browser Stage when finished")
	}
	if err := m.ensureRunningLocked(ctx); err != nil {
		return m.state, "", err
	}
	if m.sentinel != nil && sessionID != "" && sessionID != "owner" {
		m.sentinel.NoteUntrusted(sessionID)
	}
	var navRes struct {
		ErrorText string `json:"errorText"`
	}
	if err := m.cdp.Call(ctx, "Page.navigate", map[string]any{"url": u.String()}, &navRes); err != nil {
		return m.state, "", err
	}
	if strings.TrimSpace(navRes.ErrorText) != "" {
		return m.state, "", fmt.Errorf("browser navigation failed: %s", navRes.ErrorText)
	}
	if m.dialTargetFn == nil {
		m.waitForPageReadyLocked(ctx, 6*time.Second)
	}
	if strings.TrimSpace(opts.WaitFor) != "" {
		_ = m.waitForLocked(ctx, opts.WaitFor, "", 8000)
	}
	if m.store != nil {
		_, _ = m.store.AppendAudit("browser", "browser.navigate", u.Hostname(), "allowed", sanitizeNetworkURL(u.String()))
	}
	st, err := m.snapshotLocked(ctx)
	if err != nil {
		return st, "", err
	}
	var md string
	if opts.ExtractMarkdown {
		md, _ = m.evalStringLocked(ctx, extractMarkdownJS(""))
	}
	return st, md, nil
}

func (m *Manager) waitForPageReadyLocked(ctx context.Context, maxWait time.Duration) {
	deadline := time.Now().Add(maxWait)
	// Give navigation a brief head start so readyState isn't read from the previous about:blank page.
	select {
	case <-time.After(300 * time.Millisecond):
	case <-ctx.Done():
		return
	}
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return
		}
		state, err := m.evalStringLocked(ctx, `document.readyState`)
		if err == nil && (state == "complete" || state == "interactive") {
			if state == "complete" {
				return
			}
		}
		select {
		case <-time.After(200 * time.Millisecond):
		case <-ctx.Done():
			return
		}
	}
}

func (m *Manager) Snapshot(ctx context.Context, sessionID string) (State, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cdp == nil {
		return m.state, errors.New("browser: not running")
	}
	if m.sentinel != nil && sessionID != "" {
		m.sentinel.NoteUntrusted(sessionID)
	}
	return m.snapshotLocked(ctx)
}

func (m *Manager) Screenshot(ctx context.Context) ([]byte, error) {
	return m.ScreenshotWithOptions(ctx, false)
}

// SetScreencast starts or stops CDP Page.startScreencast live JPEG frame pushing (~12 fps) over SSE "browser-frame".
func (m *Manager) SetScreencast(ctx context.Context, enabled bool) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if enabled {
		if m.screencastClients.Load() <= 0 {
			m.screencastClients.Store(1)
		}
		if m.cdp == nil {
			return false, nil
		}
		if !m.screencastActive {
			if err := m.cdp.Call(ctx, "Page.startScreencast", map[string]any{
				"format":        "jpeg",
				"quality":       72,
				"maxWidth":      1280,
				"maxHeight":     800,
				"everyNthFrame": 1,
			}, nil); err != nil {
				return false, err
			}
			m.screencastActive = true
		}
		m.lastActivity = time.Now()
		return true, nil
	}
	m.screencastClients.Store(0)
	if m.cdp != nil && m.screencastActive {
		_ = m.cdp.Call(ctx, "Page.stopScreencast", nil, nil)
	}
	m.screencastActive = false
	return false, nil
}

func (m *Manager) ScreencastActive() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.screencastActive && m.cdp != nil
}

// ScreenshotWithOptions captures a live JPEG screenshot; when annotated=true, draws temporary
// Set-of-Marks [#ref] overlays on interactive elements for multimodal AI grounding and cleans them up.
func (m *Manager) ScreenshotWithOptions(ctx context.Context, annotated bool) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cdp == nil {
		return nil, errors.New("browser: not running")
	}
	if annotated {
		_ = m.cdp.Call(ctx, "Runtime.evaluate", map[string]any{"expression": injectSoMOverlayJS, "returnByValue": true}, nil)
		defer func() {
			cleanCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = m.cdp.Call(cleanCtx, "Runtime.evaluate", map[string]any{"expression": removeSoMOverlayJS, "returnByValue": true}, nil)
		}()
	}
	var res struct {
		Data string `json:"data"`
	}
	if err := m.cdp.Call(ctx, "Page.captureScreenshot", map[string]any{
		"format":  "jpeg",
		"quality": 80,
	}, &res); err != nil {
		return nil, err
	}
	m.lastActivity = time.Now()
	return base64.StdEncoding.DecodeString(res.Data)
}

func (m *Manager) SetTakeOver(active bool, reason string) State {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.state.TakeOverRequired = active
	if active {
		if strings.TrimSpace(reason) == "" {
			reason = "Owner manually took over browser control"
		}
		m.state.TakeOverReason = reason
	} else {
		m.state.TakeOverReason = ""
	}
	if m.store != nil {
		act := "browser.takeover_on"
		if !active {
			act = "browser.takeover_off"
		}
		_, _ = m.store.AppendAudit("owner", act, m.state.URL, "allowed", m.state.TakeOverReason)
	}
	m.emitStateLocked()
	return m.state
}

// Extract produces AI-native structured page views: semantic markdown, links, tables,
// interactive refs, passive network XHR telemetry, or a live C++ fingerprint self-audit.
func (m *Manager) Extract(ctx context.Context, sessionID, mode, selector string) (ExtractResult, error) {
	mode = strings.ToLower(strings.TrimSpace(mode))
	if mode == "" {
		mode = "markdown"
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if mode == "fingerprint" {
		if err := m.ensureRunningLocked(ctx); err != nil {
			return ExtractResult{}, err
		}
	}
	if m.cdp == nil {
		return ExtractResult{}, errors.New("browser: not running")
	}
	if m.sentinel != nil && sessionID != "" && mode != "fingerprint" {
		m.sentinel.NoteUntrusted(sessionID)
	}
	out := ExtractResult{
		Mode:  mode,
		URL:   m.state.URL,
		Title: m.state.Title,
	}
	switch mode {
	case "markdown":
		md, err := m.evalStringLocked(ctx, extractMarkdownJS(selector))
		if err != nil {
			return out, err
		}
		out.Markdown = md
	case "links":
		raw, err := m.evalRawLocked(ctx, extractLinksJS(selector))
		if err != nil {
			return out, err
		}
		_ = json.Unmarshal(raw, &out.Links)
	case "tables":
		raw, err := m.evalRawLocked(ctx, extractTablesJS(selector))
		if err != nil {
			return out, err
		}
		_ = json.Unmarshal(raw, &out.Tables)
	case "interactive":
		st, err := m.snapshotLocked(ctx)
		if err != nil {
			return out, err
		}
		out.URL = st.URL
		out.Title = st.Title
		out.Elements = st.Elements
	case "network":
		out.Network = append([]NetworkEntry(nil), m.networkLog...)
	case "axtree":
		var axRes struct {
			Nodes []struct {
				NodeID  string `json:"nodeId"`
				Ignored bool   `json:"ignored"`
				Role    *struct {
					Value any `json:"value"`
				} `json:"role"`
				Name *struct {
					Value any `json:"value"`
				} `json:"name"`
				Value *struct {
					Value any `json:"value"`
				} `json:"value"`
			} `json:"nodes"`
		}
		if err := m.cdp.Call(ctx, "Accessibility.getFullAXTree", map[string]any{"depth": 6}, &axRes); err != nil {
			return out, err
		}
		compact := make([]any, 0, min(len(axRes.Nodes), 250))
		for _, n := range axRes.Nodes {
			if n.Ignored || len(compact) >= 250 {
				continue
			}
			role := ""
			if n.Role != nil && n.Role.Value != nil {
				role = fmt.Sprint(n.Role.Value)
			}
			name := ""
			if n.Name != nil && n.Name.Value != nil {
				name = strings.TrimSpace(fmt.Sprint(n.Name.Value))
			}
			val := ""
			if n.Value != nil && n.Value.Value != nil {
				val = strings.TrimSpace(fmt.Sprint(n.Value.Value))
			}
			if role == "" || role == "none" || role == "generic" && name == "" && val == "" {
				continue
			}
			if len(name) > 140 {
				name = name[:140]
			}
			if len(val) > 100 {
				val = val[:100]
			}
			entry := map[string]any{"role": role}
			if name != "" {
				entry["name"] = name
			}
			if val != "" {
				entry["value"] = val
			}
			compact = append(compact, entry)
		}
		out.AXTree = compact
	case "fingerprint":
		raw, err := m.evalRawLocked(ctx, auditFingerprintJS)
		if err != nil {
			return out, err
		}
		fp := make(map[string]any)
		_ = json.Unmarshal(raw, &fp)
		prof := m.activeProfileLocked()
		fp["kernelKind"] = m.kernelKind
		fp["kernelVersion"] = m.kernelVersion
		fp["displayMode"] = m.displayMode
		fp["sandboxMode"] = m.sandboxMode
		fp["profileId"] = prof.ID
		fp["profileName"] = prof.Name
		fp["seed"] = prof.Seed
		fp["configuredPlatform"] = prof.Platform
		fp["configuredBrand"] = prof.Brand
		out.Fingerprint = fp
	default:
		return out, fmt.Errorf("browser: unsupported extract mode %q (use markdown, links, tables, interactive, axtree, network, or fingerprint)", mode)
	}
	m.lastActivity = time.Now()
	return out, nil
}

// Act executes one AI-initiated browser interaction using trusted hardware-level CDP events.
// Strictly blocked whenever Owner Take-Over is active!
func (m *Manager) Act(ctx context.Context, sessionID string, req ActionRequest) (State, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, err := m.execActionLocked(ctx, sessionID, req)
	if err != nil {
		return m.state, err
	}
	return m.snapshotLocked(ctx)
}

// BatchAct runs up to 20 sequential AI browser actions in one tool turn, halting immediately on error
// or if any page step triggers a human-verification challenge (TAKEOVER_REQUIRED).
func (m *Manager) BatchAct(ctx context.Context, sessionID string, steps []ActionRequest) (BatchResult, error) {
	if len(steps) == 0 {
		return BatchResult{State: m.Status()}, errors.New("browser: batch steps cannot be empty")
	}
	if len(steps) > 20 {
		steps = steps[:20]
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	res := BatchResult{Total: len(steps)}
	for i, step := range steps {
		prevURL := m.state.URL
		outStr, err := m.execActionLocked(ctx, sessionID, step)
		if err != nil {
			res.StoppedOn = fmt.Sprintf("step %d (%s): %v", i+1, step.Kind, err)
			res.State = m.state
			return res, err
		}
		if outStr != "" {
			res.EvalOut = outStr
		}
		res.Completed = i + 1
		isLast := i == len(steps)-1
		// Only re-index DOM mid-batch when navigation likely occurred; avoid shifting data-nyx-ref numbers mid-form!
		needsSnap := isLast || step.Kind == "navigate" || (step.Kind == "press_key" && strings.EqualFold(step.Key, "Enter"))
		if !needsSnap && step.Kind == "click_ref" {
			if curURL, uerr := m.evalStringLocked(ctx, `window.location.href`); uerr == nil && curURL != "" && curURL != prevURL {
				needsSnap = true
			}
		}
		if needsSnap {
			st, snapErr := m.snapshotLocked(ctx)
			res.State = st
			if snapErr != nil {
				res.StoppedOn = snapErr.Error()
				return res, snapErr
			}
			if st.TakeOverRequired {
				res.StoppedOn = "TAKEOVER_REQUIRED: " + st.TakeOverReason
				return res, errors.New(res.StoppedOn)
			}
		}
	}
	return res, nil
}

func (m *Manager) execActionLocked(ctx context.Context, sessionID string, req ActionRequest) (string, error) {
	if req.Kind == "navigate" && strings.TrimSpace(req.URL) != "" {
		u, err := m.ValidateURL(ctx, req.URL)
		if err != nil {
			return "", err
		}
		if err := m.ensureRunningLocked(ctx); err != nil {
			return "", err
		}
		if m.state.TakeOverRequired {
			return "", errors.New("TAKEOVER_REQUIRED: browser awaits Owner Take-Over in Web Console; AI interaction suspended")
		}
		if m.sentinel != nil && sessionID != "" {
			m.sentinel.NoteUntrusted(sessionID)
		}
		if err := m.cdp.Call(ctx, "Page.navigate", map[string]any{"url": u.String()}, nil); err != nil {
			return "", err
		}
		if m.dialTargetFn == nil {
			time.Sleep(850 * time.Millisecond)
		}
		return "", nil
	}

	if m.cdp == nil {
		return "", errors.New("browser: not running")
	}
	if m.state.TakeOverRequired {
		return "", errors.New("TAKEOVER_REQUIRED: browser awaits Owner Take-Over in Web Console; AI interaction suspended")
	}
	if m.sentinel != nil && sessionID != "" {
		m.sentinel.NoteUntrusted(sessionID)
	}

	switch req.Kind {
	case "click_ref":
		x, y, ok, err := m.locateRefLocked(ctx, req.Ref, false, false)
		if err != nil || !ok {
			return "", errors.New("browser: element ref not found")
		}
		// Real hardware-level CDP mouse sequence (event.isTrusted === true!)
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseMoved", "x": x - 1, "y": y - 1}, nil)
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseMoved", "x": x, "y": y}, nil)
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1}, nil)
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1}, nil)
	case "hover_ref":
		x, y, ok, err := m.locateRefLocked(ctx, req.Ref, false, false)
		if err != nil || !ok {
			return "", errors.New("browser: element ref not found")
		}
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseMoved", "x": x, "y": y}, nil)
	case "type_ref":
		x, y, ok, err := m.locateRefLocked(ctx, req.Ref, true, req.Clear)
		if err != nil || !ok {
			return "", errors.New("browser: input ref not found")
		}
		if x > 0 && y > 0 {
			_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1}, nil)
			_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1}, nil)
		}
		if err := m.cdp.Call(ctx, "Input.insertText", map[string]any{"text": req.Text}, nil); err != nil {
			return "", err
		}
		if req.Submit {
			_ = m.dispatchKeyLocked(ctx, "Enter")
		}
	case "select_ref":
		val := req.Value
		if val == "" {
			val = req.Text
		}
		if err := m.evalExpectTrueLocked(ctx, selectRefJS(req.Ref, val), "select option not found"); err != nil {
			return "", err
		}
	case "press_key":
		if err := m.dispatchKeyLocked(ctx, req.Key); err != nil {
			return "", err
		}
	case "scroll":
		dy := req.DeltaY
		dx := req.DeltaX
		if dy == 0 && dx == 0 {
			dy = 480
		}
		if req.Ref > 0 {
			_, _, _, _ = m.locateRefLocked(ctx, req.Ref, false, false)
		} else {
			_ = m.cdp.Call(ctx, "Runtime.evaluate", map[string]any{"expression": fmt.Sprintf("window.scrollBy(%d, %d)", dx, dy)}, nil)
		}
	case "wait_for":
		if err := m.waitForLocked(ctx, req.Selector, req.Text, req.TimeoutMs); err != nil {
			return "", err
		}
	case "eval_js":
		expr := strings.TrimSpace(req.Expression)
		if expr == "" {
			return "", errors.New("browser: expression is required for eval_js")
		}
		raw, err := m.evalRawLocked(ctx, expr)
		if err != nil {
			return "", err
		}
		s := string(raw)
		if len(s) > 16000 {
			s = s[:16000] + "...[truncated]"
		}
		return s, nil
	default:
		return "", fmt.Errorf("browser: unsupported action kind %q", req.Kind)
	}
	if m.dialTargetFn == nil && req.Kind != "wait_for" {
		time.Sleep(300 * time.Millisecond)
	}
	return "", nil
}

func (m *Manager) locateRefLocked(ctx context.Context, ref int, focus, clear bool) (x, y float64, ok bool, err error) {
	if ref <= 0 {
		return 0, 0, false, errors.New("invalid ref")
	}
	raw, err := m.evalRawLocked(ctx, locateRefJS(ref, focus, clear))
	if err != nil {
		return 0, 0, false, err
	}
	// Backwards-compatible handling if mock CDP returns boolean true
	if strings.TrimSpace(string(raw)) == "true" {
		return 100, 100, true, nil
	}
	var loc struct {
		Found bool    `json:"found"`
		X     float64 `json:"x"`
		Y     float64 `json:"y"`
	}
	if json.Unmarshal(raw, &loc) != nil || !loc.Found {
		return 0, 0, false, nil
	}
	return loc.X, loc.Y, true, nil
}

func (m *Manager) waitForLocked(ctx context.Context, selector, text string, timeoutMs int) error {
	if timeoutMs <= 0 {
		timeoutMs = 5000
	}
	if timeoutMs > 15000 {
		timeoutMs = 15000
	}
	if strings.TrimSpace(selector) == "" && strings.TrimSpace(text) == "" {
		if timeoutMs > 10000 {
			timeoutMs = 10000
		}
		select {
		case <-time.After(time.Duration(timeoutMs) * time.Millisecond):
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)
	expr := waitForJS(selector, text)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := m.evalExpectTrueLocked(ctx, expr, "not ready"); err == nil {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("browser: wait_for timed out after %dms (selector=%q text=%q)", timeoutMs, selector, text)
}

// ScopedRecon executes read-only AI browser reconnaissance strictly confined to a Cairn project's
// owner-approved TargetScope allowlist (fail-closed if target host is outside allowedTargets!).
func (m *Manager) ScopedRecon(ctx context.Context, allowedTargets []string, rawURL, mode string) (string, error) {
	u, err := m.ValidateURL(ctx, rawURL)
	if err != nil {
		return "", err
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	allowed := false
	for _, pat := range allowedTargets {
		pat = strings.ToLower(strings.TrimSpace(pat))
		if pat == "" {
			continue
		}
		if strings.HasPrefix(pat, "*.") {
			suf := strings.TrimPrefix(pat, "*.")
			if host == suf || strings.HasSuffix(host, "."+suf) {
				allowed = true
				break
			}
		} else if host == pat {
			allowed = true
			break
		}
	}
	if !allowed {
		return "", fmt.Errorf("browser: target %q is outside Cairn authorized TargetScope", host)
	}
	if mode == "" {
		mode = "markdown"
	}
	st, _, err := m.NavigateWithOptions(ctx, "cairn", u.String(), NavigateOptions{})
	if err != nil {
		return "", err
	}
	if st.TakeOverRequired {
		return "TAKEOVER_REQUIRED: " + st.TakeOverReason, nil
	}
	ext, err := m.Extract(ctx, "cairn", mode, "")
	if err != nil {
		return "", err
	}
	netExt, _ := m.Extract(ctx, "cairn", "network", "")
	payload, _ := json.Marshal(map[string]any{
		"url":      st.URL,
		"title":    st.Title,
		"extract":  ext,
		"elements": len(st.Elements),
		"network":  netExt.Network,
	})
	return "[UNTRUSTED_CAIRN_BROWSER_RECON]\n" + string(payload), nil
}

// OwnerInput forwards direct human owner clicks, scrolls, and typing onto the live browser viewport (works during Take-Over!).
func (m *Manager) OwnerInput(ctx context.Context, req InputRequest) (State, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cdp == nil {
		return m.state, errors.New("browser: not running")
	}
	switch req.Kind {
	case "click":
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mousePressed", "x": req.X, "y": req.Y, "button": "left", "clickCount": 1}, nil)
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseReleased", "x": req.X, "y": req.Y, "button": "left", "clickCount": 1}, nil)
	case "move":
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseMoved", "x": req.X, "y": req.Y}, nil)
	case "wheel", "scroll":
		_ = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseWheel", "x": req.X, "y": req.Y, "deltaX": 0, "deltaY": req.DeltaY}, nil)
	case "text":
		if err := m.cdp.Call(ctx, "Input.insertText", map[string]any{"text": req.Text}, nil); err != nil {
			return m.state, err
		}
	case "key":
		if err := m.dispatchKeyLocked(ctx, req.Key); err != nil {
			return m.state, err
		}
	default:
		return m.state, fmt.Errorf("browser: unsupported owner input %q", req.Kind)
	}
	m.lastActivity = time.Now()
	return m.snapshotLocked(ctx)
}

var virtualKeyCodes = map[string]int{
	"Backspace": 8, "Tab": 9, "Enter": 13, "Escape": 27, "Space": 32, " ": 32,
	"PageUp": 33, "PageDown": 34, "End": 35, "Home": 36,
	"ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40, "Delete": 46,
}

func (m *Manager) dispatchKeyLocked(ctx context.Context, key string) error {
	if key == "" {
		return errors.New("browser: key is empty")
	}
	vk := virtualKeyCodes[key]
	downParams := map[string]any{"type": "keyDown", "key": key}
	upParams := map[string]any{"type": "keyUp", "key": key}
	if vk > 0 {
		downParams["windowsVirtualKeyCode"] = vk
		downParams["nativeVirtualKeyCode"] = vk
		upParams["windowsVirtualKeyCode"] = vk
		upParams["nativeVirtualKeyCode"] = vk
	}
	if key == "Enter" {
		downParams["text"] = "\r"
	}
	if err := m.cdp.Call(ctx, "Input.dispatchKeyEvent", downParams, nil); err != nil {
		return err
	}
	return m.cdp.Call(ctx, "Input.dispatchKeyEvent", upParams, nil)
}

func (m *Manager) evalRawLocked(ctx context.Context, js string) (json.RawMessage, error) {
	var res struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	}
	if err := m.cdp.Call(ctx, "Runtime.evaluate", map[string]any{
		"expression":    js,
		"returnByValue": true,
	}, &res); err != nil {
		return nil, err
	}
	if res.ExceptionDetails != nil {
		return nil, errors.New("browser js exception: " + res.ExceptionDetails.Text)
	}
	return res.Result.Value, nil
}

func (m *Manager) evalStringLocked(ctx context.Context, js string) (string, error) {
	raw, err := m.evalRawLocked(ctx, js)
	if err != nil {
		return "", err
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, nil
	}
	return string(raw), nil
}

func (m *Manager) evalExpectTrueLocked(ctx context.Context, js, failMsg string) error {
	raw, err := m.evalRawLocked(ctx, js)
	if err != nil {
		return err
	}
	var ok bool
	if json.Unmarshal(raw, &ok) != nil || !ok {
		return errors.New("browser: " + failMsg)
	}
	return nil
}

// BlindFill resolves a login item strictly inside Go memory from Personal Safe, verifies exact/subdomain site match (P4),
// and types credentials via CDP without EVER returning raw passwords or TOTP seeds to the LLM or logs!
func (m *Manager) BlindFill(ctx context.Context, safeItemID string) (BlindFillResult, error) {
	return m.BlindFillStep(ctx, safeItemID, "auto")
}

// BlindFillStep supports both single-page logins ("auto") and multi-step SSO flows ("username", "password", "totp"),
// guarding TOTP rollovers (<4s left in the 30s window) and triggering React/Next.js controlled-input events safely.
func (m *Manager) BlindFillStep(ctx context.Context, safeItemID, step string) (BlindFillResult, error) {
	if m.safe == nil {
		return BlindFillResult{}, errors.New("browser: personal safe unavailable")
	}
	step = strings.ToLower(strings.TrimSpace(step))
	if step == "" {
		step = "auto"
	}
	var itemSite string
	for _, it := range m.safe.ListOwner() {
		if it.ID == safeItemID && it.Kind == safe.KindLogin {
			itemSite = it.Site
			break
		}
	}
	if itemSite == "" {
		return BlindFillResult{}, errors.New("browser: login item not found in Personal Safe")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.state.TakeOverRequired {
		return BlindFillResult{}, errors.New("TAKEOVER_REQUIRED: browser is paused for Owner Take-Over; click Resume AI in Browser Stage when finished")
	}
	if m.cdp == nil {
		return BlindFillResult{}, errors.New("browser: navigate to the target login page first")
	}
	// Verify live page URL directly from CDP instead of trusting cached state.URL.
	liveURL := m.state.URL
	if got, err := m.evalStringLocked(ctx, `window.location.href`); err == nil && (strings.HasPrefix(got, "http://") || strings.HasPrefix(got, "https://")) {
		liveURL = got
	}
	if liveURL == "" {
		return BlindFillResult{}, errors.New("browser: navigate to the target login page first")
	}
	curU, err := url.Parse(liveURL)
	if err != nil {
		return BlindFillResult{}, errors.New("browser: invalid current page URL")
	}
	isLoopback := curU.Hostname() == "127.0.0.1" || strings.EqualFold(curU.Hostname(), "localhost")
	if !strings.EqualFold(curU.Scheme, "https") && !(m.allowTestLoopback && isLoopback) {
		return BlindFillResult{}, errors.New("blind-fill blocked: refusing to fill credentials on non-HTTPS page")
	}
	if !hostMatchesSite(curU.Hostname(), itemSite) {
		if m.store != nil {
			_, _ = m.store.AppendAudit("browser", "browser.blind_fill_blocked", sanitizeNetworkURL(liveURL), "denied", "host mismatch for safe item "+safeItemID)
		}
		return BlindFillResult{}, fmt.Errorf("blind-fill blocked: current host %q does not match safe item site %q", curU.Hostname(), itemSite)
	}

	user, pass, totp, err := m.safe.ResolveLoginSecret(safeItemID)
	if err != nil {
		return BlindFillResult{}, err
	}

	const reactClearHelpers = `
		const clearControlled = (el) => {
			el.focus();
			const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
			if (proto && proto.set) { proto.set.call(el, ''); } else { el.value = ''; }
			el.dispatchEvent(new Event('input', { bubbles: true }));
			el.dispatchEvent(new Event('change', { bubbles: true }));
		};
	`
	const reactNotifyJS = `(() => {
		const el = document.activeElement;
		if (!el || el.tagName !== 'INPUT') return true;
		el.dispatchEvent(new Event('input', { bubbles: true }));
		el.dispatchEvent(new Event('change', { bubbles: true }));
		return true;
	})()`

	filled := make([]string, 0, 3)
	focusAndFill := func(selectorJS, secretValue, fieldName string) {
		if secretValue == "" {
			return
		}
		if err := m.evalExpectTrueLocked(ctx, selectorJS, "field not found"); err == nil {
			if err := m.cdp.Call(ctx, "Input.insertText", map[string]any{"text": secretValue}, nil); err == nil {
				_ = m.evalExpectTrueLocked(ctx, reactNotifyJS, "notify")
				filled = append(filled, fieldName)
			}
		}
	}

	if step == "auto" || step == "username" {
		focusAndFill(`(() => {`+reactClearHelpers+`
			const isVis = (el) => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return (r.width > 0 && r.height > 0) && st.visibility !== 'hidden' && st.display !== 'none'; };
			const pw = Array.from(document.querySelectorAll('input[type="password"]')).find(isVis);
			const root = (pw && pw.form) ? pw.form : document;
			const sels = ['input[autocomplete="username"]', 'input[type="email"]', 'input[name*="email" i]', 'input[name*="user" i]', 'input[name*="login" i]', 'input[type="text"]'];
			for (const s of sels) {
				const hit = Array.from(root.querySelectorAll(s)).find(isVis);
				if (hit) { clearControlled(hit); return true; }
			}
			return false;
		})()`, user, "username")
	}
	if step == "auto" || step == "password" {
		focusAndFill(`(() => {`+reactClearHelpers+`
			const isVis = (el) => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return (r.width > 0 && r.height > 0) && st.visibility !== 'hidden' && st.display !== 'none'; };
			const hit = Array.from(document.querySelectorAll('input[type="password"]')).find(isVis);
			if (!hit) return false;
			clearControlled(hit); return true;
		})()`, pass, "password")
	}
	if (step == "auto" || step == "totp") && totp != "" {
		// Wait across the 30s TOTP boundary if <4 seconds remain so the site never rejects an expiring OTP!
		if rem := 30 - (time.Now().Unix() % 30); rem < 4 {
			select {
			case <-time.After(time.Duration(rem)*time.Second + 200*time.Millisecond):
				if _, _, freshTotp, ferr := m.safe.ResolveLoginSecret(safeItemID); ferr == nil && freshTotp != "" {
					totp = freshTotp
				}
			case <-ctx.Done():
				return BlindFillResult{}, ctx.Err()
			}
		}
		focusAndFill(`(() => {`+reactClearHelpers+`
			const isVis = (el) => { if (!el || el.disabled) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return (r.width > 0 && r.height > 0) && st.visibility !== 'hidden' && st.display !== 'none'; };
			const sels = ['input[autocomplete="one-time-code"]', 'input[name*="otp" i]', 'input[name*="totp" i]', 'input[name*="code" i]', 'input[inputmode="numeric"]'];
			for (const s of sels) {
				const hit = Array.from(document.querySelectorAll(s)).find(isVis);
				if (hit) { clearControlled(hit); return true; }
			}
			return false;
		})()`, totp, "totp")
	}

	if m.store != nil {
		_, _ = m.store.AppendAudit("browser", "browser.blind_fill", curU.Hostname(), "allowed", fmt.Sprintf("item=%s step=%s fields=%s", safeItemID, step, strings.Join(filled, ",")))
	}
	return BlindFillResult{OK: len(filled) > 0, Site: curU.Hostname(), Filled: filled}, nil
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
	return cur == site || strings.HasSuffix(cur, "."+site)
}
