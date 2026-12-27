package main

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// What a second pair of eyes found: ways to a proxy, to the wrong news and to a router that nobody can use.

// thisComputerIsOutside lets a test treat its own servers like sites on the internet.
func thisComputerIsOutside(t *testing.T) {
	before := insideNetworks
	insideNetworks = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	t.Cleanup(func() { insideNetworks = before })
}

func listen(t *testing.T, handle func(net.Conn)) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go handle(conn)
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port
}

func TestNoOtherSpellingLeadsToTheProxy(t *testing.T) {
	thisComputerIsOutside(t)
	server, _ := site(t, false)
	proxy := startProxy(t, "http", server.Listener.Addr().String())
	port := strconv.Itoa(proxy.port())
	for _, one := range [][2]string{{"localhost", "127.0.0.1"}, {"127.0.0.1", "localhost"}, {"localhost", "localhost"}} {
		home := proxyAt("http", proxy.port())
		home.Host = one[0]
		w := start(t, settingsWith([]Proxy{home}, Rule{To: []string{"preset:ai"}, Via: "home"}))
		code, _, conn, reader := w.line("workspace", one[1]+":"+port)
		if code == http.StatusOK {
			// The way to a bare number opens only after the first words.
			io.WriteString(conn, "GET / HTTP/1.1\r\nHost: who.example\r\n\r\n")
			_, err := reader.ReadByte()
			code = map[bool]int{true: http.StatusOK, false: http.StatusForbidden}[err == nil]
		}
		if last := w.status().Last; code != http.StatusForbidden || len(last) != 1 || last[0].Reason != "stopped" {
			t.Errorf("%s for a proxy at %s: %d %+v", one[1], one[0], code, last)
		}
		if code, _, _, _ := w.line("workspace", server.Listener.Addr().String()); code != http.StatusOK {
			t.Errorf("another port there: %d", code)
		}
	}
}

func TestARuleForANetworkHoldsForNamesToo(t *testing.T) {
	thisComputerIsOutside(t)
	server, visits := site(t, false)
	port := strconv.Itoa(server.Listener.Addr().(*net.TCPAddr).Port)
	network := Rule{To: []string{"::ffff:127.0.0.0/104"}, Via: stop}
	name := Rule{To: []string{"localhost"}, Via: direct}
	for _, one := range []struct {
		rules []Rule
		opens bool
	}{{[]Rule{network}, false}, {[]Rule{network, name}, false}, {[]Rule{name, network}, true}, {[]Rule{{From: []string{"browser"}, To: network.To, Via: stop}}, true}} {
		w := start(t, settingsWith(nil, one.rules...))
		before := visits.Load()
		code, _, _ := w.get("workspace", "http://localhost:"+port)
		if (code == http.StatusOK) != one.opens || (visits.Load() > before) != one.opens {
			t.Errorf("%+v: %d", one.rules, code)
		}
	}
	// A line that is open already follows a new rule of this kind.
	w := start(t, settingsWith(nil))
	if code, _, _, _ := w.line("workspace", "localhost:"+port); code != http.StatusOK || w.status().Open != 1 {
		t.Fatalf("%d, %d open", code, w.status().Open)
	}
	if err := w.change(&Settings{Version: 1, Proxies: []Proxy{}, Rules: []Rule{network, restDirect}}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "a closed line", func() bool { return w.status().Open == 0 })
	if _, err := readTarget("::ffff:0:0/90"); err == nil {
		t.Error("a network that is half in the one way and half in the other is clear")
	}
}

