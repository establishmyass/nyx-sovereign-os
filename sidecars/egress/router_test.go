package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const password = "very-secret-pass"

// standIn is a proxy that writes down what it was asked for, and leads every name to one test server.
type standIn struct {
	net.Listener
	mu    sync.Mutex
	asked []string
	goal  string
	// refuses makes it say no to every address, though it works itself.
	refuses atomic.Bool
}

func (s *standIn) seen() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.asked)
}

func (s *standIn) port() int { return s.Addr().(*net.TCPAddr).Port }

func (s *standIn) pass(conn net.Conn, reader io.Reader, asked string, yes, no []byte) {
	s.mu.Lock()
	s.asked = append(s.asked, asked)
	s.mu.Unlock()
	// Refuse before dialing. A stray TCP connection would race the next
	// case's visit counter even though the client received a refusal.
	if s.refuses.Load() {
		conn.Write(no)
		return
	}
	far, err := net.Dial("tcp", s.goal)
	if err != nil {
		conn.Write(no)
		return
	}
	defer far.Close()
	conn.Write(yes)
	go func() { io.Copy(far, reader); closeWrite(far) }()
	io.Copy(conn, far)
}

func startProxy(t *testing.T, kind, goal string) *standIn {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	proxy := &standIn{Listener: listener, goal: goal}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				if kind == "socks5" {
					proxy.socks(conn)
				} else {
					proxy.connect(conn)
				}
			}()
		}
	}()
	return proxy
}

func (s *standIn) connect(conn net.Conn) {
	reader := bufio.NewReader(conn)
	ask, err := http.ReadRequest(reader)
	if err != nil {
		return
	}
	if ask.Header.Get("Proxy-Authorization") != "Basic "+base64.StdEncoding.EncodeToString([]byte("me:"+password)) {
		io.WriteString(conn, "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
		return
	}
	s.pass(conn, reader, ask.Host, []byte("HTTP/1.1 200 OK\r\n\r\n"), []byte("HTTP/1.1 502 Bad Gateway\r\n\r\n"))
}

func (s *standIn) socks(conn net.Conn) {
	read := func(count int) []byte {
		data := make([]byte, count)
		io.ReadFull(conn, data)
		return data
	}
	read(int(read(2)[1]))
	conn.Write([]byte{5, 2})
	user := string(read(int(read(2)[1])))
	pass := string(read(int(read(1)[0])))
	if user != "me" || pass != password {
		conn.Write([]byte{1, 1})
		return
	}
	conn.Write([]byte{1, 0})
	head := read(4)
	host := ""
	switch head[3] {
	case 3:
		host = string(read(int(read(1)[0])))
	case 1:
		host = netip.AddrFrom4([4]byte(read(4))).String()
	}
	port := read(2)
	host = net.JoinHostPort(host, strconv.Itoa(int(port[0])<<8|int(port[1])))
	s.pass(conn, conn, host, []byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0}, []byte{5, 5, 0, 1, 0, 0, 0, 0, 0, 0})
}

// site is a test server that counts who came, also when nobody said a word.
func site(t *testing.T, secure bool) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var visits atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(answer http.ResponseWriter, ask *http.Request) {
		if ask.URL.Path == "/headers" {
			json.NewEncoder(answer).Encode(ask.Header)
			return
		}
		io.WriteString(answer, "hello from "+ask.Host)
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			visits.Add(1)
		}
	}
	server.Config.ErrorLog = log.New(io.Discard, "", 0)
	if secure {
		server.StartTLS()
	} else {
		server.Start()
	}
	t.Cleanup(server.Close)
	return server, &visits
}

type world struct {
	*router
	t     *testing.T
	doors map[string]string
}

