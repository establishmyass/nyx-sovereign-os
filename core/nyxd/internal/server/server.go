package server

import (
	"context"
	"crypto/sha3"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/browser"
	"nyx.sovereign/core/nyxd/internal/cairn"
	"nyx.sovereign/core/nyxd/internal/cliplan"
	"nyx.sovereign/core/nyxd/internal/coding"
	"nyx.sovereign/core/nyxd/internal/drive"
	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/mail"
	"nyx.sovereign/core/nyxd/internal/orchestrator"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/pulse"
	"nyx.sovereign/core/nyxd/internal/router"
	"nyx.sovereign/core/nyxd/internal/safe"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/skydive"
	"nyx.sovereign/core/nyxd/internal/store"
)

const Version = "8.0.0"

// Set with -ldflags "-X" by the release build. An unstamped build reports itself as dirty, because nobody can
// tell what it was made from.
var (
	BuildCommit = "unknown"
	BuildDirty  = "true"
	BuildTime   = ""
)

func buildIsDirty() bool { return BuildDirty != "false" || BuildCommit == "unknown" }

// BuildInfo describes the build for --version and the log.
func BuildInfo() string {
	out := Version + " commit " + BuildCommit
	if buildIsDirty() {
		out += " (dirty)"
	}
	if BuildTime != "" {
		out += " built " + BuildTime
	}
	return out
}

type Config struct {
	ListenAddr      string
	AdminSocketPath string
	WebDir          string
	DownloadsDir    string
	HomeDir         string
	WorkspaceRoot   string
	SandboxBin      string
	PublicDomain    string
	TrustProxy      bool
	RecoveryKeyPath string
}

type sseClient struct {
	deviceID string
	alerts   bool // background listener (Android): only what may raise a notification
	ch       chan []byte
	done     chan struct{}
	once     sync.Once
}

func (c *sseClient) close() {
	c.once.Do(func() { close(c.done) })
}

type sseHistoryEntry struct {
	seq   uint64
	alert bool
	frame []byte
}

const sseRingCap = 2048

// isAlertEvent selects the few events a background client needs.
func isAlertEvent(event string, payload any, raw []byte) bool {
	switch event {
	case "approval", "approval-resolved", "workspace-grant", "pulse-update":
		return true
	case "run":
		ev, ok := payload.(orchestrator.RunEvent)
		return ok && (ev.Type == "done" || ev.Type == "error")
	case "cairn-project", "coding-job":
		// Only the end of the work is worth waking a phone for.
		var st struct {
			Status string `json:"status"`
		}
		if json.Unmarshal(raw, &st) != nil {
			return false
		}
		switch st.Status {
		case "completed", "verified", "unverified", "failed":
			return true
		}
	}
	return false
}

type cachedFileHash struct {
	size    int64
	mtimeNs int64
	sha3Hex string
}

type Server struct {
	cfg        Config
	startedAt  time.Time
	signer     *pqcrypto.Signer
	vault      *pqcrypto.Vault
	store      *store.Store
	auth       *auth.Service
	egress     *egress.Router
	gateway    *llm.Gateway
	router     *router.Router
	sentinel   *sentinel.Gate
	board      *cairn.Board
	dispatcher *cairn.Dispatcher
	coding     *coding.Engine
	safe       *safe.Safe
	drive      *drive.Drive
	mail       *mail.Service
	browser    *browser.Manager
	skydive    *skydive.Hub
	pulse      *pulse.Engine
	plans      *cliplan.Manager
	orch       *orchestrator.Orchestrator

	httpSrv  *http.Server
	adminSrv *http.Server
	adminLn  net.Listener

	pairRateMu sync.Mutex
	pairHits   map[string][]time.Time

	dlMu              sync.Mutex
	dlHashes          map[string]cachedFileHash
	dlManifestKey     string
	dlManifestPayload map[string]any

	sseMu      sync.Mutex
	sseClients map[*sseClient]struct{}
	sseSeq     uint64
	sseRing    []sseHistoryEntry
	bootID     string

	ticketMu      sync.Mutex
	tickets       map[string]backupTicket
	restoring     atomic.Bool
	backupScryptN int
}

