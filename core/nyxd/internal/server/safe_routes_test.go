package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
)

func TestCardRevealNeedsStepUpAndSafeDeleteReportsDiskErrors(t *testing.T) {
	dir := t.TempDir()
	srv, err := New(Config{HomeDir: dir, PublicDomain: "nyx.example.top"})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.egress.Close()
	h, admin := srv.Handler(false), srv.Handler(true)
	var cookie *http.Cookie
	call := func(handler http.Handler, method, path string, body any) *httptest.ResponseRecorder {
		t.Helper()
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(method, path, bytes.NewReader(raw))
		req.Header.Set("X-Nyx-CSRF", "1")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}
	field := func(rec *httptest.ResponseRecorder, name string) string {
		var m map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &m)
		v, _ := m[name].(string)
		return v
	}
	link := field(call(admin, http.MethodPost, "/api/v1/admin/link", nil), "token")
	secret := field(call(h, http.MethodPost, "/api/v1/auth/claim/inspect", map[string]string{"token": link}), "secret")
	now := time.Now()
	code, err := auth.CurrentTOTP(secret, now)
	if err != nil {
		t.Fatal(err)
	}
	done := call(h, http.MethodPost, "/api/v1/auth/claim/complete", map[string]string{"token": link, "password": "VeryStrongPQPassword!2026", "code": code, "deviceName": "T"})
	if done.Code != 200 || len(done.Result().Cookies()) == 0 {
		t.Fatalf("enrollment failed: %d %s", done.Code, done.Body)
	}
	cookie = done.Result().Cookies()[0]

	saved := call(h, http.MethodPost, "/api/v1/safe/items", map[string]any{"kind": "card", "label": "Visa", "holder": "Alice Doe",
		"number": "4111111111114242", "expMonth": "09", "expYear": "2029", "cvc": "987", "billingZip": "90210"})
	id := field(saved, "id")
	if saved.Code != 200 || id == "" || strings.Contains(saved.Body.String(), "411111") {
		t.Fatalf("save: %d %s", saved.Code, saved.Body)
	}
	reveal := "/api/v1/safe/items/" + id + "/card-reveal"
	for _, bad := range []string{"", "000000"} {
		rec := call(h, http.MethodPost, reveal, map[string]string{"stepUpCode": bad})
		if rec.Code != http.StatusForbidden || field(rec, "code") != "step_up_required" || strings.Contains(rec.Body.String(), "4242") {
			t.Fatalf("reveal with code %q: %d %s", bad, rec.Code, rec.Body)
		}
	}
	fresh, _ := auth.CurrentTOTP(secret, now.Add(30*time.Second)) // the enrollment code is spent
	rec := call(h, http.MethodPost, reveal, map[string]string{"stepUpCode": fresh})
	if rec.Code != 200 || field(rec, "number") != "4111111111114242" || field(rec, "cvc") != "987" || field(rec, "expiry") != "09/29" ||
		field(rec, "cardholder") != "Alice Doe" || field(rec, "billingZip") != "90210" || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("reveal: %d %v", rec.Code, rec.Header())
	}
	if rec := call(h, http.MethodPost, reveal, map[string]string{"stepUpCode": fresh}); rec.Code != http.StatusForbidden {
		t.Fatalf("a step-up code must work once, got %d", rec.Code)
	}
	if list := call(h, http.MethodGet, "/api/v1/safe/items", nil).Body.String(); strings.Contains(list, "411111") || strings.Contains(list, `"987"`) {
		t.Fatalf("list leaks card data: %s", list)
	}

	state := filepath.Join(dir, "state")
	if err := os.Rename(state, state+".away"); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(state, nil, 0o600)
	rec = call(admin, http.MethodDelete, "/api/v1/safe/items/"+id, nil)
	_ = os.Remove(state)
	_ = os.Rename(state+".away", state)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("a delete that did not reach the disk must be a 500, got %d %s", rec.Code, rec.Body)
	}
	if list := call(h, http.MethodGet, "/api/v1/safe/items", nil).Body.String(); !strings.Contains(list, id) {
		t.Fatal("the item must still be listed after a failed delete")
	}
}