func start(t *testing.T, settings string) *world {
	t.Helper()
	path := filepath.Join(t.TempDir(), "settings.json")
	if settings != "" {
		if err := os.WriteFile(path, []byte(settings), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	names := []string{"app", "owner", "workspace", "browser"}
	w := &world{router: newRouter(path, names), t: t, doors: map[string]string{}}
	// A server doesn't wait for the lines that it handed over, and they still read what the next test changes.
	var busy sync.WaitGroup
	t.Cleanup(busy.Wait)
	for _, name := range names {
		opened := w.openDoor(door{name: name, mayBeInside: name == "owner"})
		server := httptest.NewServer(http.HandlerFunc(func(answer http.ResponseWriter, ask *http.Request) {
			busy.Add(1)
			defer busy.Done()
			opened.ServeHTTP(answer, ask)
		}))
		t.Cleanup(server.Close)
		w.doors[name] = server.URL
	}
	return w
}

// settingsWith ends with the rule that most owners have: everything else directly.
func settingsWith(proxies []Proxy, rules ...Rule) string {
	if proxies == nil {
		proxies = []Proxy{}
	}
	text, _ := json.Marshal(Settings{Version: 1, Proxies: proxies, Rules: append(rules, restDirect)})
	return string(text)
}

func (w *world) get(door, address string) (int, string, http.Header) {
	w.t.Helper()
	way, _ := url.Parse(w.doors[door])
	client := http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{DisableKeepAlives: true, Proxy: http.ProxyURL(way), TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	answer, err := client.Get(address)
	if err != nil {
		return 0, err.Error(), nil
	}
	defer answer.Body.Close()
	body, _ := io.ReadAll(answer.Body)
	return answer.StatusCode, string(body), answer.Header
}

// tunnel asks a door for a line and gives back the status and the open connection.
func (w *world) line(door, goal string) (int, string, net.Conn, *bufio.Reader) {
	w.t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(w.doors[door], "http://"))
	if err != nil {
		w.t.Fatal(err)
	}
	w.t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	io.WriteString(conn, "CONNECT "+goal+" HTTP/1.1\r\nHost: "+goal+"\r\n\r\n")
	reader := bufio.NewReader(conn)
	answer, err := http.ReadResponse(reader, &http.Request{Method: "CONNECT"})
	if err != nil {
		w.t.Fatal(err)
	}
	return answer.StatusCode, answer.Header.Get("X-Nyx-Way-Out"), conn, reader
}

func waitFor(t *testing.T, what string, isSo func() bool) {
	t.Helper()
	for range 200 {
		if isSo() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("this never came: %s", what)
}

func proxyAt(kind string, port int) Proxy {
	return Proxy{Name: "home", Kind: kind, Host: "127.0.0.1", Port: port, User: "me", Password: password}
}

func TestEachSiteGoesItsWay(t *testing.T) {
	server, _ := site(t, false)
	secure, _ := site(t, true)
	for _, kind := range []string{"http", "socks5"} {
		plain, tunnel := startProxy(t, kind, server.Listener.Addr().String()), startProxy(t, kind, secure.Listener.Addr().String())
		w := start(t, settingsWith([]Proxy{proxyAt(kind, plain.port())}, Rule{To: []string{"preset:ai", "shop.example"}, Via: "home"}, Rule{To: []string{"bad.example"}, Via: "stop"}))
		if code, body, _ := w.get("app", "http://www.shop.example/a"); code != 200 || body != "hello from www.shop.example" {
			t.Errorf("%s: %d %q", kind, code, body)
		}
		if got := plain.seen(); !slices.Equal(got, []string{"www.shop.example:80"}) {
			t.Errorf("%s: the proxy was asked for %q", kind, got)
		}
		if code, _, _ := w.get("app", "http://www.bad.example/"); code != 403 {
			t.Errorf("%s: a stopped site gave %d", kind, code)
		}
		if err := w.change(&Settings{Version: 1, Proxies: []Proxy{proxyAt(kind, tunnel.port())}, Rules: []Rule{{To: []string{"preset:ai"}, Via: "home"}, restDirect}}); err != nil {
			t.Fatal(err)
		}
		if code, body, _ := w.get("workspace", "https://api.openai.com/v1"); code != 200 || body != "hello from api.openai.com" {
			t.Errorf("%s: %d %q", kind, code, body)
		}
		if got := tunnel.seen(); !slices.Equal(got, []string{"api.openai.com:443"}) {
			t.Errorf("%s: the proxy was asked for %q", kind, got)
		}
		// What no rule names goes out from here, and never through the proxy.
		if code, _, _ := w.get("owner", server.URL); code != 200 || len(tunnel.seen()) != 1 {
			t.Errorf("%s: directly %d, and the proxy saw %q", kind, code, tunnel.seen())
		}
	}
}

// A closed ephemeral port can be reused by the very next httptest server.
// Keep the TCP port bound without listening so a dial really is refused.
func refusedPort(t *testing.T) int {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { syscall.Close(fd) })
	syscall.CloseOnExec(fd)
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	addr, err := syscall.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	return addr.(*syscall.SockaddrInet4).Port
}

// The heart of it: the site is right there and could be reached, and still nobody goes to it past the proxy.
func TestNothingGoesPastAProxyThatIsDown(t *testing.T) {
	server, visits := site(t, false)
	goal := server.Listener.Addr().(*net.TCPAddr)
	at := "http://" + net.JoinHostPort("localtest.example", strconv.Itoa(goal.Port))
	gone := refusedPort(t)
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := silent.Accept()
			if err != nil {
				return
			}
			conn.Close()
		}
	}()
	defer silent.Close()
	wrong := proxyAt("http", startProxy(t, "http", goal.String()).port())
	wrong.Password = "another"
	wrongSocks := proxyAt("socks5", startProxy(t, "socks5", goal.String()).port())
	wrongSocks.Password = "another"
	refusing := startProxy(t, "socks5", goal.String())
	refusing.refuses.Store(true)
	for name, one := range map[string]struct {
		proxy  Proxy
		code   int
		reason string
	}{
		"gone":           {proxyAt("http", gone), 502, "proxy-down"},
		"gone, socks":    {proxyAt("socks5", gone), 502, "proxy-down"},
		"hangs up":       {proxyAt("http", silent.Addr().(*net.TCPAddr).Port), 502, "proxy-down"},
		"hangs up, too":  {proxyAt("socks5", silent.Addr().(*net.TCPAddr).Port), 502, "proxy-down"},
		"no certificate": {proxyAt("https", silent.Addr().(*net.TCPAddr).Port), 502, "proxy-down"},
		"password":       {wrong, 511, "proxy-sign-in"},
		"password socks": {wrongSocks, 511, "proxy-sign-in"},
		"says no":        {proxyAt("socks5", refusing.port()), 504, "proxy-refused"},
	} {
		// The owner's own door would be allowed to reach this very server directly.
		w := start(t, settingsWith([]Proxy{one.proxy}, Rule{To: []string{"localtest.example", "127.0.0.0/8"}, Via: "home"}))
		if code, body, headers := w.get("owner", at); code != one.code || headers.Get("X-Nyx-Way-Out") != one.reason || strings.Contains(body, password) {
			t.Errorf("%s: %d %q %v", name, code, body, headers)
		}
		if code, reason, _, _ := w.line("app", "api.localtest.example:443"); code != one.code || reason != one.reason {
			t.Errorf("%s: a line gave %d %q", name, code, reason)
		}
		if visits.Load() != 0 {
			t.Errorf("%s: the site was visited all the same", name)
		}
		if seen := w.status(); seen.Refused != 2 || seen.Last[0].Reason != one.reason {
			t.Errorf("%s: the owner sees %+v", name, seen)
		}
	}
}