func New(cfg Config) (*Server, error) {
	if cfg.HomeDir == "" {
		return nil, errors.New("server: HomeDir required")
	}
	if cfg.WorkspaceRoot == "" {
		cfg.WorkspaceRoot = filepath.Join(cfg.HomeDir, "workspace")
	}
	if cfg.DownloadsDir == "" {
		cfg.DownloadsDir = filepath.Join(cfg.HomeDir, "downloads")
	}
	if err := os.MkdirAll(cfg.HomeDir, 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(cfg.WorkspaceRoot, 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(cfg.DownloadsDir, 0o755); err != nil {
		return nil, err
	}
	// A restore that was cut off by a crash is undone before any module opens its state.
	if err := pqcrypto.RollbackRestore(cfg.HomeDir); err != nil {
		return nil, fmt.Errorf("could not undo an interrupted restore: %w", err)
	}
	// Leftovers of interrupted exports and restores hold unencrypted state.
	if err := os.RemoveAll(filepath.Join(cfg.HomeDir, ".tmp")); err != nil {
		return nil, err
	}
	bootID, err := pqcrypto.RandomHex(8)
	if err != nil {
		return nil, err
	}
	if err := pqcrypto.SelfTest(); err != nil {
		return nil, fmt.Errorf("post-quantum crypto self-test failed: %w", err)
	}
	signer, err := pqcrypto.LoadOrCreateSigner(filepath.Join(cfg.HomeDir, ".identity.mldsa87"))
	if err != nil {
		return nil, err
	}
	vault, err := pqcrypto.OpenVault(cfg.HomeDir)
	if err != nil {
		return nil, err
	}
	st, err := store.Open(cfg.HomeDir, signer)
	if err != nil {
		return nil, err
	}
	if err := st.AttachVault(vault); err != nil {
		return nil, err
	}
	authSvc, err := auth.New(st, vault, auth.Options{})
	if err != nil {
		return nil, err
	}
	eg, err := egress.New("localhost:0", st)
	if err != nil {
		return nil, err
	}
	eg.SetVault(vault)
	gw := llm.NewGateway(vault)
	gw.SetStore(st)
	gw.SetDialContext(eg.LLMDialContext)
	plansMgr, err := cliplan.New(cfg.HomeDir, st, eg)
	if err != nil {
		_ = eg.Close()
		return nil, err
	}
	plansMgr.SetVault(vault)
	plansMgr.RegisterWithGateway(gw)
	rt, err := router.New(st, gw)
	if err != nil {
		plansMgr.Close()
		_ = eg.Close()
		return nil, err
	}
	rt.SetFallbackResolver(func() string {
		if r := plansMgr.FirstSignedInRoute(); r != "" {
			return r
		}
		return gw.FirstConfiguredRoute()
	})
	gate := sentinel.New(st, authSvc, cfg.SandboxBin, cfg.WorkspaceRoot)
	board, err := cairn.NewBoard(st)
	if err != nil {
		_ = eg.Close()
		return nil, err
	}
	board.SetWorkspaceRoot(cfg.WorkspaceRoot)
	disp := cairn.NewDispatcher(board, rt, eg, gate, cfg.SandboxBin, cfg.WorkspaceRoot)
	disp.SetPromptProvider(func() string { return st.GetPreferences().SecurityPrompt })
	codeEng, err := coding.New(st, rt, signer, cfg.SandboxBin, cfg.HomeDir)
	if err != nil {
		_ = eg.Close()
		return nil, err
	}
	codeEng.SetWorkspaceRoot(cfg.WorkspaceRoot)
	codeEng.SetVault(vault)
	safeSvc, err := safe.New(st, vault)
	if err != nil {
		_ = eg.Close()
		return nil, err
	}
	driveSvc, err := drive.New(cfg.HomeDir, st, vault, signer)
	if err != nil {
		_ = eg.Close()
		return nil, err
	}
	driveSvc.SetTrustProxy(cfg.TrustProxy)
	mailSvc, err := mail.New(st, vault, gate)
	if err != nil {
		_ = eg.Close()
		return nil, err
	}
	mailSvc.SetDialContext(eg.AllTrafficExternalDialContext)
	browserMgr := browser.New(cfg.HomeDir, st, safeSvc, gate)
	browserMgr.SetProxyServer(eg.BrowserProxyURL())
	browserMgr.SetProxyAuth(eg.RequireBrowserProxyAuth()) // before the first launch: the browser has to answer the proxy
	browserMgr.SetProxyEnabledResolver(eg.IsOutboundEnabled)
	browserMgr.SetGeoResolver(eg.LastExitCountry)
	browserMgr.SetTimezoneResolver(eg.LastExitTimezone)
	disp.SetBrowser(browserMgr)
	skydiveHub, err := skydive.New(st, gate)
	if err != nil {
		browserMgr.Close()
		plansMgr.Close()
		_ = eg.Close()
		return nil, err
	}
	orch, err := orchestrator.New(st, vault, rt, gate, board, codeEng, cfg.SandboxBin, cfg.WorkspaceRoot)
	if err != nil {
		browserMgr.Close()
		plansMgr.Close()
		_ = eg.Close()
		return nil, err
	}
	orch.AttachExoskeleton(safeSvc, driveSvc, mailSvc)
	orch.AttachWave3(browserMgr, skydiveHub)
	orch.SetEgress(eg)

	pulseEng, err := pulse.New(st, orch, cfg.HomeDir, cfg.WorkspaceRoot)
	if err != nil {
		browserMgr.Close()
		_ = eg.Close()
		return nil, err
	}
	pulseEng.SetSentinel(gate)

	s := &Server{
		cfg:        cfg,
		startedAt:  time.Now(),
		signer:     signer,
		vault:      vault,
		store:      st,
		auth:       authSvc,
		egress:     eg,
		gateway:    gw,
		router:     rt,
		sentinel:   gate,
		board:      board,
		dispatcher: disp,
		coding:     codeEng,
		safe:       safeSvc,
		drive:      driveSvc,
		mail:       mailSvc,
		browser:    browserMgr,
		skydive:    skydiveHub,
		pulse:      pulseEng,
		plans:      plansMgr,
		orch:       orch,
		pairHits:   make(map[string][]time.Time),
		dlHashes:   make(map[string]cachedFileHash),
		sseClients: make(map[*sseClient]struct{}),
		bootID:     bootID,
		tickets:    make(map[string]backupTicket),
	}
	s.backupScryptN = pqcrypto.DefaultScryptN

	orch.SetEventSink(func(ev orchestrator.RunEvent) { s.broadcastSSE("run", ev) })
	board.SetEventSink(func(kind string, payload any) { s.broadcastSSE(kind, payload) })
	codeEng.SetEventSink(func(kind string, payload any) { s.broadcastSSE(kind, payload) })
	gate.SetEventSink(func(kind string, payload any) { s.broadcastSSE(kind, payload) })
	browserMgr.SetEventSink(func(kind string, payload any) { s.broadcastSSE(kind, payload) })
	skydiveHub.SetEventSink(func(kind string, payload any) { s.broadcastSSE(kind, payload) })
	pulseEng.SetEventSink(func(kind string, payload any) { s.broadcastSSE(kind, payload) })
	plansMgr.SetEventSink(func(kind string, payload any) { s.broadcastSSE(kind, payload) })

	return s, nil
}

func (s *Server) Auth() *auth.Service                { return s.auth }
func (s *Server) Gateway() *llm.Gateway              { return s.gateway }
func (s *Server) Router() *router.Router             { return s.router }
func (s *Server) CairnBoard() *cairn.Board           { return s.board }
func (s *Server) CairnDispatcher() *cairn.Dispatcher { return s.dispatcher }

func (s *Server) Start() error {
	s.dispatcher.Start()
	s.pulse.Start()
	s.mail.Start()
	mux := s.Handler(false)
	s.httpSrv = &http.Server{
		Addr:              s.cfg.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 15 * time.Second,
	}
	ln, err := net.Listen("tcp", s.cfg.ListenAddr)
	if err != nil {
		return err
	}
	go func() { _ = s.httpSrv.Serve(ln) }()

	if s.cfg.AdminSocketPath != "" {
		_ = os.MkdirAll(filepath.Dir(s.cfg.AdminSocketPath), 0o700)
		_ = os.Remove(s.cfg.AdminSocketPath)
		aln, err := net.Listen("unix", s.cfg.AdminSocketPath)
		if err != nil {
			return fmt.Errorf("admin socket listen failed: %w", err)
		}
		_ = os.Chmod(s.cfg.AdminSocketPath, 0o600)
		s.adminLn = aln
		s.adminSrv = &http.Server{
			Handler:           s.Handler(true),
			ReadHeaderTimeout: 15 * time.Second,
		}
		go func() { _ = s.adminSrv.Serve(aln) }()
	}
	return nil
}

// pauseEngines stops everything that writes state on its own; resumeEngines starts it again.
func (s *Server) pauseEngines() {
	s.pulse.Stop()
	s.mail.Stop()
	s.dispatcher.Stop()
	s.orch.StopAllRuns(10 * time.Second)
	s.coding.StopAll(10 * time.Second)
}

func (s *Server) resumeEngines() {
	s.dispatcher.Start()
	s.pulse.Start()
	s.mail.Start()
}

func (s *Server) Stop(ctx context.Context) error {
	s.pulse.Stop()
	s.mail.Stop()
	s.orch.StopAllRuns(3 * time.Second)
	s.coding.StopAll(3 * time.Second)
	s.plans.Close()
	s.browser.Close()
	s.dispatcher.Stop()
	_ = s.egress.Close()
	if s.adminSrv != nil {
		_ = s.adminSrv.Shutdown(ctx)
	}
	if s.cfg.AdminSocketPath != "" {
		_ = os.Remove(s.cfg.AdminSocketPath)
	}
	if s.httpSrv != nil {
		return s.httpSrv.Shutdown(ctx)
	}
	return nil
}

func (s *Server) broadcastSSE(event string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	alert := isAlertEvent(event, payload, raw)
	skipHistory := event == "browser-frame" || event == "skydive-frame"
	s.sseMu.Lock()
	var frame []byte
	if skipHistory {
		frame = []byte("event: " + event + "\ndata: " + string(raw) + "\n\n")
	} else {
		s.sseSeq++
		seq := s.sseSeq
		frame = []byte(fmt.Sprintf("id: %d\nevent: %s\ndata: %s\n\n", seq, event, string(raw)))
		s.sseRing = append(s.sseRing, sseHistoryEntry{seq: seq, alert: alert, frame: frame})
		if len(s.sseRing) > sseRingCap {
			s.sseRing = append([]sseHistoryEntry(nil), s.sseRing[len(s.sseRing)-sseRingCap*3/4:]...)
		}
	}
	for c := range s.sseClients {
		if c.alerts && !alert {
			continue
		}
		select {
		case c.ch <- frame:
		default:
			if !skipHistory {
				// Dropping one event would leave this client wrong for good. Cut it off instead: it reconnects
				// with its last sequence number and gets everything it missed.
				c.close()
				delete(s.sseClients, c)
			}
		}
	}
	s.sseMu.Unlock()
}

func (s *Server) disconnectSSEDevice(deviceID string) {
	if deviceID == "" {
		return
	}
	s.sseMu.Lock()
	for c := range s.sseClients {
		if c.deviceID == deviceID {
			c.close()
			delete(s.sseClients, c)
		}
	}
	s.sseMu.Unlock()
}

func (s *Server) disconnectAllSSE() {
	s.sseMu.Lock()
	for c := range s.sseClients {
		c.close()
		delete(s.sseClients, c)
	}
	s.sseMu.Unlock()
}

func (s *Server) Handler(isAdminSocket bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.setSecurityHeaders(w, r)

		path := r.URL.Path
		if path == "/webdav" || strings.HasPrefix(path, "/webdav/") {
			s.drive.ServeWebDAV(w, r)
			return
		}
		isRead := r.Method == http.MethodGet || r.Method == http.MethodHead
		if strings.HasPrefix(path, "/api/v1/share/") && isRead {
			s.handlePublicShareInspect(w, r)
			return
		}
		if strings.HasPrefix(path, "/s/") {
			if r.Method == http.MethodPost || r.URL.Query().Get("download") == "1" {
				s.handlePublicShareDownload(w, r)
				return
			}
			// Browser visit to /s/<token> renders the Nocturne Share Landing SPA!
			s.serveStatic(w, r)
			return
		}
		if path == "/api/address/allowed" && isRead {
			s.handleDomainAllowed(w, r)
			return
		}
		if path == "/api/v1/health" && isRead {
			s.handleHealth(w, r, isAdminSocket)
			return
		}
		if path == "/api/v1/downloads" && isRead {
			s.handleDownloadsManifest(w, r)
			return
		}
		if strings.HasPrefix(path, "/downloads/") && isRead {
			s.handleDownloadArtifact(w, r)
			return
		}
		if path == "/api/v1/auth/status" && r.Method == http.MethodGet {
			s.handleAuthStatus(w, r, isAdminSocket)
			return
		}
		if path == "/api/v1/auth/claim/inspect" && r.Method == http.MethodPost {
			s.handleClaimInspect(w, r)
			return
		}
		if path == "/api/v1/auth/claim/complete" && r.Method == http.MethodPost {
			s.handleClaimComplete(w, r)
			return
		}
		if path == "/api/v1/auth/signin" && r.Method == http.MethodPost {
			s.handleSignIn(w, r)
			return
		}
		if path == "/api/v1/auth/signout" && r.Method == http.MethodPost {
			s.handleSignOut(w, r)
			return
		}
		// Skydive pairing & paired-agent endpoints (Bearer token OR owner session)
		if path == "/api/v1/skydive/pair/claim" && r.Method == http.MethodPost {
			s.handleSkydivePairClaim(w, r)
			return
		}
		if path == "/api/v1/skydive/agent/heartbeat" && r.Method == http.MethodPost {
			s.handleSkydiveAgentHeartbeat(w, r, isAdminSocket)
			return
		}
		if path == "/api/v1/skydive/agent/emergency-stop" && r.Method == http.MethodPost {
			s.handleSkydiveAgentEmergencyStop(w, r, isAdminSocket)
			return
		}

		// Local admin socket exclusively handles CLI administration (e.g. `nyx link`, `nyx backup`).
		if isAdminSocket && path == "/api/v1/admin/link" && r.Method == http.MethodPost {
			s.handleAdminLink(w, r)
			return
		}

		if strings.HasPrefix(path, "/api/") {
			var dev auth.DeviceSession
			if isAdminSocket {
				dev = auth.DeviceSession{ID: "admin-cli", Name: "nyx-cli"}
			} else {
				var ok bool
				dev, ok = s.sessionFromRequest(r)
				if !ok {
					writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "authentication required"})
					return
				}
				if r.Method != http.MethodGet && r.Method != http.MethodHead {
					if !s.sameOriginOK(r) || r.Header.Get("X-Nyx-CSRF") != "1" {
						writeJSON(w, http.StatusForbidden, map[string]any{"error": "cross-origin or missing CSRF header rejected"})
						return
					}
				}
			}
			if s.restoring.Load() && r.Method != http.MethodGet && r.Method != http.MethodHead {
				w.Header().Set("Retry-After", "10")
				writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "a backup is being restored, try again in a moment"})
				return
			}
			s.routeAuthedAPI(w, r, dev, isAdminSocket)
			return
		}

		s.serveStatic(w, r)
	})
}

func (s *Server) setSecurityHeaders(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if isHTTPS(r, s.cfg.TrustProxy) {
		w.Header().Set("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
	}
}

func isHTTPS(r *http.Request, trustProxy bool) bool {
	if r.TLS != nil {
		return true
	}
	return trustProxy && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			return strings.TrimSpace(parts[len(parts)-1])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

func (s *Server) sameOriginOK(r *http.Request) bool {
	if sfs := r.Header.Get("Sec-Fetch-Site"); sfs != "" && sfs != "same-origin" && sfs != "none" {
		return false
	}
	if orig := r.Header.Get("Origin"); orig != "" {
		expectedScheme := "http"
		if isHTTPS(r, s.cfg.TrustProxy) {
			expectedScheme = "https"
		}
		if orig != expectedScheme+"://"+r.Host {
			return false
		}
	}
	return true
}

func cookieName(r *http.Request, trustProxy bool) string {
	if isHTTPS(r, trustProxy) {
		return "__Host-nyx_session"
	}
	return "nyx_session"
}

func (s *Server) setSessionCookie(w http.ResponseWriter, r *http.Request, token string) {
	https := isHTTPS(r, s.cfg.TrustProxy)
	http.SetCookie(w, &http.Cookie{
		Name:     cookieName(r, s.cfg.TrustProxy),
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   https,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   30 * 86400,
	})
}

func (s *Server) sessionFromRequest(r *http.Request) (auth.DeviceSession, bool) {
	for _, name := range []string{"__Host-nyx_session", "nyx_session"} {
		if c, err := r.Cookie(name); err == nil && c.Value != "" {
			if dev, ok := s.auth.VerifySession(c.Value); ok {
				return dev, true
			}
		}
	}
	return auth.DeviceSession{}, false
}

func (s *Server) handleDomainAllowed(w http.ResponseWriter, r *http.Request) {
	// Strictly loopback-only for Caddy's internal on_demand_tls ask callback!
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	host = strings.Trim(strings.TrimSpace(host), "[]")
	if host != "127.0.0.1" && host != "::1" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	dom := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("domain")))
	want := strings.ToLower(strings.TrimSpace(s.cfg.PublicDomain))
	if want != "" && dom == want {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "yes")
		return
	}
	w.WriteHeader(http.StatusForbidden)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request, isAdmin bool) {
	authed := isAdmin
	if !authed {
		_, authed = s.sessionFromRequest(r)
	}
	if !authed {
		// Minimize unauthenticated public surface: expose only liveness, version, and PQ suite banner.
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"version": Version,
			"commit":  BuildCommit,
			"dirty":   buildIsDirty(),
			"pqSuite": pqcrypto.SuiteInfo(),
		})
		return
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	ws, wsErr := s.sentinel.ProbeWorkspace()
	sbInfo := map[string]any{"available": wsErr == nil}
	if ws != nil {
		sbInfo["root"] = ws.Root
		sbInfo["workspaceId"] = ws.WorkspaceID
		sbInfo["offlineCapable"] = ws.OfflineCapable
	} else if wsErr != nil {
		sbInfo["note"] = wsErr.Error()
	}
	pol := s.egress.GetOutboundPolicy()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"version":     Version,
		"commit":      BuildCommit,
		"dirty":       buildIsDirty(),
		"buildTime":   BuildTime,
		"enrolled":    s.auth.HasOwner(),
		"domain":      s.cfg.PublicDomain,
		"uptimeSec":   int64(time.Since(s.startedAt).Seconds()),
		"allocMB":     float64(ms.Alloc) / (1024 * 1024),
		"sysMB":       float64(ms.Sys) / (1024 * 1024),
		"pqSuite":     pqcrypto.SuiteInfo(),
		"signerKeyId": s.signer.KeyID(),
		"sandbox":     sbInfo,
		"egress": map[string]any{
			"enabled":          pol.Enabled,
			"mode":             pol.Mode,
			"configured":       pol.Host != "" && pol.Port > 0,
			"lastExitCountry":  pol.LastExitCountry,
			"lastExitTimezone": pol.LastExitTimezone,
		},
	})
}

