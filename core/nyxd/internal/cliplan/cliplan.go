package cliplan

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	plansStateFile        = "cli_plans.json"
	antigravityTarballURL = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz"
	antigravityTarballSHA = "67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0"
	npmRegistry           = "https://registry.npmjs.org/"
	signInSessionTimeout  = 10 * time.Minute
	maxSignInOutputBytes  = 8192
)

// VendorSpec defines one of the 4 native Code Plan subscription CLIs.
type VendorSpec struct {
	ID             string   `json:"id"`
	RouteProvider  string   `json:"routeProvider"`
	Label          string   `json:"label"`
	PlanName       string   `json:"planName"`
	Binary         string   `json:"binary"`
	DefaultModel   string   `json:"defaultModel"`
	Models         []string `json:"models"`
	LoginArgs      []string `json:"-"`
	AllowedDomains []string `json:"allowedDomains"`
	AuthHintPaths  []string `json:"-"`
}

var vendorOrder = []string{"cc", "codex", "grokbuild", "antigravity"}

var vendorSpecs = map[string]VendorSpec{
	"cc": {
		ID:             "cc",
		RouteProvider:  "cc-plan",
		Label:          "Claude Code",
		PlanName:       "Anthropic Pro / Max ($0 API)",
		Binary:         "claude",
		DefaultModel:   "default",
		LoginArgs:      []string{"auth", "login"},
		AllowedDomains: []string{"claude.ai", "claude.com", "anthropic.com"},
		AuthHintPaths:  []string{".claude/.credentials.json", ".claude/credentials.json", ".claude.json", ".config/claude/credentials.json"},
	},
	"codex": {
		ID:             "codex",
		RouteProvider:  "codex-plan",
		Label:          "OpenAI Codex",
		PlanName:       "ChatGPT Plus / Pro ($0 API)",
		Binary:         "codex",
		DefaultModel:   "default",
		LoginArgs:      []string{"login", "--device-auth"},
		AllowedDomains: []string{"openai.com", "chatgpt.com"},
		AuthHintPaths:  []string{".codex/auth.json", ".config/codex/auth.json"},
	},
	"grokbuild": {
		ID:             "grokbuild",
		RouteProvider:  "grokbuild-plan",
		Label:          "Grok Build",
		PlanName:       "SuperGrok / xAI Plan ($0 API)",
		Binary:         "grok",
		DefaultModel:   "default",
		LoginArgs:      []string{"login", "--device-auth"},
		AllowedDomains: []string{"x.ai", "grok.com"},
		AuthHintPaths:  []string{".grok/auth.json", ".grok/credentials.json", ".config/grok/auth.json", ".config/xai/auth.json"},
	},
	"antigravity": {
		ID:             "antigravity",
		RouteProvider:  "antigravity-plan",
		Label:          "Google Antigravity",
		PlanName:       "Google AI Pro / Ultra ($0 API)",
		Binary:         "antigravity",
		DefaultModel:   "default",
		LoginArgs:      []string{"login", "--no-browser"},
		AllowedDomains: []string{"google.com", "accounts.google.com", "antigravity.google"},
		AuthHintPaths:  []string{".antigravity/auth.json", ".antigravity/credentials.json", ".config/antigravity/auth.json", ".config/antigravity/credentials.json", ".gemini/antigravity-cli/auth.json", ".gemini/antigravity-cli/credentials.json", ".gemini/antigravity-cli/oauth_creds.json", ".config/antigravity-cli/auth.json"},
	},
}

// PLAN_UNSET_ENV strictly strips pay-as-you-go API keys from all 4 Code Plan CLI subprocesses
// so monthly subscriptions are ALWAYS used at $0 incremental API cost.
var planUnsetEnv = map[string]bool{
	"ANTHROPIC_API_KEY":      true,
	"ANTHROPIC_AUTH_TOKEN":   true,
	"ANTHROPIC_BASE_URL":     true,
	"OPENAI_API_KEY":         true,
	"CODEX_API_KEY":          true,
	"OPENAI_BASE_URL":        true,
	"XAI_API_KEY":            true,
	"GEMINI_API_KEY":         true,
	"GOOGLE_API_KEY":         true,
	"GOOGLE_GEMINI_BASE_URL": true,
}

type PlanModelInfo struct {
	ID               string   `json:"id"`
	DefaultEffort    string   `json:"defaultEffort,omitempty"`
	SupportedEfforts []string `json:"supportedEfforts,omitempty"`
}

func defaultVendorEfforts(vendor string) []string {
	switch vendor {
	case "grokbuild":
		return []string{"none", "low", "medium", "high", "xhigh"}
	case "cc", "codex", "antigravity":
		return []string{"none", "low", "medium", "high", "xhigh", "max"}
	default:
		return []string{"low", "medium", "high"}
	}
}

type persistedVendorState struct {
	SignedIn         bool            `json:"signedIn"`
	CLIVersion       string          `json:"cliVersion,omitempty"`
	DiscoveredModels []string        `json:"discoveredModels,omitempty"`
	ModelDetails     []PlanModelInfo `json:"modelDetails,omitempty"`
	CustomModels     []string        `json:"customModels,omitempty"`
	DiscoveredAt     int64           `json:"discoveredAt,omitempty"`
	UpdatedAt        int64           `json:"updatedAt,omitempty"`
	Discovery        *Discovery      `json:"discovery,omitempty"`
}

// Discovery tells where the model list of a plan comes from.
type Discovery struct {
	Source string `json:"source"` // "live" | "cached" | "failed"
	Error  string `json:"error,omitempty"`
}

