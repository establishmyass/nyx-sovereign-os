package drive

import (
	"bytes"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestDrivePQEncryptionWebDAVSharesAndAIAccess(t *testing.T) {
	home := t.TempDir()
	vault, _ := pqcrypto.OpenVault(home)
	signer, _ := pqcrypto.GenerateEphemeralSigner()
	st, _ := store.Open(home, signer)
	drv, err := New(home, st, vault, signer)
	if err != nil {
		t.Fatal(err)
	}

	// 1. At-rest AES-256-GCM + HKDF-SHA3-512 encryption check
	secretBody := "PRIVATE_TAX_RETURN_2026_SENSITIVE_CONTENT"
	entry, err := drv.Put("/Personal/tax.txt", strings.NewReader(secretBody), "text/plain")
	if err != nil {
		t.Fatal(err)
	}
	blobRaw, err := os.ReadFile(filepath.Join(home, "drive", "blobs", entry.BlobID+".nyxblob"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(blobRaw, []byte(secretBody)) {
		t.Fatal("plaintext leaked in encrypted drive blob!")
	}

	// 2. Folder-level AI Authorization: /Personal is AINone, /Nyx-Shared is AIReadWrite!
	if _, err := drv.ReadTextForAI("/Personal/tax.txt", 1024); err == nil {
		t.Fatal("AI must be denied reading /Personal")
	}
	if _, err := drv.WriteForAI("/Personal/hack.md", "nope"); err == nil {
		t.Fatal("AI must be denied writing /Personal")
	}
	if _, err := drv.WriteForAI("/Nyx-Shared/summary.md", "# Report\nAll clear."); err != nil {
		t.Fatalf("AI write to /Nyx-Shared failed: %v", err)
	}
	gotAI, err := drv.ReadTextForAI("/Nyx-Shared/summary.md", 1024)
	if err != nil || !strings.Contains(gotAI, "All clear.") {
		t.Fatalf("AI read from /Nyx-Shared failed: %v %q", err, gotAI)
	}

	// 3. ML-DSA-87 signed expiring share link with passcode
	sh, err := drv.CreateShare("/Nyx-Shared/summary.md", 24, "pass999")
	if err != nil || sh.Signature == "" || !sh.RequiresPasscode {
		t.Fatalf("CreateShare failed: %v %+v", err, sh)
	}
	var dlBuf bytes.Buffer
	if _, _, err := drv.StreamShare(sh.Token, "wrong", &dlBuf); err == nil {
		t.Fatal("expected passcode rejection")
	}
	if _, _, err := drv.StreamShare(sh.Token, "pass999", &dlBuf); err != nil || !strings.Contains(dlBuf.String(), "All clear.") {
		t.Fatalf("StreamShare failed: %v %q", err, dlBuf.String())
	}

	// 4. Pure-Go RFC 4918 WebDAV full roundtrip (OPTIONS, MKCOL, PUT, PROPFIND, LOCK, GET, MOVE, DELETE)
	_, tok, err := drv.MintWebDAVToken("MacBook Finder")
	if err != nil {
		t.Fatal(err)
	}
	doDAV := func(method, path string, body string, hdrs map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.SetBasicAuth("nyx", tok)
		for k, v := range hdrs {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		drv.ServeWebDAV(rec, req)
		return rec
	}

	if rec := doDAV("OPTIONS", "/webdav/", "", nil); rec.Code != 200 || !strings.Contains(rec.Header().Get("DAV"), "1") {
		t.Fatalf("OPTIONS failed: %d", rec.Code)
	}
	if rec := doDAV("MKCOL", "/webdav/Nyx-Shared/Notes", "", nil); rec.Code != 201 {
		t.Fatalf("MKCOL failed: %d", rec.Code)
	}
	if rec := doDAV("PUT", "/webdav/Nyx-Shared/Notes/hello.txt", "WebDAV PQ Hello", nil); rec.Code != 201 {
		t.Fatalf("PUT failed: %d", rec.Code)
	}
	if rec := doDAV("PROPFIND", "/webdav/Nyx-Shared/Notes", "", map[string]string{"Depth": "1"}); rec.Code != 207 || !strings.Contains(rec.Body.String(), "hello.txt") {
		t.Fatalf("PROPFIND failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doDAV("LOCK", "/webdav/Nyx-Shared/Notes/hello.txt", "", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), "opaquelocktoken:") {
		t.Fatalf("LOCK failed: %d", rec.Code)
	}
	if rec := doDAV("GET", "/webdav/Nyx-Shared/Notes/hello.txt", "", nil); rec.Code != 200 || rec.Body.String() != "WebDAV PQ Hello" {
		t.Fatalf("GET failed: %d %q", rec.Code, rec.Body.String())
	}
	if rec := doDAV("MOVE", "/webdav/Nyx-Shared/Notes/hello.txt", "", map[string]string{"Destination": "https://nyx.test/webdav/Nyx-Shared/Notes/renamed.txt"}); rec.Code != 201 {
		t.Fatalf("MOVE failed: %d", rec.Code)
	}
	if rec := doDAV("DELETE", "/webdav/Nyx-Shared/Notes/renamed.txt", "", nil); rec.Code != 204 {
		t.Fatalf("DELETE failed: %d", rec.Code)
	}
}