func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request, isAdmin bool) {
	dev, ok := s.sessionFromRequest(r)
	if isAdmin {
		ok = true
		dev = auth.DeviceSession{ID: "admin-cli", Name: "nyx-cli"}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enrolled":      s.auth.HasOwner(),
		"authenticated": ok,
		"device":        dev.View(),
		"domain":        s.cfg.PublicDomain,
		"version":       Version,
		"pqSuite":       pqcrypto.SuiteInfo(),
	})
}

func (s *Server) handleAdminLink(w http.ResponseWriter, _ *http.Request) {
	tok, exp, err := s.auth.IssueClaimLink()
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
		return
	}
	origin := "http://" + s.cfg.ListenAddr
	if s.cfg.PublicDomain != "" {
		origin = "https://" + s.cfg.PublicDomain
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"url":       origin + "/?claim=" + tok,
		"token":     tok,
		"expiresAt": exp.UnixMilli(),
	})
}

func (s *Server) handleClaimInspect(w http.ResponseWriter, r *http.Request) {
	if !s.allowPairAttempt("claim:" + s.clientIP(r)) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many enrollment attempts; wait 5 minutes"})
		return
	}
	var body struct {
		Token string `json:"token"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	secret, uri, err := s.auth.InspectClaim(body.Token, "Nyx Sovereign OS")
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"secret": secret, "otpauthUri": uri})
}

func (s *Server) handleClaimComplete(w http.ResponseWriter, r *http.Request) {
	if !s.allowPairAttempt("claim:" + s.clientIP(r)) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many enrollment attempts; wait 5 minutes"})
		return
	}
	var body struct {
		Token      string `json:"token"`
		Password   string `json:"password"`
		Code       string `json:"code"`
		DeviceName string `json:"deviceName"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	tok, recovery, err := s.auth.CompleteEnrollment(body.Token, body.Password, body.Code, body.DeviceName, s.clientIP(r))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	s.setSessionCookie(w, r, tok)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "recoveryCodes": recovery})
}