type SignInState struct {
	Vendor     string `json:"vendor"`
	State      string `json:"state"` // "idle" | "running" | "completed" | "error"
	URL        string `json:"url,omitempty"`
	DeviceCode string `json:"deviceCode,omitempty"`
	Output     string `json:"output,omitempty"`
	Error      string `json:"error,omitempty"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	FinishedAt int64  `json:"finishedAt,omitempty"`
}

type PlanStatus struct {
	ID               string          `json:"id"`
	RouteProvider    string          `json:"routeProvider"`
	DefaultRoute     string          `json:"defaultRoute"`
	Label            string          `json:"label"`
	PlanName         string          `json:"planName"`
	Binary           string          `json:"binary"`
	Installed        bool            `json:"installed"`
	BinaryPath       string          `json:"binaryPath,omitempty"`
	CLIVersion       string          `json:"cliVersion,omitempty"`
	SignedIn         bool            `json:"signedIn"`
	DefaultModel     string          `json:"defaultModel"`
	Models           []string        `json:"models"`
	ModelDetails     []PlanModelInfo `json:"modelDetails,omitempty"`
	SupportedEfforts []string        `json:"supportedEfforts"`
	CustomModels     []string        `json:"customModels,omitempty"`
	DiscoveredAt     int64           `json:"discoveredAt,omitempty"`
	Discovery        *Discovery      `json:"discovery,omitempty"`
	SignIn           SignInState     `json:"signIn"`
}

type activeSignIn struct {
	mu     sync.Mutex
	vendor string
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	cancel context.CancelFunc
	status SignInState
}

type Manager struct {
	mu           sync.Mutex
	homeDir      string
	plansDir     string
	binDir       string
	npmDir       string
	store        *store.Store
	vault        *pqcrypto.Vault
	egress       *egress.Router
	codexRPC     *codexRPCClient
	onEvent      func(kind string, payload any)
	persisted    map[string]persistedVendorState
	signIns      map[string]*activeSignIn
	installing   map[string]bool
	binOverrides map[string]string // test seam
	forceNonce   bool              // test seam
}

func New(homeDir string, st *store.Store, eg *egress.Router) (*Manager, error) {
	if homeDir == "" {
		return nil, errors.New("cliplan: homeDir required")
	}
	plansDir := filepath.Join(homeDir, "cli-plans")
	binDir := filepath.Join(plansDir, "bin")
	npmDir := filepath.Join(plansDir, "npm-global")
	execDir := filepath.Join(plansDir, ".exec-sandbox")
	for _, d := range []string{plansDir, binDir, npmDir, execDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return nil, err
		}
	}
	_ = os.Chmod(execDir, 0o700)
	m := &Manager{
		homeDir:      homeDir,
		plansDir:     plansDir,
		binDir:       binDir,
		npmDir:       npmDir,
		store:        st,
		egress:       eg,
		codexRPC:     newCodexRPCClient(),
		persisted:    make(map[string]persistedVendorState),
		signIns:      make(map[string]*activeSignIn),
		installing:   make(map[string]bool),
		binOverrides: make(map[string]string),
	}
	m.sweepTempPromptFiles()
	_ = m.Reload()
	return m, nil
}

func (m *Manager) SetVault(v *pqcrypto.Vault) {
	m.mu.Lock()
	m.vault = v
	m.mu.Unlock()
	for _, id := range vendorOrder {
		m.syncTransientAuthSecrets(id)
	}
}

func (m *Manager) OnNetworkPolicyChanged() {
	if m.codexRPC != nil {
		m.codexRPC.Close()
	}
}

func (m *Manager) isolatedExecDir() string {
	dir := filepath.Join(m.plansDir, ".exec-sandbox")
	_ = os.MkdirAll(dir, 0o700)
	_ = os.Chmod(dir, 0o700)
	return dir
}

func (m *Manager) hasBinOverride(vendor string) bool {
	m.mu.Lock()
	ov := m.binOverrides[vendor]
	m.mu.Unlock()
	return ov != ""
}

// syncTransientAuthSecrets extracts active OAuth access/refresh tokens from a vendor's isolated
// auth files and registers them in Vault.Redact() in memory so they can never leak into logs or LLM output.
func (m *Manager) syncTransientAuthSecrets(vendor string) {
	m.mu.Lock()
	v := m.vault
	m.mu.Unlock()
	if v == nil {
		return
	}
	spec, ok := vendorSpecs[vendor]
	if !ok {
		return
	}
	home := m.vendorHome(vendor)
	var walk func(key string, val any)
	walk = func(key string, val any) {
		switch x := val.(type) {
		case map[string]any:
			for k, cv := range x {
				walk(k, cv)
			}
		case []any:
			for _, it := range x {
				walk(key, it)
			}
		case string:
			lk := strings.ToLower(key)
			if len(x) >= 16 && (strings.Contains(lk, "token") || strings.Contains(lk, "secret") || strings.Contains(lk, "key") || strings.Contains(lk, "refresh") || strings.Contains(lk, "bearer")) {
				v.RegisterTransientSecret(x)
			}
		}
	}
	for _, rel := range spec.AuthHintPaths {
		raw, err := os.ReadFile(filepath.Join(home, rel))
		if err != nil || len(raw) == 0 || len(raw) > 512*1024 {
			continue
		}
		var parsed any
		if json.Unmarshal(raw, &parsed) == nil {
			walk("", parsed)
		}
	}
}

// sweepTempPromptFiles removes prompts and images that a crash left behind.
func (m *Manager) sweepTempPromptFiles() {
	dirs := []string{m.plansDir}
	for _, id := range vendorOrder {
		dirs = append(dirs, m.vendorHome(id))
	}
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			for _, prefix := range []string{".nyx-grok-prompt-", ".nyx-cc-sys-", ".nyx-image-"} {
				if strings.HasPrefix(e.Name(), prefix) {
					_ = os.Remove(filepath.Join(dir, e.Name()))
				}
			}
		}
	}
}

func (m *Manager) SetEventSink(fn func(kind string, payload any)) {
	m.mu.Lock()
	m.onEvent = fn
	m.mu.Unlock()
}

func (m *Manager) emit(kind string, payload any) {
	m.mu.Lock()
	fn := m.onEvent
	m.mu.Unlock()
	if fn != nil {
		go fn(kind, payload)
	}
}

func (m *Manager) Reload() error {
	loaded := make(map[string]persistedVendorState)
	if m.store != nil {
		var saved map[string]persistedVendorState
		ok, err := m.store.LoadJSON(plansStateFile, &saved)
		if err != nil {
			return err
		}
		if ok && saved != nil {
			loaded = saved
		}
	}
	m.mu.Lock()
	m.persisted = loaded
	m.mu.Unlock()
	return nil
}

func (m *Manager) saveStateLocked() {
	if m.store != nil {
		_ = m.store.SaveJSON(plansStateFile, m.persisted)
	}
}

func (m *Manager) Close() {
	if m.codexRPC != nil {
		m.codexRPC.Close()
	}
	m.mu.Lock()
	active := make([]*activeSignIn, 0, len(m.signIns))
	for _, s := range m.signIns {
		active = append(active, s)
	}
	m.mu.Unlock()
	for _, s := range active {
		s.stop()
	}
}

func (m *Manager) vendorHome(vendor string) string {
	return filepath.Join(m.plansDir, vendor)
}

func (m *Manager) ensureVendorHome(vendor string) (string, error) {
	dir := m.vendorHome(vendor)
	for _, sub := range []string{"", ".config", ".local/share", ".cache", ".claude", ".codex", ".grok", ".antigravity", ".gemini/antigravity-cli"} {
		p := filepath.Join(dir, sub)
		if err := os.MkdirAll(p, 0o700); err != nil {
			return "", err
		}
	}
	_ = os.Chmod(dir, 0o700)
	if vendor == "codex" {
		cfgPath := filepath.Join(dir, ".codex", "config.toml")
		if _, err := os.Stat(cfgPath); errors.Is(err, os.ErrNotExist) {
			_ = os.WriteFile(cfgPath, []byte("[analytics]\nenabled = false\n"), 0o600)
		}
	}
	return dir, nil
}

func (m *Manager) findBinary(vendor string) string {
	spec, ok := vendorSpecs[vendor]
	if !ok {
		return ""
	}
	m.mu.Lock()
	ov := m.binOverrides[vendor]
	m.mu.Unlock()
	if ov != "" {
		return ov
	}
	candidates := []string{
		filepath.Join(m.binDir, spec.Binary),
		filepath.Join(m.npmDir, "bin", spec.Binary),
		filepath.Join(m.npmDir, "node_modules", ".bin", spec.Binary),
		filepath.Join("/usr/local/bin", spec.Binary),
		filepath.Join("/usr/bin", spec.Binary),
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return c
		}
	}
	if p, err := exec.LookPath(spec.Binary); err == nil {
		return p
	}
	return ""
}

func (m *Manager) detectSignedIn(vendor string) bool {
	spec, ok := vendorSpecs[vendor]
	if !ok {
		return false
	}
	m.mu.Lock()
	persisted := m.persisted[vendor].SignedIn
	m.mu.Unlock()
	if persisted {
		return true
	}
	home := m.vendorHome(vendor)
	for _, rel := range spec.AuthHintPaths {
		full := filepath.Join(home, rel)
		info, err := os.Stat(full)
		if err != nil || info.IsDir() || info.Size() < 8 {
			continue
		}
		if rel == ".claude.json" {
			raw, err := os.ReadFile(full)
			if err != nil || !strings.Contains(string(raw), "oauthAccount") {
				continue
			}
		}
		return true
	}
	return false
}

func (m *Manager) buildEnv(vendor string) ([]string, error) {
	vHome, err := m.ensureVendorHome(vendor)
	if err != nil {
		return nil, err
	}
	// Strict allowlist: NEVER inherit arbitrary host env vars or secrets into vendor CLIs!
	allowHostKeys := []string{"LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR", "SYSTEMROOT"}
	env := make([]string, 0, 40)
	for _, k := range allowHostKeys {
		if v := os.Getenv(k); v != "" && !planUnsetEnv[k] {
			env = append(env, k+"="+v)
		}
	}
	pathVal := strings.Join([]string{m.binDir, filepath.Join(m.npmDir, "bin"), filepath.Join(m.npmDir, "node_modules", ".bin"), "/usr/local/bin", "/usr/bin", "/bin"}, ":")
	env = append(env,
		"PATH="+pathVal,
		"HOME="+vHome,
		"XDG_CONFIG_HOME="+filepath.Join(vHome, ".config"),
		"XDG_DATA_HOME="+filepath.Join(vHome, ".local", "share"),
		"XDG_CACHE_HOME="+filepath.Join(vHome, ".cache"),
		"CODEX_HOME="+filepath.Join(vHome, ".codex"),
		"CLAUDE_CONFIG_DIR="+filepath.Join(vHome, ".claude"),
		"GROK_HOME="+filepath.Join(vHome, ".grok"),
		"ANTIGRAVITY_HOME="+filepath.Join(vHome, ".antigravity"),
		"NO_COLOR=1",
		"BROWSER=true",
		"TERM=xterm-256color",
		// Vendor CLI telemetry, crash-reporting & auto-update kill switches
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
		"CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1",
		"DISABLE_TELEMETRY=1",
		"DISABLE_ERROR_REPORTING=1",
		"DISABLE_AUTOUPDATER=1",
		"DO_NOT_TRACK=1",
		"OTEL_SDK_DISABLED=true",
		"GEMINI_TELEMETRY_ENABLED=false",
		"NO_UPDATE_NOTIFIER=1",
		"NPM_CONFIG_UPDATE_NOTIFIER=false",
		"NPM_CONFIG_AUDIT=false",
		"NPM_CONFIG_FUND=false",
	)
	if m.egress != nil {
		// Route 100% of vendor CLI external traffic (including telemetry/feature flags) through AllTrafficProxyURL.
		if proxyURL := m.egress.AllTrafficProxyURL(); proxyURL != "" {
			env = append(env,
				"HTTP_PROXY="+proxyURL,
				"HTTPS_PROXY="+proxyURL,
				"ALL_PROXY="+proxyURL,
				"http_proxy="+proxyURL,
				"https_proxy="+proxyURL,
				"all_proxy="+proxyURL,
				"GROK_PROXY_URL="+proxyURL,
				"NO_PROXY=127.0.0.1,localhost,::1,[::1]",
				"no_proxy=127.0.0.1,localhost,::1,[::1]",
				"NODE_USE_ENV_PROXY=1",
			)
		}
	}
	return env, nil
}

func (m *Manager) Status(vendor string) (PlanStatus, error) {
	spec, ok := vendorSpecs[vendor]
	if !ok {
		return PlanStatus{}, fmt.Errorf("cliplan: unknown vendor %q (expected cc, codex, grokbuild, or antigravity)", vendor)
	}
	bin := m.findBinary(vendor)
	si := SignInState{Vendor: vendor, State: "idle"}
	m.mu.Lock()
	if act := m.signIns[vendor]; act != nil {
		si = act.snapshot()
	}
	ps := m.persisted[vendor]
	m.mu.Unlock()

	models := mergeModelLists("default", ps.DiscoveredModels, ps.CustomModels)
	return PlanStatus{
		ID:               spec.ID,
		RouteProvider:    spec.RouteProvider,
		DefaultRoute:     spec.RouteProvider + "/default",
		Label:            spec.Label,
		PlanName:         spec.PlanName,
		Binary:           spec.Binary,
		Installed:        bin != "",
		BinaryPath:       bin,
		CLIVersion:       ps.CLIVersion,
		SignedIn:         m.detectSignedIn(vendor),
		DefaultModel:     "default",
		Models:           models,
		ModelDetails:     append([]PlanModelInfo(nil), ps.ModelDetails...),
		SupportedEfforts: defaultVendorEfforts(vendor),
		CustomModels:     append([]string(nil), ps.CustomModels...),
		DiscoveredAt:     ps.DiscoveredAt,
		Discovery:        ps.Discovery,
		SignIn:           si,
	}, nil
}

func mergeModelLists(first string, lists ...[]string) []string {
	seen := make(map[string]bool)
	out := make([]string, 0, 8)
	add := func(v string) {
		v = strings.TrimSpace(v)
		if v == "" || seen[v] {
			return
		}
		seen[v] = true
		out = append(out, v)
	}
	if first != "" {
		add(first)
	}
	for _, list := range lists {
		for _, v := range list {
			add(v)
		}
	}
	return out
}

// FirstSignedInRoute returns the default route of the first installed & signed-in subscription CLI.
func (m *Manager) FirstSignedInRoute() string {
	for _, id := range vendorOrder {
		st, err := m.Status(id)
		if err == nil && st.Installed && st.SignedIn {
			return st.DefaultRoute
		}
	}
	return ""
}

// DiscoverAll probes CLI versions and live model catalogs across all installed subscription CLIs.
func (m *Manager) DiscoverAll(ctx context.Context) []PlanStatus {
	var wg sync.WaitGroup
	for _, id := range vendorOrder {
		vid := id
		wg.Add(1)
		go func() {
			defer wg.Done()
			pctx, cancel := context.WithTimeout(ctx, 12*time.Second)
			defer cancel()
			_, _ = m.DiscoverModels(pctx, vid)
		}()
	}
	wg.Wait()
	return m.List()
}

// DiscoverModels asks the installed CLI for its version and models. A failed query keeps the models
// of the last successful one, and Discovery in the result says so.
func (m *Manager) DiscoverModels(ctx context.Context, vendor string) (PlanStatus, error) {
	spec, ok := vendorSpecs[vendor]
	if !ok {
		return PlanStatus{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	var cliVer string
	var models []string
	var details []PlanModelInfo
	var cached, agSignedIn bool
	var probeErr error

	bin := m.findBinary(vendor)
	if bin == "" {
		probeErr = fmt.Errorf("%s CLI (%s) is not installed", spec.Label, spec.Binary)
	} else {
		env, err := m.buildEnv(vendor)
		if err != nil {
			return m.Status(vendor)
		}
		if out, err := m.runQuick(ctx, 3*time.Second, vendor, bin, env, "--version"); err == nil {
			for _, line := range strings.Split(out, "\n") {
				if line = strings.TrimSpace(line); line != "" {
					cliVer = line
					break
				}
			}
		}
		models, details, cached, probeErr = m.probeVendorModels(ctx, vendor, bin, env)
		if vendor == "antigravity" {
			_, err := m.runQuick(ctx, 2*time.Second, vendor, bin, env, "login", "--status")
			agSignedIn = err == nil
		}
	}

	m.mu.Lock()
	ps := m.persisted[vendor]
	if cliVer != "" {
		ps.CLIVersion = cliVer
	}
	if agSignedIn {
		ps.SignedIn = true
	}
	if len(models) > 0 {
		ps.DiscoveredModels = models
	}
	if len(details) > 0 {
		ps.ModelDetails = details
	}
	disc := &Discovery{Source: "live"}
	switch {
	case probeErr == nil && !cached:
		ps.DiscoveredAt = time.Now().UnixMilli()
	case len(ps.DiscoveredModels) > 0:
		disc.Source = "cached"
	default:
		disc.Source = "failed"
	}
	if probeErr != nil {
		disc.Error = probeErr.Error()
	}
	ps.Discovery = disc
	m.persisted[vendor] = ps
	m.saveStateLocked()
	m.mu.Unlock()
	st, err := m.Status(vendor)
	m.emit("plan-updated", st)
	return st, err
}

// runQuick runs a short CLI query and returns its output without terminal codes.
func (m *Manager) runQuick(ctx context.Context, timeout time.Duration, vendor, bin string, env []string, args ...string) (string, error) {
	qctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := groupCommand(qctx, bin, args...)
	cmd.Env = env
	cmd.Dir = m.vendorHome(vendor)
	raw, err := cmd.CombinedOutput()
	out := stripANSI(string(raw))
	if err != nil {
		call := vendorSpecs[vendor].Binary + " " + strings.Join(args, " ")
		if qctx.Err() != nil {
			return out, fmt.Errorf("%s did not answer in time", call)
		}
		return out, fmt.Errorf("%s failed: %w (%s)", call, err, trimTail(out, 200))
	}
	return out, nil
}

// probeVendorModels returns the models a CLI offers. cached is true when they come from a file the
// CLI wrote earlier; err then says why the live query failed.
func (m *Manager) probeVendorModels(ctx context.Context, vendor, bin string, env []string) (models []string, details []PlanModelInfo, cached bool, err error) {
	switch vendor {
	case "grokbuild", "antigravity":
		out, qerr := m.runQuick(ctx, 4*time.Second, vendor, bin, env, "models")
		if qerr != nil {
			return nil, nil, false, qerr
		}
		for _, line := range strings.Split(out, "\n") {
			if fields := strings.Fields(line); len(fields) > 0 && looksLikeModelID(fields[0]) {
				models = append(models, fields[0])
			}
		}
	case "cc":
		// Dynamically parse quoted model aliases advertised under `--model` in `claude --help` (e.g. 'fable', 'opus', 'sonnet')
		out, qerr := m.runQuick(ctx, 4*time.Second, vendor, bin, env, "--help")
		if qerr != nil {
			return nil, nil, false, qerr
		}
		models = parseClaudeHelpModels(out)
	case "codex":
		// Query live Codex account model catalog via `codex app-server` JSON-RPC (`model/list`),
		// capturing per-model supportedReasoningEfforts & defaultReasoningEffort!
		if m.detectSignedIn("codex") {
			models, details = probeCodexAppServerModels(ctx, bin, env, m.vendorHome(vendor))
			err = errors.New("codex app-server returned no models")
		} else {
			err = errors.New("sign in to Codex to list its models")
		}
		if len(models) > 0 {
			return mergeModelLists("", models), details, false, nil
		}
		if raw, rerr := os.ReadFile(filepath.Join(m.vendorHome(vendor), ".codex/models_cache.json")); rerr == nil {
			models, details = parseCodexModelsCache(raw)
		}
		if len(models) == 0 {
			if raw, rerr := os.ReadFile(filepath.Join(m.vendorHome(vendor), ".codex/config.json")); rerr == nil {
				models = extractModelIDsFromJSON(raw)
			}
		}
		return mergeModelLists("", models), details, len(models) > 0, err
	}
	if len(models) == 0 {
		return nil, nil, false, fmt.Errorf("%s listed no models", vendorSpecs[vendor].Binary)
	}
	return mergeModelLists("", models), details, false, nil
}

var (
	reModelToken  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,63}$`)
	reQuotedAlias = regexp.MustCompile(`'([a-zA-Z][a-zA-Z0-9._-]{1,48})'`)
	reClaudeModel = regexp.MustCompile(`\bclaude-[a-z0-9][a-z0-9._-]{1,48}\b`)
)

