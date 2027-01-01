package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fakeServer(t *testing.T, h http.Handler) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "nyxcli") // socket paths must stay short
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "a.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go srv.Serve(ln)
	t.Cleanup(func() { _ = srv.Close(); _ = os.RemoveAll(dir) })
	return sock
}

func TestBackupNeedsAPassphraseAndStreams(t *testing.T) {
	const size = 300 << 20 // more than the old 256 MiB cut-off
	var got map[string]string
	sock := fakeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.Header().Set("Content-Length", "314572800")
		chunk := make([]byte, 1<<20)
		for i := 0; i < size>>20; i++ {
			_, _ = w.Write(chunk)
		}
	}))
	out := filepath.Join(t.TempDir(), "b.nyxpqbak")
	run := func(stdin string, extra ...string) error {
		return runCLI(append([]string{"--socket", sock, "backup", "--out", out}, extra...), strings.NewReader(stdin), io.Discard, io.Discard)
	}
	if err := run(""); err == nil || !strings.Contains(err.Error(), "--passphrase-stdin") {
		t.Fatalf("backup without passphrase or terminal: %v", err)
	}
	if err := run("short\n", "--passphrase-stdin"); err == nil {
		t.Fatal("short passphrase accepted")
	}
	if err := run("a long passphrase\n", "--passphrase-stdin"); err != nil {
		t.Fatal(err)
	}
	if st, err := os.Stat(out); err != nil || st.Size() != size || st.Mode().Perm() != 0o600 {
		t.Fatalf("%v %v", st, err)
	}
	if got["mode"] != "scrypt-pq" || got["passphrase"] != "a long passphrase" {
		t.Fatalf("%v", got)
	}
}

func TestTruncatedBackupIsNotKept(t *testing.T) {
	sock := fakeServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "1000")
		_, _ = w.Write(make([]byte, 10))
	}))
	dir := t.TempDir()
	err := runCLI([]string{"--socket", sock, "backup", "--out", filepath.Join(dir, "b"), "--passphrase-stdin"}, strings.NewReader("a long passphrase"), io.Discard, io.Discard)
	if err == nil {
		t.Fatal("truncated backup reported as success")
	}
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Fatalf("partial file left: %v", left)
	}
}

func TestRecoveryKeyFlow(t *testing.T) {
	var exportBody map[string]string
	var seed string
	sock := fakeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "export") {
			_ = json.NewDecoder(r.Body).Decode(&exportBody)
			_, _ = w.Write([]byte("archive"))
			return
		}
		seed = r.Header.Get("X-Nyx-KEM-Seed-B64")
		_, _ = w.Write([]byte(`{"ok":true,"filesVerified":3,"sessionsRevoked":true}`))
	}))
	dir := t.TempDir()
	key, bak := filepath.Join(dir, "k"), filepath.Join(dir, "b")
	for _, args := range [][]string{
		{"recovery-key", "new", "--out", key},
		{"backup", "--out", bak, "--kem-key-file", key},
		{"restore", bak, "--kem-key-file", key},
	} {
		var out bytes.Buffer
		if err := runCLI(append([]string{"--socket", sock}, args...), strings.NewReader(""), &out, io.Discard); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
	file, _ := os.ReadFile(key)
	if seed == "" || seed != strings.TrimSpace(string(file)) {
		t.Fatal("restore did not use the key file")
	}
	if pub, _ := base64.StdEncoding.DecodeString(exportBody["kemPublicKeyB64"]); len(pub) != 1568 {
		t.Fatalf("public key has %d bytes", len(pub))
	}
	if strings.Contains(exportBody["kemPublicKeyB64"], seed) {
		t.Fatal("private key sent at export")
	}
	if err := runCLI([]string{"recovery-key", "new", "--out", key}, nil, io.Discard, io.Discard); err == nil {
		t.Fatal("existing recovery key overwritten")
	}
}