func (s *Server) handleSignIn(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Password   string `json:"password"`
		Code       string `json:"code"`
		DeviceName string `json:"deviceName"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	tok, dev, err := s.auth.SignIn(body.Password, body.Code, body.DeviceName, s.clientIP(r))
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error()})
		return
	}
	s.setSessionCookie(w, r, tok)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "device": dev.View()})
}

func (s *Server) handleSignOut(w http.ResponseWriter, r *http.Request) {
	if dev, ok := s.sessionFromRequest(r); ok {
		if _, err := s.auth.RevokeDevice(dev.ID); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "sign-out could not be saved: " + err.Error()})
			return
		}
		s.disconnectSSEDevice(dev.ID)
	}
	https := isHTTPS(r, s.cfg.TrustProxy)
	for _, name := range []string{"__Host-nyx_session", "nyx_session"} {
		http.SetCookie(w, &http.Cookie{
			Name:     name,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   https,
			SameSite: http.SameSiteLaxMode,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type downloadArtifact struct {
	Name      string `json:"name"`
	Platform  string `json:"platform"`
	Label     string `json:"label"`
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt int64  `json:"updatedAt"`
	SHA3_512  string `json:"sha3_512"`
	URL       string `json:"url"`
}

func allowedArtifactMeta(name string) (platform, label, contentType string, ok bool) {
	if name == "" || strings.ContainsAny(name, `/\`) || strings.HasPrefix(name, ".") {
		return "", "", "", false
	}
	switch {
	case strings.HasSuffix(name, ".apk"):
		return "android", "Android 10+ Native Shell (.apk)", "application/vnd.android.package-archive", true
	case strings.HasSuffix(name, ".AppImage"):
		return "linux-appimage", "Linux x86_64 Portable Shell (.AppImage)", "application/octet-stream", true
	case strings.HasSuffix(name, ".deb"):
		return "linux-deb", "Debian / Ubuntu Package (.deb)", "application/vnd.debian.binary-package", true
	default:
		return "", "", "", false
	}
}

func fileSHA3Hex(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha3.New512()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (s *Server) cachedFileSHA3Hex(full string, info os.FileInfo) (string, error) {
	s.dlMu.Lock()
	if c, ok := s.dlHashes[full]; ok && c.size == info.Size() && c.mtimeNs == info.ModTime().UnixNano() {
		s.dlMu.Unlock()
		return c.sha3Hex, nil
	}
	s.dlMu.Unlock()
	sum, err := fileSHA3Hex(full)
	if err != nil {
		return "", err
	}
	s.dlMu.Lock()
	s.dlHashes[full] = cachedFileHash{size: info.Size(), mtimeNs: info.ModTime().UnixNano(), sha3Hex: sum}
	s.dlMu.Unlock()
	return sum, nil
}

func (s *Server) handleDownloadsManifest(w http.ResponseWriter, _ *http.Request) {
	entries, err := os.ReadDir(s.cfg.DownloadsDir)
	artifacts := make([]downloadArtifact, 0)
	var fp strings.Builder
	fp.WriteString(Version + "|" + s.cfg.PublicDomain + "|" + s.signer.KeyID() + "\n")
	type statEntry struct {
		name, plat, label, full string
		info                    os.FileInfo
	}
	var valid []statEntry
	if err == nil {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			if !e.IsDir() {
				names = append(names, e.Name())
			}
		}
		sort.Strings(names)
		for _, name := range names {
			plat, label, _, ok := allowedArtifactMeta(name)
			if !ok {
				continue
			}
			full := filepath.Join(s.cfg.DownloadsDir, name)
			info, err := os.Stat(full)
			if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
				continue
			}
			fp.WriteString(fmt.Sprintf("%s|%d|%d\n", name, info.Size(), info.ModTime().UnixNano()))
			valid = append(valid, statEntry{name: name, plat: plat, label: label, full: full, info: info})
		}
	}
	fpKey := fp.String()
	s.dlMu.Lock()
	if s.dlManifestKey == fpKey && s.dlManifestPayload != nil {
		cached := s.dlManifestPayload
		s.dlMu.Unlock()
		writeJSON(w, http.StatusOK, cached)
		return
	}
	s.dlMu.Unlock()

	for _, e := range valid {
		sum, err := s.cachedFileSHA3Hex(e.full, e.info)
		if err != nil {
			continue
		}
		artifacts = append(artifacts, downloadArtifact{
			Name:      e.name,
			Platform:  e.plat,
			Label:     e.label,
			SizeBytes: e.info.Size(),
			UpdatedAt: e.info.ModTime().UnixMilli(),
			SHA3_512:  sum,
			URL:       "/downloads/" + e.name,
		})
	}
	var canonical strings.Builder
	canonical.WriteString("nyx-downloads-v1|" + Version + "|" + s.cfg.PublicDomain + "\n")
	for _, a := range artifacts {
		canonical.WriteString(fmt.Sprintf("%s|%d|%s\n", a.Name, a.SizeBytes, a.SHA3_512))
	}
	sig, _ := s.signer.Sign([]byte(canonical.String()))
	payload := map[string]any{
		"version":      Version,
		"domain":       s.cfg.PublicDomain,
		"artifacts":    artifacts,
		"signerKeyId":  s.signer.KeyID(),
		"signerPubB64": s.signer.PublicKeyBase64(),
		"algorithm":    "SHA3-512 + ML-DSA-87",
		"signature":    sig,
	}
	s.dlMu.Lock()
	s.dlManifestKey = fpKey
	s.dlManifestPayload = payload
	s.dlMu.Unlock()
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleDownloadArtifact(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/downloads/")
	_, _, contentType, ok := allowedArtifactMeta(name)
	if !ok {
		http.NotFound(w, r)
		return
	}
	full := filepath.Join(s.cfg.DownloadsDir, name)
	absDir, _ := filepath.Abs(s.cfg.DownloadsDir)
	absFull, _ := filepath.Abs(full)
	if !strings.HasPrefix(absFull, absDir+string(os.PathSeparator)) {
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(absFull)
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	if sum, err := s.cachedFileSHA3Hex(absFull, info); err == nil {
		w.Header().Set("X-Nyx-SHA3-512", sum)
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
	w.Header().Set("Cache-Control", "no-store")
	http.ServeFile(w, r, absFull)
}

func (s *Server) routeAuthedAPI(w http.ResponseWriter, r *http.Request, dev auth.DeviceSession, isAdmin bool) {
	p := r.URL.Path
	switch {
	case p == "/api/v1/events" && r.Method == http.MethodGet:
		s.handleSSE(w, r, dev.ID)

	// Single-RTT shell bootstrap payload (eliminates multi-call page-load waterfalls!)
	case p == "/api/v1/bootstrap" && r.Method == http.MethodGet:
		sessID := strings.TrimSpace(r.URL.Query().Get("sessionId"))
		if sessID == "" {
			sessID = "main"
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"version": Version,
			"auth": map[string]any{
				"enrolled":      s.auth.HasOwner(),
				"authenticated": true,
				"device":        dev.View(),
				"domain":        s.cfg.PublicDomain,
				"version":       Version,
				"pqSuite":       pqcrypto.SuiteInfo(),
			},
			"preferences":   s.store.GetPreferences(),
			"sessions":      s.orch.ListSessions(),
			"activeSession": s.orch.PeekSession(sessID, true),
			"router": map[string]any{
				"config":        s.router.Config(),
				"resolvedRoute": s.router.RouteFor(router.RoleExecutor),
				"ledger":        s.router.DailySummary(),
			},
			"plans":          s.plans.List(),
			"providers":      s.gateway.ListProviders(),
			"sentinelPolicy": s.sentinel.PolicyStatus(),
			"outboundPolicy": s.egress.GetOutboundPolicy(),
			"policyError":    s.egress.PolicyError(),
			"approvals":      s.sentinel.ListPending(),
			"browser":        s.browser.OwnerStatus(),
		})

	// Workspace project directories (for ergonomic relative picker in Cairn & Coding UI)
	case p == "/api/v1/workspace/dirs" && r.Method == http.MethodGet:
		entries, _ := os.ReadDir(s.cfg.WorkspaceRoot)
		dirs := make([]string, 0, len(entries))
		for _, e := range entries {
			if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
				dirs = append(dirs, e.Name())
			}
		}
		sort.Strings(dirs)
		writeJSON(w, http.StatusOK, map[string]any{"root": s.cfg.WorkspaceRoot, "dirs": dirs})

	// Commander Orchestrator
	case p == "/api/v1/sessions" && r.Method == http.MethodGet:
		if r.URL.Query().Get("list") == "1" {
			writeJSON(w, http.StatusOK, map[string]any{"sessions": s.orch.ListSessions()})
			return
		}
		lite := r.URL.Query().Get("lite") != "0"
		writeJSON(w, http.StatusOK, s.orch.PeekSession(r.URL.Query().Get("id"), lite))
	case p == "/api/v1/sessions/image" && r.Method == http.MethodGet:
		mt, data, err := s.orch.SessionImage(r.URL.Query().Get("sessionId"), r.URL.Query().Get("blobId"))
		if err != nil || !isSafeInlineMime(mt) {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "image not found"})
			return
		}
		w.Header().Set("Content-Type", mt)
		w.Header().Set("Cache-Control", "private, max-age=86400, immutable") // content-addressed
		_, _ = w.Write(data)
	case p == "/api/v1/sessions" && r.Method == http.MethodPatch:
		var body struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if err := s.orch.RenameSession(body.ID, body.Title); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case p == "/api/v1/sessions" && r.Method == http.MethodDelete:
		if err := s.orch.ClearSession(r.URL.Query().Get("id")); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case p == "/api/v1/chat" && r.Method == http.MethodPost:
		var body struct {
			SessionID string           `json:"sessionId"`
			Message   string           `json:"message"`
			Mode      string           `json:"mode"`
			Effort    string           `json:"effort"`
			Images    []llm.ImageBlock `json:"images"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		runID, err := s.orch.RunChatWithRequest(orchestrator.RunChatRequest{
			SessionID: body.SessionID,
			Message:   body.Message,
			Mode:      body.Mode,
			Effort:    body.Effort,
			Images:    body.Images,
		})
		var busy *orchestrator.BusyError
		if errors.As(err, &busy) {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "activeRunId": busy.RunID})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "runId": runID})
	case strings.HasPrefix(p, "/api/v1/runs/") && strings.HasSuffix(p, "/stop") && r.Method == http.MethodPost:
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/api/v1/runs/"), "/stop")
		writeJSON(w, http.StatusOK, map[string]any{"stopped": s.orch.StopRun(id)})

	// Cairn Fact-Intent Hypergraph Blackboard
	case p == "/api/v1/cairn/projects" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"projects": s.board.ListProjects()})
	case p == "/api/v1/cairn/projects" && r.Method == http.MethodPost:
		var body cairn.CreateProjectRequest
		if !decodeJSON(w, r, &body) {
			return
		}
		proj, err := s.board.CreateProject(body)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		// Trigger immediate scheduler tick
		go s.dispatcher.Tick(context.Background())
		writeJSON(w, http.StatusOK, proj)
	case strings.HasPrefix(p, "/api/v1/cairn/projects/"):
		s.handleCairnProjectRoute(w, r, dev, isAdmin)

	// Coding & Auto-Patch Engine
	case p == "/api/v1/coding/jobs" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"jobs": s.coding.ListSummaries()})
	case p == "/api/v1/coding/jobs" && r.Method == http.MethodPost:
		var body coding.StartRequest
		if !decodeJSON(w, r, &body) {
			return
		}
		job, err := s.coding.Start(body)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, job)
	case strings.HasPrefix(p, "/api/v1/coding/jobs/"):
		s.handleCodingJobRoute(w, r)

	// Sentinel Approvals & Workspace Scope Grants
	case p == "/api/v1/sentinel/approvals" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"approvals": s.sentinel.ListPending()})
	case p == "/api/v1/sentinel/approvals/decide" && r.Method == http.MethodPost:
		var body struct {
			Code     string          `json:"code"`
			Decision string          `json:"decision"`
			Proof    *sentinel.Proof `json:"proof"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if body.Proof != nil {
			if !isAdmin && body.Proof.DeviceID != "" && body.Proof.DeviceID != dev.ID {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": "device proof mismatch: deviceId must match authenticated session"})
				return
			}
			if !isAdmin || body.Proof.DeviceID == "" {
				body.Proof.DeviceID = dev.ID
			}
		}
		app, err := s.sentinel.Decide(body.Code, body.Decision, dev.Name, body.Proof)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "approval": app})
	case p == "/api/v1/sentinel/workspace" && r.Method == http.MethodGet:
		sessID := strings.TrimSpace(r.URL.Query().Get("sessionId"))
		if sessID == "" {
			sessID = "main"
		}
		target, err := s.sentinel.ProbeWorkspace()
		note := ""
		wsID := ""
		if err != nil {
			note = err.Error()
		} else if target != nil {
			wsID = target.WorkspaceID
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"target":                  target,
			"error":                   note,
			"policy":                  s.sentinel.PolicyStatus(),
			"grants":                  s.sentinel.ListWorkspaceGrants(),
			"autonomousChallengeSha3": s.sentinel.AutonomousChallengeSHA3(sessID, wsID),
		})
	case p == "/api/v1/sentinel/workspace/grant" && r.Method == http.MethodPost:
		var body struct {
			SessionID   string                `json:"sessionId"`
			WorkspaceID string                `json:"workspaceId"`
			Mode        sentinel.AutonomyMode `json:"mode"`
			Hours       int                   `json:"hours"`
			Proof       *sentinel.Proof       `json:"proof"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if body.SessionID == "" {
			body.SessionID = "main"
		}
		isAutonomous := body.Mode == sentinel.ModeAutonomous || (body.Mode == "" && body.Hours == 0)
		if isAutonomous && !isAdmin {
			if body.Proof == nil {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": "cryptographic post-quantum device proof is required to enable 24/7 autonomous mode"})
				return
			}
			if body.Proof.DeviceID != "" && body.Proof.DeviceID != dev.ID {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": "device proof mismatch: deviceId must match authenticated session"})
				return
			}
			challenge := s.sentinel.AutonomousChallengeSHA3(body.SessionID, body.WorkspaceID)
			if err := s.auth.VerifyApprovalProof(dev.ID, "AUTONOMOUS", challenge, body.Proof.Timestamp, body.Proof.Algorithm, body.Proof.Signature); err != nil {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": "device proof rejected for 24/7 autonomous mode: " + err.Error()})
				return
			}
		}
		var gr sentinel.WorkScopeGrant
		var err error
		if body.Mode != "" {
			gr, err = s.sentinel.SetAutonomy(body.SessionID, body.WorkspaceID, body.Mode, body.Hours)
		} else {
			gr, err = s.sentinel.GrantWorkspace(body.SessionID, body.WorkspaceID, body.Hours)
		}
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "grant": gr, "policy": s.sentinel.PolicyStatus()})
	case p == "/api/v1/sentinel/workspace/revoke" && r.Method == http.MethodPost:
		var body struct {
			SessionID string `json:"sessionId"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if body.SessionID == "" {
			body.SessionID = "main"
		}
		s.sentinel.RevokeWorkspace(body.SessionID)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	// Models, Code Plans & Spend Ledger
	case p == "/api/v1/models" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"providers":     s.gateway.ListProviders(),
			"plans":         s.plans.List(),
			"config":        s.router.Config(),
			"resolvedRoute": s.router.RouteFor(router.RoleExecutor),
			"ledger":        s.router.DailySummary(),
		})
	case p == "/api/v1/models/discover" && r.Method == http.MethodPost:
		var body struct {
			ProviderID string `json:"providerId"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		if strings.TrimSpace(body.ProviderID) != "" {
			_, _ = s.gateway.DiscoverProvider(r.Context(), strings.TrimSpace(body.ProviderID))
		} else {
			_ = s.gateway.DiscoverAll(r.Context())
			_ = s.plans.DiscoverAll(r.Context())
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":            true,
			"providers":     s.gateway.ListProviders(),
			"plans":         s.plans.List(),
			"config":        s.router.Config(),
			"resolvedRoute": s.router.RouteFor(router.RoleExecutor),
		})
	case p == "/api/v1/plans" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"plans": s.plans.List()})
	case strings.HasPrefix(p, "/api/v1/plans/"):
		s.handlePlansRoute(w, r)
	case p == "/api/v1/models/config" && r.Method == http.MethodPost:
		// A partial update: what the request leaves out stays as it is, so two quick changes from different
		// controls cannot undo each other.
		var body struct {
			Routes          map[router.Role]string `json:"routes"`
			DailyLimitUSD   *float64               `json:"dailyLimitUsd"`
			ReasoningEffort *string                `json:"reasoningEffort"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if err := s.router.PatchConfig(body.Routes, body.DailyLimitUSD, body.ReasoningEffort); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":            true,
			"config":        s.router.Config(),
			"resolvedRoute": s.router.RouteFor(router.RoleExecutor),
			"ledger":        s.router.DailySummary(),
			"providers":     s.gateway.ListProviders(),
			"plans":         s.plans.List(),
		})
	case p == "/api/v1/models/provider" && r.Method == http.MethodPost:
		var body llm.ProviderConfig
		if !decodeJSON(w, r, &body) {
			return
		}
		if err := s.gateway.SetProvider(body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		dctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		_, _ = s.gateway.DiscoverProvider(dctx, body.ID)
		cancel()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "providers": s.gateway.ListProviders()})

	// Vault v4-PQ (write-only!)
	case p == "/api/v1/vault/keys" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"keys": s.vault.PublicKeys(), "pqSuite": pqcrypto.SuiteInfo()})
	case p == "/api/v1/vault/set" && r.Method == http.MethodPost:
		var body struct {
			Key   string `json:"key"`
			Value string `json:"value"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if pqcrypto.IsReservedSystemKey(body.Key) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "reserved system secret key cannot be modified via generic vault API"})
			return
		}
		if err := s.vault.Set(body.Key, body.Value); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		_, _ = s.store.AppendAudit(dev.Name, "vault.set", body.Key, "allowed", "secret updated in Vault v4-PQ")
		if strings.HasSuffix(strings.ToUpper(strings.TrimSpace(body.Key)), "_API_KEY") {
			go func() {
				dctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				defer cancel()
				_ = s.gateway.DiscoverAll(dctx)
			}()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case strings.HasPrefix(p, "/api/v1/vault/") && r.Method == http.MethodDelete:
		k := strings.TrimPrefix(p, "/api/v1/vault/")
		if pqcrypto.IsReservedSystemKey(k) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "reserved system secret key cannot be deleted via generic vault API"})
			return
		}
		if err := s.vault.Delete(k); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	// Egress Proxies, Kokoro Smart Outbound Policy & Target Scopes
	case p == "/api/v1/egress/outbound-policy" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"policy":           s.egress.GetOutboundPolicy(),
			"presets":          egress.AvailablePresets(),
			"smartProxyActive": s.egress.SmartProxyURL() != "",
			"policyError":      s.egress.PolicyError(),
		})
	case p == "/api/v1/egress/outbound-policy" && r.Method == http.MethodPost:
		var body struct {
			egress.OutboundPolicy
			Password      string `json:"password"`
			ClearPassword bool   `json:"clearPassword"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		saved, err := s.egress.SaveOutboundPolicy(body.OutboundPolicy, body.Password, body.ClearPassword)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		s.browser.OnNetworkPolicyChanged()
		s.plans.OnNetworkPolicyChanged()
		if saved.Enabled && saved.LastExitCountry == "" {
			go func() {
				pctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				defer cancel()
				if res := s.egress.TestOutboundProxy(pctx); res.OK {
					s.browser.OnNetworkPolicyChanged()
				}
			}()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "policy": saved})
	case p == "/api/v1/egress/outbound-policy/test" && r.Method == http.MethodPost:
		var body struct {
			egress.OutboundPolicy
			Password string `json:"password"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body)
		var res egress.ProxyTestResult
		if strings.TrimSpace(body.Host) != "" && body.Port > 0 {
			res = s.egress.TestOutboundPolicyCandidate(r.Context(), body.OutboundPolicy, body.Password)
		} else {
			res = s.egress.TestOutboundProxy(r.Context())
		}
		if res.OK && (res.Country != "" || res.Timezone != "") {
			s.browser.OnNetworkPolicyChanged()
			s.plans.OnNetworkPolicyChanged()
		}
		writeJSON(w, http.StatusOK, res)
	case p == "/api/v1/egress/proxies" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"proxies": s.egress.ListProxies(), "scopes": s.egress.ListScopes()})
	case p == "/api/v1/egress/proxies" && r.Method == http.MethodPost:
		var body egress.UpstreamProxy
		if !decodeJSON(w, r, &body) {
			return
		}
		if err := s.egress.SetProxy(body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case strings.HasPrefix(p, "/api/v1/egress/proxies/") && r.Method == http.MethodDelete:
		s.egress.DeleteProxy(strings.TrimPrefix(p, "/api/v1/egress/proxies/"))
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	// Security Audit Chain, Devices & PQ Backups
	case p == "/api/v1/security/audit" && r.Method == http.MethodGet:
		limit := 60
		if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
			if n, err := strconv.Atoi(rawLim); err == nil && n > 0 && n <= 200 {
				limit = n
			}
		}
		includeSigs := r.URL.Query().Get("full") == "1"
		entries, _ := s.store.RecentAuditLite(limit, includeSigs)
		writeJSON(w, http.StatusOK, map[string]any{"entries": entries, "signerKeyId": s.signer.KeyID(), "signerPubB64": s.signer.PublicKeyBase64()})
	case p == "/api/v1/security/audit/verify" && r.Method == http.MethodPost:
		count, err := s.store.VerifyAuditChain()
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "verifiedCount": count, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "verifiedCount": count, "algorithm": "SHA3-512 + ML-DSA-87"})
	case p == "/api/v1/auth/devices" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"devices": s.auth.ListDevices(), "currentId": dev.ID})
	case p == "/api/v1/auth/devices/enroll-approval" && r.Method == http.MethodPost:
		var body struct {
			Code string `json:"code"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		if !isAdmin {
			if !s.requireStepUp(w, isAdmin, body.Code) {
				return
			}
		}
		keyB64, err := s.auth.EnrollBrowserApprovalKey(dev.ID)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deviceId": dev.ID, "algorithm": "HMAC-SHA-512", "keyB64": keyB64})
	case strings.HasPrefix(p, "/api/v1/auth/devices/") && r.Method == http.MethodDelete:
		id := strings.TrimPrefix(p, "/api/v1/auth/devices/")
		rev, err := s.auth.RevokeDevice(id)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "the device could not be signed out: " + err.Error()})
			return
		}
		if rev {
			s.disconnectSSEDevice(id)
		}
		writeJSON(w, http.StatusOK, map[string]any{"revoked": rev})
	case p == "/api/v1/backup/export" && r.Method == http.MethodPost:
		s.handleBackupExport(w, r, dev, isAdmin)
	case p == "/api/v1/backup/restore" && r.Method == http.MethodPost:
		s.handleBackupRestore(w, r, dev, isAdmin)
	case strings.HasPrefix(p, "/api/v1/backup/download/") && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.handleBackupDownload(w, r, dev, strings.TrimPrefix(p, "/api/v1/backup/download/"))

	// Owner Synced Preferences (Nyx Living Orb Look, Theme, Colorway, Font Scale)
	case p == "/api/v1/preferences" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, s.store.GetPreferences())
	case p == "/api/v1/preferences" && r.Method == http.MethodPost:
		defer r.Body.Close()
		rawBytes, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid body"})
			return
		}
		var rawMap map[string]json.RawMessage
		var body store.OwnerPreferences
		if err := json.Unmarshal(rawBytes, &body); err != nil || json.Unmarshal(rawBytes, &rawMap) != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
			return
		}
		prev := s.store.GetPreferences()
		// Preserve owner custom prompts when partial UI saves (e.g. appearance/orb modal) omit prompt keys!
		if _, ok := rawMap["customPrompt"]; !ok {
			body.CustomPrompt = prev.CustomPrompt
		}
		if _, ok := rawMap["codingPrompt"]; !ok {
			body.CodingPrompt = prev.CodingPrompt
		}
		if _, ok := rawMap["securityPrompt"]; !ok {
			body.SecurityPrompt = prev.SecurityPrompt
		}
		saved, err := s.store.SavePreferences(body)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, saved)

	// Memory & 1-Click Append-Only Version Rollback (P6)
	case p == "/api/v1/memory" && r.Method == http.MethodGet:
		if id := strings.TrimSpace(r.URL.Query().Get("id")); id != "" {
			doc, ok := s.store.GetMemory(id)
			if !ok {
				writeJSON(w, http.StatusNotFound, map[string]any{"error": "memory note not found"})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"item": doc})
			return
		}
		q := r.URL.Query().Get("q")
		if q != "" {
			writeJSON(w, http.StatusOK, map[string]any{"hits": s.store.SearchMemories(q, "", 20)})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": s.store.ListMemories("")})
	case p == "/api/v1/memory" && r.Method == http.MethodPost:
		var body store.MemoryDoc
		if !decodeJSON(w, r, &body) {
			return
		}
		doc, err := s.store.SaveMemoryWithActor(body, dev.Name)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, doc)
	case p == "/api/v1/memory/revisions" && r.Method == http.MethodGet:
		q := r.URL.Query()
		offset, _ := strconv.Atoi(q.Get("offset"))
		limit, _ := strconv.Atoi(q.Get("limit"))
		if limit <= 0 || limit > 200 {
			limit = 60
		}
		offset = max(offset, 0)
		revs, total := s.store.PageMemoryRevisions(q.Get("docId"), offset, limit)
		writeJSON(w, http.StatusOK, map[string]any{"revisions": revs, "total": total, "hasMore": offset+len(revs) < total})
	case p == "/api/v1/memory/rollback" && r.Method == http.MethodPost:
		var body struct {
			RevID string `json:"revId"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		doc, err := s.store.RollbackMemory(body.RevID, dev.Name)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "doc": doc})
	case strings.HasPrefix(p, "/api/v1/memory/") && r.Method == http.MethodDelete:
		if err := s.store.DeleteMemoryWithActor(strings.TrimPrefix(p, "/api/v1/memory/"), dev.Name); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "the note could not be deleted: " + err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	// Wave 3A: C++ Fingerprint-Kernel AI Browser (Multi-Profile + Xvfb Headful + Batch/Extract/Tabs + Take-Over + Safe Blind-Fill)
	case p == "/api/v1/browser/status" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, s.browser.OwnerStatus())
	case p == "/api/v1/browser/navigate" && r.Method == http.MethodPost:
		var body struct {
			URL             string `json:"url"`
			ProfileID       string `json:"profileId"`
			WaitFor         string `json:"waitFor"`
			ExtractMarkdown bool   `json:"extractMarkdown"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		st, md, err := s.browser.OwnerNavigateWithOptions(r.Context(), body.URL, browser.NavigateOptions{
			ProfileID:       body.ProfileID,
			WaitFor:         body.WaitFor,
			ExtractMarkdown: body.ExtractMarkdown,
		})
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "state": st})
			return
		}
		if body.ExtractMarkdown {
			writeJSON(w, http.StatusOK, map[string]any{"state": st, "markdown": md, "url": st.URL, "title": st.Title, "running": st.Running, "elements": st.Elements, "takeoverRequired": st.TakeOverRequired})
			return
		}
		writeJSON(w, http.StatusOK, st)
	case p == "/api/v1/browser/screenshot" && r.Method == http.MethodGet:
		annotated := r.URL.Query().Get("annotated") == "1" || strings.EqualFold(r.URL.Query().Get("annotated"), "true")
		img, err := s.browser.OwnerScreenshot(r.Context(), annotated)
		if err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": err.Error()})
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(img)
	case p == "/api/v1/browser/act" && r.Method == http.MethodPost:
		var body browser.ActionRequest
		if !decodeJSON(w, r, &body) {
			return
		}
		st, err := s.browser.OwnerAct(r.Context(), body)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "state": st})
			return
		}
		writeJSON(w, http.StatusOK, st)
	case p == "/api/v1/browser/batch" && r.Method == http.MethodPost:
		var body struct {
			Steps []browser.ActionRequest `json:"steps"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.browser.OwnerBatchAct(r.Context(), body.Steps)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "result": res})
			return
		}
		writeJSON(w, http.StatusOK, res)
	case p == "/api/v1/browser/extract" && r.Method == http.MethodPost:
		var body struct {
			Mode     string `json:"mode"`
			Selector string `json:"selector"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		ext, err := s.browser.OwnerExtract(r.Context(), body.Mode, body.Selector)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, ext)
	case p == "/api/v1/browser/tabs" && r.Method == http.MethodGet:
		tabs, err := s.browser.OwnerListTabs(r.Context())
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"tabs": tabs})
	case p == "/api/v1/browser/tabs" && r.Method == http.MethodPost:
		var body struct {
			Action string `json:"action"` // "new" | "switch" | "close"
			TabID  string `json:"tabId"`
			URL    string `json:"url"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		var st browser.State
		var err error
		switch strings.ToLower(strings.TrimSpace(body.Action)) {
		case "new":
			st, err = s.browser.OwnerNewTab(r.Context(), body.URL)
		case "switch":
			st, err = s.browser.OwnerSwitchTab(r.Context(), body.TabID)
		case "close":
			st, err = s.browser.OwnerCloseTab(r.Context(), body.TabID)
		default:
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "action must be new, switch, or close"})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "state": st})
			return
		}
		writeJSON(w, http.StatusOK, st)
	case p == "/api/v1/browser/profiles" && r.Method == http.MethodGet:
		profs, activeID := s.browser.ListProfiles()
		writeJSON(w, http.StatusOK, map[string]any{"activeProfileId": activeID, "profiles": profs})
	case p == "/api/v1/browser/profiles" && r.Method == http.MethodPost:
		var body struct {
			Action    string                     `json:"action"` // "save" | "switch" | "rotate_seed" | "reset_storage" | "delete"
			ProfileID string                     `json:"profileId"`
			Profile   browser.FingerprintProfile `json:"profile"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		act := strings.ToLower(strings.TrimSpace(body.Action))
		if act == "" || act == "save" || act == "create" {
			if body.Profile.ID == "" && body.ProfileID != "" {
				body.Profile.ID = body.ProfileID
			}
			saved, err := s.browser.OwnerSaveProfile(body.Profile)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			profs, activeID := s.browser.ListProfiles()
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "profile": saved, "activeProfileId": activeID, "profiles": profs})
			return
		}
		id := body.ProfileID
		if id == "" {
			id = body.Profile.ID
		}
		switch act {
		case "switch":
			st, err := s.browser.OwnerSwitchProfile(r.Context(), id)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "state": st})
		case "rotate_seed":
			prof, err := s.browser.OwnerRotateSeed(r.Context(), id)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "profile": prof, "state": s.browser.OwnerStatus()})
		case "reset_storage":
			if err := s.browser.OwnerResetProfileStorage(r.Context(), id); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "state": s.browser.OwnerStatus()})
		case "delete":
			if err := s.browser.OwnerDeleteProfile(id); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			profs, activeID := s.browser.ListProfiles()
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "activeProfileId": activeID, "profiles": profs})
		default:
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "unknown browser profile action"})
		}
	case p == "/api/v1/browser/input" && r.Method == http.MethodPost:
		var body browser.InputRequest
		if !decodeJSON(w, r, &body) {
			return
		}
		st, err := s.browser.OwnerInput(r.Context(), body)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "state": st})
			return
		}
		writeJSON(w, http.StatusOK, st)
	case p == "/api/v1/browser/blind-fill" && r.Method == http.MethodPost:
		var body struct {
			SafeItemID string `json:"safeItemId"`
			Step       string `json:"step"`
			Host       string `json:"host"` // the host the owner confirmed in the UI
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.browser.OwnerBlindFill(r.Context(), body.SafeItemID, body.Step, body.Host)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, res)
	case p == "/api/v1/browser/screencast" && r.Method == http.MethodPost:
		var body struct {
			Enabled bool `json:"enabled"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		active, err := s.browser.SetScreencast(r.Context(), body.Enabled)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "active": active})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "active": active})
	case p == "/api/v1/browser/takeover" && r.Method == http.MethodPost:
		var body struct {
			Active bool   `json:"active"`
			Reason string `json:"reason"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		writeJSON(w, http.StatusOK, s.browser.SetTakeOver(body.Active, body.Reason))
	case p == "/api/v1/browser/stop" && r.Method == http.MethodPost:
		s.browser.Stop()
		writeJSON(w, http.StatusOK, s.browser.OwnerStatus())

	// Wave 3B: Nyx Skydive Real-Time Paired Desktop Co-Pilot
	case p == "/api/v1/skydive/devices" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"devices": s.skydive.ListDevices()})
	case p == "/api/v1/skydive/pair" && r.Method == http.MethodPost:
		var body struct {
			Label string `json:"label"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		pc, err := s.skydive.IssuePairCode(body.Label)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, pc)
	case p == "/api/v1/skydive/browser-session" && r.Method == http.MethodPost:
		var body struct {
			Name string `json:"name"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		d, err := s.skydive.RegisterBrowserSession(body.Name)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, d)
	case p == "/api/v1/skydive/agent/frame" && r.Method == http.MethodGet:
		devID := r.URL.Query().Get("deviceId")
		fr, anns, ok := s.skydive.LatestFrame(devID)
		if !ok || len(fr.Data) == 0 {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "no frame available yet", "annotations": anns})
			return
		}
		if r.URL.Query().Get("meta") == "1" {
			writeJSON(w, http.StatusOK, map[string]any{"width": fr.Width, "height": fr.Height, "windowTitle": fr.WindowTitle, "updatedAt": fr.UpdatedAt, "annotations": anns})
			return
		}
		w.Header().Set("Content-Type", fr.MimeType)
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(fr.Data)
	case strings.HasPrefix(p, "/api/v1/skydive/devices/"):
		s.handleSkydiveDeviceRoute(w, r, dev)

	// Wave 4: Autonomous Pulse Schedules & Long-Horizon Goals
	case p == "/api/v1/pulse" && r.Method == http.MethodGet:
		scheds, goals := s.pulse.List()
		switch kind := r.URL.Query().Get("kind"); kind {
		case "":
			writeJSON(w, http.StatusOK, map[string]any{"schedules": scheds, "goals": goals})
		case "schedules":
			writeJSON(w, http.StatusOK, map[string]any{"schedules": scheds})
		case "goals":
			writeJSON(w, http.StatusOK, map[string]any{"goals": goals})
		default:
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "kind must be schedules or goals"})
		}
	case p == "/api/v1/pulse/schedules" && r.Method == http.MethodPost:
		var body pulse.Schedule
		if !decodeJSON(w, r, &body) {
			return
		}
		sc, err := s.pulse.SaveSchedule(body)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, sc)
	case strings.HasPrefix(p, "/api/v1/pulse/schedules/"):
		s.handlePulseScheduleRoute(w, r)
	case p == "/api/v1/pulse/goals" && r.Method == http.MethodPost:
		var body struct {
			Title           string   `json:"title"`
			Objective       string   `json:"objective"`
			Checkpoints     []string `json:"checkpoints"`
			BudgetUSD       float64  `json:"budgetUsd"`
			DeliverablePath string   `json:"deliverablePath"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		g, err := s.pulse.CreateGoal(body.Title, body.Objective, body.Checkpoints, body.BudgetUSD, body.DeliverablePath)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		go s.pulse.Tick(context.Background())
		writeJSON(w, http.StatusOK, g)
	case strings.HasPrefix(p, "/api/v1/pulse/goals/"):
		s.handlePulseGoalRoute(w, r)

	// Personal Blind-Fill Safe
	case p == "/api/v1/safe/items" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"items": s.safe.ListOwner()})
	case p == "/api/v1/safe/items" && r.Method == http.MethodPost:
		var body safe.SaveRequest
		if !decodeJSON(w, r, &body) {
			return
		}
		item, err := s.safe.Save(body)
		if errors.Is(err, safe.ErrPersist) {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, item)
	case strings.HasPrefix(p, "/api/v1/safe/items/"):
		s.handleSafeItemRoute(w, r, dev)

	// Post-Quantum Sovereign Drive & WebDAV Tokens
	case p == "/api/v1/drive/list" && r.Method == http.MethodGet:
		dir := r.URL.Query().Get("path")
		if dir == "" {
			dir = "/"
		}
		items, acc, err := s.drive.List(dir)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"path": dir, "aiAccess": acc, "items": items})
	case p == "/api/v1/drive/mkdir" && r.Method == http.MethodPost:
		var body struct {
			Path     string         `json:"path"`
			AIAccess drive.AIAccess `json:"aiAccess"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		e, err := s.drive.Mkdir(body.Path, body.AIAccess)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, e)
	case p == "/api/v1/drive/access" && r.Method == http.MethodPost:
		var body struct {
			Path     string         `json:"path"`
			AIAccess drive.AIAccess `json:"aiAccess"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		e, err := s.drive.SetFolderAccess(body.Path, body.AIAccess)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, e)
	case p == "/api/v1/drive/upload" && r.Method == http.MethodPost:
		targetPath := strings.TrimSpace(r.Header.Get("X-Nyx-Path"))
		if targetPath == "" {
			targetPath = strings.TrimSpace(r.URL.Query().Get("path"))
		}
		e, status, err := s.drive.ReceiveUpload(w, r, targetPath, 256<<20)
		if err != nil {
			writeJSON(w, status, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, e)
	case p == "/api/v1/drive/download" && r.Method == http.MethodGet:
		targetPath := r.URL.Query().Get("path")
		e, err := s.drive.PrepareRead(targetPath)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		w.Header().Set("Content-Type", e.MimeType)
		w.Header().Set("Content-Length", fmt.Sprintf("%d", e.SizeBytes))
		w.Header().Set("X-Nyx-SHA3-512", e.SHA3_512)
		w.Header().Set("Cache-Control", "no-store")
		inlineSafe := r.URL.Query().Get("inline") == "1" && isSafeInlineMime(e.MimeType)
		if !inlineSafe {
			if cd := mime.FormatMediaType("attachment", map[string]string{"filename": e.Name}); cd != "" {
				w.Header().Set("Content-Disposition", cd)
			} else {
				w.Header().Set("Content-Disposition", "attachment")
			}
		}
		_ = s.drive.ServeBlob(w, e)
	case p == "/api/v1/drive/item" && r.Method == http.MethodDelete:
		if err := s.drive.Delete(r.URL.Query().Get("path")); err != nil {
			status := http.StatusBadRequest
			if drive.IsPersistError(err) {
				status = http.StatusInternalServerError
			}
			writeJSON(w, status, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case p == "/api/v1/drive/shares" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"shares": s.drive.ListShares()})
	case p == "/api/v1/drive/share" && r.Method == http.MethodPost:
		var body struct {
			Path     string `json:"path"`
			TTLHours int    `json:"ttlHours"`
			Passcode string `json:"passcode"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		sh, err := s.drive.CreateShare(body.Path, body.TTLHours, body.Passcode)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, sh)
	case strings.HasPrefix(p, "/api/v1/drive/shares/") && r.Method == http.MethodDelete:
		tok := strings.TrimPrefix(p, "/api/v1/drive/shares/")
		ok, err := s.drive.RevokeShare(tok)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "revoked": false})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"revoked": ok})
	case p == "/api/v1/drive/webdav-tokens" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"tokens": s.drive.ListWebDAVTokens(), "endpoint": "/webdav/"})
	case p == "/api/v1/drive/webdav-tokens" && r.Method == http.MethodPost:
		var body struct {
			Label string `json:"label"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		id, plain, err := s.drive.MintWebDAVToken(body.Label)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": id, "username": "nyx", "token": plain, "endpoint": "/webdav/"})
	case strings.HasPrefix(p, "/api/v1/drive/webdav-tokens/") && r.Method == http.MethodDelete:
		id := strings.TrimPrefix(p, "/api/v1/drive/webdav-tokens/")
		ok, err := s.drive.RevokeWebDAVToken(id)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "revoked": false})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"revoked": ok})

	// Sovereign Mail
	case p == "/api/v1/mail/accounts" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"accounts": s.mail.ListAccounts()})
	case p == "/api/v1/mail/accounts" && r.Method == http.MethodPost:
		var body mail.AccountRequest
		if !decodeJSON(w, r, &body) {
			return
		}
		acc, err := s.mail.SaveAccount(body)
		if err != nil {
			writeJSON(w, mailErrorStatus(err, http.StatusBadRequest), map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, acc)
	case strings.HasPrefix(p, "/api/v1/mail/accounts/") && r.Method == http.MethodDelete:
		id := strings.TrimPrefix(p, "/api/v1/mail/accounts/")
		ok, err := s.mail.DeleteAccount(id)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "deleted": ok})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": ok})
	case p == "/api/v1/mail/sync" && r.Method == http.MethodPost:
		var body struct {
			AccountID string `json:"accountId"`
			Limit     int    `json:"limit"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 1024*64)).Decode(&body)
		n, err := s.mail.SyncInboxContext(r.Context(), body.AccountID, body.Limit)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "synced": n})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "synced": n})
	case p == "/api/v1/mail/messages" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"messages": s.mail.ListMessages(r.URL.Query().Get("accountId"), 50)})
	case strings.HasPrefix(p, "/api/v1/mail/messages/") && r.Method == http.MethodGet:
		id := strings.TrimPrefix(p, "/api/v1/mail/messages/")
		m, ok := s.mail.GetMessage(id)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "message not found"})
			return
		}
		writeJSON(w, http.StatusOK, m)
	case p == "/api/v1/mail/drafts" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"drafts": s.mail.ListDrafts()})
	case p == "/api/v1/mail/drafts" && r.Method == http.MethodPost:
		var body struct {
			AccountID string `json:"accountId"`
			To        string `json:"to"`
			Subject   string `json:"subject"`
			Body      string `json:"body"`
			InReplyTo string `json:"inReplyTo"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		d, err := s.mail.CreateDraft(body.AccountID, body.To, body.Subject, body.Body, body.InReplyTo, dev.Name)
		if err != nil {
			writeJSON(w, mailErrorStatus(err, http.StatusBadRequest), map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, d)
	case p == "/api/v1/mail/drafts/resolve" && r.Method == http.MethodPost:
		var body struct {
			ID     string `json:"id"`
			Action string `json:"action"` // "mark_sent" (or "confirm_sent") | "discard"
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		d, err := s.mail.ResolveUncertainDraft(body.ID, body.Action)
		if err != nil {
			writeJSON(w, mailErrorStatus(err, http.StatusBadRequest), map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "draft": d})
	case strings.HasPrefix(p, "/api/v1/mail/drafts/") && strings.HasSuffix(p, "/send") && r.Method == http.MethodPost:
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/api/v1/mail/drafts/"), "/send")
		d, err := s.mail.SendDraft(r.Context(), "main", id, false)
		if err != nil {
			writeJSON(w, mailErrorStatus(err, http.StatusBadGateway), map[string]any{"error": err.Error(), "draft": d})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "draft": d})
	case strings.HasPrefix(p, "/api/v1/mail/drafts/") && r.Method == http.MethodDelete:
		id := strings.TrimPrefix(p, "/api/v1/mail/drafts/")
		ok, err := s.mail.DeleteDraft(id)
		if err != nil {
			writeJSON(w, mailErrorStatus(err, http.StatusInternalServerError), map[string]any{"error": err.Error(), "deleted": false})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": ok})

	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "endpoint not found"})
	}
}

