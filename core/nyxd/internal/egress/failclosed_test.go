package egress

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

func testStore(t *testing.T) (*store.Store, *pqcrypto.Vault, string) {
	t.Helper()
	dir := t.TempDir()
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	vault, err := pqcrypto.OpenVault(dir)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.AttachVault(vault); err != nil {
		t.Fatal(err)
	}
	return st, vault, dir
}

// connectProxy is an upstream proxy that answers every tunnel itself and records the targets.
type connectProxy struct {
	mu      sync.Mutex
	targets []string
	host    string
	port    int
}

func newConnectProxy(t *testing.T) *connectProxy {
	t.Helper()
	p := &connectProxy{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		p.mu.Lock()
		p.targets = append(p.targets, req.Host)
		p.mu.Unlock()
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
		_, _ = conn.Read(make([]byte, 4096))
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nVIA_PROXY")
	}))
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	p.host = u.Hostname()
	p.port, _ = strconv.Atoi(u.Port())
	return p
}

func (p *connectProxy) seen() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Join(p.targets, ",")
}

func getVia(t *testing.T, proxyURL, target string) (int, string) {
	t.Helper()
	pu, err := url.Parse(proxyURL)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(pu)}, Timeout: 10 * time.Second}
	resp, err := client.Get(target)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func TestScopeLeaseFollowsOutboundPolicy(t *testing.T) {
	st, vault, _ := testStore(t)
	r, err := New("127.0.0.1:0", st)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	r.SetVault(vault)
	up := newConnectProxy(t)
	lab := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "LAB")
	}))
	defer lab.Close()
	labIP := strings.Split(lab.Listener.Addr().String(), ":")[0]

	save := func(mode string) {
		t.Helper()
		if _, err := r.SaveOutboundPolicy(OutboundPolicy{
			Enabled: true, Mode: mode, Protocol: "http", Host: up.host, Port: up.port,
			CustomDomains: []string{"selected.invalid"}, BypassDomains: []string{"bypass.invalid"}, BlockUDP: true,
		}, "", false); err != nil {
			t.Fatal(err)
		}
	}
	// The .invalid names have no DNS record, so a local lookup makes the request fail.
	lease, _, err := r.IssueScope("t", []string{"target.invalid", "selected.invalid", "bypass.invalid", labIP}, "", time.Minute)
	if err != nil {
		t.Fatal(err)
	}

	save("all")
	if code, body := getVia(t, lease, "http://target.invalid/"); code != 200 || body != "VIA_PROXY" {
		t.Errorf("mode all: target did not use the proxy: %d %q", code, body)
	}
	if code, body := getVia(t, lease, lab.URL); code != 200 || body != "LAB" {
		t.Errorf("approved private lab target failed: %d %q", code, body)
	}
	if code, _ := getVia(t, lease, "http://bypass.invalid/"); code != http.StatusForbidden {
		t.Errorf("bypassed name must be resolved locally and fail, got %d", code)
	}
	if code, _ := getVia(t, lease, "http://outside.invalid/"); code != http.StatusForbidden {
		t.Errorf("target outside the scope: got %d", code)
	}

	save("selective")
	if code, body := getVia(t, lease, "http://selected.invalid/"); code != 200 || body != "VIA_PROXY" {
		t.Errorf("mode selective: selected target did not use the proxy: %d %q", code, body)
	}
	if code, _ := getVia(t, lease, "http://target.invalid/"); code != http.StatusForbidden {
		t.Errorf("mode selective: unselected target must go direct, got %d", code)
	}
	if got := up.seen(); got != "target.invalid:80,selected.invalid:80" {
		t.Errorf("proxy saw %q", got)
	}
}