func TestWithoutClearSettingsNothingGoesOut(t *testing.T) {
	server, visits := site(t, false)
	for name, settings := range map[string]string{
		"none yet":            "",
		"half a file":         `{"version": 1, "proxies": [`,
		"another version":     `{"version": 2, "proxies": [], "rules": []}`,
		"a word too many":     `{"version": 1, "proxies": [], "rules": [], "otherwise": "direct"}`,
		"a proxy that's gone": `{"version": 1, "proxies": [], "rules": [{"to": ["*"], "via": "home"}]}`,
		"an unknown list":     `{"version": 1, "proxies": [], "rules": [{"to": ["preset:everything"], "via": "direct"}]}`,
		"an unknown door":     `{"version": 1, "proxies": [], "rules": [{"from": ["cellar"], "to": ["*"], "via": "stop"}]}`,
	} {
		w := start(t, settings)
		if code, _, headers := w.get("owner", server.URL); code != 503 || headers.Get("X-Nyx-Way-Out") != "not-set-up" {
			t.Errorf("%s: %d", name, code)
		}
		if code, _, _, _ := w.line("workspace", "8.8.8.8:443"); code != 503 {
			t.Errorf("%s: a line gave %d", name, code)
		}
		if seen := w.status(); seen.Ready || seen.Problem == "" {
			t.Errorf("%s: %+v", name, seen)
		}
		// The owner can put it right from the app.
		if err := w.change(&Settings{Version: 1, Proxies: []Proxy{}, Rules: []Rule{}}); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if code, _, headers := w.get("owner", server.URL); code != 403 || headers.Get("X-Nyx-Way-Out") != "stopped" {
			t.Errorf("%s: without any rule %d", name, code)
		}
		if err := w.change(&Settings{Version: 1, Proxies: []Proxy{}, Rules: []Rule{restDirect}}); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if code, _, _ := w.get("owner", server.URL); code != 200 {
			t.Errorf("%s: afterwards %d", name, code)
		}
	}
	if visits.Load() != 7 {
		t.Errorf("the site was visited %d times", visits.Load())
	}
}

