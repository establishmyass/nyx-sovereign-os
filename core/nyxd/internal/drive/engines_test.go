package drive

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

type env struct {
	*Drive
	home  string
	st    *store.Store
	vault *pqcrypto.Vault
	tok   string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	h := t.TempDir()
	v, err := pqcrypto.OpenVault(h)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(h, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.AttachVault(v); err != nil {
		t.Fatal(err)
	}
	d, err := New(h, st, v, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, tok, err := d.MintWebDAVToken("t")
	if err != nil {
		t.Fatal(err)
	}
	return &env{d, h, st, v, tok}
}

func (e *env) put(t *testing.T, p, content string) Entry {
	t.Helper()
	en, err := e.Put(p, strings.NewReader(content), "")
	if err != nil {
		t.Fatal(err)
	}
	return en
}

func (e *env) content(t *testing.T, p string) string {
	t.Helper()
	var b bytes.Buffer
	if _, err := e.ReadStream(p, &b); err != nil {
		t.Fatalf("read %s: %v", p, err)
	}
	return b.String()
}

func (e *env) blobs(t *testing.T) int {
	t.Helper()
	g, err := os.ReadDir(e.blobDir)
	if err != nil {
		t.Fatal(err)
	}
	return len(g)
}

func (e *env) dav(method, p string, body io.Reader, hdr map[string]string) *httptest.ResponseRecorder {
	rq := httptest.NewRequest(method, "/webdav"+p, body)
	rq.SetBasicAuth("nyx", e.tok)
	for k, v := range hdr {
		rq.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	e.ServeWebDAV(w, rq)
	return w
}

// breakIndex makes every later index save fail, like a full disk, without touching the file.
func (e *env) breakIndex() { e.mu.Lock(); e.loadErr = errors.New("disk full"); e.mu.Unlock() }

func TestAbortedUploadKeepsOldVersion(t *testing.T) {
	e := newEnv(t)
	old := strings.Repeat("o", 200_000)
	e.put(t, "/a.bin", old)
	done := make(chan int, 2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, status, _ := e.ReceiveUpload(w, r, "/a.bin", 1<<20)
		done <- status
	}))
	defer srv.Close()
	for name, head := range map[string]string{
		"content-length": "Content-Length: 500000\r\n\r\n" + strings.Repeat("A", 100_000),
		"chunked":        "Transfer-Encoding: chunked\r\n\r\n186a0\r\n" + strings.Repeat("A", 50_000),
	} {
		c, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(c, "PUT / HTTP/1.1\r\nHost: x\r\n%s", head)
		_ = c.Close()
		if status := <-done; status != http.StatusBadRequest {
			t.Fatalf("%s: aborted upload answered %d", name, status)
		}
		if e.content(t, "/a.bin") != old || e.blobs(t) != 1 {
			t.Fatalf("%s: aborted upload replaced the file or left data behind", name)
		}
	}
}

func TestReadErrorsNeverEndAFile(t *testing.T) {
	e := newEnv(t)
	e.put(t, "/a", "old")
	for _, rerr := range []error{io.ErrUnexpectedEOF, errors.New("boom")} {
		if _, err := e.Put("/a", io.MultiReader(strings.NewReader("half"), errReader{rerr}), ""); !errors.Is(err, rerr) {
			t.Fatalf("want %v, got %v", rerr, err)
		}
	}
	if e.content(t, "/a") != "old" {
		t.Fatal("old version lost")
	}
	// Sizes around the chunk boundary still round-trip.
	for _, n := range []int{0, 1, chunkSize - 1, chunkSize, chunkSize + 1, 3 * chunkSize} {
		want := strings.Repeat("z", n)
		if _, err := e.Put("/n", oneByteTail{strings.NewReader(want)}, ""); err != nil {
			t.Fatal(err)
		}
		if got := e.content(t, "/n"); got != want {
			t.Fatalf("size %d came back as %d", n, len(got))
		}
	}
}

type errReader struct{ err error }

func (r errReader) Read([]byte) (int, error) { return 0, r.err }

// oneByteTail returns data in odd-sized reads, like a network.
type oneByteTail struct{ r io.Reader }

func (o oneByteTail) Read(p []byte) (int, error) { return o.r.Read(p[:min(len(p), 777)]) }

func TestOversizeAndWrongSizeUploads(t *testing.T) {
	e := newEnv(t)
	e.davMaxPut = 100
	e.put(t, "/a", "old")
	stream := func(s string) io.Reader { return struct{ io.Reader }{strings.NewReader(s)} } // no Content-Length
	big := strings.Repeat("x", 101)
	for name, tc := range map[string]struct {
		body io.Reader
		hdr  map[string]string
		want int
	}{
		"announced too big": {strings.NewReader(big), nil, 413},
		"streamed too big":  {stream(big), nil, 413},
		"finder short":      {stream("abc"), map[string]string{"X-Expected-Entity-Length": "9"}, 400},
		"partial":           {strings.NewReader("abc"), map[string]string{"Content-Range": "bytes 0-2/9"}, 400},
	} {
		if w := e.dav("PUT", "/a", tc.body, tc.hdr); w.Code != tc.want {
			t.Errorf("%s: got %d, want %d", name, w.Code, tc.want)
		}
		if e.content(t, "/a") != "old" {
			t.Fatalf("%s: old version lost", name)
		}
	}
	if w := e.dav("PUT", "/a", stream(strings.Repeat("y", 100)), nil); w.Code != 204 || len(e.content(t, "/a")) != 100 {
		t.Fatalf("chunked upload at the limit must work: %d", w.Code)
	}
}

func TestUnreadableIndexIsReportedAndKept(t *testing.T) {
	e := newEnv(t)
	e.put(t, "/Personal/tax.pdf", "hi")
	p := filepath.Join(e.home, "state", driveIndexFile)
	good, _ := os.ReadFile(p)
	for name, bad := range map[string][]byte{
		"undecryptable": bytes.Replace(good, []byte(`"blob": "`), []byte(`"blob": "AAAA`), 1),
		"truncated":     good[:len(good)/2],
	} {
		if err := os.WriteFile(p, bad, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := New(e.home, e.st, e.vault, nil); err == nil || !strings.Contains(err.Error(), driveIndexFile) {
			t.Fatalf("%s: New must fail with a clear message, got %v", name, err)
		}
		if e.Reload() == nil {
			t.Fatalf("%s: Reload must fail", name)
		}
		if _, err := e.Put("/new", strings.NewReader("x"), ""); err == nil {
			t.Fatalf("%s: writing over an unreadable index must fail", name)
		}
		if now, _ := os.ReadFile(p); !bytes.Equal(now, bad) {
			t.Fatalf("%s: the file on disk was changed", name)
		}
	}
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if _, err := New(e.home, e.st, e.vault, nil); err != nil {
		t.Fatalf("a missing index is an empty Drive: %v", err)
	}
}

func TestFailedSaveRollsBack(t *testing.T) {
	e := newEnv(t)
	e.put(t, "/a", "old")
	sh, err := e.CreateShare("/a", 1, "")
	if err != nil {
		t.Fatal(err)
	}
	e.breakIndex()
	if _, err := e.Put("/a", strings.NewReader("new"), ""); !IsPersistError(err) {
		t.Fatalf("Put: %v", err)
	}
	if err := e.Delete("/a"); !IsPersistError(err) {
		t.Fatalf("Delete: %v", err)
	}
	if err := e.Move("/a", "/b"); !IsPersistError(err) {
		t.Fatalf("Move: %v", err)
	}
	if ok, err := e.RevokeShare(sh.Token); ok || err == nil {
		t.Fatal("a revocation that was not saved must not be reported as done")
	}
	if e.content(t, "/a") != "old" || e.blobs(t) != 1 {
		t.Fatal("state and blobs must be as before")
	}
	if w := e.dav("DELETE", "/a", nil, nil); w.Code != 500 {
		t.Fatalf("DELETE: %d", w.Code)
	}
}

func TestOnlyWrongCredentialsCountAsFailures(t *testing.T) {
	e := newEnv(t)
	probe := func(pass string) int {
		rq := httptest.NewRequest("PROPFIND", "/webdav/", nil)
		if pass != "" {
			rq.SetBasicAuth("nyx", pass)
		}
		w := httptest.NewRecorder()
		e.ServeWebDAV(w, rq)
		return w.Code
	}
	for i := 0; i < 50; i++ {
		if c := probe(""); c != 401 {
			t.Fatalf("probe %d: %d", i, c)
		}
	}
	if c := probe(e.tok); c != 207 {
		t.Fatalf("valid token locked out by credential-less probes: %d", c)
	}
	for i := 0; i < 20; i++ {
		if c := probe("wrong"); c != 401 {
			t.Fatalf("wrong password %d: %d", i, c)
		}
	}
	if c := probe("wrong"); c != 429 {
		t.Fatalf("guessing must still be throttled: %d", c)
	}
}

func TestMoveChecks(t *testing.T) {
	e := newEnv(t)
	move := func(src, dst string, hdr map[string]string) int {
		h := map[string]string{"Destination": "https://nyx.test/webdav" + dst}
		for k, v := range hdr {
			h[k] = v
		}
		return e.dav("MOVE", src, nil, h).Code
	}
	e.put(t, "/a", "A")
	e.put(t, "/b", "B")
	e.put(t, "/dir/keep.txt", "K")
	if _, err := e.Mkdir("/empty", ""); err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct {
		src, dst string
		hdr      map[string]string
		want     int
	}{
		"overwrite F":         {"/b", "/a", map[string]string{"Overwrite": "F"}, 412},
		"file onto folder":    {"/a", "/dir", nil, 409},
		"folder onto file":    {"/dir", "/a", nil, 409},
		"folder onto full":    {"/empty", "/dir", nil, 409},
		"child onto parent":   {"/dir/keep.txt", "/dir", nil, 409},
		"into itself":         {"/dir", "/dir/sub", nil, 403},
		"onto itself":         {"/a", "/a", nil, 403},
		"parent is a file":    {"/b", "/a/b", nil, 409},
		"parent is missing":   {"/b", "/nope/b", nil, 409},
		"protected target":    {"/empty", "/Personal", nil, 403},
		"protected source":    {"/Nyx-Shared", "/x", nil, 403},
		"missing source":      {"/zzz", "/x", nil, 404},
		"outside of the root": {"/b", "", map[string]string{"Destination": "https://nyx.test/api/v1/b"}, 400},
		"no destination":      {"/b", "", map[string]string{"Destination": ""}, 400},
	} {
		if got := move(tc.src, tc.dst, tc.hdr); got != tc.want {
			t.Errorf("%s: got %d, want %d", name, got, tc.want)
		}
	}
	if e.content(t, "/a") != "A" || e.content(t, "/b") != "B" || e.content(t, "/dir/keep.txt") != "K" {
		t.Fatal("a refused move changed something")
	}
	if c := move("/b", "/a", nil); c != 204 || e.content(t, "/a") != "B" || e.blobs(t) != 2 {
		t.Fatalf("overwriting move: code=%d blobs=%d (replaced content must be removed)", c, e.blobs(t))
	}
	if c := move("/dir", "/empty", nil); c != 204 || e.content(t, "/empty/keep.txt") != "K" {
		t.Fatalf("folder onto empty folder: %d", c)
	}
	if c := move("/empty", "/Personal/moved", nil); c != 201 || e.content(t, "/Personal/moved/keep.txt") != "K" {
		t.Fatalf("folder move: %d", c)
	}
	if c := e.dav("COPY", "/a", nil, map[string]string{"Destination": "/webdav/a"}).Code; c != 403 {
		t.Fatalf("copy onto itself: %d", c)
	}
	if c := e.dav("COPY", "/a", nil, map[string]string{"Destination": "/webdav/copy"}).Code; c != 201 || e.content(t, "/copy") != "B" {
		t.Fatalf("copy: %d", c)
	}
}

func TestShareStopsWhenFileChanges(t *testing.T) {
	e := newEnv(t)
	e.put(t, "/Personal/secret plans/s.txt", "v1")
	sh, err := e.CreateShare("/Personal/secret plans/s.txt", 1, "")
	if err != nil {
		t.Fatal(err)
	}
	if p := fmt.Sprintf("%+v", sh.Public()); strings.Contains(p, "Personal") || !strings.Contains(p, "s.txt") {
		t.Fatalf("public view: %s", p)
	}
	serve := func() (string, error) {
		var b bytes.Buffer
		_, _, err := e.StreamShare(sh.Token, "", &b)
		return b.String(), err
	}
	e.put(t, "/Personal/secret plans/s.txt", "v1") // same content, new blob
	if got, err := serve(); err != nil || got != "v1" {
		t.Fatalf("identical content must keep working: %q %v", got, err)
	}
	e.put(t, "/Personal/secret plans/s.txt", "SECRET v2")
	got, err := serve()
	if got != "" || !errors.Is(err, ErrShareChanged) || ShareErrorStatus(err) != 410 {
		t.Fatalf("link served new content: %q %v", got, err)
	}
	if _, err := e.InspectShare(sh.Token); !errors.Is(err, ErrShareChanged) {
		t.Fatalf("inspect: %v", err)
	}
	if l := e.ListShares(); len(l) != 1 || !l[0].Stale {
		t.Fatalf("owner must see the dead link: %+v", l)
	}
	if err := e.Delete("/Personal/secret plans/s.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := serve(); !errors.Is(err, ErrShareGone) {
		t.Fatalf("deleted file: %v", err)
	}
}

func TestProvenance(t *testing.T) {
	e := newEnv(t)
	e.dav("PUT", "/Nyx-Shared/dav.txt", strings.NewReader("x"), nil)
	_, _ = e.WriteForAI("/Nyx-Shared/nyx.md", "x")
	_, _ = e.WriteForAIWithProvenance("/Nyx-Shared/web.md", "x", ProvenanceExternal)
	_, _ = e.WriteForAIWithProvenance("/Nyx-Shared/own.md", "x", ProvenanceOwner)
	_, _ = e.WriteForAIWithProvenance("/Nyx-Shared/bad.md", "x", "trusted!")
	e.put(t, "/Nyx-Shared/old.txt", "x")
	e.state.Entries["/Nyx-Shared/old.txt"].Provenance = "" // file from an older version
	if err := e.Move("/Nyx-Shared/nyx.md", "/Nyx-Shared/moved.md"); err != nil {
		t.Fatal(err)
	}
	e.dav("COPY", "/Nyx-Shared/web.md", nil, map[string]string{"Destination": "/webdav/Nyx-Shared/copy.md"})
	if err := e.Reload(); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]string{
		"dav.txt": "external", "moved.md": "nyx", "web.md": "external", "own.md": "owner",
		"bad.md": "external", "old.txt": "external", "copy.md": "external", "missing": "external",
	} {
		if got := e.ProvenanceOf("/Nyx-Shared/" + p); got != want {
			t.Errorf("%s: %q, want %q", p, got, want)
		}
	}
	// New outside content replaces the earlier label.
	e.dav("PUT", "/Nyx-Shared/moved.md", strings.NewReader("y"), nil)
	if got := e.ProvenanceOf("/Nyx-Shared/moved.md"); got != "external" {
		t.Errorf("overwritten by upload: %q", got)
	}
}

func TestServeBlobAnswers500WhenDataIsGone(t *testing.T) {
	e := newEnv(t)
	en := e.put(t, "/a", "x")
	_ = os.Remove(filepath.Join(e.blobDir, en.BlobID+".nyxblob"))
	if w := e.dav("GET", "/a", nil, nil); w.Code != 500 || w.Header().Get("Content-Length") == "1" {
		t.Fatalf("got %d %v", w.Code, w.Header())
	}
}