func TestUnreadablePolicyBlocksEveryDialerUntilSaved(t *testing.T) {
	for name, content := range map[string]string{
		"invalid JSON":  `{"enabled":true,"host":`,
		"undecryptable": `{"nyxSealed":"v4-pq","blob":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}`,
	} {
		t.Run(name, func(t *testing.T) {
			st, vault, dir := testStore(t)
			// Save once, so the file exists at the place the store uses.
			if err := st.SaveJSON(OutboundPolicyFile, DefaultOutboundPolicy()); err != nil {
				t.Fatal(err)
			}
			files, _ := filepath.Glob(filepath.Join(dir, "*", OutboundPolicyFile))
			if len(files) != 1 {
				t.Fatalf("policy file not found: %v", files)
			}
			if err := os.WriteFile(files[0], []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}

			r, err := New("127.0.0.1:0", st)
			if err != nil {
				t.Fatalf("nyxd must still start: %v", err)
			}
			defer r.Close()
			r.SetVault(vault)
			if r.PolicyError() == "" || !r.IsOutboundEnabled() || !r.ShouldProxyHost("example.com") {
				t.Fatalf("policy error not surfaced: %q", r.PolicyError())
			}
			lease := ScopeLease{TaskID: "t", AllowedTargets: []string{"example.com"}}
			viaProxy := lease
			viaProxy.ViaProxy = "named"
			_ = r.SetProxy(UpstreamProxy{Name: "named", Kind: "http", Host: "127.0.0.1", Port: 1})
			dialers := map[string]func(context.Context, string, string) (net.Conn, error){
				"smart":          r.SmartDialContext,
				"llm":            r.LLMDialContext,
				"smart external": r.SmartExternalDialContext,
				"all traffic":    r.AllTrafficExternalDialContext,
				"browser":        r.BrowserDialContext,
				"scope": func(ctx context.Context, _, _ string) (net.Conn, error) {
					return r.dialAuthorized(ctx, lease, "example.com", 443)
				},
				"scope via proxy": func(ctx context.Context, _, _ string) (net.Conn, error) {
					return r.dialAuthorized(ctx, viaProxy, "example.com", 443)
				},
			}
			for dialer, dial := range dialers {
				conn, err := dial(context.Background(), "tcp", "example.com:443")
				if err == nil {
					_ = conn.Close()
				}
				if err == nil || !strings.Contains(err.Error(), "cannot be read") {
					t.Errorf("%s dialer did not fail closed: %v", dialer, err)
				}
			}
			if res := r.TestOutboundProxy(context.Background()); res.OK || !strings.Contains(res.Error, "cannot be read") {
				t.Errorf("proxy test = %+v", res)
			}
			// A local model server is no external connection.
			local := httptest.NewServer(http.NotFoundHandler())
			defer local.Close()
			conn, err := r.LLMDialContext(context.Background(), "tcp", local.Listener.Addr().String())
			if err != nil {
				t.Errorf("loopback model server blocked: %v", err)
			} else {
				_ = conn.Close()
			}

			up := newConnectProxy(t)
			if _, err := r.SaveOutboundPolicy(OutboundPolicy{Enabled: true, Mode: "all", Protocol: "http", Host: up.host, Port: up.port}, "", false); err != nil {
				t.Fatal(err)
			}
			if r.PolicyError() != "" {
				t.Errorf("still blocked after saving: %s", r.PolicyError())
			}
			conn, err = r.BrowserDialContext(context.Background(), "tcp", "example.com:443")
			if err != nil {
				t.Fatalf("saved policy does not work: %v", err)
			}
			_ = conn.Close()
			if err := r.Reload(); err != nil || r.PolicyError() != "" {
				t.Errorf("saved policy is not readable: %v", err)
			}
		})
	}
}

func TestBrowserProxyAcceptsOnlyItsOwnUser(t *testing.T) {
	client := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0x9c40}
	server := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0x1f90}
	row := func(file, line string) string {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, file), []byte("header\n"+line+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	v4, v4s := procAddr(client.AddrPort(), false), procAddr(server.AddrPort(), false)
	v6, v6s := procAddr(client.AddrPort(), true), procAddr(server.AddrPort(), true)
	const rest = " 01 00000000:00000000 00:00000000 00000000  4242        0 1 1"
	for name, dir := range map[string]string{
		"IPv4 socket": row("tcp", "0: "+v4+" "+v4s+rest),
		"IPv6 socket": row("tcp6", "0: "+v6+" "+v6s+rest),
	} {
		if uid, err := loopbackPeerUID(client, server, dir); err != nil || uid != 4242 {
			t.Errorf("%s: uid=%d err=%v", name, uid, err)
		}
	}
	// The server side of the connection is listed too and must not be mistaken for the client.
	if uid, err := loopbackPeerUID(client, server, row("tcp", "0: "+v4s+" "+v4+rest)); err == nil {
		t.Errorf("unknown client accepted as uid %d", uid)
	}

	r, err := New("127.0.0.1:0", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	// Without a verified peer the request is refused before any dial.
	rec := httptest.NewRecorder()
	r.handleBrowserProxy(rec, httptest.NewRequest(http.MethodGet, "http://example.com/", nil))
	if rec.Code != http.StatusForbidden {
		t.Errorf("unverified peer got %d", rec.Code)
	}

	// 127.0.0.1 is refused by the SSRF guard (502), which shows that the request passed both checks.
	target := "http://127.0.0.1:1/"
	if code, body := getVia(t, r.BrowserProxyURL(), target); code != http.StatusBadGateway {
		t.Errorf("own process refused: %d %s", code, body)
	}
	user, pass := r.RequireBrowserProxyAuth()
	if code, _ := getVia(t, r.BrowserProxyURL(), target); code != http.StatusProxyAuthRequired {
		t.Errorf("request without the secret got %d", code)
	}
	withAuth := fmt.Sprintf("http://%s:%s@%s", user, pass, strings.TrimPrefix(r.BrowserProxyURL(), "http://"))
	if code, _ := getVia(t, withAuth, target); code != http.StatusBadGateway {
		t.Errorf("request with the secret got %d", code)
	}
}