func TestInsideStaysInside(t *testing.T) {
	server, visits := site(t, false)
	port := strconv.Itoa(server.Listener.Addr().(*net.TCPAddr).Port)
	w := start(t, settingsWith(nil))
	for _, from := range []string{"app", "workspace", "browser"} {
		for _, host := range []string{"127.0.0.1", "localhost", "[::ffff:127.0.0.1]", "LOCALHOST."} {
			if code, _, headers := w.get(from, "http://"+host+":"+port); code != 403 || headers.Get("X-Nyx-Way-Out") != "inside" {
				t.Errorf("%s got to %s: %d", from, host, code)
			}
		}
		for _, host := range []string{"127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1", "a b", "bad\u00e9.example", "a..example"} {
			if code, _, _, _ := w.line(from, url.PathEscape(host)+":"+port); code != 400 {
				t.Errorf("%s asked for %s: %d", from, host, code)
			}
		}
	}
	if visits.Load() != 0 {
		t.Error("the server inside was visited")
	}
	if code, _, _ := w.get("owner", "http://localhost:"+port); code != 200 {
		t.Errorf("the owner's own model at home: %d", code)
	}
	if code, _, headers := w.get("owner", "http://169.254.169.254/latest"); code != 403 || headers.Get("X-Nyx-Way-Out") != "inside" {
		t.Errorf("the keys of the server: %d", code)
	}
	// The server's own address on the internet, and the owner's proxy, are nothing for a program.
	w.server = []netip.Addr{netip.MustParseAddr("203.0.113.5")}
	for _, goal := range []string{"203.0.113.5:80", "[::ffff:203.0.113.5]:80"} {
		if code, reason, _, _ := w.line("workspace", goal); code != 403 || reason != "inside" {
			t.Errorf("a program got back to the server at %s: %d %s", goal, code, reason)
		}
	}
	// A rule for everything doesn't send the owner's own network to a proxy that can't get there.
	proxy := startProxy(t, "http", server.Listener.Addr().String())
	w = start(t, settingsWith([]Proxy{proxyAt("http", proxy.port()), {Name: "far", Kind: "http", Host: "pr.example.net", Port: 7000}}, Rule{To: []string{"*"}, Via: "home"}))
	if code, reason, _, _ := w.line("workspace", "PR.example.net:7000"); code != 403 || reason != "stopped" {
		t.Errorf("a program got to the owner's proxy: %d %s", code, reason)
	}
	if code, _, _ := w.get("owner", "http://localhost:"+port); code != 200 || len(proxy.seen()) != 0 {
		t.Errorf("%d, and the proxy saw %q", code, proxy.seen())
	}
	if code, _, _ := w.get("browser", "http://localhost:"+port); code != 403 {
		t.Errorf("the browser got inside: %d", code)
	}
}

// A rule for everything means everything on the internet, also under a name that looks like one of the owner's network.
func TestALocalNameIsNoWayAroundTheProxy(t *testing.T) {
	server, visits := site(t, false)
	port := strconv.Itoa(server.Listener.Addr().(*net.TCPAddr).Port)
	w := start(t, settingsWith([]Proxy{proxyAt("http", 9)}, Rule{To: []string{"*"}, Via: "home"}))
	for _, name := range []string{"nas", "printer.lan", "localhost"} {
		if code, reason, _, _ := w.line("workspace", name+":"+port); code != 403 || reason != "inside" {
			t.Errorf("a program asked for %s: %d %s", name, code, reason)
		}
	}
	if code, _, _ := w.get("owner", "http://localhost:"+port); code != 200 || visits.Load() != 1 {
		t.Errorf("what really is inside: %d", code)
	}
	// Now the same name leads to an address that isn't inside.
	before := insideNetworks
	defer func() { insideNetworks = before }()
	insideNetworks = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	if code, _, headers := w.get("owner", "http://localhost:"+port); code != 403 || headers.Get("X-Nyx-Way-Out") != "inside" || visits.Load() != 1 {
		t.Errorf("a name that leads out: %d", code)
	}
}

func TestAddressesInEverySpelling(t *testing.T) {
	var spellings struct{ Inside, Outside []string }
	data, err := os.ReadFile("testdata/inside.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &spellings); err != nil {
		t.Fatal(err)
	}
	for _, text := range spellings.Inside {
		if !isInside(netip.MustParseAddr(text)) {
			t.Errorf("%s is inside", text)
		}
	}
	for _, text := range spellings.Outside {
		if isInside(netip.MustParseAddr(text)) {
			t.Errorf("%s is outside", text)
		}
	}
	for _, text := range []string{"169.254.169.254", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "168.63.129.16", "100.100.100.200", "fd00:ec2::254", "fd20:ce::254"} {
		if !isHostersOwn(netip.MustParseAddr(text)) {
			t.Errorf("%s holds the keys of a server", text)
		}
	}
}

func hello(t *testing.T, name string) []byte {
	t.Helper()
	near, far := net.Pipe()
	go tls.Client(near, &tls.Config{ServerName: name, InsecureSkipVerify: true}).Handshake()
	data := make([]byte, 16<<10)
	far.SetReadDeadline(time.Now().Add(5 * time.Second))
	count, err := far.Read(data)
	if err != nil {
		t.Fatal(err)
	}
	// One read may bring only the head of it.
	for need := 5 + int(data[3])<<8 + int(data[4]); count < need; {
		more, err := far.Read(data[count:])
		if err != nil {
			t.Fatal(err)
		}
		count += more
	}
	far.Close()
	return data[:count]
}