func TestAProxyThatOpensNothingDoesNotWork(t *testing.T) {
	var refuses atomic.Bool
	refuses.Store(true)
	port := listen(t, func(conn net.Conn) {
		defer conn.Close()
		ask, err := http.ReadRequest(bufio.NewReader(conn))
		if err != nil {
			return
		}
		if refuses.Load() || strings.HasPrefix(ask.Host, "odd.") {
			io.WriteString(conn, "HTTP/1.1 402 Payment Required\r\n\r\n")
			return
		}
		io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
	})
	w := start(t, settingsWith([]Proxy{proxyAt("http", port)}, Rule{To: []string{"*"}, Via: "home"}))
	w.checkHost, w.checkPort = "who.example", 443
	ctx, end := context.WithCancel(context.Background())
	defer end()
	go w.watch(ctx)
	works := func() bool { seen := w.status().Proxies[0].Health; return seen != nil && seen.Works }
	waitFor(t, "a look", func() bool { return w.status().Proxies[0].Health != nil })
	if works() {
		t.Error("it opens nothing, and it is said to work")
	}
	refuses.Store(false)
	if code, _, _, _ := w.line("app", "fine.example:443"); code != http.StatusOK || !works() {
		t.Errorf("it opened a site: %d, works: %v", code, works())
	}
	// One site that it doesn't open is no news about the proxy.
	if code, reason, _, _ := w.line("workspace", "odd.example:443"); code != http.StatusGatewayTimeout || reason != "proxy-refused" || !works() {
		t.Errorf("%d %s, works: %v", code, reason, works())
	}
}

func TestOneSiteSaysNothingAboutTheProxy(t *testing.T) {
	notAllowed := listen(t, func(conn net.Conn) {
		defer conn.Close()
		heard := make([]byte, 512)
		for _, answer := range [][]byte{{5, 2}, {1, 0}, {5, 2, 0, 1, 0, 0, 0, 0, 0, 0}} {
			conn.Read(heard)
			conn.Write(answer)
		}
	})
	w := start(t, settingsWith([]Proxy{proxyAt("socks5", notAllowed)}, Rule{To: []string{"*"}, Via: "home"}))
	if _, reason, _, _ := w.line("workspace", "mail.example:25"); reason != "proxy-refused" || w.status().Proxies[0].Health != nil {
		t.Errorf("%s, %+v", reason, w.status().Proxies[0].Health)
	}
	silent := listen(t, func(conn net.Conn) { io.Copy(io.Discard, conn) })
	home := proxyAt("http", silent)
	ctx, end := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer end()
	_, err := dialProxy(ctx, &home, "dead.example", 443)
	if asRefusal(err, "").reason != "proxy-silent" {
		t.Errorf("%v", err)
	}
	w = start(t, settingsWith([]Proxy{home}, Rule{To: []string{"*"}, Via: "home"}))
	w.saw(&home, err, false)
	if w.status().Proxies[0].Health != nil {
		t.Error("a slow site made the proxy look down")
	}
	w.saw(&home, err, true)
	if seen := w.status().Proxies[0].Health; seen == nil || seen.Works {
		t.Error("the site of the look didn't come either")
	}
}

func TestALineEndsWhenNobodyReads(t *testing.T) {
	held := make(chan net.Conn, 100)
	port := strconv.Itoa(listen(t, func(conn net.Conn) { held <- conn }))
	deaf := strconv.Itoa(listen(t, func(conn net.Conn) {
		conn.Read(make([]byte, 10))
		io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nabc")
		held <- conn
	}))
	w := start(t, settingsWith(nil))
	w.forgotten = 300 * time.Millisecond
	t.Cleanup(func() {
		for len(held) > 0 {
			(<-held).Close()
		}
	})
	fill := func(conn net.Conn) {
		conn.SetDeadline(time.Now().Add(200 * time.Millisecond))
		for piece := make([]byte, 1<<20); ; {
			if _, err := conn.Write(piece); err != nil {
				conn.Close()
				return
			}
		}
	}
	_, _, conn, _ := w.line("owner", "localhost:"+port)
	fill(conn)
	upload, err := net.Dial("tcp", strings.TrimPrefix(w.doors["owner"], "http://"))
	if err != nil {
		t.Fatal(err)
	}
	io.WriteString(upload, "POST http://localhost:"+deaf+"/ HTTP/1.1\r\nHost: x\r\nContent-Length: 100000000\r\n\r\n")
	fill(upload)
	waitFor(t, "no open line", func() bool { return w.status().Open == 0 })
}