func mailErrorStatus(err error, fallback int) int {
	switch {
	case mail.IsPersistError(err):
		return http.StatusInternalServerError
	case errors.Is(err, mail.ErrDraftNotFound):
		return http.StatusNotFound
	case errors.Is(err, mail.ErrDraftState):
		return http.StatusConflict
	}
	return fallback
}

func (s *Server) handleSafeItemRoute(w http.ResponseWriter, r *http.Request, dev auth.DeviceSession) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/safe/items/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	switch {
	case action == "" && r.Method == http.MethodDelete:
		deleted, err := s.safe.Delete(id)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": deleted})
	case action == "card-reveal" && r.Method == http.MethodPost:
		var body struct {
			StepUpCode string `json:"stepUpCode"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if it, ok := s.safe.Item(id); !ok || it.Kind != safe.KindCard {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "card not found"})
			return
		}
		if err := s.auth.VerifyOwnerTOTP(body.StepUpCode); err != nil {
			_, _ = s.store.AppendAudit(dev.Name, "safe.card_reveal", id, "denied", "step-up verification failed")
			writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error(), "code": "step_up_required"})
			return
		}
		card, err := s.safe.RevealCard(id, dev.Name)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"cardholder": card.Holder, "number": card.Number, "expiry": card.Expiry(), "cvc": card.CVC, "billingZip": card.BillingZip,
		})
	case action == "note" && r.Method == http.MethodGet:
		txt, err := s.safe.ReadOwnerNote(id)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": id, "body": txt})
	case action == "totp" && r.Method == http.MethodPost:
		code, rem, err := s.safe.GenerateOwnerTOTP(id, time.Now())
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"code": code, "remainingSec": rem})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown safe route"})
	}
}

func (s *Server) handlePublicShareInspect(w http.ResponseWriter, r *http.Request) {
	tok := strings.TrimPrefix(r.URL.Path, "/api/v1/share/")
	sh, err := s.drive.InspectShare(tok)
	if err != nil {
		writeJSON(w, drive.ShareErrorStatus(err), map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, sh.Public())
}

func isSafeInlineMime(mt string) bool {
	base, _, err := mime.ParseMediaType(mt)
	if err != nil {
		base = strings.ToLower(strings.TrimSpace(mt))
	}
	switch base {
	case "image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "text/plain":
		return true
	default:
		return false
	}
}

func (s *Server) handlePublicShareDownload(w http.ResponseWriter, r *http.Request) {
	if !s.allowPairAttempt("share:" + s.clientIP(r)) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many share download attempts; wait 5 minutes"})
		return
	}
	tok := strings.TrimPrefix(r.URL.Path, "/s/")
	pass := r.Header.Get("X-Nyx-Passcode")
	if pass == "" {
		pass = r.URL.Query().Get("passcode")
	}
	if pass == "" && r.Method == http.MethodPost {
		var body struct {
			Passcode string `json:"passcode"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		pass = body.Passcode
	}
	sh, e, err := s.drive.PrepareShare(tok, pass)
	if err != nil {
		writeJSON(w, drive.ShareErrorStatus(err), map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", e.MimeType)
	w.Header().Set("Content-Length", fmt.Sprintf("%d", e.SizeBytes))
	if cd := mime.FormatMediaType("attachment", map[string]string{"filename": e.Name}); cd != "" {
		w.Header().Set("Content-Disposition", cd)
	} else {
		w.Header().Set("Content-Disposition", "attachment")
	}
	w.Header().Set("X-Nyx-SHA3-512", e.SHA3_512)
	if sh.Signature != "" {
		w.Header().Set("X-Nyx-MLDSA87-Sig", sh.Signature)
	}
	w.Header().Set("Cache-Control", "no-store")
	_ = s.drive.ServeBlob(w, e)
}

func (s *Server) handleCairnProjectRoute(w http.ResponseWriter, r *http.Request, dev auth.DeviceSession, isAdmin bool) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/cairn/projects/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}

	if action == "" && r.Method == http.MethodGet {
		proj, ok := s.board.GetProject(id)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "project not found"})
			return
		}
		writeJSON(w, http.StatusOK, proj)
		return
	}
	if action == "hint" && r.Method == http.MethodPost {
		var body struct {
			Content string `json:"content"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		proj, err := s.board.AddHint(id, body.Content, dev.Name)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		go s.dispatcher.Tick(context.Background())
		writeJSON(w, http.StatusOK, proj)
		return
	}
	if action == "status" && r.Method == http.MethodPost {
		var body struct {
			Status cairn.ProjectStatus `json:"status"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		proj, err := s.board.SetStatus(id, body.Status)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if body.Status == cairn.StatusActive {
			go s.dispatcher.Tick(context.Background())
		}
		writeJSON(w, http.StatusOK, proj)
		return
	}
	if action == "target-scope" && r.Method == http.MethodPost {
		var body struct {
			Targets  []string        `json:"targets"`
			ViaProxy string          `json:"viaProxy"`
			Hours    int             `json:"hours"`
			Proof    *sentinel.Proof `json:"proof"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if !isAdmin {
			if body.Proof == nil {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": "PQ device approval proof required for live target scope"})
				return
			}
			argsRaw, _ := json.Marshal(body.Targets)
			if err := s.auth.VerifyApprovalProof(dev.ID, id, pqcrypto.Sum512Hex(argsRaw), body.Proof.Timestamp, body.Proof.Algorithm, body.Proof.Signature); err != nil {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
				return
			}
		}
		proj, err := s.board.SetTargetScope(id, body.Targets, body.ViaProxy)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		gr := s.sentinel.GrantTargetScope(id, body.Targets, body.ViaProxy, body.Hours)
		go s.dispatcher.Tick(context.Background())
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "grant": gr, "project": proj})
		return
	}
	if action == "remediate" && r.Method == http.MethodPost {
		proj, ok := s.board.GetProject(id)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "project not found"})
			return
		}
		var body struct {
			RepoPath  string   `json:"repoPath"`
			FactIDs   []string `json:"factIds"`
			VerifyCmd string   `json:"verifyCmd"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		repo := body.RepoPath
		if repo == "" {
			repo = proj.RepoPath
		}
		var sb strings.Builder
		sb.WriteString("Remediate verified security findings from Cairn assessment: " + proj.Title + "\n\nFacts:\n")
		wanted := make(map[string]bool, len(body.FactIDs))
		for _, fid := range body.FactIDs {
			wanted[fid] = true
		}
		for _, f := range proj.Facts {
			if f.ID == "origin" || f.ID == "goal" {
				continue
			}
			if len(wanted) == 0 || wanted[f.ID] {
				sb.WriteString(fmt.Sprintf("- [%s] (%s): %s\n", f.ID, f.Severity, f.Description))
			}
		}
		job, err := s.coding.Start(coding.StartRequest{
			Title:        "Remediate: " + proj.Title,
			RepoPath:     repo,
			Goal:         sb.String(),
			VerifyCmd:    body.VerifyCmd,
			CairnProject: proj.ID,
			BudgetUSD:    proj.BudgetUSD,
		})
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, job)
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown cairn route"})
}

func (s *Server) handleCodingJobRoute(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/coding/jobs/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	job, ok := s.coding.Get(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "coding job not found"})
		return
	}
	switch {
	case action == "" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, job)
	case action == "stop" && r.Method == http.MethodPost:
		_ = s.coding.Stop(id)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case action == "apply" && r.Method == http.MethodPost:
		var body struct {
			AcceptUnverified bool `json:"acceptUnverified"`
		}
		if r.ContentLength != 0 && !decodeJSON(w, r, &body) {
			return
		}
		applied, err := s.coding.ApplyPatch(r.Context(), id, body.AcceptUnverified)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "job": applied})
	case action == "patch" && r.Method == http.MethodGet:
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.patch"`, id))
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, job.Patch)
	case action == "receipt" && r.Method == http.MethodGet:
		if job.Receipt == nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "receipt unavailable"})
			return
		}
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s-receipt.json"`, id))
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, job.Receipt)
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown coding route"})
	}
}

