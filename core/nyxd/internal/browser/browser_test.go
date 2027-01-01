package browser

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/safe"
	"nyx.sovereign/core/nyxd/internal/store"
)

// mockCDPServer speaks real RFC 6455 WebSocket + CDP JSON-RPC over httptest to verify framing, CAPTCHA Take-Over, and Blind-Fill!
type mockCDPServer struct {
	srv          *httptest.Server
	mu           sync.Mutex
	url          string
	hasChallenge bool
	inserted     []string
	loader       int                                                     // bumped by every cross-document navigation
	calls        []string                                                // methods in order of arrival
	hook         func(method string, params json.RawMessage) (any, bool) // runs without the lock; may block
}

func newMockCDPServer(t *testing.T) *mockCDPServer {
	t.Helper()
	m := &mockCDPServer{url: "https://login.example.com/signin"}
	m.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Sec-WebSocket-Key")
		h := sha1.Sum([]byte(key + wsGUID))
		accept := base64.StdEncoding.EncodeToString(h[:])
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", 500)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n")
		m.serveConn(conn, rw.Reader)
	}))
	return m
}

func (m *mockCDPServer) wsURL() string {
	return "ws" + strings.TrimPrefix(m.srv.URL, "http") + "/devtools/page/1"
}

func (m *mockCDPServer) close() { m.srv.Close() }

