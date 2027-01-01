package browser

// Tests against a real Chromium (headless, or on an Xvfb they start themselves) with local pages.
// They are skipped where no browser is installed; the protocol-level tests in this package always run.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/safe"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

type rig struct {
	*Manager
	home string
	safe *safe.Safe
	gate *sentinel.Gate
	st   *store.Store
}

func newRig(t *testing.T) *rig {
	t.Helper()
	home, err := os.MkdirTemp("/tmp", "nb") // short: unix socket paths are limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })
	vault, err := pqcrypto.OpenVault(home)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(home, signer)
	if err != nil {
		t.Fatal(err)
	}
	sf, err := safe.New(st, vault)
	if err != nil {
		t.Fatal(err)
	}
	gate := sentinel.New(st, nil, "", home)
	m := New(home, st, sf, gate)
	m.allowTestLoopback = true
	t.Cleanup(m.Close)
	return &rig{Manager: m, home: home, safe: sf, gate: gate, st: st}
}

func realRig(t *testing.T) *rig {
	t.Helper()
	if testing.Short() {
		t.Skip("real browser test")
	}
	t.Setenv("NYX_BROWSER_FORCE_HEADLESS", "1")
	r := newRig(t)
	if r.binaryPath == "" {
		t.Skip("no Chromium installed")
	}
	return r
}