func (s *Server) handleSSE(w http.ResponseWriter, r *http.Request, deviceID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	q := r.URL.Query()
	client := &sseClient{deviceID: deviceID, alerts: q.Get("filter") == "alerts", ch: make(chan []byte, 512), done: make(chan struct{})}
	rawSince := strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	if rawSince == "" {
		rawSince = strings.TrimSpace(q.Get("since"))
	}
	sinceSeq, _ := strconv.ParseUint(rawSince, 10, 64)
	var replay [][]byte
	s.sseMu.Lock()
	oldest := s.sseSeq + 1
	if len(s.sseRing) > 0 {
		oldest = s.sseRing[0].seq
	}
	// A gap means events are missing for good and the client has to fetch the current state.
	boot := q.Get("boot")
	gap := sinceSeq > 0 && ((boot != "" && boot != s.bootID) || sinceSeq > s.sseSeq || sinceSeq+1 < oldest)
	if sinceSeq > 0 && !gap {
		for _, entry := range s.sseRing {
			if entry.seq > sinceSeq && (!client.alerts || entry.alert) {
				replay = append(replay, entry.frame)
			}
		}
	}
	latest := s.sseSeq
	s.sseClients[client] = struct{}{}
	s.sseMu.Unlock()
	defer func() {
		client.close()
		s.sseMu.Lock()
		delete(s.sseClients, client)
		s.sseMu.Unlock()
	}()

	// Listed after registering: a run that ends from here on still delivers its final event to this client.
	activeRuns := s.orch.ActiveRuns()
	ready, _ := json.Marshal(map[string]any{
		"ok": true, "bootId": s.bootID, "seq": latest, "oldestSeq": oldest, "gap": gap, "activeRuns": activeRuns,
	})
	_, _ = fmt.Fprintf(w, "event: ready\ndata: %s\n\n", ready)
	for _, fr := range replay {
		_, _ = w.Write(fr)
	}
	flusher.Flush()

	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-client.done:
			return
		case <-ping.C:
			_, _ = io.WriteString(w, "event: ping\ndata: {}\n\n")
			flusher.Flush()
		case frame := <-client.ch:
			_, _ = w.Write(frame)
			flusher.Flush()
		}
	}
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request) {
	if s.cfg.WebDir == "" {
		http.NotFound(w, r)
		return
	}
	clean := filepath.Clean(r.URL.Path)
	if clean == "/" || clean == "." {
		clean = "/index.html"
	}
	target := filepath.Join(s.cfg.WebDir, strings.TrimPrefix(clean, "/"))
	absWeb, _ := filepath.Abs(s.cfg.WebDir)
	absTarget, _ := filepath.Abs(target)
	if !strings.HasPrefix(absTarget, absWeb+string(os.PathSeparator)) && absTarget != absWeb {
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(absTarget)
	if err != nil || info.IsDir() {
		// SPA fallback to index.html for client-side routes
		absTarget = filepath.Join(absWeb, "index.html")
	}
	if strings.HasSuffix(absTarget, ".html") || strings.HasSuffix(absTarget, "sw.js") {
		w.Header().Set("Cache-Control", "no-store")
	} else if r.URL.Query().Get("v") != "" {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else if strings.HasSuffix(absTarget, ".js") || strings.HasSuffix(absTarget, ".css") || strings.HasSuffix(absTarget, ".webmanifest") {
		w.Header().Set("Cache-Control", "no-cache")
	}
	http.ServeFile(w, r, absTarget)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	defer r.Body.Close()
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(dst); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func (s *Server) allowPairAttempt(ip string) bool {
	s.pairRateMu.Lock()
	defer s.pairRateMu.Unlock()
	now := time.Now()
	cutoff := now.Add(-5 * time.Minute)
	if len(s.pairHits) > 256 {
		for k, h := range s.pairHits {
			if len(h) == 0 || !h[len(h)-1].After(cutoff) {
				delete(s.pairHits, k)
			}
		}
	}
	hist := s.pairHits[ip]
	kept := hist[:0]
	for _, ts := range hist {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= 12 {
		s.pairHits[ip] = kept
		return false
	}
	s.pairHits[ip] = append(kept, now)
	return true
}

func (s *Server) handleSkydivePairClaim(w http.ResponseWriter, r *http.Request) {
	if !s.allowPairAttempt(s.clientIP(r)) {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many pairing attempts; wait 5 minutes"})
		return
	}
	var body struct {
		Code       string `json:"code"`
		DeviceName string `json:"deviceName"`
		Platform   string `json:"platform"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	dev, tok, err := s.skydive.ClaimPairCode(body.Code, body.DeviceName, body.Platform)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": dev.ID, "device": dev, "token": tok})
}

func (s *Server) handleSkydiveAgentHeartbeat(w http.ResponseWriter, r *http.Request, isAdmin bool) {
	var body struct {
		DeviceID    string `json:"deviceId"`
		MimeType    string `json:"mimeType"`
		FrameBase64 string `json:"frameBase64"`
		Width       int    `json:"width"`
		Height      int    `json:"height"`
		WindowTitle string `json:"windowTitle"`
		CursorX     int    `json:"cursorX"`
		CursorY     int    `json:"cursorY"`
		// Sent by agents that can execute input.
		AgentVersion string                 `json:"agentVersion"`
		Control      *skydive.ControlReport `json:"control"`
		Acks         []skydive.ActionAck    `json:"acks"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	devID := body.DeviceID
	if authHdr := r.Header.Get("Authorization"); authHdr != "" {
		d, ok := s.skydive.AuthAgent(authHdr)
		if !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid skydive agent token"})
			return
		}
		devID = d.ID
	} else if !isAdmin {
		if _, ok := s.sessionFromRequest(r); !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "authentication required"})
			return
		}
		if !s.sameOriginOK(r) || r.Header.Get("X-Nyx-CSRF") != "1" {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "cross-origin or missing CSRF header rejected"})
			return
		}
	}
	var data []byte
	if body.FrameBase64 != "" {
		raw, err := base64.StdEncoding.DecodeString(body.FrameBase64)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid frameBase64"})
			return
		}
		data = raw
	}
	hb, err := s.skydive.Heartbeat(devID, skydive.Heartbeat{
		Frame: skydive.LiveFrame{
			Data: data, MimeType: body.MimeType, Width: body.Width, Height: body.Height,
			WindowTitle: body.WindowTitle, CursorX: body.CursorX, CursorY: body.CursorY,
		},
		AgentVersion: body.AgentVersion, Control: body.Control, Acks: body.Acks,
	})
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, hb)
}

