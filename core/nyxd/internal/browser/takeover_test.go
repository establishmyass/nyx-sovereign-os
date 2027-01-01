package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/safe"
)

func mockRig(t *testing.T) (*rig, *mockCDPServer) {
	t.Helper()
	r := newRig(t)
	mock := newMockCDPServer(t)
	t.Cleanup(mock.close)
	r.dialTargetFn = func(ctx context.Context) (*cdpClient, error) { return dialCDP(ctx, mock.wsURL()) }
	return r, mock
}

// Every AI entrypoint is refused while the owner has taken over, and none of them ends the take-over.
// The owner's own variants keep working.
func TestTakeOverBlocksEveryAIEntrypoint(t *testing.T) {
	r, mock := mockRig(t)
	ctx := context.Background()
	const page = "http://127.0.0.1:9999/a"
	if _, err := r.Navigate(ctx, "main", page); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"second", "third"} {
		if _, err := r.OwnerSaveProfile(FingerprintProfile{ID: id}); err != nil {
			t.Fatal(err)
		}
	}
	login, err := r.safe.Save(safe.SaveRequest{Kind: safe.KindLogin, Label: "L", Site: "127.0.0.1", Username: "u", Password: "password-1"})
	if err != nil {
		t.Fatal(err)
	}
	card, err := r.safe.Save(safe.SaveRequest{Kind: safe.KindCard, Label: "C", Number: "4111111111114242", AllowedSites: []string{"127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	r.SetTakeOver(true, "mine")
	mock.mu.Lock()
	before := len(mock.calls)
	mock.mu.Unlock()

	second := func(_ any, err error) error { return err }
	ai := map[string]func() error{
		"Navigate":                 func() error { return second(r.Navigate(ctx, "main", page)) },
		"Navigate as owner":        func() error { return second(r.Navigate(ctx, "owner", page)) },
		"Navigate without session": func() error { return second(r.Navigate(ctx, "", page)) },
		"NavigateWithOptions profile": func() error {
			_, _, err := r.NavigateWithOptions(ctx, "main", page, NavigateOptions{ProfileID: "second"})
			return err
		},
		"NewTab":              func() error { return second(r.NewTab(ctx, "main", page)) },
		"SwitchTab":           func() error { return second(r.SwitchTab(ctx, "x")) },
		"CloseTab":            func() error { return second(r.CloseTab(ctx, "")) },
		"ListTabs":            func() error { return second(r.ListTabs(ctx)) },
		"SwitchProfile":       func() error { return second(r.SwitchProfile(ctx, "second")) },
		"SaveProfile":         func() error { return second(r.SaveProfile(FingerprintProfile{ID: "default"})) },
		"RotateSeed":          func() error { return second(r.RotateSeed(ctx, "")) },
		"ResetProfileStorage": func() error { return r.ResetProfileStorage(ctx, "") },
		"DeleteProfile":       func() error { return r.DeleteProfile("second") },
		"Snapshot":            func() error { return second(r.Snapshot(ctx, "main")) },
		"Extract":             func() error { return second(r.Extract(ctx, "main", "markdown", "")) },
		"Screenshot":          func() error { return second(r.Screenshot(ctx)) },
		"Act":                 func() error { return second(r.Act(ctx, "main", ActionRequest{Kind: "press_key", Key: "Enter"})) },
		"BatchAct":            func() error { return second(r.BatchAct(ctx, "main", []ActionRequest{{Kind: "navigate", URL: page}})) },
		"BlindFill":           func() error { return second(r.BlindFill(ctx, login.ID)) },
		"BlindFillCard":       func() error { return second(r.BlindFillCard(ctx, "main", card.ID, false)) },
		"ScopedRecon":         func() error { return second(r.ScopedRecon(ctx, []string{"127.0.0.1"}, page, "")) },
	}
	for name, call := range ai {
		if err := call(); !errors.Is(err, errTakeOver) {
			t.Errorf("%s during take-over: got %v", name, err)
		}
		if !r.takenOver() {
			t.Fatalf("%s ended the owner's take-over", name)
		}
	}
	mock.mu.Lock()
	after := len(mock.calls)
	mock.mu.Unlock()
	if after != before {
		t.Fatalf("AI calls reached the browser during take-over: %v", mock.calls[before:])
	}
	if st := r.Status(); st.URL != "" || len(st.Elements) != 0 || len(st.Tabs) != 0 || !st.TakeOverRequired {
		t.Fatalf("AI status must not show the owner's page: %+v", st)
	}
	if st := r.OwnerStatus(); st.URL == "" || len(st.Elements) == 0 {
		t.Fatalf("owner status must stay complete: %+v", st)
	}

	owner := map[string]func() error{
		"OwnerNavigate": func() error {
			_, _, err := r.OwnerNavigateWithOptions(ctx, page, NavigateOptions{ProfileID: "second"})
			return err
		},
		"OwnerNewTab":     func() error { return second(r.OwnerNewTab(ctx, page)) },
		"OwnerListTabs":   func() error { return second(r.OwnerListTabs(ctx)) },
		"OwnerExtract":    func() error { return second(r.OwnerExtract(ctx, "markdown", "")) },
		"OwnerScreenshot": func() error { return second(r.OwnerScreenshot(ctx, false)) },
		"OwnerAct":        func() error { return second(r.OwnerAct(ctx, ActionRequest{Kind: "press_key", Key: "Enter"})) },
		"OwnerInput":      func() error { return second(r.OwnerInput(ctx, InputRequest{Kind: "text", Text: "x"})) },
		"OwnerBlindFill":  func() error { return second(r.OwnerBlindFill(ctx, login.ID, "password", "127.0.0.1")) },
		"OwnerRotateSeed": func() error { return second(r.OwnerRotateSeed(ctx, "")) },
		"OwnerReset":      func() error { return r.OwnerResetProfileStorage(ctx, "") },
		"OwnerDelete":     func() error { return r.OwnerDeleteProfile("third") },
		"Policy change":   func() error { r.OnNetworkPolicyChanged(); return nil },
	}
	for name, call := range owner {
		if name != "OwnerNavigate" && name != "OwnerReset" && name != "OwnerDelete" {
			if _, _, err := r.OwnerNavigateWithOptions(ctx, page, NavigateOptions{}); err != nil {
				t.Fatal(err)
			}
		}
		if err := call(); err != nil {
			t.Errorf("%s during take-over: %v", name, err)
		}
		if !r.takenOver() {
			t.Fatalf("%s ended the take-over; only handing back does", name)
		}
	}
	r.SetTakeOver(false, "")
	if _, err := r.Navigate(ctx, "main", page); err != nil {
		t.Fatalf("AI must work again after the owner handed back: %v", err)
	}
}

// Taking over during a batch interrupts it at once, whether it is sleeping, polling or waiting for a
// CDP answer that never comes, and nothing more is sent to the page.
func TestTakeOverInterruptsRunningBatch(t *testing.T) {
	for name, tc := range map[string]struct {
		step ActionRequest
		hang string
	}{
		"sleeping": {ActionRequest{Kind: "wait_for", TimeoutMs: 10000}, ""},
		"polling":  {ActionRequest{Kind: "wait_for", Selector: "#never", TimeoutMs: 15000}, ""},
		"hung CDP": {ActionRequest{Kind: "type_ref", Ref: 1, Text: "abc"}, "Input.insertText"},
	} {
		t.Run(name, func(t *testing.T) {
			r, mock := mockRig(t)
			ctx := context.Background()
			if _, err := r.Navigate(ctx, "main", "http://127.0.0.1:9999/a"); err != nil {
				t.Fatal(err)
			}
			started := make(chan struct{}, 1)
			release := make(chan struct{})
			defer close(release)
			mock.mu.Lock()
			mock.hook = func(method string, params json.RawMessage) (any, bool) {
				if strings.Contains(string(params), "#never") {
					return map[string]any{"result": map[string]any{"value": false}}, true
				}
				if tc.hang != "" && method == tc.hang {
					select {
					case started <- struct{}{}:
					default:
					}
					<-release
				}
				return nil, false
			}
			mock.mu.Unlock()
			type out struct {
				res BatchResult
				err error
				at  time.Time
			}
			done := make(chan out, 1)
			go func() {
				res, err := r.BatchAct(ctx, "main", []ActionRequest{tc.step, {Kind: "press_key", Key: "Enter"}})
				done <- out{res, err, time.Now()}
			}()
			if tc.hang != "" {
				<-started
			} else {
				time.Sleep(100 * time.Millisecond)
			}
			t0 := time.Now()
			r.SetTakeOver(true, "")
			if d := time.Since(t0); d > 100*time.Millisecond {
				t.Fatalf("SetTakeOver blocked for %v", d)
			}
			select {
			case got := <-done:
				if d := got.at.Sub(t0); d > 100*time.Millisecond {
					t.Fatalf("batch went on for %v after take-over", d)
				}
				if !errors.Is(got.err, errTakeOver) || got.res.Completed != 0 || !strings.Contains(got.res.StoppedOn, "TAKEOVER_REQUIRED") {
					t.Fatalf("unexpected batch result: %+v %v", got.res, got.err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("batch did not stop")
			}
			mock.mu.Lock()
			defer mock.mu.Unlock()
			for _, c := range mock.calls {
				if c == "Input.dispatchKeyEvent" {
					t.Fatal("the step after take-over was still executed")
				}
			}
		})
	}
}

// Navigating to a host name inside a batch used to deadlock on the manager's own mutex.
func TestBatchNavigateToHostNameDoesNotDeadlock(t *testing.T) {
	r, _ := mockRig(t)
	r.SetProxyEnabledResolver(func() bool { return true }) // no DNS lookup
	done := make(chan error, 1)
	go func() {
		_, err := r.BatchAct(context.Background(), "main", []ActionRequest{{Kind: "navigate", URL: "https://example.com/"}})
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock")
	}
}

func TestEvalGuardAcrossSameSiteTabs(t *testing.T) {
	r, _ := mockRig(t)
	ctx := context.Background()
	if _, err := r.Navigate(ctx, "main", "http://127.0.0.1:9999/a"); err != nil {
		t.Fatal(err)
	}
	here, err := r.currentDocOp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	marks := func(d docMark) []docMark { return []docMark{d} }
	if !r.reachesOp(ctx, marks(here), here) {
		t.Fatal("same document")
	}
	if r.reachesOp(ctx, marks(docMark{here.tab, "older-loader", here.host}), here) {
		t.Fatal("a cross-document navigation must lift the block")
	}
	viewer := docMark{"other-tab", "l", "app.example.com"}
	if !r.reachesOp(ctx, marks(docMark{here.tab, "x", "example.com"}), viewer) {
		t.Fatal("a same-site page open in another tab can be scripted through window.open")
	}
	if r.reachesOp(ctx, marks(docMark{here.tab, "x", "example.org"}), viewer) {
		t.Fatal("other sites are isolated by the browser")
	}
	if r.reachesOp(ctx, marks(docMark{"closed-tab", "x", "example.com"}), viewer) {
		t.Fatal("a closed tab no longer matters")
	}
}

func TestScrubber(t *testing.T) {
	s := newScrubber([]string{`p&ss "w" ö1`, "4111111111114242", "987", "ab"})
	for in, want := range map[string]string{
		`x p&ss "w" ö1 y`:                          "x [REDACTED] y",
		"?q=p%26ss%20%22w%22%20%C3%B61&z":          "?q=[REDACTED]&z",
		"?q=p&ss+%22w%22+%c3%b61":                  "?q=[REDACTED]",
		`{"v":"p&ss \"w\" ö1"}`:                    `{"v":"[REDACTED]"}`,
		"cut off p&ss \"w":                         "cut off [REDACTED]",
		"4111 1111 1111 4242, 4111-1111-1111-4242": "[REDACTED], [REDACTED]",
		"987 987 19870 cvc:987":                    "[REDACTED] [REDACTED] 19870 cvc:[REDACTED]",
		"ends 4242 ab":                             "ends 4242 ab",
	} {
		if got := s.text(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}

func TestProxyAuthOnlyAnswersOurProxy(t *testing.T) {
	_, mock := mockRig(t)
	got := make(chan string, 4)
	mock.mu.Lock()
	mock.hook = func(method string, params json.RawMessage) (any, bool) {
		if method == "Fetch.continueWithAuth" {
			got <- string(params)
		}
		return nil, false
	}
	mock.mu.Unlock()
	c, err := dialCDP(context.Background(), mock.wsURL())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	a := newProxyAuth(FingerprintProfile{}, "http://127.0.0.1:7777", "nyx", "s3cret")
	ask := func(id, source, origin string) string {
		raw, _ := json.Marshal(map[string]any{"requestId": id, "authChallenge": map[string]string{"source": source, "origin": origin}})
		a.handle(c, "Fetch.authRequired", raw)
		return <-got
	}
	if out := ask("1", "Proxy", "http://127.0.0.1:7777"); !strings.Contains(out, "s3cret") {
		t.Fatalf("our proxy must get the secret: %s", out)
	}
	if out := ask("1", "Proxy", "http://127.0.0.1:7777"); !strings.Contains(out, "CancelAuth") {
		t.Fatalf("a rejected secret must not be retried: %s", out)
	}
	for _, c := range [][2]string{{"Server", "http://127.0.0.1:7777"}, {"Proxy", "http://127.0.0.1:8888"}, {"Server", "https://evil.example"}} {
		if out := ask("2"+c[0]+c[1], c[0], c[1]); strings.Contains(out, "s3cret") {
			t.Fatalf("secret sent to %v", c)
		}
	}
	if newProxyAuth(FingerprintProfile{CustomProxy: "http://other:1"}, "http://127.0.0.1:7777", "nyx", "s") != nil {
		t.Fatal("a profile with its own proxy must not see Nyx's secret")
	}
	if newProxyAuth(FingerprintProfile{}, "http://127.0.0.1:7777", "nyx", "") != nil {
		t.Fatal("without a secret nothing is intercepted")
	}
}

func TestRunDirStaysShortAndPrivate(t *testing.T) {
	m := &Manager{homeDir: filepath.Join(t.TempDir(), strings.Repeat("long-directory-name/", 6))}
	dir, err := m.makeRunDir()
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	if n := len(dir) + chromiumSocketSuffix; n > maxUnixSocketPath {
		t.Fatalf("%s leaves no room for the socket (%d bytes)", dir, n)
	}
	short, err := os.MkdirTemp("/tmp", "nb")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(short)
	m.homeDir = short
	stale := filepath.Join(short, "run", "browser", "b123")
	if err := os.MkdirAll(stale, 0o755); err != nil {
		t.Fatal(err)
	}
	if dir, err = m.makeRunDir(); err != nil || !strings.HasPrefix(dir, filepath.Join(short, "run", "browser")+"/") {
		t.Fatalf("%s %v", dir, err)
	}
	for _, d := range []string{dir, filepath.Dir(dir), filepath.Join(short, "run")} {
		if info, err := os.Stat(d); err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("%s: %v %v", d, info.Mode(), err)
		}
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("leftovers of a crashed run must be removed")
	}
}

// Lock and socket handling against a real Xvfb: a dead owner's lock is reclaimed, a live one is not,
// and a killed server's files are cleaned up.
func TestXvfbLockLifecycle(t *testing.T) {
	bin, err := exec.LookPath("Xvfb")
	if err != nil {
		t.Skip("no Xvfb installed")
	}
	dir := t.TempDir()
	num := 0
	for n := 300; n < 400 && num == 0; n++ {
		if displayFree(n) {
			if _, err := os.Lstat(xLockPath(n)); os.IsNotExist(err) {
				num = n
			}
		}
	}
	if num == 0 {
		t.Skip("no free display number")
	}
	t.Cleanup(func() {
		if pid := xLockOwner(num); pid == 0 || !pidAlive(pid) {
			_ = os.Remove(xLockPath(num))
		}
	})
	gone := func(when string) {
		t.Helper()
		for _, p := range []string{xLockPath(num), xSocketPath(num)} {
			if _, err := os.Lstat(p); !os.IsNotExist(err) {
				t.Fatalf("%s: %s left behind", when, p)
			}
		}
	}

	// A process that has certainly exited, as left behind by a SIGKILLed server.
	dead := exec.Command("true")
	if err := dead.Run(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(xLockPath(num), []byte(fmt.Sprintf("%10d\n", dead.Process.Pid)), 0o444); err != nil {
		t.Fatal(err)
	}
	if !displayFree(num) {
		t.Fatal("a lock whose owner is dead must be reclaimable")
	}
	x, err := startXvfbOn(context.Background(), bin, num, 800, 600, dir)
	if err != nil || x == nil {
		t.Fatalf("could not reclaim the display: %v", err)
	}
	if displayFree(num) {
		t.Fatal("a running server's display must not be free")
	}
	pid := xLockOwner(num)
	if again, err := startXvfbOn(context.Background(), bin, num, 800, 600, dir); err != nil || again != nil {
		t.Fatalf("a second server on a taken display: %v %v", again, err)
	}
	if xLockOwner(num) != pid || !xSocketAnswers(num) {
		t.Fatal("the losing attempt removed the live server's lock or socket")
	}
	x.Close()
	gone("after a normal stop")

	if x, err = startXvfbOn(context.Background(), bin, num, 800, 600, dir); err != nil || x == nil {
		t.Fatal(err)
	}
	_ = x.proc.cmd.Process.Kill()
	<-x.proc.done
	if _, err := os.Lstat(xLockPath(num)); err != nil {
		t.Fatalf("expected a killed server to leave its lock: %v", err)
	}
	x.Close()
	gone("after the server was killed")
	if left, _ := filepath.Glob(filepath.Join(dir, ".xauth-*")); len(left) != 0 {
		t.Fatalf("cookies left behind: %v", left)
	}
}

func TestHostMatchingRefusesBareSuffixes(t *testing.T) {
	for site, want := range map[string]bool{"example.com": true, "https://example.com/login": true, "com": false, "shop.example.com": false} {
		if got := hostMatchesSite("www.example.com", site); got != want {
			t.Errorf("%s: %v", site, got)
		}
	}
	m := &Manager{}
	for raw, want := range map[string]bool{
		"https://js.stripe.com/v3/": true, "https://pay.shop.example/": true, "http://js.stripe.com/": false,
		"https://ads.example.net/": false, "https://stripe.com.evil.net/": false, "about:blank": false,
	} {
		if u, _ := url.Parse(raw); u == nil {
			t.Fatal(raw)
		}
		if _, got := m.frameMayReceiveCard(raw, "shop.example"); got != want {
			t.Errorf("frame %s: %v", raw, got)
		}
	}
}