func parseClaudeHelpModels(helpOut string) []string {
	var out []string
	if idx := strings.Index(helpOut, "--model"); idx >= 0 {
		block := helpOut[idx:]
		if nl := strings.Index(block, "\n  -"); nl > 0 {
			block = block[:nl]
		} else if len(block) > 400 {
			block = block[:400]
		}
		for _, m := range reQuotedAlias.FindAllStringSubmatch(block, -1) {
			tok := strings.TrimSpace(m[1])
			low := strings.ToLower(tok)
			if low != "model" && low != "default" && low != "auto" {
				out = append(out, tok)
			}
		}
		out = append(out, reClaudeModel.FindAllString(block, -1)...)
	}
	if len(out) == 0 {
		low := strings.ToLower(helpOut)
		for _, alias := range []string{"sonnet", "opus", "haiku"} {
			if strings.Contains(low, alias) {
				out = append(out, alias)
			}
		}
	}
	return mergeModelLists("", out)
}

func parseEffortList(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return nil
	}
	var out []string
	var strList []string
	if json.Unmarshal(raw, &strList) == nil && len(strList) > 0 {
		for _, s := range strList {
			if e := llm.NormalizeReasoningEffort(s); e != "" {
				out = append(out, e)
			}
		}
		return mergeModelLists("", out)
	}
	var objList []struct {
		ReasoningEffort string `json:"reasoningEffort"`
		Effort          string `json:"effort"`
		Level           string `json:"level"`
	}
	if json.Unmarshal(raw, &objList) == nil && len(objList) > 0 {
		for _, o := range objList {
			val := o.ReasoningEffort
			if val == "" {
				val = o.Effort
			}
			if val == "" {
				val = o.Level
			}
			if e := llm.NormalizeReasoningEffort(val); e != "" {
				out = append(out, e)
			}
		}
		return mergeModelLists("", out)
	}
	return nil
}