func TestAProgramCantMeanAnotherSite(t *testing.T) {
	var heard bytes.Buffer
	var mu sync.Mutex
	listener, _ := net.Listen("tcp", "127.0.0.1:0")
	defer listener.Close()
	var visits atomic.Int32
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			visits.Add(1)
			go func() {
				data := make([]byte, 32<<10)
				for {
					count, err := conn.Read(data)
					mu.Lock()
					heard.Write(data[:count])
					mu.Unlock()
					if err != nil {
						conn.Close()
						return
					}
					conn.Write([]byte("fine"))
				}
			}()
		}
	}()
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	w := start(t, settingsWith([]Proxy{proxyAt("http", 9)}, Rule{To: []string{"preset:ai"}, Via: "home"}))
	said := func() int { mu.Lock(); defer mu.Unlock(); return heard.Len() }

	for _, one := range []struct {
		goal    string
		words   []byte
		isFine  bool
		arrives int32 // whether the site may even see that somebody came
	}{
		{"127.0.0.1", hello(t, "api.openai.com"), false, 0},
		{"127.0.0.1", []byte("GET / HTTP/1.1\r\nHost: API.openai.com:80\r\n\r\n"), false, 0},
		{"localhost", hello(t, "api.openai.com"), false, 1},
		{"localhost", append([]byte{22, 3, 1, 0, 5}, "wrong"...), false, 1},
		{"127.0.0.1", hello(t, "other.example"), true, 1},
		{"localhost", hello(t, "localhost"), true, 1},
		{"localhost", []byte("SSH-2.0-test\r\n"), true, 1},
	} {
		before, words := visits.Load(), said()
		code, _, conn, reader := w.line("owner", one.goal+":"+port)
		if code != 200 {
			t.Fatalf("%s: %d", one.goal, code)
		}
		// In two pieces, as a network may bring them.
		conn.Write(one.words[:3])
		time.Sleep(30 * time.Millisecond)
		conn.Write(one.words[3:])
		answer := make([]byte, 4)
		_, err := io.ReadFull(reader, answer)
		if (err == nil) != one.isFine {
			t.Errorf("%s with %q: %v", one.goal, cut(string(one.words[:9])), err)
		}
		if one.isFine {
			waitFor(t, "all the words", func() bool { return said()-words == len(one.words) })
		} else if said() != words {
			t.Errorf("%s: the site heard something", one.goal)
		}
		if visits.Load()-before != one.arrives {
			t.Errorf("%s: %d came", one.goal, visits.Load()-before)
		}
		conn.Close()
	}
	if last := w.status().Last; len(last) != 4 || last[0].Reason != "other-name" {
		t.Errorf("%+v", last)
	}
}

// Mail servers speak first, and a program that waits for them must not wait for ever.
func TestTheOtherSideMaySpeakFirst(t *testing.T) {
	listener, _ := net.Listen("tcp", "127.0.0.1:0")
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			io.WriteString(conn, "220 ready\r\n")
			line, _ := bufio.NewReader(conn).ReadString('\n')
			io.WriteString(conn, "you said "+line)
			conn.Close()
		}
	}()
	w := start(t, settingsWith(nil, Rule{To: []string{"bad.example"}, Via: "stop"}))
	for _, host := range []string{"localhost", "127.0.0.1"} {
		_, _, conn, reader := w.line("owner", net.JoinHostPort(host, strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)))
		if line, err := reader.ReadString('\n'); line != "220 ready\r\n" {
			t.Fatalf("%s: %q %v", host, line, err)
		}
		io.WriteString(conn, "EHLO me\r\n")
		if line, _ := reader.ReadString('\n'); line != "you said EHLO me\r\n" {
			t.Errorf("%s: %q", host, line)
		}
	}
}

