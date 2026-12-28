// The way out of Nyx: a small program that her containers have to go through to reach the internet. It sends each site the
// way that the owner's rules say, directly or through a proxy, and when a proxy is down, what belongs to it stands still.
//
//	nyx-egress                   runs the router
//	nyx-egress health            ends with 0 while the router answers
//	nyx-egress begin             gives a new router its first settings: every site directly
//	nyx-egress begin <what>      reads the line of a proxy from the input, and sends "ai", "browser" or "all" through it
//	nyx-egress try <way>         says which address a site sees, on a way such as "direct"
//	nyx-egress show              says how it is, in a few lines
//	nyx-egress ways              names the proxies
//	nyx-egress reset             puts the settings aside and keeps them in a second file, so that a new begin is possible
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

func env(name, otherwise string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return otherwise
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	socket := env("NYX_EGRESS_SOCKET", "/run/nyx-egress/router.sock")
	if len(os.Args) == 1 {
		if err := run(socket); err != nil {
			log.Fatal(err)
		}
		return
	}
	err := becomeUser()
	if err == nil {
		err = command(socket, os.Args[1], os.Args[2:])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func command(socket, name string, words []string) error {
	switch {
	case name == "health":
		return ask(socket, http.MethodGet, "/status", nil, nil)
	case name == "show":
		return show(socket)
	case name == "ways":
		var now status
		err := ask(socket, http.MethodGet, "/status", nil, &now)
		for _, proxy := range now.Proxies {
			fmt.Println(proxy.Name)
		}
		return err
	case name == "try" && len(words) == 1:
		var seen tried
		if err := ask(socket, http.MethodPost, "/try?via="+url.QueryEscape(words[0]), nil, &seen); err != nil {
			return err
		}
		fmt.Println(strings.TrimSpace(seen.Address + " " + seen.Country))
		return nil
	case name == "begin":
		return begin(socket, words)
	case name == "reset":
		return ask(socket, http.MethodPost, "/reset", nil, nil)
	}
	return errors.New("Usage: nyx-egress [health | show | ways | try <way> | begin [ai|browser|all] | reset]")
}

// restDirect is the last rule of most owners. Without it, what no other rule names stays closed.
var restDirect = Rule{To: []string{"*"}, Via: direct}

// Fields arrive on stdin, never in the process list. No URL quoting or delimiter guessing.
func readProxyFields(input io.Reader) (wantedProxy, error) {
	const limit = 2048
	data, err := io.ReadAll(io.LimitReader(input, limit+1))
	invalid := errors.New("Invalid proxy fields. Check the protocol, host, port and credentials.")
	if err != nil || len(data) > limit || !utf8.Valid(data) || bytes.ContainsAny(data, "\x00\r") {
		return wantedProxy{}, invalid
	}
	fields := strings.Split(string(data), "\n")
	if len(fields) != 6 || fields[5] != "" {
		return wantedProxy{}, invalid
	}
	host, err := readHost(fields[1])
	port, badPort := strconv.ParseUint(fields[2], 10, 16)
	if fields[0] != "socks5" && (fields[0] != "http" && fields[0] != "https" || strings.Contains(fields[3], ":")) {
		return wantedProxy{}, invalid
	}
	if err != nil || badPort != nil || port == 0 || (fields[3] == "" && fields[4] != "") {
		return wantedProxy{}, invalid
	}
	return wantedProxy{Name: "proxy", Kind: fields[0], Host: host, Port: int(port), User: &fields[3], Password: &fields[4]}, nil
}

// begin is for the command on the server. After that, the owner changes everything in the app.
func begin(socket string, words []string) error {
	var now status
	if err := ask(socket, http.MethodGet, "/status", nil, &now); err != nil {
		return err
	}
	if len(words) == 0 {
		// Only a new router. Settings that can't be read are the owner's, and to put them aside would open every way.
		if now.Problem != errNotSetUp.Error() {
			return nil
		}
		return ask(socket, http.MethodPut, "/settings", wantedSettings{Rules: []Rule{restDirect}}, nil)
	}
	if !now.Ready && now.Problem != errNotSetUp.Error() {
		return errors.New("The settings of the way out can't be read, so nothing goes out and nothing was changed. To begin again, run: nyx egress reset")
	}
	if len(now.Proxies) > 0 {
		return errors.New("There is a proxy already. Change it in the app, under Settings, Network and proxies.")
	}
	rules := map[string][]Rule{
		"ai":      {{To: []string{"preset:ai"}, Via: "proxy"}, restDirect},
		"browser": {{To: []string{"preset:ai"}, Via: "proxy"}, {From: []string{"browser"}, To: []string{"*"}, Via: "proxy"}, restDirect},
		"all":     {{To: []string{"*"}, Via: "proxy"}},
	}[words[0]]
	if rules == nil {
		return errors.New("Say what goes through the proxy: ai, browser or all.")
	}
	if len(words) == 2 && words[1] == "--fields" {
		proxy, err := readProxyFields(os.Stdin)
		if err != nil {
			return err
		}
		return ask(socket, http.MethodPut, "/settings", wantedSettings{Proxies: []wantedProxy{proxy}, Rules: rules}, nil)
	}
	if len(words) != 1 {
		return errors.New("Invalid proxy options.")
	}
	line, err := bufio.NewReader(io.LimitReader(os.Stdin, 4096)).ReadString('\n')
	if err != nil && err != io.EOF {
		return err
	}
	return ask(socket, http.MethodPut, "/settings", wantedSettings{Proxies: []wantedProxy{{Name: "proxy", Line: strings.TrimSpace(line)}}, Rules: rules}, nil)
}

func show(socket string) error {
	var now status
	if err := ask(socket, http.MethodGet, "/status", nil, &now); err != nil {
		return err
	}
	if !now.Ready {
		fmt.Printf("Nothing goes out: %s.\n", now.Problem)
		if now.Problem != errNotSetUp.Error() {
			fmt.Println("To begin again with new settings, run: nyx egress reset")
		}
		return nil
	}
	for _, proxy := range now.Proxies {
		how := "not used yet"
		if proxy.Health != nil && proxy.Health.Works {
			how = "works"
		} else if proxy.Health != nil {
			how = "down since " + proxy.Health.Since.Format("Jan 2 15:04 UTC") + ", so what belongs to it stands still"
		}
		fmt.Printf("  %s (%s): %s\n", proxy.Name, proxy.Host, how)
	}
	for _, rule := range now.Rules {
		from := ""
		if len(rule.From) > 0 {
			from = strings.Join(rule.From, ", ") + " to "
		}
		fmt.Printf("  %s%s: %s\n", from, strings.Join(rule.To, ", "), rule.Via)
	}
	return nil
}

// ask talks to the running router. The answer goes into what is given for it.
func ask(socket, method, path string, body, into any) error {
	client := http.Client{Timeout: time.Minute, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	text, err := json.Marshal(body)
	if err != nil {
		return err
	}
	request, err := http.NewRequest(method, "http://router"+path, bytes.NewReader(text))
	if err != nil {
		return err
	}
	answer, err := client.Do(request)
	if err != nil {
		return errors.New("The way out doesn't answer.")
	}
	defer answer.Body.Close()
	reader := json.NewDecoder(io.LimitReader(answer.Body, 4<<20))
	if answer.StatusCode != http.StatusOK {
		var no struct{ Error string }
		reader.Decode(&no)
		return errors.New(no.Error)
	}
	if into == nil {
		return nil
	}
	return reader.Decode(into)
}

type listening struct {
	from door
	net.Listener
}

// openListeners reads "workspace=door-workspace:3128, owner=door-app:3129". The name of a door is an address of its own in
// the network of one container, so a program can't pretend to come from another one.
func openListeners(text string) (all []listening, names []string, err error) {
	for _, part := range strings.Split(text, ",") {
		name, address, found := strings.Cut(strings.TrimSpace(part), "=")
		if !found || !aName.MatchString(name) {
			return nil, nil, fmt.Errorf("%q is no door", part)
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, nil, err
		}
		found4, err := net.DefaultResolver.LookupNetIP(context.Background(), "ip4", host)
		if err != nil || len(found4) != 1 || found4[0].Unmap().IsUnspecified() {
			return nil, nil, fmt.Errorf("the door %q needs exactly one address of its own, and %q isn't that", name, host)
		}
		listener, err := net.Listen("tcp", net.JoinHostPort(found4[0].Unmap().String(), port))
		if err != nil {
			return nil, nil, err
		}
		all = append(all, listening{door{name: name, mayBeInside: name == "owner"}, listener})
		names = append(names, name)
	}
	return all, names, nil
}

// mostLines is how many lines each door has at once. One container that opens more only makes itself wait.
const mostLines = 256

type crowded struct {
	net.Listener
	places chan struct{}
}

func (c *crowded) Accept() (net.Conn, error) {
	c.places <- struct{}{}
	conn, err := c.Listener.Accept()
	if err != nil {
		<-c.places
		return nil, err
	}
	return &guest{Conn: conn, leave: sync.OnceFunc(func() { <-c.places })}, nil
}

type guest struct {
	net.Conn
	leave func()
}

func (g *guest) CloseWrite() error { return closeWrite(g.Conn) }
func (g *guest) Close() error {
	defer g.leave()
	return g.Conn.Close()
}

func run(socket string) error {
	umask := syscall.Umask(0o077)
	defer syscall.Umask(umask)
	path := env("NYX_EGRESS_SETTINGS", "/data/egress/settings.json")
	if err := giveFolders(filepath.Dir(path), filepath.Dir(socket)); err != nil {
		return err
	}
	if err := becomeUser(); err != nil {
		return err
	}
	doors, names, err := openListeners(env("NYX_EGRESS_DOORS", "app=127.0.0.1:3128, owner=127.0.0.1:3129"))
	if err != nil {
		return err
	}
	router := newRouter(path, names)
	router.tryURL = env("NYX_EGRESS_TRY", "https://www.cloudflare.com/cdn-cgi/trace")
	if router.checkHost, router.checkPort, err = splitURLHost(router.tryURL); err != nil {
		return err
	}
	for _, text := range strings.Fields(os.Getenv("NYX_SERVER_ADDRESSES")) {
		if ip, err := netip.ParseAddr(text); err == nil {
			router.server = append(router.server, ip.Unmap())
		}
	}
	if router.problem != nil {
		log.Printf("Nothing goes out: %v.", router.problem)
	}

	os.Remove(socket)
	controls, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	// The folder decides who gets here. It belongs to the group of the app.
	if err := os.Chmod(socket, 0o660); err != nil {
		return err
	}
	ctx, end := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer end()
	ended := make(chan error, len(doors)+1)
	serve := func(listener net.Listener, handler http.Handler) {
		server := &http.Server{Handler: handler, ReadHeaderTimeout: 30 * time.Second, IdleTimeout: 2 * time.Minute, MaxHeaderBytes: mostHeaders, ErrorLog: log.New(io.Discard, "", 0)}
		if err := server.Serve(listener); !errors.Is(err, net.ErrClosed) {
			ended <- err
		}
	}
	if err := router.restoreProfiles(doors, serve); err != nil {
		return err
	}
	defer router.closeProfiles()
	go serve(controls, router.control())
	for _, one := range doors {
		log.Printf("The door %q is open at %s.", one.from.name, one.Addr())
		go serve(&crowded{Listener: one, places: make(chan struct{}, mostLines)}, router.openDoor(one.from))
	}
	go router.watch(ctx)
	select {
	case <-ctx.Done():
		return nil
	case err := <-ended:
		return err
	}
}

// giveFolders gives the two folders to the user that the router runs as. In a container it starts as root only for this.
func giveFolders(settings, controls string) error {
	user, isRoot, err := whoToBecome()
	if err != nil || !isRoot {
		return err
	}
	app, err := strconv.Atoi(env("NYX_EGRESS_APP_GROUP", "10001"))
	if err != nil {
		return err
	}
	// Only the owner of a folder may set its rights, so root takes both back for that.
	for _, folder := range []struct {
		path  string
		group int
		mode  os.FileMode
	}{{settings, user, 0o700}, {controls, app, 0o750 | os.ModeSetgid}} {
		if err := errors.Join(os.Chown(folder.path, 0, 0), os.Chmod(folder.path, folder.mode), os.Chown(folder.path, user, folder.group)); err != nil {
			return err
		}
	}
	return nil
}

func whoToBecome() (user int, isRoot bool, err error) {
	if os.Getuid() != 0 || os.Getenv("NYX_EGRESS_USER") == "" {
		return 0, false, nil
	}
	user, err = strconv.Atoi(os.Getenv("NYX_EGRESS_USER"))
	return user, true, err
}

// becomeUser gives the rights of root away for good.
func becomeUser() error {
	user, isRoot, err := whoToBecome()
	if err != nil || !isRoot {
		return err
	}
	return errors.Join(syscall.Setgroups([]int{}), syscall.Setgid(user), syscall.Setuid(user))
}