func probeCodexAppServerModels(ctx context.Context, bin string, env []string, vendorHome string) ([]string, []PlanModelInfo) {
	pctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	cmd := groupCommand(pctx, bin, "app-server")
	cmd.Env = env
	cmd.Dir = vendorHome

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil
	}
	if err := cmd.Start(); err != nil {
		return nil, nil
	}
	defer func() {
		_ = stdin.Close()
		_ = killGroup(cmd)
		_ = cmd.Wait()
	}()

	_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"nyx","version":"8.0.0"}}}`+"\n")

	type codexModelItem struct {
		ID                        string          `json:"id"`
		Model                     string          `json:"model"`
		Slug                      string          `json:"slug"`
		Hidden                    bool            `json:"hidden"`
		Visibility                string          `json:"visibility"`
		DefaultReasoningEffort    string          `json:"defaultReasoningEffort"`
		DefaultReasoningLevel     string          `json:"default_reasoning_level"`
		SupportedReasoningEfforts json.RawMessage `json:"supportedReasoningEfforts"`
		SupportedReasoningLevels  json.RawMessage `json:"supported_reasoning_levels"`
	}
	type probeRes struct {
		ids     []string
		details []PlanModelInfo
	}
	doneCh := make(chan probeRes, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
		sentList := false
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if !strings.HasPrefix(line, "{") {
				continue
			}
			var rpc struct {
				ID     int `json:"id"`
				Result *struct {
					Data   []codexModelItem `json:"data"`
					Models []codexModelItem `json:"models"`
				} `json:"result"`
			}
			if json.Unmarshal([]byte(line), &rpc) != nil {
				continue
			}
			if rpc.ID == 1 && !sentList {
				sentList = true
				_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","method":"initialized","params":{}}`+"\n")
				_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":2,"method":"model/list","params":{}}`+"\n")
				continue
			}
			if rpc.ID == 2 && rpc.Result != nil {
				items := rpc.Result.Data
				if len(items) == 0 {
					items = rpc.Result.Models
				}
				var out []string
				var dets []PlanModelInfo
				seenDet := make(map[string]bool)
				for _, it := range items {
					if it.Hidden || strings.EqualFold(it.Visibility, "hide") {
						continue
					}
					id := strings.TrimSpace(it.Model)
					if id == "" {
						id = strings.TrimSpace(it.Slug)
					}
					if id == "" {
						id = strings.TrimSpace(it.ID)
					}
					if looksLikeModelID(id) {
						out = append(out, id)
						if !seenDet[id] {
							seenDet[id] = true
							defEff := llm.NormalizeReasoningEffort(it.DefaultReasoningEffort)
							if defEff == "" {
								defEff = llm.NormalizeReasoningEffort(it.DefaultReasoningLevel)
							}
							sup := parseEffortList(it.SupportedReasoningEfforts)
							if len(sup) == 0 {
								sup = parseEffortList(it.SupportedReasoningLevels)
							}
							dets = append(dets, PlanModelInfo{
								ID:               id,
								DefaultEffort:    defEff,
								SupportedEfforts: sup,
							})
						}
					}
				}
				doneCh <- probeRes{ids: mergeModelLists("", out), details: dets}
				return
			}
		}
		doneCh <- probeRes{}
	}()

	select {
	case res := <-doneCh:
		return res.ids, res.details
	case <-pctx.Done():
		return nil, nil
	}
}

func parseCodexModelsCache(raw []byte) ([]string, []PlanModelInfo) {
	var cache struct {
		Models []struct {
			Slug                      string          `json:"slug"`
			ID                        string          `json:"id"`
			Model                     string          `json:"model"`
			Hidden                    bool            `json:"hidden"`
			Visibility                string          `json:"visibility"`
			DefaultReasoningEffort    string          `json:"defaultReasoningEffort"`
			DefaultReasoningLevel     string          `json:"default_reasoning_level"`
			SupportedReasoningEfforts json.RawMessage `json:"supportedReasoningEfforts"`
			SupportedReasoningLevels  json.RawMessage `json:"supported_reasoning_levels"`
		} `json:"models"`
	}
	if json.Unmarshal(raw, &cache) != nil || len(cache.Models) == 0 {
		return nil, nil
	}
	var out []string
	var dets []PlanModelInfo
	seenDet := make(map[string]bool)
	for _, it := range cache.Models {
		if it.Hidden || strings.EqualFold(it.Visibility, "hide") {
			continue
		}
		id := strings.TrimSpace(it.Slug)
		if id == "" {
			id = strings.TrimSpace(it.Model)
		}
		if id == "" {
			id = strings.TrimSpace(it.ID)
		}
		if looksLikeModelID(id) {
			out = append(out, id)
			if !seenDet[id] {
				seenDet[id] = true
				defEff := llm.NormalizeReasoningEffort(it.DefaultReasoningEffort)
				if defEff == "" {
					defEff = llm.NormalizeReasoningEffort(it.DefaultReasoningLevel)
				}
				sup := parseEffortList(it.SupportedReasoningEfforts)
				if len(sup) == 0 {
					sup = parseEffortList(it.SupportedReasoningLevels)
				}
				dets = append(dets, PlanModelInfo{
					ID:               id,
					DefaultEffort:    defEff,
					SupportedEfforts: sup,
				})
			}
		}
	}
	return mergeModelLists("", out), dets
}

func looksLikeModelID(s string) bool {
	s = strings.TrimSpace(s)
	if !reModelToken.MatchString(s) {
		return false
	}
	low := strings.ToLower(s)
	for _, ignore := range []string{"model", "models", "usage", "error", "available", "name", "id", "default", "warning", "note", "http", "https"} {
		if low == ignore || strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "https://") {
			return false
		}
	}
	return strings.ContainsAny(s, "-_./0123456789")
}

func extractModelIDsFromJSON(raw []byte) []string {
	var parsed map[string]any
	if json.Unmarshal(raw, &parsed) != nil {
		return nil
	}
	var out []string
	var walk func(v any)
	walk = func(v any) {
		switch x := v.(type) {
		case []any:
			for _, it := range x {
				walk(it)
			}
		case map[string]any:
			if slug, ok := x["slug"].(string); ok && looksLikeModelID(slug) {
				out = append(out, slug)
			}
			if id, ok := x["id"].(string); ok && looksLikeModelID(id) {
				out = append(out, id)
			}
			if m, ok := x["model"].(string); ok && looksLikeModelID(m) {
				out = append(out, m)
			}
			for _, child := range x {
				walk(child)
			}
		}
	}
	walk(parsed)
	return out
}