func TestNewRulesCloseWhatIsOpen(t *testing.T) {
	server, _ := site(t, false)
	proxy := startProxy(t, "http", server.Listener.Addr().String())
	home := proxyAt("http", proxy.port())
	w := start(t, settingsWith([]Proxy{home}, Rule{To: []string{"a.example", "b.example"}, Via: "home"}))
	_, _, _, moved := w.line("app", "a.example:443")
	_, _, stays, staysReader := w.line("app", "b.example:80")
	waitFor(t, "two open lines", func() bool { return w.status().Open == 2 })
	if err := w.change(&Settings{Version: 1, Proxies: []Proxy{home}, Rules: []Rule{{To: []string{"b.example"}, Via: "home"}, {To: []string{"a.example"}, Via: "stop"}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := moved.ReadByte(); err != io.EOF {
		t.Errorf("the line to a.example is still open: %v", err)
	}
	io.WriteString(stays, "GET / HTTP/1.1\r\nHost: b.example\r\nConnection: close\r\n\r\n")
	if answer, err := http.ReadResponse(staysReader, nil); err != nil || answer.StatusCode != 200 {
		t.Errorf("the line to b.example was closed: %v", err)
	}
	stays.Close()
	waitFor(t, "no open line", func() bool { return w.status().Open == 0 })
}

// A line to a bare number belongs to the site that the program named inside it.
func TestNewRulesCloseALineByTheNameInsideIt(t *testing.T) {
	listener, _ := net.Listen("tcp", "127.0.0.1:0")
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() { conn.Write([]byte("open")); io.Copy(io.Discard, conn) }()
		}
	}()
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	for _, host := range []string{"127.0.0.1", "localhost"} {
		w := start(t, settingsWith([]Proxy{proxyAt("http", 9)}, Rule{To: []string{"shop.example"}, Via: "stop"}))
		_, _, conn, reader := w.line("owner", host+":"+port)
		conn.Write(hello(t, "api.openai.com"))
		if word := make([]byte, 4); func() error { _, err := io.ReadFull(reader, word); return err }() != nil {
			t.Fatalf("%s: the line never opened", host)
		}
		waitFor(t, "the name", func() bool {
			w.mu.Lock()
			defer w.mu.Unlock()
			for open := range w.tunnels {
				return len(open.names) == 2
			}
			return false
		})
		if err := w.change(&Settings{Version: 1, Proxies: []Proxy{proxyAt("http", 9)}, Rules: []Rule{{To: []string{"preset:ai"}, Via: "home"}, restDirect}}); err != nil {
			t.Fatal(err)
		}
		if _, err := reader.ReadByte(); err != io.EOF {
			t.Errorf("%s: the line is still open: %v", host, err)
		}
	}
}

func TestAForgottenLineEnds(t *testing.T) {
	// It never notices that the program is gone.
	listener, _ := net.Listen("tcp", "127.0.0.1:0")
	defer listener.Close()
	held := make(chan net.Conn, 10)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			held <- conn
		}
	}()
	w := start(t, settingsWith(nil))
	w.forgotten = 100 * time.Millisecond
	_, _, conn, _ := w.line("owner", "localhost:"+strconv.Itoa(listener.Addr().(*net.TCPAddr).Port))
	waitFor(t, "an open line", func() bool { return w.status().Open == 1 })
	conn.Close()
	waitFor(t, "no open line", func() bool { return w.status().Open == 0 })
	(<-held).Close()
}

