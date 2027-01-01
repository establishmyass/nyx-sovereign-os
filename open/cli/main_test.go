package main

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenCLIWave3AndWave4Commands(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "admin.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/browser/status", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"available": true, "running": false, "sandboxMode": "standard", "takeoverRequired": false})
	})
	mux.HandleFunc("/api/v1/skydive/pair", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"code": "654321", "label": "LabBox", "expiresAt": 1999999999000})
	})
	mux.HandleFunc("/api/v1/pulse", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"schedules": []map[string]any{{"id": "pls_1", "lastStatus": "done", "enabled": true, "title": "Daily Brief"}},
			"goals":     []map[string]any{{"id": "goal_1", "status": "completed", "completedWaves": 2, "maxWaves": 2, "spentUsd": 0.12, "title": "Audit"}},
		})
	})
	mux.HandleFunc("/api/v1/memory/revisions", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"revisions": []map[string]any{{"revId": "rev_abc", "docId": "mem_1", "action": "save", "actor": "owner"}},
		})
	})
	mux.HandleFunc("/api/v1/memory/rollback", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	mux.HandleFunc("/api/v1/plans", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plans": []map[string]any{
				{"id": "cc", "installed": true, "signedIn": false, "defaultRoute": "cc-plan/claude-sonnet-4-6", "planName": "Anthropic Pro/Max"},
				{"id": "codex", "installed": true, "signedIn": true, "defaultRoute": "codex-plan/gpt-5.3-codex", "planName": "ChatGPT Plus/Pro"},
			},
		})
	})
	mux.HandleFunc("/api/v1/egress/outbound-policy", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "policy": map[string]any{
				"enabled": body["enabled"], "mode": body["mode"], "protocol": body["protocol"], "host": body["host"], "port": body["port"], "passwordSet": body["password"] != "",
			}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"smartProxyActive": true,
			"policy":           map[string]any{"enabled": false, "mode": "selective", "protocol": "socks5", "host": "", "port": 0, "presets": []string{"preset:ai", "preset:high-risk"}, "blockUdp": true},
		})
	})
	mux.HandleFunc("/api/v1/egress/outbound-policy/test", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "ip": "198.51.100.77", "country": "AT", "city": "Vienna", "org": "CleanISP", "latencyMs": 42})
	})

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	run := func(args ...string) string {
		t.Helper()
		var out, errBuf bytes.Buffer
		full := append([]string{"--socket", sock}, args...)
		if err := runCLI(full, strings.NewReader(""), &out, &errBuf); err != nil {
			t.Fatalf("runCLI(%v) failed: %v stderr=%s", args, err, errBuf.String())
		}
		return out.String()
	}

	if got := run("browser", "status"); !strings.Contains(got, "available=true") {
		t.Fatalf("unexpected browser status output: %q", got)
	}
	if got := run("skydive", "pair", "LabBox"); !strings.Contains(got, "654321") {
		t.Fatalf("unexpected skydive pair output: %q", got)
	}
	if got := run("pulse", "list"); !strings.Contains(got, "Daily Brief") || !strings.Contains(got, "Audit") {
		t.Fatalf("unexpected pulse list output: %q", got)
	}
	if got := run("memory", "revisions"); !strings.Contains(got, "rev_abc") {
		t.Fatalf("unexpected memory revisions output: %q", got)
	}
	if got := run("memory", "rollback", "rev_abc"); !strings.Contains(got, "ok=true") {
		t.Fatalf("unexpected memory rollback output: %q", got)
	}
	if got := run("plan", "list"); !strings.Contains(got, "cc-plan/claude-sonnet-4-6") || !strings.Contains(got, "codex-plan/gpt-5.3-codex") {
		t.Fatalf("unexpected plan list output: %q", got)
	}
	if got := run("proxy", "status"); !strings.Contains(got, "preset:ai") {
		t.Fatalf("unexpected proxy status output: %q", got)
	}
	var setOut, setErr bytes.Buffer
	if err := runCLI([]string{"--socket", sock, "proxy", "set", "--host", "203.0.113.5", "--port", "1080", "--user", "u", "--password-stdin"}, strings.NewReader("my-secret\n"), &setOut, &setErr); err != nil {
		t.Fatalf("proxy set --password-stdin failed: %v", err)
	}
	if !strings.Contains(setOut.String(), "passwordSet=true") {
		t.Fatalf("unexpected proxy set output: %q", setOut.String())
	}
	if got := run("proxy", "test"); !strings.Contains(got, "198.51.100.77") {
		t.Fatalf("unexpected proxy test output: %q", got)
	}
	// Vault & proxy raw-argv secret refusal enforced
	var out, errBuf bytes.Buffer
	if err := runCLI([]string{"--socket", sock, "vault", "set", "KEY", "raw-secret"}, strings.NewReader(""), &out, &errBuf); err == nil {
		t.Fatal("expected vault set with raw argv secret to be rejected")
	}
	if err := runCLI([]string{"--socket", sock, "proxy", "set", "--host", "1.2.3.4", "--port", "1080", "--password", "raw-secret"}, strings.NewReader(""), &out, &errBuf); err == nil {
		t.Fatal("expected proxy set with raw argv password to be rejected")
	}
}