func (s *Server) handleSkydiveAgentEmergencyStop(w http.ResponseWriter, r *http.Request, isAdmin bool) {
	var body struct {
		DeviceID string `json:"deviceId"`
		Source   string `json:"source"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	devID := body.DeviceID
	if authHdr := r.Header.Get("Authorization"); authHdr != "" {
		d, ok := s.skydive.AuthAgent(authHdr)
		if !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid skydive agent token"})
			return
		}
		devID = d.ID
	} else if !isAdmin {
		if _, ok := s.sessionFromRequest(r); !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "authentication required"})
			return
		}
		if !s.sameOriginOK(r) || r.Header.Get("X-Nyx-CSRF") != "1" {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "cross-origin or missing CSRF header rejected"})
			return
		}
	}
	if body.Source == "" {
		body.Source = "esc-double-tap"
	}
	d, err := s.skydive.EmergencyStop(devID, body.Source)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "device": d})
}

func (s *Server) handleSkydiveDeviceRoute(w http.ResponseWriter, r *http.Request, dev auth.DeviceSession) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/skydive/devices/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	switch {
	case action == "" && r.Method == http.MethodDelete:
		writeJSON(w, http.StatusOK, map[string]any{"revoked": s.skydive.RevokeDevice(id)})
	case action == "arm" && r.Method == http.MethodPost:
		var body struct {
			Armed        bool `json:"armed"`
			ClearSuspend bool `json:"clearSuspend"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		d, err := s.skydive.SetArmed(id, body.Armed, body.ClearSuspend)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, d)
	case action == "annotate" && r.Method == http.MethodPost:
		var body struct {
			Kind   string `json:"kind"`
			X      int    `json:"x"`
			Y      int    `json:"y"`
			Width  int    `json:"width"`
			Height int    `json:"height"`
			Label  string `json:"label"`
			TTLMs  int64  `json:"ttlMs"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		ann, err := s.skydive.Annotate(id, dev.Name, skydive.Annotation{
			Kind: body.Kind, X: body.X, Y: body.Y, Width: body.Width, Height: body.Height, Label: body.Label,
		}, body.TTLMs)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, ann)
	case action == "action" && r.Method == http.MethodPost:
		var body struct {
			Kind     string `json:"kind"`
			X        int    `json:"x"`
			Y        int    `json:"y"`
			Text     string `json:"text"`
			Key      string `json:"key"`
			DeltaX   int    `json:"deltaX"`
			DeltaY   int    `json:"deltaY"`
			ViaVoice bool   `json:"viaVoice"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		act, err := s.skydive.QueueAction(id, dev.Name, skydive.DesktopAction{
			Kind: body.Kind, X: body.X, Y: body.Y, Text: body.Text, Key: body.Key, DeltaX: body.DeltaX, DeltaY: body.DeltaY,
		}, body.ViaVoice)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, act)
	case action == "stop" && r.Method == http.MethodPost:
		d, err := s.skydive.EmergencyStop(id, "owner-ui-stop")
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "device": d})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown skydive route"})
	}
}

