package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

var profileA, profileB = strings.Repeat("a", 64), strings.Repeat("b", 64)

func bindingRequest(t *testing.T, r *router, method, path string, body string, status int) bindingView {
	t.Helper()
	rec := httptest.NewRecorder()
	r.control().ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
	if strings.Contains(rec.Body.String(), password) {
		t.Fatal("sent a proxy password through the control socket")
	}
	if rec.Code != status {
		t.Fatalf("wanted %d, got %d: %s", status, rec.Code, rec.Body.String())
	}
	var view bindingView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	return view
}

func profileListeners(t *testing.T) []listening {
	t.Helper()
	var doors []listening
	for name, address := range map[string]string{"browser": "127.0.0.1", "workspace": "127.0.0.2", "app": "127.0.0.3"} {
		l, err := net.Listen("tcp4", address+":0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		doors = append(doors, listening{door{name: name}, l})
	}
	return doors
}

func serveProfileTest(l net.Listener, h http.Handler) {
	server := &http.Server{Handler: h, ReadHeaderTimeout: time.Second}
	server.Serve(l)
}

func TestProfileRoutingAndRestart(t *testing.T) {
	server, _ := site(t, false)
	first := startProxy(t, "http", server.Listener.Addr().String())
	second := startProxy(t, "socks5", server.Listener.Addr().String())
	w := start(t, settingsWith([]Proxy{proxyAt("http", first.port())}, Rule{To: []string{"blocked.example"}, Via: stop}, Rule{To: []string{"*"}, Via: "home"}))
	doors := profileListeners(t)
	if err := w.restoreProfiles(doors, serveProfileTest); err != nil {
		t.Fatal(err)
	}
	defer w.profiles.close()
	get := "/binding?door=browser&profile=" + profileA
	if view := bindingRequest(t, w.router, "GET", get, "", 200); view != (bindingView{}) {
		t.Fatal("unassigned profile should inherit")
	}
	request := func(name, profile, via string) string {
		return fmt.Sprintf(`{"door":%q,"profile":%q,"via":%q}`, name, profile, via)
	}
	add := fmt.Sprintf(`{"door":"browser","profile":%q,"via":"other","proxy":{"name":"other","kind":"socks5","host":"127.0.0.1","port":%d,"user":"me","password":%q}}`, profileA, second.port(), password)
	b := bindingRequest(t, w.router, "PUT", "/binding", add, 200)
	if b.Port != firstProfilePort || b.Via != "other" || b != bindingRequest(t, w.router, "GET", get, "", 200) {
		t.Fatal(b)
	}
	bindingRequest(t, w.router, "PUT", "/binding", add, 400)
	bindingRequest(t, w.router, "GET", "/status", "", 200)
	if len(w.due(time.Now())) != 2 {
		t.Fatal("bound proxy not monitored")
	}
	other := bindingRequest(t, w.router, "PUT", "/binding", request("browser", profileB, "stop"), 200)
	work := bindingRequest(t, w.router, "PUT", "/binding", request("workspace", profileA, "home"), 200)
	if other.Port == b.Port || work.Port == b.Port || work.Port == other.Port {
		t.Fatal("overlapping profile ports")
	}
	w.doors["one"] = "http://127.0.0.1:" + strconv.Itoa(b.Port)
	w.doors["two"] = "http://127.0.0.1:" + strconv.Itoa(other.Port)
	w.doors["code"] = "http://127.0.0.2:" + strconv.Itoa(work.Port)
	w.doors["key"] = "http://127.0.0.3:" + strconv.Itoa(work.Port)
	for _, name := range []string{"one", "code", "key", "browser"} {
		if status, body, _ := w.get(name, "http://shop.example/headers"); status != 200 || strings.Contains(body, password) || strings.Contains(body, profileA) {
			t.Errorf("wrong result on %s: %d", name, status)
		}
		if status, _, _ := w.get(name, "http://blocked.example"); status != 403 {
			t.Errorf("rule lost on %s", name)
		}
		if status, _, _ := w.get(name, server.URL); status != 403 {
			t.Errorf("private network open on %s", name)
		}
	}
	if status, _, _ := w.get("two", "http://shop.example"); status != 403 || len(first.seen()) != 3 || len(second.seen()) != 1 {
		t.Fatal("crossed profiles")
	}
	second.refuses.Store(true)
	if status, _, _ := w.get("one", "http://shop.example"); status == 200 || len(first.seen()) != 3 {
		t.Fatal("failed over when the selected proxy stopped")
	}
	second.refuses.Store(false)

	// The ordinary settings editor must preserve both profile routing and secrets.
	bindingRequest(t, w.router, "PUT", "/settings", `{"proxies":[],"rules":[{"to":["*"],"via":"direct"}]}`, 400)
	editor := fmt.Sprintf(`{"proxies":[{"name":"home","kind":"http","host":"127.0.0.1","port":%d},{"name":"other","kind":"socks5","host":"127.0.0.1","port":%d}],"rules":[{"to":["*"],"via":"home"}]}`, first.port(), second.port())
	bindingRequest(t, w.router, "PUT", "/settings", editor, 200)
	if len(w.status().Bindings) != 3 {
		t.Fatal("settings editor dropped bindings")
	}
	status, _, _, line := w.line("one", "shop.example:443")
	if status != 200 {
		t.Fatal(status)
	}
	cleared := bindingRequest(t, w.router, "PUT", "/binding", request("browser", profileA, ""), 200)
	if cleared.Port != b.Port || cleared.Via != "" {
		t.Fatal("clearing the override must keep its port")
	}
	if _, err := line.ReadByte(); err != io.EOF {
		t.Fatal("a stale tunnel remained open", err)
	}
	if status, _, _ := w.get("one", "http://shop.example"); status != 200 || len(first.seen()) != 4 {
		t.Fatal("the port did not return to the default rules")
	}
	restarted := newRouter(w.path, w.router.doors)
	if err := restarted.restoreProfiles(doors, serveProfileTest); !errors.Is(err, noPort) {
		t.Fatal("a port collision should prevent startup", err)
	}
	w.profiles.close()
	if err := restarted.restoreProfiles(doors, serveProfileTest); err != nil {
		t.Fatal(err)
	}
	defer restarted.profiles.close()
	if bindingRequest(t, restarted, "GET", get, "", 200) != cleared {
		t.Fatal("lost a port on restart")
	}
	if status, _, _ := w.get("two", "http://shop.example"); status != 403 {
		t.Fatal("lost stop on restart")
	}
	if err := restarted.reset(); err != nil {
		t.Fatal(err)
	}
	bindingRequest(t, restarted, "GET", get, "", 400)
	bindingRequest(t, restarted, "PUT", "/settings", editor, 200)
	if fresh := bindingRequest(t, restarted, "PUT", "/binding", request("browser", profileA, "home"), 200); fresh.Port <= work.Port {
		t.Fatal("reused a port after reset")
	}
}

func TestInvalidProfileConfigurationStaysClosed(t *testing.T) {
	w := start(t, settingsWith(nil))
	before, _ := os.ReadFile(w.path)
	get := "/binding?door=browser&profile=" + profileA
	for _, query := range []string{get + "&door=app", get + "&other=1", "/binding?door=owner&profile=" + profileA, "/binding?door=browser&profile=not-a-profile"} {
		bindingRequest(t, w.router, "GET", query, "", 400)
	}
	prefix := `{"door":"browser","profile":"` + profileA + `"`
	for _, body := range []string{
		prefix + `}`, prefix + `,"via":null}`, prefix + `,"via":"direct"}`, prefix + `,"via":"missing"}`,
		prefix + `,"via":"stop","via":""}`, prefix + `,"via":"stop","Via":""}`,
		prefix + `,"via":"other","proxy":{"name":"other","kind":"http","host":"ok.example","host":"other.example","port":80}}`,
		prefix + `,"via":"stop","port":18110}`, prefix + `,"via":"stop"}{}`,
		prefix + `,"via":"other","proxy":{"name":"other","kind":"http","host":"bad\r\n` + password + `","port":80}}`,
		prefix + `,"via":"other","proxy":{"name":"other","kind":"http","host":"ok.example","port":80,"user":"name","password":"bad\n` + password + `"}}`,
	} {
		bindingRequest(t, w.router, "PUT", "/binding", body, 400)
	}
	if err := os.WriteFile(w.path+".last-port", []byte(strconv.Itoa(lastProfilePort)), 0600); err != nil {
		t.Fatal(err)
	}
	bindingRequest(t, w.router, "PUT", "/binding", prefix+`,"via":"stop"}`, 400)
	if after, _ := os.ReadFile(w.path); string(before) != string(after) {
		t.Fatal("failed save changed settings")
	}
	for _, b := range []binding{{"browser", profileA, "missing", firstProfilePort}, {"workspace", profileA, "", 3128}, {"app", profileA, "", firstProfilePort}, {"browser", "../", "", firstProfilePort}, {"browser", profileA, "", firstProfilePort}} {
		settings := Settings{Version: 1, Rules: []Rule{restDirect}, Bindings: []binding{{"browser", profileA, "", firstProfilePort}, b}}
		data, _ := json.Marshal(settings)
		broken := start(t, string(data))
		if broken.status().Ready {
			t.Fatal("invalid binding accepted", b)
		}
		bindingRequest(t, broken.router, "GET", get, "", 400)
	}
}