func servePages(t *testing.T, pages map[string]string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, ok := pages[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func (r *rig) js(t *testing.T, expr string) string {
	t.Helper()
	out, err := r.evalStringOp(context.Background(), expr)
	if err != nil {
		t.Fatalf("%s: %v", expr, err)
	}
	return out
}

const loginPage = `<!doctype html><title>Sign in</title>
<form action="/next" onsubmit="return false">
  <label>Mail <input name="email" type="email"></label>
  <input name="pw" type="password">
  <button type="button" id="show" onclick="document.querySelector('[name=pw]').type='text'">Show</button>
  <button type="button" id="push" onclick="history.pushState({},'','/login?p='+encodeURIComponent(document.querySelector('[name=pw]').value))">Push</button>
  <input type="submit" value="Log in">
</form>
<main><p id="mirror"></p><table><tr><td id="cell">x</td></tr></table><a id="lnk" href="/x">link</a></main>
<script>
document.querySelector('[name=pw]').addEventListener('input', (e) => {
  document.getElementById('mirror').textContent = 'you typed ' + e.target.value;
  document.getElementById('cell').textContent = e.target.value;
  document.getElementById('lnk').href = '/x?v=' + encodeURIComponent(e.target.value);
  fetch('/beacon?x=' + encodeURIComponent(e.target.value)).catch(() => {});
});
</script>`

func TestRealBlindFillNeverReachesTheModel(t *testing.T) {
	r := realRig(t)
	srv := servePages(t, map[string]string{"/login": loginPage, "/next": "<title>Next</title><p>ok</p>", "/beacon": "ok"})
	const pw = `Tr0ub4dor&3 "zwölf"`
	login, err := r.safe.Save(safe.SaveRequest{Kind: safe.KindLogin, Label: "L", Site: "127.0.0.1", Username: "alice@example.com", Password: pw})
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var events []string
	r.SetEventSink(func(kind string, payload any) {
		raw, _ := json.Marshal(payload)
		mu.Lock()
		events = append(events, string(raw))
		mu.Unlock()
	})
	ctx := context.Background()
	if _, err := r.Navigate(ctx, "main", srv.URL+"/login"); err != nil {
		t.Fatal(err)
	}
	res, err := r.BlindFill(ctx, login.ID)
	if err != nil || strings.Join(res.Filled, ",") != "username,password" {
		t.Fatalf("fill failed: %+v %v", res, err)
	}
	if got := r.js(t, `document.querySelector('[name=pw]').value`); got != pw {
		t.Fatalf("the page did not receive the password")
	}

	variants := []string{pw, "Tr0ub4dor", "zwölf", "zw%C3%B6lf"}
	check := func(what string, v any) {
		t.Helper()
		raw, _ := json.Marshal(v)
		for _, s := range variants {
			if strings.Contains(string(raw), s) {
				t.Fatalf("%s leaks the password (%q): %s", what, s, raw)
			}
		}
	}
	checkAll := func(phase string) {
		t.Helper()
		st, err := r.Snapshot(ctx, "main")
		if err != nil {
			t.Fatal(err)
		}
		check(phase+" snapshot", st)
		for _, mode := range []string{"markdown", "links", "tables", "interactive", "axtree", "network"} {
			ext, err := r.Extract(ctx, "main", mode, "")
			if err != nil {
				t.Fatalf("%s %s: %v", phase, mode, err)
			}
			check(phase+" extract "+mode, ext)
		}
		check(phase+" tabs", r.Status())
	}
	checkAll("password field")
	r.js(t, `document.getElementById('show').click(); 'ok'`)
	st, err := r.Snapshot(ctx, "main")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range st.Elements {
		if e.Name == "pw" && (e.Type != "text" || e.Value != "••••••••" || e.Label != "pw") {
			t.Fatalf("toggled field must stay masked and keep a neutral label: %+v", e)
		}
		if e.Name == "email" && !strings.HasPrefix(e.Label, "Mail") {
			t.Fatalf("label of a wrapped field lost: %+v", e)
		}
		if e.Type == "submit" && e.Label != "Log in" {
			t.Fatalf("submit button must keep its caption: %+v", e)
		}
	}
	checkAll("toggled to text")
	r.js(t, `document.getElementById('push').click(); 'ok'`)
	checkAll("password in the address")

	// Screenshots for the model hide the field and the mirrored text, and restore the mirror after.
	if got := r.js(t, `getComputedStyle(document.querySelector('[name=pw]')).webkitTextSecurity`); got != "disc" {
		t.Fatalf("filled field is readable on screen: %q", got)
	}
	if _, err := r.evalRawOp(ctx, maskForShotJS([]string{pw})); err != nil {
		t.Fatal(err)
	}
	if got := r.js(t, `getComputedStyle(document.getElementById('mirror')).webkitTextSecurity`); got != "disc" {
		t.Fatalf("mirrored secret is readable in a screenshot: %q", got)
	}
	if shot, err := r.Screenshot(ctx); err != nil || len(shot) < 1000 {
		t.Fatalf("screenshot failed: %d %v", len(shot), err)
	}
	if got := r.js(t, `getComputedStyle(document.getElementById('mirror')).webkitTextSecurity + getComputedStyle(document.querySelector('[name=pw]')).webkitTextSecurity`); got != "nonedisc" {
		t.Fatalf("masking not restored as expected: %q", got)
	}

	// P1-06: no script on the filled page, also not after pushState, nor an attribute probe.
	eval := ActionRequest{Kind: "eval_js", Expression: `btoa(document.querySelector('[name=pw]').value)`}
	if _, err := r.Act(ctx, "main", eval); err == nil || !strings.Contains(err.Error(), "eval_js is blocked") {
		t.Fatalf("eval_js after blind-fill must be refused, got %v", err)
	}
	if _, err := r.Act(ctx, "main", ActionRequest{Kind: "wait_for", Selector: `input[value^="T"]`}); err == nil || !strings.Contains(err.Error(), "probe") {
		t.Fatalf("value selector must be refused, got %v", err)
	}
	if _, err := r.Navigate(ctx, "main", srv.URL+"/next"); err != nil {
		t.Fatal(err)
	}
	if got := r.CurrentOrigin(); got != srv.URL {
		t.Fatalf("CurrentOrigin = %q, want %q", got, srv.URL)
	}
	out, err := r.BatchAct(ctx, "main", []ActionRequest{{Kind: "eval_js", Expression: `document.title`, ExpectedOrigin: srv.URL}})
	if err != nil || !strings.Contains(out.EvalOut, "Next") {
		t.Fatalf("eval_js must work again after navigation: %+v %v", out, err)
	}
	if _, err := r.Act(ctx, "main", ActionRequest{Kind: "eval_js", Expression: `1`, ExpectedOrigin: "https://other.example"}); err == nil {
		t.Fatal("eval_js approved for another origin must be refused")
	}
	// A script that ran first could have planted a listener, so the same document gets no secrets.
	if _, err := r.BlindFill(ctx, login.ID); err == nil || !strings.Contains(err.Error(), "eval_js ran on this page") {
		t.Fatalf("fill after eval_js must be refused, got %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	check("browser-state events", events)
}

const cardPage = `<!doctype html><title>Pay</title><form>
<label>Name on card <input name="holder"></label>
<input autocomplete="billing cc-number" name="n1" inputmode="numeric">
<select autocomplete="cc-exp-month" name="mm"><option value="">-</option><option value="1">01</option><option value="9">09</option></select>
<select autocomplete="cc-exp-year" name="yy"><option value="">-</option><option>2028</option><option>2029</option></select>
<input name="cvv2" placeholder="CVV"><input name="billing_zip"><input name="coupon" placeholder="discount code">
</form>`

const framedCardPage = `<!doctype html><title>Pay framed</title><p>checkout</p>
<iframe src="%s/frame-number" width="300" height="80"></iframe><iframe src="%s/frame-rest" width="300" height="120"></iframe>`

func TestRealCardFill(t *testing.T) {
	r := realRig(t)
	pages := map[string]string{
		"/pay":          cardPage,
		"/frame-number": `<label>Card number<input id="cardnumber" maxlength="19"></label>`,
		"/frame-rest":   `<input placeholder="MM / YY" name="exp-date"><input name="cvc" type="tel">`,
	}
	srv := servePages(t, pages)
	other := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1) // a different site: its frames are out-of-process
	pages["/framed"] = fmt.Sprintf(framedCardPage, other, other)
	card, err := r.safe.Save(safe.SaveRequest{Kind: safe.KindCard, Label: "Visa", Holder: "Alice Doe", Number: "4111111111114242", ExpMonth: "9", ExpYear: "2029", CVC: "987", BillingZip: "90210"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := r.Navigate(ctx, "main", srv.URL+"/pay"); err != nil {
		t.Fatal(err)
	}
	// Without an allowed-sites list the model cannot fill, and nobody is asked.
	if _, err := r.BlindFillStep(ctx, card.ID, "auto"); err == nil || !strings.Contains(err.Error(), "allowed-sites") {
		t.Fatalf("model-triggered fill without allowed sites must fail: %v", err)
	}
	if n := len(r.gate.ListPending()); n != 0 {
		t.Fatalf("no approval expected, got %d", n)
	}
	if _, err := r.OwnerBlindFill(ctx, card.ID, "", "shop.example.com"); err == nil {
		t.Fatal("owner fill confirmed for another host must be refused")
	}
	res, err := r.BlindFillCard(ctx, "main", card.ID, true)
	if err != nil || !res.OK || strings.Join(res.Filled, ",") != "cc-name,cc-number,cc-exp-month,cc-exp-year,cc-csc,postal-code" {
		t.Fatalf("owner card fill: %+v %v", res, err)
	}
	if got := r.js(t, `[...document.querySelectorAll('input,select')].map((e) => e.value).join('|')`); got != "Alice Doe|4111111111114242|9|2029|987|90210|" {
		t.Fatalf("wrong values in the form: %q", got)
	}
	st, err := r.Snapshot(ctx, "main")
	raw, _ := json.Marshal(st)
	if err != nil || strings.Contains(string(raw), "411111") || strings.Contains(string(raw), `"987"`) {
		t.Fatalf("snapshot leaks card data: %v %s", err, raw)
	}

	// Model path: the host is on the list, an approval naming it is requested and decides.
	if card, err = r.safe.Save(safe.SaveRequest{ID: card.ID, Kind: safe.KindCard, Label: "Visa", Holder: "Alice Doe", ExpMonth: "09", ExpYear: "29", AllowedSites: []string{"127.0.0.1"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Navigate(ctx, "fresh", srv.URL+"/framed"); err != nil {
		t.Fatal(err)
	}
	type result struct {
		res BlindFillResult
		err error
	}
	for _, decision := range []string{"deny", "approve"} {
		done := make(chan result, 1)
		go func() {
			res, err := r.BlindFillCard(ctx, "quiet", card.ID, false)
			done <- result{res, err}
		}()
		var code string
		for i := 0; i < 200 && code == ""; i++ {
			for _, a := range r.gate.ListPending() {
				if !strings.Contains(a.Reason, "127.0.0.1") || strings.Contains(a.Detail, "411111") {
					t.Fatalf("approval must name the host and hide the number: %+v", a)
				}
				code = a.Code
			}
			time.Sleep(20 * time.Millisecond)
		}
		if code == "" {
			t.Fatal("no approval requested for a model-triggered card fill")
		}
		if _, err := r.gate.Decide(code, decision, "owner", nil); err != nil {
			t.Fatal(err)
		}
		got := <-done
		if decision == "deny" {
			if got.err == nil {
				t.Fatal("a declined card fill must fail")
			}
			continue
		}
		if got.err != nil || strings.Join(got.res.Filled, ",") != "cc-number,cc-exp,cc-csc" {
			t.Fatalf("card fill into cross-site payment frames: %+v %v", got.res, got.err)
		}
	}
	frames, closeFrames := r.cardFramesOp(ctx, "127.0.0.1")
	defer closeFrames()
	var values []string
	for _, f := range frames[1:] {
		raw, err := evalIn(ctx, f.cdp, f.contextID, `[...document.querySelectorAll('input')].map((e) => e.value).join('|')`)
		if err != nil {
			t.Fatal(err)
		}
		values = append(values, strings.Trim(string(raw), `"`))
	}
	if got := strings.Join(values, " "); !strings.Contains(got, "4111111111114242") || !strings.Contains(got, "09/29|987") {
		t.Fatalf("frames did not receive the card: %q", got)
	}
}

func TestRealProxyAuthentication(t *testing.T) {
	r := realRig(t)
	srv := servePages(t, map[string]string{"/": `<title>Through proxy</title><img src="/pixel"><p>hello</p>`, "/pixel": "x"})
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte("nyx:s3cret"))
	var mu sync.Mutex
	var served, refused int
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if req.Header.Get("Proxy-Authorization") != want {
			refused++
			w.Header().Set("Proxy-Authenticate", `Basic realm="nyx"`)
			w.WriteHeader(http.StatusProxyAuthRequired)
			return
		}
		served++
		resp, err := http.Get(srv.URL + req.URL.Path)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
		_, _ = io.Copy(w, resp.Body)
	}))
	defer proxy.Close()
	r.SetProxyServer(proxy.URL)
	ctx := context.Background()

	r.SetProxyAuth("nyx", "wrong")
	if st, err := r.Navigate(ctx, "main", srv.URL+"/"); err == nil && st.Title == "Through proxy" {
		t.Fatal("a wrong proxy secret must not get through")
	}
	r.Stop()
	mu.Lock()
	if served != 0 || refused == 0 {
		t.Fatalf("served=%d refused=%d", served, refused)
	}
	mu.Unlock()

	r.SetProxyAuth("nyx", "s3cret")
	st, err := r.Navigate(ctx, "main", srv.URL+"/")
	if err != nil || st.Title != "Through proxy" {
		t.Fatalf("authenticated proxy: %q %v", st.Title, err)
	}
	st, err = r.NewTab(ctx, "main", srv.URL+"/")
	if err != nil || st.Title != "Through proxy" || len(st.Tabs) != 2 {
		t.Fatalf("new tab through the proxy: %+v %v", st, err)
	}
}

func TestRealRuntimeDirIsPrivate(t *testing.T) {
	r := realRig(t)
	srv := servePages(t, map[string]string{"/": "<title>t</title>"})
	if _, err := r.Navigate(context.Background(), "main", srv.URL+"/"); err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(r.home, "run", "browser")
	sock, err := filepath.EvalSymlinks(filepath.Join(r.home, "browser-profiles", "default", "SingletonSocket"))
	if err != nil {
		t.Fatalf("no singleton socket: %v", err)
	}
	if !strings.HasPrefix(sock, base+"/") {
		t.Fatalf("Chromium's socket %s is outside %s", sock, base)
	}
	for dir := filepath.Dir(sock); strings.HasPrefix(dir, filepath.Join(r.home, "run")); dir = filepath.Dir(dir) {
		info, err := os.Stat(dir)
		if err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("%s has mode %v (%v), want 0700", dir, info.Mode().Perm(), err)
		}
	}
	r.Stop()
	if left, _ := filepath.Glob(filepath.Join(base, "*")); len(left) != 0 {
		t.Fatalf("runtime files left behind: %v", left)
	}
}

func TestRealXvfbSessionLeavesNoDisplayFiles(t *testing.T) {
	r := realRig(t)
	t.Setenv("NYX_BROWSER_FORCE_HEADLESS", "")
	srv := servePages(t, map[string]string{"/": "<title>t</title>"})
	st, err := r.Navigate(context.Background(), "main", srv.URL+"/")
	if err != nil {
		t.Fatal(err)
	}
	if st.DisplayMode != DisplayXvfbHeadful {
		t.Skip("no Xvfb on this machine")
	}
	num := r.xvfb.num
	if _, err := os.Stat(xLockPath(num)); err != nil {
		t.Fatal(err)
	}
	r.Stop()
	for _, p := range []string{xLockPath(num), xSocketPath(num)} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Fatalf("%s left behind (%v)", p, err)
		}
	}
}