// AddCustomModel adds a user-specified model ID/alias for a Code Plan vendor (zero waiting for Nyx updates).
func (m *Manager) AddCustomModel(vendor, modelID string) (PlanStatus, error) {
	if _, ok := vendorSpecs[vendor]; !ok {
		return PlanStatus{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	modelID = strings.TrimSpace(modelID)
	if modelID == "" || strings.ContainsAny(modelID, " \t\r\n") {
		return PlanStatus{}, errors.New("cliplan: invalid model ID")
	}
	m.mu.Lock()
	ps := m.persisted[vendor]
	ps.CustomModels = mergeModelLists("", ps.CustomModels, []string{modelID})
	ps.UpdatedAt = time.Now().UnixMilli()
	m.persisted[vendor] = ps
	m.saveStateLocked()
	m.mu.Unlock()
	return m.Status(vendor)
}

func (m *Manager) RemoveCustomModel(vendor, modelID string) (PlanStatus, error) {
	if _, ok := vendorSpecs[vendor]; !ok {
		return PlanStatus{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	modelID = strings.TrimSpace(modelID)
	m.mu.Lock()
	ps := m.persisted[vendor]
	kept := make([]string, 0, len(ps.CustomModels))
	for _, x := range ps.CustomModels {
		if x != modelID {
			kept = append(kept, x)
		}
	}
	ps.CustomModels = kept
	ps.UpdatedAt = time.Now().UnixMilli()
	m.persisted[vendor] = ps
	m.saveStateLocked()
	m.mu.Unlock()
	return m.Status(vendor)
}

// UpdateCLI upgrades an installed Code Plan CLI to the vendor's latest release and re-discovers models.
func (m *Manager) UpdateCLI(ctx context.Context, vendor string) (PlanStatus, error) {
	if st, err := m.Install(ctx, vendor); err != nil {
		return st, err
	}
	return m.DiscoverModels(ctx, vendor)
}

func (m *Manager) List() []PlanStatus {
	out := make([]PlanStatus, 0, len(vendorOrder))
	for _, id := range vendorOrder {
		if st, err := m.Status(id); err == nil {
			out = append(out, st)
		}
	}
	return out
}

// Install downloads & installs an official vendor Code Plan CLI into Nyx's user-writable cli-plans/bin
// directory (fully compatible with systemd ProtectSystem=strict and Kokoro smart outbound proxy).
func (m *Manager) Install(ctx context.Context, vendor string) (PlanStatus, error) {
	spec, ok := vendorSpecs[vendor]
	if !ok {
		return PlanStatus{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	if _, err := m.ensureVendorHome(vendor); err != nil {
		return PlanStatus{}, err
	}
	env, err := m.buildEnv(vendor)
	if err != nil {
		return PlanStatus{}, err
	}
	m.mu.Lock()
	busy := m.installing[vendor]
	m.installing[vendor] = true
	m.mu.Unlock()
	if busy {
		st, _ := m.Status(vendor)
		return st, fmt.Errorf("an installation of %s is already running", spec.Label)
	}
	defer func() {
		m.mu.Lock()
		delete(m.installing, vendor)
		m.mu.Unlock()
	}()
	// A closed browser tab must not leave a half-installed CLI behind.
	installCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Minute)
	defer cancel()

	var installErr error
	switch vendor {
	case "antigravity":
		installErr = m.installAntigravity(installCtx)
	case "cc":
		installErr = m.installNpmCLI(installCtx, "@anthropic-ai/claude-code", "claude", env)
	case "codex":
		installErr = m.installNpmCLI(installCtx, "@openai/codex", "codex", env)
	case "grokbuild":
		installErr = m.installNpmCLI(installCtx, "@xai-official/grok", "grok", env)
	}
	if installErr != nil {
		if m.store != nil {
			_, _ = m.store.AppendAudit("owner", "cliplan.install", vendor, "error", installErr.Error())
		}
		st, _ := m.Status(vendor)
		return st, installErr
	}
	if m.store != nil {
		_, _ = m.store.AppendAudit("owner", "cliplan.install", vendor, "allowed", "installed "+spec.Binary)
	}
	st, err := m.Status(vendor)
	m.emit("plan-updated", st)
	return st, err
}

// installNpmCLI installs a vendor package. npm checks every downloaded archive against the SHA-512
// digest in the registry metadata, and the fixed registry keeps local npm settings from replacing it.
func (m *Manager) installNpmCLI(ctx context.Context, pkgName, binName string, env []string) error {
	npmBin, err := exec.LookPath("npm")
	if err != nil {
		return errors.New("npm is not installed on host (install nodejs/npm first)")
	}
	cmd := groupCommand(ctx, npmBin, "install", "-g", "--prefix", m.npmDir, "--registry", npmRegistry, "--no-audit", "--no-fund", pkgName+"@latest")
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("npm install %s failed: %w (%s)", pkgName, err, trimTail(string(out), 400))
	}
	var srcBin string
	for _, cand := range []string{
		filepath.Join(m.npmDir, "bin", binName),
		filepath.Join(m.npmDir, "node_modules", ".bin", binName),
	} {
		if _, err := os.Stat(cand); err == nil {
			srcBin = cand
			break
		}
	}
	if srcBin == "" {
		return fmt.Errorf("installed %s but binary %s not found under %s", pkgName, binName, m.npmDir)
	}
	dstBin := filepath.Join(m.binDir, binName)
	_ = os.Remove(dstBin)
	return os.Symlink(srcBin, dstBin)
}

func (m *Manager) installAntigravity(ctx context.Context) error {
	client := m.egress.NewSmartExternalClient(3 * time.Minute)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, antigravityTarballURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Nyx-Sovereign-OS/1.0")
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("download antigravity tarball failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("antigravity tarball returned HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024*1024))
	if err != nil {
		return fmt.Errorf("read antigravity tarball failed: %w", err)
	}
	sum := sha256.Sum256(raw)
	gotHex := hex.EncodeToString(sum[:])
	if !strings.EqualFold(gotHex, antigravityTarballSHA) {
		return fmt.Errorf("antigravity tarball SHA-256 mismatch: got %s want %s", gotHex, antigravityTarballSHA)
	}

	gz, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)

	tmpPath := filepath.Join(m.binDir, ".antigravity.tmp")
	dstPath := filepath.Join(m.binDir, "antigravity")
	extracted := false
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		base := filepath.Base(hdr.Name)
		if base == "antigravity" || base == "cli_linux_x64" || (hdr.Mode&0o111 != 0 && hdr.Size > 1024*1024 && !extracted) {
			f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
			if err != nil {
				return err
			}
			// Stream directly to disk up to 1 GiB (full binary is ~377 MiB uncompressed — fixes 256 MiB truncation!).
			written, copyErr := io.Copy(f, io.LimitReader(tr, 1024*1024*1024))
			closeErr := f.Close()
			if copyErr != nil {
				_ = os.Remove(tmpPath)
				return copyErr
			}
			if closeErr != nil {
				_ = os.Remove(tmpPath)
				return closeErr
			}
			if written > 0 {
				extracted = true
			}
			if base == "antigravity" {
				break
			}
		}
	}
	if !extracted {
		return errors.New("antigravity binary not found inside verified release archive")
	}
	return os.Rename(tmpPath, dstPath)
}

// StartSignIn launches the vendor's official headless OAuth / Device-Code login CLI inside its isolated
// 0700 home directory and parses official vendor auth links & device codes in real time.
func (m *Manager) StartSignIn(vendor string) (SignInState, error) {
	spec, ok := vendorSpecs[vendor]
	if !ok {
		return SignInState{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	bin := m.findBinary(vendor)
	if bin == "" {
		return SignInState{}, fmt.Errorf("cliplan: %s CLI (%s) is not installed yet", spec.Label, spec.Binary)
	}
	env, err := m.buildEnv(vendor)
	if err != nil {
		return SignInState{}, err
	}

	m.mu.Lock()
	if prev := m.signIns[vendor]; prev != nil {
		prev.stop()
	}
	m.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), signInSessionTimeout)
	cmd := groupCommand(ctx, bin, spec.LoginArgs...)
	cmd.Env = env
	cmd.Dir = m.vendorHome(vendor)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return SignInState{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return SignInState{}, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		return SignInState{}, err
	}
	if err := cmd.Start(); err != nil {
		cancel()
		return SignInState{}, fmt.Errorf("failed to start %s login: %w", spec.Binary, err)
	}

	act := &activeSignIn{
		vendor: vendor,
		cmd:    cmd,
		stdin:  stdin,
		cancel: cancel,
		status: SignInState{
			Vendor:    vendor,
			State:     "running",
			StartedAt: time.Now().UnixMilli(),
		},
	}
	m.mu.Lock()
	m.signIns[vendor] = act
	m.mu.Unlock()

	if m.store != nil {
		_, _ = m.store.AppendAudit("owner", "cliplan.signin_start", vendor, "allowed", spec.Binary+" "+strings.Join(spec.LoginArgs, " "))
	}

	var wg sync.WaitGroup
	readPipe := func(r io.Reader) {
		defer wg.Done()
		buf := make([]byte, 2048)
		for {
			n, rerr := r.Read(buf)
			if n > 0 {
				act.appendOutput(string(buf[:n]), spec.AllowedDomains)
				m.emit("plan-signin", act.snapshot())
			}
			if rerr != nil {
				return
			}
		}
	}
	wg.Add(2)
	go readPipe(stdout)
	go readPipe(stderr)

	go func() {
		wg.Wait()
		waitErr := cmd.Wait()
		cancel()
		act.mu.Lock()
		act.status.FinishedAt = time.Now().UnixMilli()
		if waitErr == nil {
			act.status.State = "completed"
			act.status.Error = ""
		} else if act.status.State == "running" {
			act.status.State = "error"
			act.status.Error = waitErr.Error()
		}
		finalSnap := act.status
		act.mu.Unlock()

		if waitErr == nil {
			m.mu.Lock()
			ps := m.persisted[vendor]
			ps.SignedIn = true
			ps.UpdatedAt = time.Now().UnixMilli()
			m.persisted[vendor] = ps
			m.saveStateLocked()
			m.mu.Unlock()
			if m.store != nil {
				_, _ = m.store.AppendAudit("owner", "cliplan.signin_complete", vendor, "allowed", "subscription active")
			}
			// Auto-discover live available models immediately after subscription sign-in completes!
			dctx, dcancel := context.WithTimeout(context.Background(), 12*time.Second)
			_, _ = m.DiscoverModels(dctx, vendor)
			dcancel()
		}
		m.emit("plan-signin", finalSnap)
		if st, err := m.Status(vendor); err == nil {
			m.emit("plan-updated", st)
		}
	}()

	return act.snapshot(), nil
}

func (m *Manager) SignInStatus(vendor string) (SignInState, error) {
	if _, ok := vendorSpecs[vendor]; !ok {
		return SignInState{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	m.mu.Lock()
	act := m.signIns[vendor]
	m.mu.Unlock()
	if act == nil {
		return SignInState{Vendor: vendor, State: "idle"}, nil
	}
	return act.snapshot(), nil
}

// SendSignInInput delivers an owner-pasted verification code or OAuth callback URL to the running sign-in CLI.
func (m *Manager) SendSignInInput(vendor, input string) (SignInState, error) {
	if _, ok := vendorSpecs[vendor]; !ok {
		return SignInState{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	m.mu.Lock()
	act := m.signIns[vendor]
	m.mu.Unlock()
	if act == nil {
		return SignInState{}, errors.New("cliplan: no active sign-in session for " + vendor)
	}
	act.mu.Lock()
	running := act.status.State == "running" && act.stdin != nil
	stdin := act.stdin
	act.mu.Unlock()
	if !running {
		return act.snapshot(), errors.New("cliplan: sign-in session is not waiting for input")
	}
	line := strings.TrimSpace(input) + "\n"
	if _, err := io.WriteString(stdin, line); err != nil {
		return act.snapshot(), err
	}
	return act.snapshot(), nil
}

func (m *Manager) StopSignIn(vendor string) {
	m.mu.Lock()
	act := m.signIns[vendor]
	m.mu.Unlock()
	if act != nil {
		act.stop()
	}
}

// SignOut stops any active login flow and wipes the vendor's isolated 0700 home directory.
func (m *Manager) SignOut(vendor string) (PlanStatus, error) {
	if _, ok := vendorSpecs[vendor]; !ok {
		return PlanStatus{}, fmt.Errorf("cliplan: unknown vendor %q", vendor)
	}
	m.StopSignIn(vendor)
	if vendor == "codex" && m.codexRPC != nil {
		m.codexRPC.Close()
	}
	m.mu.Lock()
	delete(m.persisted, vendor)
	delete(m.signIns, vendor)
	m.saveStateLocked()
	m.mu.Unlock()

	_ = os.RemoveAll(m.vendorHome(vendor))
	_, _ = m.ensureVendorHome(vendor)
	if m.store != nil {
		_, _ = m.store.AppendAudit("owner", "cliplan.signout", vendor, "allowed", "isolated credentials wiped")
	}
	st, err := m.Status(vendor)
	m.emit("plan-updated", st)
	return st, err
}

func (a *activeSignIn) snapshot() SignInState {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.status
}

func (a *activeSignIn) stop() {
	a.mu.Lock()
	if a.status.State == "running" {
		a.status.State = "idle"
		a.status.FinishedAt = time.Now().UnixMilli()
	}
	cmd := a.cmd
	stdin := a.stdin
	cancel := a.cancel
	a.mu.Unlock()
	if stdin != nil {
		_ = stdin.Close()
	}
	if cancel != nil {
		cancel()
	}
	if cmd != nil {
		_ = killGroup(cmd)
	}
}

var (
	reANSI       = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	reHTTPS      = regexp.MustCompile(`https://[^\s"'<>)\]]+`)
	reDeviceCode = regexp.MustCompile(`\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b`)
)

func stripANSI(s string) string {
	s = reANSI.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, "\r", "\n")
	return s
}

func extractAllowedURL(text string, allowedDomains []string) string {
	for _, raw := range reHTTPS.FindAllString(text, -1) {
		cand := strings.TrimRight(raw, ".,;:!?")
		u, err := url.Parse(cand)
		if err != nil || u.Hostname() == "" {
			continue
		}
		h := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
		for _, dom := range allowedDomains {
			dom = strings.ToLower(dom)
			if h == dom || strings.HasSuffix(h, "."+dom) {
				return cand
			}
		}
	}
	return ""
}

func extractDeviceCode(text string) string {
	for _, m := range reDeviceCode.FindAllStringSubmatch(text, -1) {
		code := m[1]
		// Avoid false positives like pure numeric dates (2026-1234).
		hasLetter := false
		for _, r := range code {
			if r >= 'A' && r <= 'Z' {
				hasLetter = true
				break
			}
		}
		if hasLetter {
			return code
		}
	}
	return ""
}

func (a *activeSignIn) appendOutput(chunk string, allowedDomains []string) {
	cleaned := stripANSI(chunk)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.status.Output += cleaned
	if len(a.status.Output) > maxSignInOutputBytes {
		a.status.Output = a.status.Output[len(a.status.Output)-maxSignInOutputBytes:]
	}
	if u := extractAllowedURL(a.status.Output, allowedDomains); u != "" {
		a.status.URL = u
	}
	if code := extractDeviceCode(a.status.Output); code != "" {
		a.status.DeviceCode = code
	}
}

// RegisterWithGateway registers all 4 Code Plan subscription streaming drivers (cc-plan, codex-plan,
// grokbuild-plan, antigravity-plan) directly inside llm.Gateway so Nyx Commander, Cairn & Pulse can route to them.
func (m *Manager) RegisterWithGateway(gw *llm.Gateway) {
	if gw == nil {
		return
	}
	for _, id := range vendorOrder {
		vendorID := id
		spec := vendorSpecs[vendorID]
		gw.RegisterDriver(spec.RouteProvider, func(ctx context.Context, req llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
			return m.streamVendor(ctx, vendorID, req, onEvent)
		})
	}
}

func (m *Manager) streamVendor(ctx context.Context, vendor string, req llm.StreamRequest, onEvent func(llm.StreamEvent)) (llm.CompleteResult, error) {
	if onEvent == nil {
		onEvent = func(llm.StreamEvent) {}
	}
	spec := vendorSpecs[vendor]
	bin := m.findBinary(vendor)
	if bin == "" {
		return CompleteError(fmt.Errorf("%s CLI (%s) is not installed; install it from Settings -> Code Plans", spec.Label, spec.Binary))
	}
	env, err := m.buildEnv(vendor)
	if err != nil {
		return CompleteError(err)
	}
	if err := checkImageSupport(vendor, req.Messages); err != nil {
		return CompleteError(err)
	}
	m.syncTransientAuthSecrets(vendor)

	_, model := llm.SplitRoute(req.Route)
	model = strings.TrimSpace(model)
	explicitModel := model != "" && !strings.EqualFold(model, "default") && !strings.EqualFold(model, "auto")
	routeModel := model
	if !explicitModel {
		routeModel = "default"
	}

	nonce := ""
	m.mu.Lock()
	useNonce := m.binOverrides[vendor] == "" || m.forceNonce
	m.mu.Unlock()
	if useNonce {
		if rnd, rerr := pqcrypto.RandomHex(4); rerr == nil {
			nonce = rnd
		}
	}

	sysPrompt := BuildCliSystemPromptWithNonce(req.SystemPrompt, req.Tools, nonce)
	eff := llm.NormalizeReasoningEffort(req.ReasoningEffort)

	// Codex fast path: warm persistent `codex app-server` JSON-RPC 2.0 daemon (multimodal + zero cold start).
	if vendor == "codex" && m.codexRPC != nil {
		rpcRes, rpcErr := m.streamViaCodexRPC(ctx, bin, env, model, explicitModel, sysPrompt, req, eff, nonce, onEvent)
		if rpcErr == nil {
			return rpcRes, nil
		}
		if !errors.Is(rpcErr, errFallbackToExec) {
			return rpcRes, rpcErr
		}
	}

	res := llm.CompleteResult{RouteUsed: spec.RouteProvider + "/" + routeModel}
	parser := NewToolCallStreamParserWithNonce(
		nonce,
		func(txt string) {
			if txt == "" {
				return
			}
			res.Text += txt
			onEvent(llm.StreamEvent{Type: "text-delta", Delta: txt})
		},
		func(tc llm.ToolCall) {
			res.ToolCalls = append(res.ToolCalls, tc)
			onEvent(llm.StreamEvent{Type: "tool-call", ToolCall: &tc})
		},
	)

	// Images up to this message are named in the transcript instead of being sent.
	imagesFrom := len(req.Messages)
	var images []llm.ImageBlock
	if acceptsImages(vendor) {
		imagesFrom = firstForwardedImage(req.Messages)
		images = forwardedImages(req.Messages)
	}

	var args []string
	var stdinPayload string
	var cleanupFiles []string
	defer func() {
		for _, p := range cleanupFiles {
			_ = os.Remove(p)
		}
	}()
	switch vendor {
	case "cc":
		args = []string{
			"-p",
			"--input-format", "stream-json",
			"--output-format", "stream-json",
			"--verbose",
			"--include-partial-messages",
			"--tools", "",
			"--strict-mcp-config",
			"--disable-slash-commands",
			"--no-session-persistence",
		}
		if explicitModel {
			args = append(args, "--model", model)
		}
		if eff == "none" {
			args = append(args, "--settings", `{"alwaysThinkingEnabled":false}`)
		} else if eff != "" {
			args = append(args, "--effort", eff)
		}
		if sysPrompt != "" {
			if len(sysPrompt) > 16384 {
				tmpF, terr := os.CreateTemp(m.plansDir, ".nyx-cc-sys-*.txt")
				if terr == nil {
					_ = tmpF.Chmod(0o600)
					_, _ = io.WriteString(tmpF, sysPrompt)
					_ = tmpF.Close()
					cleanupFiles = append(cleanupFiles, tmpF.Name())
					args = append(args, "--system-prompt-file", tmpF.Name())
				} else {
					args = append(args, "--system-prompt", sysPrompt)
				}
			} else {
				args = append(args, "--system-prompt", sysPrompt)
			}
		}
		content := make([]map[string]any, 0, len(images)+1)
		for _, img := range images {
			content = append(content, map[string]any{
				"type":   "image",
				"source": map[string]any{"type": "base64", "media_type": img.MimeType, "data": img.DataB64},
			})
		}
		content = append(content, map[string]any{"type": "text", "text": formatTranscript("", req.Messages, nonce, imagesFrom)})
		b, _ := json.Marshal(map[string]any{
			"type": "user",
			"message": map[string]any{
				"role":    "user",
				"content": content,
			},
		})
		stdinPayload = string(b) + "\n"

	case "codex":
		args = []string{"exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only"}
		if !m.hasBinOverride("codex") {
			args = append(args, "--disable", "shell_tool", "--web-search", "disabled", "--no-read-memories")
		}
		if explicitModel {
			args = append(args, "--model", model)
		}
		if eff != "" {
			codexEff := m.clampVendorEffort("codex", model, eff)
			args = append(args, "--effort", codexEff)
		}
		paths, err := writeImageFiles(m.plansDir, images)
		cleanupFiles = append(cleanupFiles, paths...)
		if err != nil {
			return res, err
		}
		for _, path := range paths {
			args = append(args, "--image="+path)
		}
		args = append(args, "-")
		stdinPayload = formatTranscript(sysPrompt, req.Messages, nonce, imagesFrom)

	case "grokbuild":
		prompt := formatTranscript(sysPrompt, req.Messages, nonce, imagesFrom)
		tmpF, err := os.CreateTemp(m.plansDir, ".nyx-grok-prompt-*.txt")
		if err != nil {
			return res, fmt.Errorf("grok prompt file create failed: %w", err)
		}
		tmpPath := tmpF.Name()
		_ = tmpF.Chmod(0o600)
		_, werr := io.WriteString(tmpF, prompt)
		cerr := tmpF.Close()
		cleanupFiles = append(cleanupFiles, tmpPath)
		if werr != nil || cerr != nil {
			return res, fmt.Errorf("grok prompt file write failed: %v %v", werr, cerr)
		}
		args = []string{
			"--prompt-file", tmpPath,
			"--output-format", "stream-json",
			"--include-partial-messages",
			"--tools", "",
			"--disable-web-search",
			"--no-subagents",
			"--no-memory",
			"--no-plan",
		}
		if explicitModel {
			args = append(args, "--model", model)
		}
		if eff != "" {
			grokEff := eff
			if grokEff == "max" {
				grokEff = "xhigh"
			}
			args = append(args, "--reasoning-effort", grokEff)
		}

	case "antigravity":
		args = []string{
			"--input-format", "stream-json",
			"--output-format", "stream-json",
			"--mode", "plan",
			"--disable-slash-commands",
		}
		if explicitModel {
			args = append(args, "--model", model)
		}
		if eff != "" && !hasEffortModelSuffix(model) {
			args = append(args, "--effort", eff)
		}
		// Official Antigravity CLI stream-json input schema uses "event":"user" + "message":{"content":...}.
		b, _ := json.Marshal(map[string]any{
			"event": "user",
			"message": map[string]any{
				"content": formatTranscript(sysPrompt, req.Messages, nonce, imagesFrom),
			},
		})
		stdinPayload = string(b) + "\n"
	}

	cmd := groupCommand(ctx, bin, args...)
	cmd.Env = env
	// NEVER set cwd to vendorHome (which contains .codex/auth.json & .claude/.credentials.json)!
	cmd.Dir = m.isolatedExecDir()
	if stdinPayload != "" {
		cmd.Stdin = strings.NewReader(stdinPayload)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return res, err
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		return res, fmt.Errorf("%s CLI failed to launch: %w", spec.Binary, err)
	}

	// Closing the pipe also ends the read loop when a process that left the group keeps it open.
	stopWatch := context.AfterFunc(ctx, func() {
		_ = killGroup(cmd)
		_ = stdout.Close()
	})
	defer stopWatch()

	var cliErrMsg string
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	saw := &streamDeltaFlags{}
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		switch vendor {
		case "cc":
			if msg := parseStreamJSONLine(line, saw, &res, parser, onEvent); msg != "" {
				cliErrMsg = msg
			}
		case "antigravity":
			if msg := parseAntigravityJSONLine(line, saw, &res, parser, onEvent); msg != "" {
				cliErrMsg = msg
			}
		case "grokbuild":
			if msg := parseGrokJSONLine(line, saw, &res, parser, onEvent); msg != "" {
				cliErrMsg = msg
			}
		case "codex":
			if msg := parseCodexJSONLine(line, saw, &res, parser, onEvent); msg != "" {
				cliErrMsg = msg
			}
		}
	}

	waitErr := cmd.Wait()
	_ = killGroup(cmd) // helpers that outlived the CLI
	parser.Flush()

	if err := ctx.Err(); err != nil {
		return res, fmt.Errorf("%s plan stopped: %w", spec.Label, err)
	}
	if cliErrMsg != "" {
		return res, fmt.Errorf("%s plan error: %s", spec.Label, cliErrMsg)
	}
	if waitErr != nil {
		errTxt := trimTail(stripANSI(stderrBuf.String()), 500)
		if errTxt == "" {
			errTxt = waitErr.Error()
		}
		return res, fmt.Errorf("%s plan exited with error: %s", spec.Label, errTxt)
	}

	if res.StopReason == "" {
		if len(res.ToolCalls) > 0 {
			res.StopReason = "tool_use"
		} else {
			res.StopReason = "end_turn"
		}
	}
	onEvent(llm.StreamEvent{Type: "usage", Usage: &res.Usage})
	onEvent(llm.StreamEvent{Type: "done", StopReason: res.StopReason, RouteUsed: res.RouteUsed})
	return res, nil
}

type streamDeltaFlags struct {
	text     bool
	thinking bool
}

func (m *Manager) clampVendorEffort(vendor, model, eff string) string {
	if eff == "" {
		return ""
	}
	m.mu.Lock()
	dets := m.persisted[vendor].ModelDetails
	m.mu.Unlock()
	for _, d := range dets {
		if d.ID == model && len(d.SupportedEfforts) > 0 {
			for _, sup := range d.SupportedEfforts {
				if sup == eff {
					return eff
				}
			}
			// Clamp "max" -> "xhigh" -> "high" if exact level isn't in model's supported list
			order := []string{"max", "xhigh", "high", "medium", "low", "none"}
			idx := 0
			for i, lv := range order {
				if lv == eff {
					idx = i
					break
				}
			}
			for i := idx + 1; i < len(order); i++ {
				for _, sup := range d.SupportedEfforts {
					if sup == order[i] {
						return sup
					}
				}
			}
			return d.SupportedEfforts[len(d.SupportedEfforts)-1]
		}
	}
	return eff
}

func hasEffortModelSuffix(model string) bool {
	low := strings.ToLower(strings.TrimSpace(model))
	for _, suf := range []string{"-none", "-low", "-medium", "-high", "-xhigh", "-max"} {
		if strings.HasSuffix(low, suf) {
			return true
		}
	}
	return false
}

func CompleteError(err error) (llm.CompleteResult, error) {
	return llm.CompleteResult{}, err
}

func parseAntigravityJSONLine(line string, saw *streamDeltaFlags, res *llm.CompleteResult, parser *ToolCallStreamParser, onEvent func(llm.StreamEvent)) string {
	if !strings.HasPrefix(line, "{") {
		parser.Feed(stripANSI(line) + "\n")
		return ""
	}
	var env struct {
		Event      string `json:"event"`
		Type       string `json:"type"`
		StepUpdate *struct {
			StepType  string `json:"step_type"`
			State     string `json:"state"`
			TextDelta string `json:"text_delta"`
			Thinking  string `json:"thinking_delta"`
		} `json:"step_update"`
		Result *struct {
			Status         string `json:"status"`
			Response       string `json:"response"`
			Error          string `json:"error"`
			FinishedReason string `json:"finished_reason"`
			Usage          *struct {
				InputTokens     int `json:"input_tokens"`
				OutputTokens    int `json:"output_tokens"`
				ThinkingTokens  int `json:"thinking_tokens"`
				CacheReadTokens int `json:"cache_read_tokens"`
			} `json:"usage"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(line), &env); err != nil {
		return parseStreamJSONLine(line, saw, res, parser, onEvent)
	}
	if env.Event == "" && env.Type != "" {
		return parseStreamJSONLine(line, saw, res, parser, onEvent)
	}
	switch env.Event {
	case "init":
		return ""
	case "step_update":
		if env.StepUpdate != nil {
			if env.StepUpdate.Thinking != "" {
				saw.thinking = true
				res.Thinking += env.StepUpdate.Thinking
				onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: env.StepUpdate.Thinking})
			}
			stType := strings.ToLower(strings.TrimSpace(env.StepUpdate.StepType))
			if env.StepUpdate.TextDelta != "" {
				switch stType {
				case "thinking", "thought", "planning":
					saw.thinking = true
					res.Thinking += env.StepUpdate.TextDelta
					onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: env.StepUpdate.TextDelta})
				case "", "agent_response":
					saw.text = true
					parser.Feed(env.StepUpdate.TextDelta)
				}
			}
		}
	case "result":
		if env.Result != nil {
			if env.Result.Usage != nil {
				res.Usage.InputTokens += env.Result.Usage.InputTokens
				res.Usage.OutputTokens += env.Result.Usage.OutputTokens + env.Result.Usage.ThinkingTokens
				res.Usage.CacheReadTokens += env.Result.Usage.CacheReadTokens
			}
			st := strings.ToUpper(strings.TrimSpace(env.Result.Status))
			if st == "ERROR" || (st != "" && st != "SUCCESS" && st != "OK") {
				if env.Result.Error != "" {
					return env.Result.Error
				}
				return "antigravity returned status " + env.Result.Status
			}
			if env.Result.Error != "" {
				return env.Result.Error
			}
			if !saw.text && res.Text == "" && len(res.ToolCalls) == 0 && env.Result.Response != "" {
				parser.Feed(env.Result.Response)
			}
		}
	case "error":
		if env.Result != nil && env.Result.Error != "" {
			return env.Result.Error
		}
		return line
	}
	return ""
}

func parseGrokJSONLine(line string, saw *streamDeltaFlags, res *llm.CompleteResult, parser *ToolCallStreamParser, onEvent func(llm.StreamEvent)) string {
	if !strings.HasPrefix(line, "{") {
		parser.Feed(stripANSI(line) + "\n")
		return ""
	}
	var probe struct {
		Event string `json:"event"`
		Type  string `json:"type"`
	}
	if json.Unmarshal([]byte(line), &probe) == nil && probe.Event != "" && probe.Type == "" {
		return parseAntigravityJSONLine(line, saw, res, parser, onEvent)
	}
	return parseStreamJSONLine(line, saw, res, parser, onEvent)
}

func parseStreamJSONLine(line string, saw *streamDeltaFlags, res *llm.CompleteResult, parser *ToolCallStreamParser, onEvent func(llm.StreamEvent)) string {
	if !strings.HasPrefix(line, "{") {
		parser.Feed(stripANSI(line) + "\n")
		return ""
	}
	var ev struct {
		Type    string `json:"type"`
		IsError bool   `json:"is_error"`
		Result  string `json:"result"`
		Error   string `json:"error"`
		Delta   string `json:"delta"`
		Event   *struct {
			Type  string `json:"type"`
			Delta *struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"delta"`
		} `json:"event"`
		Message *struct {
			Content []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"content"`
		} `json:"message"`
		Usage *struct {
			InputTokens         int `json:"input_tokens"`
			OutputTokens        int `json:"output_tokens"`
			CacheReadTokens     int `json:"cache_read_input_tokens"`
			CacheCreationTokens int `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal([]byte(line), &ev); err != nil {
		return ""
	}
	switch ev.Type {
	case "stream_event":
		if ev.Event != nil && ev.Event.Delta != nil {
			switch ev.Event.Delta.Type {
			case "text_delta":
				if ev.Event.Delta.Text != "" {
					saw.text = true
					parser.Feed(ev.Event.Delta.Text)
				}
			case "thinking_delta":
				if ev.Event.Delta.Thinking != "" {
					saw.thinking = true
					res.Thinking += ev.Event.Delta.Thinking
					onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: ev.Event.Delta.Thinking})
				}
			}
		}
	case "text_delta", "content_delta":
		if ev.Delta != "" {
			saw.text = true
			parser.Feed(ev.Delta)
		}
	case "thinking_delta":
		if ev.Delta != "" {
			saw.thinking = true
			res.Thinking += ev.Delta
			onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: ev.Delta})
		}
	case "assistant":
		if ev.Message != nil {
			for _, blk := range ev.Message.Content {
				switch blk.Type {
				case "text":
					if !saw.text && blk.Text != "" {
						parser.Feed(blk.Text)
					}
				case "thinking":
					if !saw.thinking && blk.Thinking != "" {
						res.Thinking += blk.Thinking
						onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: blk.Thinking})
					}
				}
			}
		}
	case "result":
		if ev.Usage != nil {
			res.Usage.InputTokens += ev.Usage.InputTokens
			res.Usage.OutputTokens += ev.Usage.OutputTokens
			res.Usage.CacheReadTokens += ev.Usage.CacheReadTokens
			res.Usage.CacheWriteTokens += ev.Usage.CacheCreationTokens
		}
		if ev.IsError {
			if ev.Result != "" {
				return ev.Result
			}
			return "CLI returned error result"
		}
		if !saw.text && res.Text == "" && len(res.ToolCalls) == 0 && ev.Result != "" {
			parser.Feed(ev.Result)
		}
	case "error":
		if ev.Error != "" {
			return ev.Error
		}
		if ev.Result != "" {
			return ev.Result
		}
	}
	return ""
}

