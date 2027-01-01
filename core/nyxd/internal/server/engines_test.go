package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func engineServer(t *testing.T) (*Server, func(method, path, body string) *httptest.ResponseRecorder) {
	t.Helper()
	dir := t.TempDir()
	srv, err := New(Config{HomeDir: dir, WorkspaceRoot: dir, PublicDomain: "nyx.example.top"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.pulse.Stop(); srv.dispatcher.Stop(); _ = srv.egress.Close() })
	admin := srv.Handler(true)
	return srv, func(method, path, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		admin.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		return w
	}
}

func TestPulseKindReturnsOnlyThatList(t *testing.T) {
	_, call := engineServer(t)
	for query, want := range map[string][]string{"": {"goals", "schedules"}, "?kind=schedules": {"schedules"}, "?kind=goals": {"goals"}} {
		var got map[string]any
		w := call("GET", "/api/v1/pulse"+query, "")
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 || len(got) != len(want) {
			t.Fatalf("%q: %d %s", query, w.Code, w.Body)
		}
		for _, k := range want {
			if _, ok := got[k]; !ok {
				t.Errorf("%q: %s missing", query, k)
			}
		}
	}
	if w := call("GET", "/api/v1/pulse?kind=x", ""); w.Code != 400 {
		t.Fatalf("unknown kind: %d", w.Code)
	}
	if w := call("POST", "/api/v1/pulse/schedules/nope/run", ""); w.Code != 404 {
		t.Fatalf("run of an unknown schedule: %d", w.Code)
	}
}

func TestUploadLimitAndIncompleteBody(t *testing.T) {
	srv, call := engineServer(t)
	if w := call("POST", "/api/v1/drive/upload?path=/a.txt", "old"); w.Code != 200 {
		t.Fatalf("upload: %d %s", w.Code, w.Body)
	}
	for size, want := range map[int64]int{256<<20 + 1: 413, 9: 400} {
		rq := httptest.NewRequest("POST", "/api/v1/drive/upload?path=/a.txt", io.NopCloser(strings.NewReader("new")))
		rq.ContentLength = size
		w := httptest.NewRecorder()
		srv.Handler(true).ServeHTTP(w, rq)
		if w.Code != want {
			t.Errorf("announced %d bytes: got %d, want %d", size, w.Code, want)
		}
	}
	if w := call("GET", "/api/v1/drive/download?path=/a.txt", ""); w.Body.String() != "old" {
		t.Fatalf("old version lost: %q", w.Body)
	}
}

func TestPublicShareHidesPathAndStopsAfterChange(t *testing.T) {
	srv, call := engineServer(t)
	call("POST", "/api/v1/drive/upload?path=/Personal/private-folder/a.txt", "v1")
	var sh struct{ Token string }
	if err := json.Unmarshal(call("POST", "/api/v1/drive/share", `{"path":"/Personal/private-folder/a.txt","ttlHours":1}`).Body.Bytes(), &sh); err != nil || sh.Token == "" {
		t.Fatal("no share token")
	}
	public := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		srv.Handler(false).ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		return w
	}
	if w := public("/api/v1/share/" + sh.Token); w.Code != 200 || strings.Contains(w.Body.String(), "private-folder") || !strings.Contains(w.Body.String(), "a.txt") {
		t.Fatalf("inspect: %d %s", w.Code, w.Body)
	}
	if w := public("/s/" + sh.Token + "?download=1"); w.Code != 200 || w.Body.String() != "v1" {
		t.Fatalf("download: %d %s", w.Code, w.Body)
	}
	call("POST", "/api/v1/drive/upload?path=/Personal/private-folder/a.txt", "SECRET v2")
	for _, p := range []string{"/api/v1/share/", "/s/"} {
		if w := public(p + sh.Token + "?download=1"); w.Code != 410 || strings.Contains(w.Body.String(), "SECRET") || strings.Contains(w.Body.String(), "private-folder") {
			t.Fatalf("%s after change: %d %s", p, w.Code, w.Body)
		}
	}
}

func TestMailDraftRoutes(t *testing.T) {
	srv, call := engineServer(t)
	draft := func(id, status string) map[string]any {
		return map[string]any{"id": id, "accountId": "m", "to": "a@b.c", "subject": "s", "status": status}
	}
	// "sending" on disk is what a crash during SMTP leaves behind.
	if err := srv.store.SaveJSON("mail_state.json", map[string]any{"drafts": map[string]any{
		"d1": draft("d1", "sending"), "d2": draft("d2", "uncertain_delivery"), "d3": draft("d3", "draft"),
	}}); err != nil {
		t.Fatal(err)
	}
	if err := srv.mail.Reload(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, path, body string
		want               int
	}{
		{"POST", "/api/v1/mail/drafts/d1/send", "", 409},
		{"POST", "/api/v1/mail/drafts/nope/send", "", 404},
		{"POST", "/api/v1/mail/drafts/resolve", `{"id":"d1","action":"mark_sent"}`, 200},
		{"POST", "/api/v1/mail/drafts/resolve", `{"id":"d2","action":"confirm_sent"}`, 200},
		{"POST", "/api/v1/mail/drafts/resolve", `{"id":"d3","action":"mark_sent"}`, 409},
		{"DELETE", "/api/v1/mail/drafts/d3", "", 200},
	} {
		if w := call(tc.method, tc.path, tc.body); w.Code != tc.want {
			t.Errorf("%s %s %s: got %d, want %d (%s)", tc.method, tc.path, tc.body, w.Code, tc.want, w.Body)
		}
	}
}

func TestServerRefusesToStartWithUnreadableState(t *testing.T) {
	for _, name := range []string{"drive_index.json", "mail_state.json", "cairn_projects.json"} {
		dir := t.TempDir()
		p := filepath.Join(dir, "state", name)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{broken"), 0o600); err != nil {
			t.Fatal(err)
		}
		srv, err := New(Config{HomeDir: dir})
		if err == nil {
			_ = srv.egress.Close()
			t.Errorf("%s: server started with unreadable state", name)
		} else if !strings.Contains(err.Error(), name) {
			t.Errorf("%s: unclear message: %v", name, err)
		}
		if got, _ := os.ReadFile(p); string(got) != "{broken" {
			t.Errorf("%s was overwritten", name)
		}
	}
}