func (m *mockCDPServer) serveConn(conn net.Conn, br *bufio.Reader) {
	for {
		var h [2]byte
		if _, err := io.ReadFull(br, h[:]); err != nil {
			return
		}
		op := h[0] & 0x0F
		if op == 0x8 {
			return
		}
		masked := (h[1] & 0x80) != 0
		ln := uint64(h[1] & 0x7F)
		if ln == 126 {
			var ext [2]byte
			_, _ = io.ReadFull(br, ext[:])
			ln = uint64(binary.BigEndian.Uint16(ext[:]))
		} else if ln == 127 {
			var ext [8]byte
			_, _ = io.ReadFull(br, ext[:])
			ln = binary.BigEndian.Uint64(ext[:])
		}
		var mask [4]byte
		if masked {
			_, _ = io.ReadFull(br, mask[:])
		}
		payload := make([]byte, ln)
		if _, err := io.ReadFull(br, payload); err != nil {
			return
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i&3]
			}
		}
		var req struct {
			ID     int64           `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(payload, &req) != nil {
			continue
		}
		res := m.handleCall(req.Method, req.Params)
		raw, _ := json.Marshal(map[string]any{"id": req.ID, "result": res})
		writeServerTextFrame(conn, raw)
	}
}

func writeServerTextFrame(conn net.Conn, data []byte) {
	n := len(data)
	hdr := []byte{0x81}
	switch {
	case n < 126:
		hdr = append(hdr, byte(n))
	case n <= 65535:
		hdr = append(hdr, 126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		hdr = append(hdr, 127)
		hdr = append(hdr, ext[:]...)
	}
	_, _ = conn.Write(append(hdr, data...))
}

func (m *mockCDPServer) handleCall(method string, params json.RawMessage) any {
	m.mu.Lock()
	m.calls = append(m.calls, method)
	hook := m.hook
	m.mu.Unlock()
	if hook != nil {
		if res, ok := hook(method, params); ok {
			return res
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	switch method {
	case "Page.getFrameTree":
		return map[string]any{"frameTree": map[string]any{"frame": map[string]any{"url": m.url, "loaderId": fmt.Sprintf("loader-%d", m.loader)}}}
	case "Page.navigate":
		var p struct {
			URL string `json:"url"`
		}
		_ = json.Unmarshal(params, &p)
		m.url = p.URL
		m.loader++
		return map[string]any{"frameId": "1"}
	case "Page.captureScreenshot":
		return map[string]any{"data": base64.StdEncoding.EncodeToString([]byte("\xff\xd8\xff\xe0MOCKJPEG"))}
	case "Input.insertText":
		var p struct {
			Text string `json:"text"`
		}
		_ = json.Unmarshal(params, &p)
		m.inserted = append(m.inserted, p.Text)
		return map[string]any{}
	case "Runtime.evaluate":
		var p struct {
			Expression string `json:"expression"`
		}
		_ = json.Unmarshal(params, &p)
		if strings.Contains(p.Expression, "challengeSelectors") {
			return map[string]any{
				"result": map[string]any{
					"value": map[string]any{
						"url":           m.url,
						"title":         "Sign In",
						"textExcerpt":   "Please sign in",
						"elements":      []Element{{Ref: 1, Tag: "input", Type: "email", Label: "Email"}},
						"hasChallenge":  m.hasChallenge,
						"challengeHint": "cf-turnstile",
					},
				},
			}
		}
		return map[string]any{"result": map[string]any{"value": true}}
	default:
		return map[string]any{}
	}
}

func TestSSRFGuardAndChallengeTakeOverAndBlindFill(t *testing.T) {
	dir := t.TempDir()
	vault, err := pqcrypto.OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	sf, err := safe.New(st, vault)
	if err != nil {
		t.Fatal(err)
	}
	login, err := sf.Save(safe.SaveRequest{
		Kind: safe.KindLogin, Label: "Example Login", Site: "example.com",
		Username: "alice@example.com", Password: "SuperSecretPQPassword!99",
	})
	if err != nil {
		t.Fatal(err)
	}

	mock := newMockCDPServer(t)
	defer mock.close()

	mgr := New(dir, st, sf, nil)
	defer mgr.Close()
	mgr.dialTargetFn = func(ctx context.Context) (*cdpClient, error) {
		return dialCDP(ctx, mock.wsURL())
	}

	ctx := context.Background()

	// 1. SSRF Guard blocks IMDS, loopback, and file:// URLs
	for _, bad := range []string{
		"http://169.254.169.254/latest/meta-data/",
		"file:///etc/passwd",
		"http://127.0.0.1:8080/admin",
		"javascript:alert(1)",
	} {
		if _, err := mgr.ValidateURL(ctx, bad); err == nil {
			t.Fatalf("expected SSRF/scheme block for %q", bad)
		}
	}

	// 2. Connect mock CDP and trigger CAPTCHA detection -> MUST auto-suspend for Owner Take-Over!
	mgr.allowTestLoopback = true
	mock.mu.Lock()
	mock.hasChallenge = true
	mock.mu.Unlock()

	st1, err := mgr.Navigate(ctx, "main", "http://127.0.0.1:9999/login")
	if err != nil {
		t.Fatal(err)
	}
	if !st1.TakeOverRequired {
		t.Fatal("expected TakeOverRequired=true when challenge detected")
	}
	// AI Act MUST fail closed while TakeOverRequired is true
	if _, err := mgr.Act(ctx, "main", ActionRequest{Kind: "click_ref", Ref: 1}); err == nil || !strings.Contains(err.Error(), "TAKEOVER_REQUIRED") {
		t.Fatalf("expected TAKEOVER_REQUIRED block on AI Act, got %v", err)
	}
	// Direct human OwnerInput MUST still work during Take-Over!
	if _, err := mgr.OwnerInput(ctx, InputRequest{Kind: "click", X: 100, Y: 120}); err != nil {
		t.Fatalf("OwnerInput should succeed during TakeOver: %v", err)
	}
	// The model gets no screenshot during Take-Over; the owner does, as JPEG bytes over RFC 6455 framing
	if _, err := mgr.Screenshot(ctx); err == nil || !strings.Contains(err.Error(), "TAKEOVER_REQUIRED") {
		t.Fatalf("expected AI screenshot to be refused during Take-Over, got %v", err)
	}
	shot, err := mgr.OwnerScreenshot(ctx, false)
	if err != nil || len(shot) < 6 {
		t.Fatalf("Screenshot failed: len=%d err=%v", len(shot), err)
	}

	// 3. Blind-Fill host-binding check: phishing host MUST be rejected!
	mock.mu.Lock()
	mock.hasChallenge = false
	mock.url = "https://evil-example.com/phish"
	mock.mu.Unlock()
	mgr.SetTakeOver(false, "")
	if _, err := mgr.Snapshot(ctx, "main"); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.BlindFill(ctx, login.ID); err == nil {
		t.Fatal("expected BlindFill to reject mismatched phishing host")
	}

	// Matching subdomain (login.example.com matches example.com) succeeds and never leaks password in result!
	mock.mu.Lock()
	mock.url = "https://login.example.com/signin"
	mock.mu.Unlock()
	if _, err := mgr.Snapshot(ctx, "main"); err != nil {
		t.Fatal(err)
	}
	res, err := mgr.BlindFill(ctx, login.ID)
	if err != nil || !res.OK || len(res.Filled) < 2 {
		t.Fatalf("expected BlindFill success, got res=%+v err=%v", res, err)
	}
	rawRes, _ := json.Marshal(res)
	if strings.Contains(string(rawRes), "SuperSecretPQPassword!99") {
		t.Fatal("BlindFill leaked password in response!")
	}
	mock.mu.Lock()
	gotInserted := append([]string(nil), mock.inserted...)
	mock.mu.Unlock()
	if len(gotInserted) < 2 || gotInserted[0] != "alice@example.com" || gotInserted[1] != "SuperSecretPQPassword!99" {
		t.Fatalf("expected CDP Input.insertText to receive unsealed credentials directly, got %+v", gotInserted)
	}
}

func TestFingerprintProfilesLaunchFlagsBatchAndScopedRecon(t *testing.T) {
	dir := t.TempDir()
	st, _ := store.Open(dir, nil)
	mgr := New(dir, st, nil, nil)
	defer mgr.Close()

	// 1. Default profile exists with valid int32-safe C++ fingerprint seed
	profs, activeID := mgr.ListProfiles()
	if len(profs) != 1 || activeID != "default" || profs[0].Seed < 100000 {
		t.Fatalf("unexpected default profiles: active=%q profs=%+v", activeID, profs)
	}

	// 2. Create a custom macOS/Edge profile and verify C++ fingerprint-chromium launch flags + AutoGeoAlign
	macProf, err := mgr.SaveProfile(FingerprintProfile{
		ID: "mac-research", Name: "Mac Research", Platform: "macos", Brand: "Edge",
		CPUCores: 12, AutoGeoAlign: true, ViewportW: 1440, ViewportH: 900,
	})
	if err != nil {
		t.Fatal(err)
	}
	args := buildLaunchArgs(9222, macProf, "/tmp/p", "http://127.0.0.1:8888", KernelFingerprintChromium, "JP", true, false)
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"--fingerprint=",
		"--fingerprint-platform=macos",
		"--fingerprint-brand=Edge",
		"--fingerprint-hardware-concurrency=12",
		"--timezone=Asia/Tokyo",
		"--lang=ja-JP",
		"--disable-non-proxied-udp",
		"--disable-quic",
		"--disable-blink-features=AutomationControlled",
		"--proxy-server=http://127.0.0.1:8888",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing expected C++ flag %q in %s", want, joined)
		}
	}
	if strings.Contains(joined, "--headless") {
		t.Fatalf("headful Xvfb launch MUST NOT pass --headless: %s", joined)
	}

	// 3. Rotate seed deterministically changes C++ fingerprint seed
	rotated, err := mgr.RotateSeed(context.Background(), "mac-research")
	if err != nil || rotated.Seed == macProf.Seed {
		t.Fatalf("RotateSeed did not produce a new seed: old=%d new=%d err=%v", macProf.Seed, rotated.Seed, err)
	}

	// 4. ScopedRecon fail-closed enforcement: rejects target outside Cairn TargetScope!
	mgr.allowTestLoopback = true
	if _, err := mgr.ScopedRecon(context.Background(), []string{"allowed.example.com"}, "http://127.0.0.1:8080/secret", "markdown"); err == nil {
		t.Fatal("expected ScopedRecon to reject host outside TargetScope")
	}

	// 5. BatchAct executes multiple steps cleanly over mock CDP
	mock := newMockCDPServer(t)
	defer mock.close()
	mgr.dialTargetFn = func(ctx context.Context) (*cdpClient, error) {
		return dialCDP(ctx, mock.wsURL())
	}
	if _, err := mgr.Navigate(context.Background(), "main", "http://127.0.0.1:9999/app"); err != nil {
		t.Fatal(err)
	}
	batchRes, err := mgr.BatchAct(context.Background(), "main", []ActionRequest{
		{Kind: "hover_ref", Ref: 1},
		{Kind: "type_ref", Ref: 1, Text: "hello@nyx", Clear: true},
		{Kind: "press_key", Key: "Enter"},
	})
	if err != nil || batchRes.Completed != 3 {
		t.Fatalf("BatchAct failed: res=%+v err=%v", batchRes, err)
	}
}