// A request that this router can't read is one that it can't send the right way.
func TestARequestThatIsNotClearIsClosed(t *testing.T) {
	thisComputerIsOutside(t)
	server, visits := site(t, false)
	port := strconv.Itoa(server.Listener.Addr().(*net.TCPAddr).Port)
	w := start(t, settingsWith([]Proxy{proxyAt("http", 9)}, Rule{To: []string{"preset:ai"}, Via: "home"}))
	for _, one := range []struct {
		words string
		opens bool
	}{
		{"GET / HTTP/1.1\r\nHost: other.example\r\n\r\n", true},
		{"PROPFIND / HTTP/1.1\r\nHost: api.openai.com\r\n\r\n", false},
		{"\r\nGET / HTTP/1.1\r\nHost: api.openai.com\r\n\r\n", false},
		{"get / HTTP/1.1\nHost: api.openai.com\n\n", false},
		{"GET / HTTP/1.1\r\nX: " + strings.Repeat("a", mostFirstWords+10) + "\r\nHost: api.openai.com\r\n\r\n", false},
		{"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", false},
	} {
		before := visits.Load()
		_, _, conn, reader := w.line("workspace", "127.0.0.1:"+port)
		go io.WriteString(conn, one.words)
		line, _ := reader.ReadString('\n')
		if strings.Contains(line, "200 OK") != one.opens || visits.Load()-before != map[bool]int32{true: 1}[one.opens] {
			t.Errorf("%q: %q, %d came", one.words[:16], line, visits.Load()-before)
		}
		conn.Close()
	}
	// Other programs begin with a word too, and nobody waits for a line that never comes.
	for words, isRequest := range map[string]bool{"NICK nyx\r\n": false, "SSH-2.0-x\r\n": false, "EHLO me\r\n": false, "\x00\x01": false, "GE": true, "GET /": true, "GET / HTTP/1.1\r\nHos": true} {
		if isPlainRequest([]byte(words)) != isRequest {
			t.Errorf("%q", words)
		}
	}
}

// At a web port the program speaks first. A line for one that says nothing would already show the site this server.
func TestASilentProgramOpensNothingAtAWebPort(t *testing.T) {
	thisComputerIsOutside(t)
	server, visits := site(t, true)
	port := server.Listener.Addr().(*net.TCPAddr).Port
	w := start(t, settingsWith([]Proxy{proxyAt("http", 9)}, Rule{To: []string{"preset:ai"}, Via: "home"}))
	w.webPorts = []int{port}
	code, _, conn, _ := w.line("workspace", "127.0.0.1:"+strconv.Itoa(port))
	time.Sleep(1200 * time.Millisecond)
	if code != http.StatusOK || visits.Load() != 0 {
		t.Errorf("%d, %d came, and nobody knows yet which site it is", code, visits.Load())
	}
	conn.Write(hello(t, "other.example"))
	waitFor(t, "a visit", func() bool { return visits.Load() == 1 })
}

