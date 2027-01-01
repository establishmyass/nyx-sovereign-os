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

func TestCLIVaultRejectsArgvSecretAndReadsStdinOverUnixSocket(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "admin.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var gotKey, gotVal string
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/vault/set":
			var body struct {
				Key   string `json:"key"`
				Value string `json:"value"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			gotKey, gotVal = body.Key, body.Value
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/api/v1/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"version":"6.0.0","domain":"nyx.test","enrolled":false,"uptimeSec":12,"allocMB":8.5,"sysMB":14.2,"signerKeyId":"abc123"}`))
		case "/api/v1/security/audit/verify":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"verifiedCount":4,"algorithm":"SHA3-512 + ML-DSA-87"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	// 1. Raw secret on argv MUST be rejected!
	var out, errBuf bytes.Buffer
	err = runCLI([]string{"--socket", sock, "vault", "set", "ANTHROPIC_API_KEY", "sk-leak-in-ps"}, strings.NewReader(""), &out, &errBuf)
	if err == nil || !strings.Contains(err.Error(), "refusing raw secret") {
		t.Fatalf("expected raw argv secret rejection, got err=%v", err)
	}
	if gotKey != "" {
		t.Fatal("raw secret should never reach server")
	}

	// 2. Passing secret via --stdin succeeds over Unix socket
	out.Reset()
	err = runCLI([]string{"--socket", sock, "vault", "set", "ANTHROPIC_API_KEY", "--stdin"}, strings.NewReader("sk-safe-stdin-secret\n"), &out, &errBuf)
	if err != nil {
		t.Fatalf("vault set --stdin failed: %v", err)
	}
	if gotKey != "ANTHROPIC_API_KEY" || gotVal != "sk-safe-stdin-secret" {
		t.Fatalf("unexpected vault payload: %q=%q", gotKey, gotVal)
	}

	// 3. Status command formats health + audit chain
	out.Reset()
	err = runCLI([]string{"--socket", sock, "status"}, strings.NewReader(""), &out, &errBuf)
	if err != nil {
		t.Fatalf("status failed: %v", err)
	}
	if !strings.Contains(out.String(), "Nyx Sovereign OS 6.0.0") || !strings.Contains(out.String(), "SHA3-512 + ML-DSA-87") {
		t.Fatalf("unexpected status output:\n%s", out.String())
	}
}