func TestACrowdOnlyKeepsItselfWaiting(t *testing.T) {
	listener, _ := net.Listen("tcp", "127.0.0.1:0")
	door := &crowded{Listener: listener, places: make(chan struct{}, 2)}
	defer listener.Close()
	came := make(chan net.Conn, 5)
	go func() {
		for {
			conn, err := door.Accept()
			if err != nil {
				return
			}
			came <- conn
		}
	}()
	for range 3 {
		conn, err := net.Dial("tcp", listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
	}
	first := <-came
	<-came
	select {
	case <-came:
		t.Fatal("a third one came in")
	case <-time.After(100 * time.Millisecond):
	}
	first.Close()
	first.Close()
	select {
	case <-came:
	case <-time.After(2 * time.Second):
		t.Fatal("nobody took the free place")
	}
}

// Turning it on and starting it again must never put aside what the owner set up.
func TestTheFirstSettingsAreOnlyForANewRouter(t *testing.T) {
	speak := func(w *world) string {
		socket := filepath.Join(t.TempDir(), "s")
		listener, err := net.Listen("unix", socket)
		if err != nil {
			t.Fatal(err)
		}
		server := &http.Server{Handler: w.control()}
		go server.Serve(listener)
		t.Cleanup(func() { server.Close() })
		return socket
	}
	w := start(t, "")
	if err := begin(speak(w), nil); err != nil || len(w.status().Rules) != 1 || w.status().Rules[0].Via != direct {
		t.Errorf("a new one: %v %+v", err, w.status().Rules)
	}
	for _, kept := range []string{`{"version": 2, "proxies": [], "rules": []}`, `{"version": 1, "proxies": [`, `{"version": 1, "proxies": [], "rules": [{"to": ["preset:gone"], "via": "stop"}]}`} {
		w := start(t, kept)
		begin(speak(w), nil)
		if after, _ := os.ReadFile(w.path); string(after) != kept || w.status().Ready {
			t.Errorf("it put %s aside", kept)
		}
	}
	w = start(t, settingsWith([]Proxy{proxyAt("http", 9)}, Rule{To: []string{"shop.example"}, Via: "home"}))
	if err := begin(speak(w), []string{"all"}); err == nil || len(w.status().Rules) != 2 {
		t.Errorf("another proxy took the place of the first: %v", err)
	}
}

func TestWhatOnlyTheRouterMayKnow(t *testing.T) {
	var words bytes.Buffer
	log.SetOutput(&words)
	defer log.SetOutput(os.Stderr)
	server, _ := site(t, false)
	proxy := startProxy(t, "http", server.Listener.Addr().String())
	w := start(t, settingsWith(nil))
	controls := httptest.NewServer(w.control())
	defer controls.Close()
	put := func(body string) (int, string) {
		ask, _ := http.NewRequest("PUT", controls.URL+"/settings", strings.NewReader(body))
		answer, err := http.DefaultClient.Do(ask)
		if err != nil {
			t.Fatal(err)
		}
		defer answer.Body.Close()
		text, _ := io.ReadAll(answer.Body)
		return answer.StatusCode, string(text)
	}
	place := "127.0.0.1:" + strconv.Itoa(proxy.port())
	rules := `"rules": [{"to": ["shop.example"], "via": "home"}]`
	code, text := put(`{"proxies": [{"name": "home", "line": "` + place + `:me:` + password + `"}], ` + rules + `}`)
	if code != 200 || strings.Contains(text, password) || !strings.Contains(text, `"hasSignIn":true`) {
		t.Fatalf("%d %s", code, text)
	}
	// The site must not see the sign-in of the proxy, nor what a program says only to this router.
	way, _ := url.Parse(strings.Replace(w.doors["app"], "http://", "http://key:"+password+"@", 1))
	client := http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(way)}}
	answer, err := client.Get("http://shop.example/headers")
	if err != nil {
		t.Fatal(err)
	}
	headers, _ := io.ReadAll(answer.Body)
	if strings.Contains(string(headers), "Proxy") || strings.Contains(string(headers), "X-Forwarded") {
		t.Errorf("the site saw %s", headers)
	}
	// A change of the rules keeps the sign-in. Another place never gets it.
	code, text = put(`{"proxies": [{"name": "home", "kind": "http", "host": "127.0.0.1", "port": ` + strconv.Itoa(proxy.port()) + `}], ` + rules + `}`)
	if code != 200 || !strings.Contains(text, `"hasSignIn":true`) {
		t.Errorf("%d %s", code, text)
	}
	code, text = put(`{"proxies": [{"name": "home", "kind": "http", "host": "elsewhere.example", "port": ` + strconv.Itoa(proxy.port()) + `}], ` + rules + `}`)
	if code != 200 || !strings.Contains(text, `"hasSignIn":false`) {
		t.Errorf("%d %s", code, text)
	}
	for _, wrong := range []string{`{"proxies": [], ` + rules + `}`, `{"proxies": "` + password + `"}`, `{"proxies": [{"name": "home", "line": "me:` + password + `"}], "rules": []}`, `{"proxies": [{"name": "direct", "line": "a.example:1"}], "rules": []}`} {
		if code, text := put(wrong); code != 400 || strings.Contains(text, password) {
			t.Errorf("%s: %d %s", wrong, code, text)
		}
	}
	if info, err := os.Stat(w.path); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("the file with the password: %v %v", info, err)
	}
	if strings.Contains(words.String(), password) {
		t.Error("the password stands in the log")
	}
}

func TestTheLineOfAProvider(t *testing.T) {
	signedIn := Proxy{Kind: "http", Host: "pr.example.net", Port: 7000, User: "me-country-us", Password: "p:w"}
	socks := signedIn
	socks.Kind, socks.Password = "socks5", "p@w"
	for line, want := range map[string]Proxy{
		"pr.example.net:7000":                                {Kind: "http", Host: "pr.example.net", Port: 7000},
		"  PR.example.net:7000:me-country-us:p:w ":           signedIn,
		"me-country-us:p:w@pr.example.net:7000":              signedIn,
		"socks5h://me-country-us:p%40w@pr.example.net:7000/": socks,
		"https://203.0.113.7:8443":                           {Kind: "https", Host: "203.0.113.7", Port: 8443},
		"http://me:100%wrong@pr.example.net:7000":            {Kind: "http", Host: "pr.example.net", Port: 7000, User: "me", Password: "100%wrong"},
		"me-country-us:secret:pr.example.net:7000":           {Kind: "http", Host: "pr.example.net", Port: 7000, User: "me-country-us", Password: "secret"},
		"me:12345:pr.example.net:7000":                       {Kind: "http", Host: "pr.example.net", Port: 7000, User: "me", Password: "12345"},
		"203.0.113.7:7000:me:12345":                          {Kind: "http", Host: "203.0.113.7", Port: 7000, User: "me", Password: "12345"},
		"far:7000:me:secret":                                 {Kind: "http", Host: "far", Port: 7000, User: "me", Password: "secret"},
		"[2001:db8::1]:1080":                                 {Kind: "http", Host: "2001:db8::1", Port: 1080},
	} {
		if got, err := readProxyLine(line); err != nil || got != want {
			t.Errorf("%q: %+v %v", line, got, err)
		}
	}
	for _, line := range []string{"", "pr.example.net", "vless://x@y:1", "pr.example.net:port", "a b:1", "me:secret"} {
		if _, err := readProxyLine(line); err == nil || strings.Contains(err.Error(), "secret") {
			t.Errorf("%q: %v", line, err)
		}
	}
}