func (s *Server) handlePulseScheduleRoute(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/pulse/schedules/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	switch {
	case action == "" && r.Method == http.MethodDelete:
		writeJSON(w, http.StatusOK, map[string]any{"deleted": s.pulse.DeleteSchedule(id)})
	case action == "toggle" && r.Method == http.MethodPost:
		var body struct {
			Enabled bool `json:"enabled"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		sc, err := s.pulse.ToggleSchedule(id, body.Enabled)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, sc)
	case action == "run" && r.Method == http.MethodPost:
		sc, err := s.pulse.StartNow(id)
		if err != nil {
			status := http.StatusConflict
			if errors.Is(err, pulse.ErrNotFound) {
				status = http.StatusNotFound
			}
			writeJSON(w, status, map[string]any{"error": err.Error(), "id": id})
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "id": id, "status": "running", "schedule": sc})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown pulse schedule route"})
	}
}

func (s *Server) handlePulseGoalRoute(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/pulse/goals/")
	parts := strings.Split(rest, "/")
	id := parts[0]
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	switch {
	case action == "" && r.Method == http.MethodDelete:
		writeJSON(w, http.StatusOK, map[string]any{"deleted": s.pulse.DeleteGoal(id)})
	case action == "control" && r.Method == http.MethodPost:
		var body struct {
			Action string `json:"action"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		g, err := s.pulse.ControlGoal(id, body.Action)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if body.Action == "resume" {
			go s.pulse.Tick(context.Background())
		}
		writeJSON(w, http.StatusOK, g)
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown pulse goal route"})
	}
}

func (s *Server) handlePlansRoute(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/plans/")
	parts := strings.Split(rest, "/")
	vendor := strings.ToLower(strings.TrimSpace(parts[0]))
	if vendor == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "vendor required"})
		return
	}
	sub := ""
	if len(parts) > 1 {
		sub = strings.Join(parts[1:], "/")
	}
	switch {
	case sub == "" && r.Method == http.MethodGet:
		st, err := s.plans.Status(vendor)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, st)
	case sub == "install" && r.Method == http.MethodPost:
		st, err := s.plans.Install(r.Context(), vendor)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "plan": st})
			return
		}
		st, _ = s.plans.DiscoverModels(r.Context(), vendor)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "plan": st})
	case sub == "update" && r.Method == http.MethodPost:
		st, err := s.plans.UpdateCLI(r.Context(), vendor)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "plan": st})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "plan": st})
	case sub == "discover" && r.Method == http.MethodPost:
		st, err := s.plans.DiscoverModels(r.Context(), vendor)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "plan": st})
	case sub == "models" && r.Method == http.MethodPost:
		var body struct {
			Action string `json:"action"` // "add" | "remove"
			Model  string `json:"model"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		var st cliplan.PlanStatus
		var err error
		if strings.EqualFold(body.Action, "remove") {
			st, err = s.plans.RemoveCustomModel(vendor, body.Model)
		} else {
			st, err = s.plans.AddCustomModel(vendor, body.Model)
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "plan": st})
	case sub == "signin/start" && r.Method == http.MethodPost:
		si, err := s.plans.StartSignIn(vendor)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, si)
	case sub == "signin/status" && r.Method == http.MethodGet:
		si, err := s.plans.SignInStatus(vendor)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, si)
	case sub == "signin/input" && r.Method == http.MethodPost:
		var body struct {
			Input string `json:"input"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		si, err := s.plans.SendSignInInput(vendor, body.Input)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "signIn": si})
			return
		}
		writeJSON(w, http.StatusOK, si)
	case sub == "signin/stop" && r.Method == http.MethodPost:
		s.plans.StopSignIn(vendor)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case sub == "signout" && r.Method == http.MethodPost:
		st, err := s.plans.SignOut(vendor)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "plan": st})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown plans route"})
	}
}
