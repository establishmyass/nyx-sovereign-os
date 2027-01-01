package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/mlkem"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/orchestrator"
	"nyx.sovereign/core/nyxd/internal/store"
)

const testPass = "an offline passphrase"

func newServer(t *testing.T, dir string) *Server {
	t.Helper()
	s, err := New(Config{HomeDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	s.backupScryptN = 1024
	t.Cleanup(func() { _ = s.egress.Close() })
	return s
}

func admin(s *Server, method, path string, body []byte, hdr map[string]string) *httptest.ResponseRecorder {
	return do(s.Handler(true), method, path, body, hdr)
}

func do(h http.Handler, method, path string, body []byte, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func passHdr(extra ...string) map[string]string {
	h := map[string]string{"X-Nyx-Passphrase-B64": base64.StdEncoding.EncodeToString([]byte(testPass))}
	for i := 0; i+1 < len(extra); i += 2 {
		h[extra[i]] = extra[i+1]
	}
	return h
}

func exportPass(t *testing.T, s *Server) []byte {
	t.Helper()
	rec := admin(s, "POST", "/api/v1/backup/export", []byte(`{"mode":"scrypt-pq","passphrase":"`+testPass+`"}`), nil)
	if rec.Code != 200 {
		t.Fatalf("export: %d %s", rec.Code, rec.Body)
	}
	return rec.Body.Bytes()
}

// owner enrolls and returns headers of a signed-in browser plus the TOTP secret.
func owner(t *testing.T, s *Server) (map[string]string, string) {
	t.Helper()
	tok, _, err := s.auth.IssueClaimLink()
	if err != nil {
		t.Fatal(err)
	}
	sec, _, _ := s.auth.InspectClaim(tok, "")
	code, _ := auth.CurrentTOTP(sec, time.Now().Add(-30*time.Second))
	sess, _, err := s.auth.CompleteEnrollment(tok, "a-long-password", code, "browser", "1.1.1.1")
	if err != nil {
		t.Fatal(err)
	}
	return map[string]string{"Cookie": "nyx_session=" + sess, "X-Nyx-CSRF": "1"}, sec
}

func with(h map[string]string, kv ...string) map[string]string {
	out := map[string]string{}
	for k, v := range h {
		out[k] = v
	}
	for i := 0; i+1 < len(kv); i += 2 {
		out[kv[i]] = kv[i+1]
	}
	return out
}

func TestDisasterRecoveryOnABrandNewServer(t *testing.T) {
	oldHome := t.TempDir()
	a := newServer(t, oldHome)
	_ = a.vault.Set("TEST_API_KEY", "quantum-safe-value")
	note, err := a.store.SaveMemory(store.MemoryDoc{Title: "n", Content: "remember me"})
	if err != nil {
		t.Fatal(err)
	}
	file := bytes.Repeat([]byte("drive content "), 10_000)
	if rec := admin(a, "POST", "/api/v1/drive/upload?path=/Personal/a.txt", file, nil); rec.Code != 200 {
		t.Fatal(rec.Body)
	}
	archive := exportPass(t, a)
	if err := os.RemoveAll(oldHome); err != nil { // the old machine is gone, key files included
		t.Fatal(err)
	}

	b := newServer(t, t.TempDir())
	if rec := admin(b, "POST", "/api/v1/backup/restore", archive, passHdr()); rec.Code != 400 || !strings.Contains(rec.Body.String(), "foreign") {
		t.Fatalf("foreign archive must need explicit consent: %d %s", rec.Code, rec.Body)
	}
	if rec := admin(b, "POST", "/api/v1/backup/restore", archive, passHdr("X-Nyx-Allow-Foreign-Identity", "1")); rec.Code != 200 {
		t.Fatalf("restore on a new server: %d %s", rec.Code, rec.Body)
	}
	if b.vault.Get("TEST_API_KEY") != "quantum-safe-value" {
		t.Fatal("vault not restored")
	}
	if got, _ := b.store.GetMemory(note.ID); got.Content != "remember me" {
		t.Fatal("memory not restored")
	}
	if rec := admin(b, "GET", "/api/v1/drive/download?path=/Personal/a.txt", nil, nil); !bytes.Equal(rec.Body.Bytes(), file) {
		t.Fatalf("drive file not restored: %d, %d bytes", rec.Code, rec.Body.Len())
	}
	if n, err := b.store.VerifyAuditChain(); err != nil || n == 0 {
		t.Fatalf("audit chain after restore: %d %v", n, err)
	}
	// And the restored home must open again from scratch.
	if c := newServer(t, b.cfg.HomeDir); c.vault.Get("TEST_API_KEY") != "quantum-safe-value" {
		t.Fatal("restored state does not survive a restart")
	}
}

func TestOfflineRecoveryKeyRestoresElsewhere(t *testing.T) {
	a := newServer(t, t.TempDir())
	_ = a.vault.Set("TEST_API_KEY", "v")
	if rec := admin(a, "POST", "/api/v1/backup/export", []byte(`{"mode":"ml-kem-1024"}`), nil); rec.Code != 400 {
		t.Fatalf("a backup bound to a key on this server must be refused, got %d", rec.Code)
	}
	dk, _ := mlkem.GenerateKey1024()
	body, _ := json.Marshal(map[string]string{"mode": "ml-kem-1024", "kemPublicKeyB64": base64.StdEncoding.EncodeToString(dk.EncapsulationKey().Bytes())})
	exp := admin(a, "POST", "/api/v1/backup/export", body, nil)
	if exp.Code != 200 {
		t.Fatal(exp.Body)
	}
	b := newServer(t, t.TempDir())
	rec := admin(b, "POST", "/api/v1/backup/restore", exp.Body.Bytes(), map[string]string{
		"X-Nyx-KEM-Seed-B64": base64.StdEncoding.EncodeToString(dk.Bytes()), "X-Nyx-Allow-Foreign-Identity": "1"})
	if rec.Code != 200 || b.vault.Get("TEST_API_KEY") != "v" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestBackupOver256MiBRoundTrips(t *testing.T) {
	if testing.Short() {
		t.Skip("writes about 1 GiB")
	}
	home := t.TempDir()
	a := newServer(t, home)
	big := filepath.Join(home, "drive", "audit-blob")
	_ = os.MkdirAll(filepath.Dir(big), 0o700)
	f, _ := os.Create(big)
	if _, err := io.CopyN(f, rand.Reader, 270<<20); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	srv := httptest.NewServer(a.Handler(true))
	defer srv.Close()
	resp, err := http.Post(srv.URL+"/api/v1/backup/export", "application/json", strings.NewReader(`{"passphrase":"`+testPass+`"}`))
	if err != nil || resp.StatusCode != 200 {
		t.Fatal(err, resp.Status)
	}
	out, _ := os.Create(filepath.Join(t.TempDir(), "b"))
	n, err := io.Copy(out, resp.Body)
	_ = resp.Body.Close()
	if err != nil || n != resp.ContentLength || n < 270<<20 {
		t.Fatalf("export truncated: %d of %d, %v", n, resp.ContentLength, err)
	}
	_ = os.Remove(big)
	_, _ = out.Seek(0, 0)
	req, _ := http.NewRequest("POST", srv.URL+"/api/v1/backup/restore", out)
	req.Header.Set("X-Nyx-Passphrase-B64", base64.StdEncoding.EncodeToString([]byte(testPass)))
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	msg, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if st, err := os.Stat(big); resp.StatusCode != 200 || err != nil || st.Size() != 270<<20 {
		t.Fatalf("restore: %s %s %v", resp.Status, msg, err)
	}
}

func TestRestoreRemovesLaterChatsAndKeepsProxySettings(t *testing.T) {
	a := newServer(t, t.TempDir())
	archive := exportPass(t, a)
	pol := `{"enabled":true,"mode":"all","protocol":"socks5","host":"203.0.113.10","port":1080,"username":"u","password":"proxy-secret","blockUdp":true}`
	if rec := admin(a, "POST", "/api/v1/egress/outbound-policy", []byte(pol), nil); rec.Code != 200 {
		t.Fatal(rec.Body)
	}
	if err := a.store.SaveSessionShard("later", map[string]any{"id": "later", "messages": []any{}}); err != nil {
		t.Fatal(err)
	}
	if rec := admin(a, "POST", "/api/v1/backup/restore", archive, passHdr()); rec.Code != 200 {
		t.Fatal(rec.Body)
	}
	if ids, _ := a.store.ListSessionShardIDs(); strings.Contains(strings.Join(ids, " "), "later") {
		t.Fatalf("chat from after the backup survived: %v", ids)
	}
	if p := a.egress.GetOutboundPolicy(); !p.Enabled || p.Host != "203.0.113.10" {
		t.Fatalf("restore switched the proxy off: %+v", p)
	}
	if a.vault.Get("OUTBOUND_PROXY_PASSWORD") != "proxy-secret" {
		t.Fatal("proxy password lost")
	}
	if bytes.Contains(exportPass(t, a), []byte("proxy-secret")) {
		t.Fatal("proxy password in a backup")
	}
}

func TestBadArchiveLeavesStateAlone(t *testing.T) {
	a := newServer(t, t.TempDir())
	_ = a.vault.Set("TEST_API_KEY", "before")
	archive := exportPass(t, a)
	_ = a.vault.Set("TEST_API_KEY", "after")
	for name, data := range map[string][]byte{"truncated": archive[:len(archive)-10], "garbage": []byte("nope\n")} {
		if rec := admin(a, "POST", "/api/v1/backup/restore", data, passHdr()); rec.Code != 400 {
			t.Fatalf("%s: %d", name, rec.Code)
		}
		if a.vault.Get("TEST_API_KEY") != "after" {
			t.Fatalf("%s archive changed live state", name)
		}
	}
	if left, _ := os.ReadDir(filepath.Join(a.cfg.HomeDir, ".tmp")); len(left) != 0 {
		t.Fatalf("leftovers: %v", left)
	}
}

func TestBackupOverHTTPNeedsStepUpAndTicketsWorkOnce(t *testing.T) {
	a := newServer(t, t.TempDir())
	h := a.Handler(false)
	hdr, sec := owner(t, a)
	body := `{"passphrase":"` + testPass + `","ticket":true`
	for _, tail := range []string{`}`, `,"stepUpCode":"abcdef"}`} {
		if rec := do(h, "POST", "/api/v1/backup/export", []byte(body+tail), hdr); rec.Code != 403 || !strings.Contains(rec.Body.String(), "step_up_required") {
			t.Fatalf("export with a session alone: %d %s", rec.Code, rec.Body)
		}
	}
	if rec := do(h, "POST", "/api/v1/backup/restore", []byte("x"), with(hdr, passHdrPairs()...)); rec.Code != 403 {
		t.Fatalf("restore with a session alone: %d", rec.Code)
	}
	code, _ := auth.CurrentTOTP(sec, time.Now())
	rec := do(h, "POST", "/api/v1/backup/export", []byte(body+`,"stepUpCode":"`+code+`"}`), hdr)
	var tk struct {
		DownloadURL string `json:"downloadUrl"`
		SizeBytes   int    `json:"sizeBytes"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &tk)
	if rec.Code != 200 || tk.DownloadURL == "" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if rec := do(h, "GET", tk.DownloadURL, nil, nil); rec.Code != 401 {
		t.Fatalf("download without a session: %d", rec.Code)
	}
	if rec := admin(a, "GET", tk.DownloadURL, nil, nil); rec.Code != 404 {
		t.Fatalf("download by another device: %d", rec.Code)
	}
	if rec := do(h, "GET", tk.DownloadURL, nil, hdr); rec.Code != 200 || rec.Body.Len() != tk.SizeBytes || !strings.Contains(rec.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("download: %d, %d of %d bytes", rec.Code, rec.Body.Len(), tk.SizeBytes)
	}
	if rec := do(h, "GET", tk.DownloadURL, nil, hdr); rec.Code != 404 {
		t.Fatalf("second download: %d", rec.Code)
	}
}

func passHdrPairs() []string {
	return []string{"X-Nyx-Passphrase-B64", base64.StdEncoding.EncodeToString([]byte(testPass))}
}

func TestStepUpGuessingIsThrottledOverHTTP(t *testing.T) {
	a := newServer(t, t.TempDir())
	hdr, _ := owner(t, a)
	got := map[int]int{}
	for i := 0; i < 50; i++ {
		got[do(a.Handler(false), "POST", "/api/v1/auth/devices/enroll-approval", []byte(`{"code":"abcdef"}`), hdr).Code]++
	}
	if got[429] != 45 || got[403] != 5 {
		t.Fatalf("%v", got)
	}
}

func TestResponsesHoldNoSessionSecrets(t *testing.T) {
	a := newServer(t, t.TempDir())
	hdr, _ := owner(t, a)
	for _, p := range []string{"/api/v1/auth/status", "/api/v1/bootstrap", "/api/v1/auth/devices"} {
		rec := do(a.Handler(false), "GET", p, nil, hdr)
		if rec.Code != 200 || strings.Contains(rec.Body.String(), "tokenSha3") {
			t.Fatalf("%s: %d leaks the session hash", p, rec.Code)
		}
	}
}

func readSSE(t *testing.T, url string, until func(event, data string) bool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", url, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(nil, 1<<20)
	event := ""
	for sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), "event: "); ok {
			event = v
		}
		if v, ok := strings.CutPrefix(sc.Text(), "data: "); ok && until(event, v) {
			return
		}
	}
	t.Fatalf("stream ended early: %v", sc.Err())
}

func TestSSEReportsGapsAndReplaysLongTurns(t *testing.T) {
	a := newServer(t, t.TempDir())
	srv := httptest.NewServer(a.Handler(true))
	defer srv.Close()
	defer a.disconnectAllSSE()
	for i := 0; i < 500; i++ {
		a.broadcastSSE("run", orchestrator.RunEvent{Type: "text-delta", Delta: "x"})
	}
	a.broadcastSSE("run", orchestrator.RunEvent{Type: "done"})
	ready := func(q string) (r struct {
		BootID    string `json:"bootId"`
		Seq       int    `json:"seq"`
		OldestSeq int    `json:"oldestSeq"`
		Gap       bool   `json:"gap"`
	}) {
		readSSE(t, srv.URL+"/api/v1/events"+q, func(ev, data string) bool {
			if ev == "ready" {
				_ = json.Unmarshal([]byte(data), &r)
			}
			return ev == "ready"
		})
		return r
	}
	first := ready("")
	if first.Gap || first.Seq != 501 || first.BootID == "" {
		t.Fatalf("%+v", first)
	}
	if r := ready("?since=1&boot=" + first.BootID); r.Gap {
		t.Fatal("500 missed events must still be replayable")
	}
	if r := ready("?since=400&boot=anotherboot"); !r.Gap {
		t.Fatal("a restart must be reported as a gap")
	}
	if r := ready("?since=9999"); !r.Gap {
		t.Fatal("a sequence from the future must be reported as a gap")
	}
	n := 0
	readSSE(t, srv.URL+"/api/v1/events?since=1", func(ev, data string) bool {
		if ev == "run" {
			n++
		}
		return strings.Contains(data, `"done"`)
	})
	if n != 500 {
		t.Fatalf("replayed %d of 500", n)
	}
	for i := 0; i < sseRingCap+10; i++ {
		a.broadcastSSE("run", orchestrator.RunEvent{Type: "text-delta"})
	}
	if r := ready("?since=1&boot=" + first.BootID); !r.Gap {
		t.Fatal("events that fell out of the buffer must be reported as a gap")
	}
}

func TestAlertFilterSkipsFramesAndDeltas(t *testing.T) {
	a := newServer(t, t.TempDir())
	srv := httptest.NewServer(a.Handler(true))
	defer srv.Close()
	defer a.disconnectAllSSE()
	var got []string
	readSSE(t, srv.URL+"/api/v1/events?filter=alerts", func(ev, data string) bool {
		if ev == "ready" {
			a.broadcastSSE("browser-frame", map[string]string{"jpeg": strings.Repeat("A", 100_000)})
			a.broadcastSSE("run", orchestrator.RunEvent{Type: "text-delta", Delta: "x"})
			a.broadcastSSE("coding-job", map[string]string{"status": "running"})
			a.broadcastSSE("coding-job", map[string]string{"status": "verified"})
			a.broadcastSSE("approval", map[string]string{"code": "C"})
			a.broadcastSSE("run", orchestrator.RunEvent{Type: "done"})
			return false
		}
		got = append(got, ev)
		return len(got) == 3
	})
	if fmt.Sprint(got) != "[coding-job approval run]" {
		t.Fatalf("%v", got)
	}
}

func TestSlowClientIsCutOffInsteadOfLosingEvents(t *testing.T) {
	a := newServer(t, t.TempDir())
	c := &sseClient{ch: make(chan []byte, 1), done: make(chan struct{})}
	a.sseClients[c] = struct{}{}
	a.broadcastSSE("run", 1)
	a.broadcastSSE("run", 2)
	select {
	case <-c.done:
	default:
		t.Fatal("client silently lost an event")
	}
}

func TestRestoreReloadsTheRouter(t *testing.T) {
	a := newServer(t, t.TempDir())
	limit := func() float64 { return a.router.Config().DailyLimitUSD }
	set := func(v string) {
		if rec := admin(a, "POST", "/api/v1/models/config", []byte(`{"dailyLimitUsd":`+v+`}`), nil); rec.Code != 200 {
			t.Fatal(rec.Body)
		}
	}
	set("7")
	archive := exportPass(t, a)
	set("99")
	if rec := admin(a, "POST", "/api/v1/backup/restore", archive, passHdr()); rec.Code != 200 {
		t.Fatal(rec.Body)
	}
	if limit() != 7 {
		t.Fatalf("daily limit is %v after restoring a backup with 7", limit())
	}
}

func TestHealthNamesTheBuild(t *testing.T) {
	a := newServer(t, t.TempDir())
	commit, dirty := BuildCommit, BuildDirty
	defer func() { BuildCommit, BuildDirty = commit, dirty }()
	for _, c := range []struct {
		commit, dirty string
		want          bool
	}{{"abc123", "false", false}, {"abc123", "true", true}, {"unknown", "false", true}} {
		BuildCommit, BuildDirty = c.commit, c.dirty
		var got struct {
			Commit *string `json:"commit"`
			Dirty  *bool   `json:"dirty"`
		}
		_ = json.Unmarshal(do(a.Handler(false), "GET", "/api/v1/health", nil, nil).Body.Bytes(), &got)
		if got.Commit == nil || got.Dirty == nil || *got.Commit != c.commit || *got.Dirty != c.want {
			t.Fatalf("build %+v is reported as %+v", c, got)
		}
		if strings.Contains(BuildInfo(), "(dirty)") != c.want {
			t.Fatalf("--version hides the state of the build: %s", BuildInfo())
		}
	}
}