func TestRulesInTheirOrder(t *testing.T) {
	settings := &Settings{Version: 1, Proxies: []Proxy{proxyAt("http", 1)}, Rules: []Rule{
		{To: []string{"bank.example"}, Via: "stop"},
		{From: []string{"browser"}, To: []string{"*"}, Via: "home"},
		{To: []string{"preset:ai", "*.shop.example", "203.0.113.0/24"}, Via: "home"},
		{From: []string{"app", "browser"}, To: []string{"*"}, Via: "direct"},
	}}
	if err := settings.check([]string{"app", "browser", "workspace"}); err != nil {
		t.Fatal(err)
	}
	for _, one := range []struct{ door, host, via string }{
		{"app", "news.example", "direct"}, {"browser", "news.example", "home"},
		{"app", "bank.example", "stop"}, {"browser", "www.bank.example", "stop"},
		{"app", "api.anthropic.com", "home"}, {"app", "notanthropic.com", "direct"}, {"app", "anthropic.com.evil.example", "direct"},
		{"app", "shop.example", "home"}, {"app", "myshop.example", "direct"},
		{"app", "203.0.113.9", "home"}, {"app", "203.0.114.9", "direct"},
		{"workspace", "news.example", "stop"}, {"workspace", "api.openai.com", "home"},
	} {
		if got := settings.routeOf(one.door, one.host); got.via != one.via {
			t.Errorf("%s to %s goes %s", one.door, one.host, got.via)
		}
	}
}

func TestTheOwnerHearsHowAProxyIs(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(answer http.ResponseWriter, _ *http.Request) {
		io.WriteString(answer, "h=x\nip=203.0.113.7\nloc=US\n")
	}))
	defer server.Close()
	proxy := startProxy(t, "http", server.Listener.Addr().String())
	home := proxyAt("http", proxy.port())
	spare := Proxy{Name: "spare", Kind: "http", Host: "127.0.0.1", Port: 9}
	w := start(t, settingsWith([]Proxy{home, spare}, Rule{To: []string{"preset:ai"}, Via: "home"}))
	w.tryURL, w.checkHost, w.checkPort = "http://who.example/trace", "who.example", 443
	if seen, err := w.try(context.Background(), "home"); err != nil || seen != (tried{Via: "home", Address: "203.0.113.7", Country: "US"}) {
		t.Fatalf("%+v %v", seen, err)
	}
	if _, err := w.try(context.Background(), "nowhere"); err == nil {
		t.Error("it tried a way that isn't there")
	}
	now := time.Now()
	if due := w.due(now); len(due) != 0 {
		t.Errorf("%v was looked at just now, and nobody uses the other one", due)
	}
	if due := w.due(now.Add(lookWhenFine + time.Second)); len(due) != 1 || due[0].Name != "home" {
		t.Errorf("later: %v", due)
	}
	since := w.status().Proxies[0].Health.Since
	proxy.Close()
	if _, err := w.try(context.Background(), "home"); err == nil || !strings.Contains(err.Error(), "can't be reached") {
		t.Errorf("%v", err)
	}
	if seen := w.status().Proxies[0].Health; seen.Works || seen.Reason != "proxy-down" || seen.Since.Before(since) {
		t.Errorf("%+v", seen)
	}
	if due := w.due(now.Add(lookWhenDown + 2*time.Second)); len(due) != 1 {
		t.Errorf("a proxy that is down is looked at more often: %v", due)
	}
	// Another sign-in or place starts without the old news.
	home.Password = "new"
	if err := w.change(&Settings{Version: 1, Proxies: []Proxy{home}, Rules: []Rule{}}); err != nil {
		t.Fatal(err)
	}
	if w.status().Proxies[0].Health != nil {
		t.Error("it still shows how the old one was")
	}
}

func TestEachDoorHasAnAddressOfItsOwn(t *testing.T) {
	doors, names, err := openListeners("workspace=127.0.0.1:0, owner=localhost:0")
	if err != nil {
		t.Fatal(err)
	}
	for _, one := range doors {
		one.Close()
	}
	if !slices.Equal(names, []string{"workspace", "owner"}) || doors[0].from.mayBeInside || !doors[1].from.mayBeInside {
		t.Errorf("%v %+v", names, doors)
	}
	for _, wrong := range []string{"", "workspace", "app=0.0.0.0:1", "app=nobody.invalid:1", "app=127.0.0.1"} {
		if _, _, err := openListeners(wrong); err == nil {
			t.Errorf("%q opened a door", wrong)
		}
	}
	var none *refusal
	if errors.As(errNotSetUp, &none) {
		t.Error("this is no refusal")
	}
}