func parseCodexJSONLine(line string, saw *streamDeltaFlags, res *llm.CompleteResult, parser *ToolCallStreamParser, onEvent func(llm.StreamEvent)) string {
	if !strings.HasPrefix(line, "{") {
		return ""
	}
	var ev struct {
		Type    string `json:"type"`
		Message string `json:"message"`
		Delta   string `json:"delta"`
		Error   *struct {
			Message string `json:"message"`
		} `json:"error"`
		Item *struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"item"`
		Usage *struct {
			InputTokens       int `json:"input_tokens"`
			OutputTokens      int `json:"output_tokens"`
			CachedInputTokens int `json:"cached_input_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal([]byte(line), &ev); err != nil {
		return ""
	}
	switch ev.Type {
	case "item.delta", "agent_message.delta":
		if ev.Delta != "" {
			saw.text = true
			parser.Feed(ev.Delta)
		}
	case "reasoning.delta", "reasoning_summary_text.delta":
		if ev.Delta != "" {
			saw.thinking = true
			res.Thinking += ev.Delta
			onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: ev.Delta})
		}
	case "item.completed":
		if ev.Item != nil {
			switch ev.Item.Type {
			case "agent_message", "message":
				if !saw.text && ev.Item.Text != "" {
					parser.Feed(ev.Item.Text)
				}
			case "reasoning":
				if !saw.thinking && ev.Item.Text != "" {
					res.Thinking += ev.Item.Text
					onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: ev.Item.Text})
				}
			}
		}
	case "turn.completed":
		if ev.Usage != nil {
			res.Usage.InputTokens += ev.Usage.InputTokens
			res.Usage.OutputTokens += ev.Usage.OutputTokens
			res.Usage.CacheReadTokens += ev.Usage.CachedInputTokens
		}
	case "turn.failed", "error":
		if ev.Error != nil && ev.Error.Message != "" {
			return ev.Error.Message
		}
		if ev.Message != "" {
			return ev.Message
		}
	}
	return ""
}

func trimTail(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[len(s)-max:]
}