func TestBrokenSettingsStayUntilTheOwnerSaysSo(t *testing.T) {
	const kept = `{"version": 2, "proxies": [{"name": "old", "password": "keep-me"}], "rules": []}`
	w := start(t, kept)
	socket := filepath.Join(t.TempDir(), "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: w.control()}
	go server.Serve(listener)
	defer server.Close()
	if err := begin(socket, []string{"ai"}); err == nil || !strings.Contains(err.Error(), "reset") {
		t.Errorf("%v", err)
	}
	if after, _ := os.ReadFile(w.path); string(after) != kept {
		t.Error("they are gone without a word")
	}
	if err := command(socket, "reset", nil); err != nil {
		t.Fatal(err)
	}
	if code, reason, _, _ := w.line("app", "fine.example:443"); code != http.StatusServiceUnavailable || reason != "not-set-up" {
		t.Errorf("after the reset: %d %s", code, reason)
	}
	if old, _ := filepath.Glob(w.path + ".before-*"); len(old) != 1 {
		t.Errorf("the old settings: %v", old)
	} else if text, _ := os.ReadFile(old[0]); string(text) != kept {
		t.Error("the old settings changed")
	}
	if err := begin(socket, nil); err != nil || !w.status().Ready {
		t.Errorf("a new begin: %v", err)
	}
}

func TestHeadersHaveALimit(t *testing.T) {
	port := strconv.Itoa(listen(t, func(conn net.Conn) {
		conn.Read(make([]byte, 4096))
		io.WriteString(conn, "HTTP/1.1 200 OK\r\n"+strings.Repeat("a:\r\n", mostHeaders)+"\r\nhello")
		conn.Close()
	}))
	w := start(t, settingsWith(nil))
	if code, _, _ := w.get("owner", "http://localhost:"+port); code != http.StatusGatewayTimeout {
		t.Errorf("%d", code)
	}
}

func TestIPv6HostersOwnAndFailClosedInspection(t *testing.T) {
	for _, raw := range []string{
		"::ffff:169.254.169.254",
		"::ffff:a83f:8110",
		"::ffff:6464:64c8",
		"64:ff9b::a9fe:a9fe",
		"64:ff9b:1::a9fe:a9fe",
		"2002:a9fe:a9fe::1",
		"::a9fe:a9fe",
		"::ffff:0:169.254.169.254",
		"fd00:ec2::254",
		"fd20:ce::254",
	} {
		ip := netip.MustParseAddr(raw)
		if !isHostersOwn(ip) {
			t.Errorf("expected isHostersOwn(%s) to be true", raw)
		}
	}

	// Partial HTTP request closed before header completion must fail closed.
	client, server := net.Pipe()
	go func() {
		io.WriteString(client, "GET / HTTP/1.1")
		client.Close()
	}()
	if _, _, err := firstWords(server, time.Second); err == nil {
		t.Error("expected incomplete plain HTTP request to fail closed")
	}
	server.Close()

	// Bare IP CONNECT to a webPort with no SNI/Host must fail closed when domain rules exist.
	thisComputerIsOutside(t)
	siteSrv, visits := site(t, false)
	port := siteSrv.Listener.Addr().(*net.TCPAddr).Port
	w := start(t, settingsWith([]Proxy{proxyAt("http", 9)}, Rule{To: []string{"preset:ai"}, Via: "home"}))
	w.webPorts = []int{port}
	_, _, conn, reader := w.line("workspace", "127.0.0.1:"+strconv.Itoa(port))
	io.WriteString(conn, "RAW-NON-HTTP-PAYLOAD\r\n")
	if _, err := reader.ReadByte(); err != io.EOF {
		t.Errorf("expected unnamed bare-IP webPort connection to be closed, got %v", err)
	}
	conn.Close()
	if visits.Load() != 0 {
		t.Errorf("expected 0 visits on unnamed bare-IP webPort connection, got %d", visits.Load())
	}
}

func TestOneFramedMessageAndPrivateTranslation(t *testing.T) {
	if !isInside(netip.MustParseAddr("64:ff9b:1::c000:201")) {
		t.Fatal("local translation prefixes stay local")
	}
	var out bytes.Buffer
	err := forwardOneRequest([]byte("POST / HTTP/1.1\r\nHost: one.example\r\nContent-Length: 4\r\n\r\nbo"),
		strings.NewReader("dyGET / HTTP/1.1\r\nHost: two.example\r\n\r\n"), &out)
	if err != nil || strings.Contains(out.String(), "two.example") || !strings.HasSuffix(out.String(), "body") || !strings.Contains(out.String(), "Connection: close") {
		t.Fatalf("wrong request framing: %v %q", err, out.String())
	}
}
