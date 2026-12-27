package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// theDoor answers what a program asks of an HTTP proxy: CONNECT for a line to a host, and whole addresses for plain HTTP.
type theDoor struct {
	router    *router
	from      door
	transport *http.Transport
}

func (r *router) openDoor(from door) http.Handler {
	d := &theDoor{router: r, from: from}
	d.transport = &http.Transport{
		// Each request gets a line of its own. A line that stays open would outlive a change of the rules.
		DisableKeepAlives:     true,
		DisableCompression:    true,
		ResponseHeaderTimeout: 10 * time.Minute,
		// Each short line of a header takes many times its size in memory, and any site can send ten megabytes of them.
		MaxResponseHeaderBytes: mostHeaders,
		DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
			host, port, err := splitGoal(address, "")
			if err != nil {
				return nil, err
			}
			line, err := d.line(ctx, host, port, "")
			if err != nil {
				return nil, err
			}
			return line, nil
		},
	}
	return d
}

// line opens a way to a host, and the router closes it when the rules send it elsewhere. The name is the one that a program
// said for a bare number, where it is known already.
func (d *theDoor) line(ctx context.Context, host string, port int, name string) (*keptLine, error) {
	conn, way, err := d.router.open(ctx, d.from, host, port)
	if err != nil {
		return nil, err
	}
	open := &tunnel{door: d.from.name, names: []string{host}, route: way, close: func() { conn.Close() }}
	if far, err := netip.ParseAddrPort(conn.RemoteAddr().String()); err == nil && way.proxy == nil {
		open.at = far.Addr()
	}
	if name != "" {
		open.names = append(open.names, name)
	}
	if !d.router.keep(open) {
		conn.Close()
		return nil, refuse("stopped", "The rules for the way out changed, so %s was not opened.", host)
	}
	return &keptLine{Conn: conn, router: d.router, open: open}, nil
}

type keptLine struct {
	net.Conn
	router *router
	open   *tunnel
	isLeft atomic.Bool
}

func (k *keptLine) CloseWrite() error { return closeWrite(k.Conn) }

// leave is for when the program is done. What is still coming may come, but silence doesn't last for ever.
func (k *keptLine) leave() {
	closeWrite(k.Conn)
	k.isLeft.Store(true)
	k.SetReadDeadline(time.Now().Add(k.router.forgotten))
}

func (k *keptLine) Read(into []byte) (int, error) {
	if k.isLeft.Load() {
		k.SetReadDeadline(time.Now().Add(k.router.forgotten))
	}
	return k.Conn.Read(into)
}

// Write doesn't wait for ever for a far side that takes nothing more, because the program may be gone long ago.
func (k *keptLine) Write(from []byte) (int, error) {
	k.SetWriteDeadline(time.Now().Add(k.router.forgotten))
	return k.Conn.Write(from)
}

func (k *keptLine) Close() error {
	k.router.forget(k.open)
	return k.Conn.Close()
}

func splitGoal(goal, usualPort string) (string, int, error) {
	hostText, portText, err := net.SplitHostPort(goal)
	if err != nil {
		hostText, portText = goal, usualPort
	}
	host, err := readHost(hostText)
	port, notANumber := strconv.ParseUint(portText, 10, 16)
	if err != nil || notANumber != nil || port == 0 {
		return "", 0, refuse("no-address", "%q is no address that can be opened.", cut(goal))
	}
	return host, int(port), nil
}

func (d *theDoor) ServeHTTP(answer http.ResponseWriter, ask *http.Request) {
	switch {
	case ask.Method == http.MethodConnect:
		d.connect(answer, ask)
	case ask.URL.IsAbs() && ask.URL.Scheme == "http":
		d.forward(answer, ask)
	default:
		d.say(answer, "", refuse("no-address", "This is the way out of Nyx. It opens whole addresses only."))
	}
}

// say tells a program why its address stays closed: a status, a word in a header, and a sentence.
func (d *theDoor) say(answer http.ResponseWriter, host string, err error) {
	why := asRefusal(err, host)
	if host != "" {
		d.router.noteRefused(d.from, host, why)
		log.Printf("%s: %s was not opened (%s)", d.from.name, host, why.reason)
	}
	answer.Header().Set("X-Nyx-Way-Out", why.reason)
	answer.Header().Set("Content-Type", "text/plain; charset=utf-8")
	answer.WriteHeader(why.status)
	io.WriteString(answer, why.words+"\n")
}

func asRefusal(err error, host string) *refusal {
	var why *refusal
	if errors.As(err, &why) {
		return why
	}
	return refuse("unreachable", "%s didn't answer.", host)
}

// These speak only about the one line to this router, and don't travel on (RFC 9110, 7.6.1).
var onlyForThisLine = []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"}

func dropOnlyForThisLine(headers http.Header) {
	for _, names := range headers.Values("Connection") {
		for _, name := range strings.Split(names, ",") {
			headers.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range onlyForThisLine {
		headers.Del(name)
	}
}

func (d *theDoor) forward(answer http.ResponseWriter, ask *http.Request) {
	host, port, err := splitGoal(ask.URL.Host, "80")
	if err != nil {
		d.say(answer, cut(ask.URL.Hostname()), err)
		return
	}
	out := ask.Clone(ask.Context())
	out.RequestURI = ""
	out.URL.Host = net.JoinHostPort(host, strconv.Itoa(port))
	out.Host = ask.URL.Host
	out.URL.User = nil
	dropOnlyForThisLine(out.Header)
	if _, isThere := out.Header["User-Agent"]; !isThere {
		// Go would put its own name there.
		out.Header.Set("User-Agent", "")
	}
	got, err := d.transport.RoundTrip(out)
	if err != nil {
		d.say(answer, host, err)
		return
	}
	defer got.Body.Close()
	dropOnlyForThisLine(got.Header)
	for name, values := range got.Header {
		answer.Header()[name] = values
	}
	answer.WriteHeader(got.StatusCode)
	control := http.NewResponseController(answer)
	control.Flush()
	// A long answer doesn't keep its headers in memory.
	clear(answer.Header())
	clear(got.Header)
	clear(out.Header)
	clear(ask.Header)
	piece := make([]byte, 32<<10)
	for {
		count, err := got.Body.Read(piece)
		if count > 0 {
			if _, err := answer.Write(piece[:count]); err != nil {
				return
			}
			// A model that answers word by word stays word by word.
			control.Flush()
		}
		if err == io.EOF {
			return
		}
		if err != nil {
			// Half a page must not look like a whole one.
			panic(http.ErrAbortHandler)
		}
	}
}

func (d *theDoor) connect(answer http.ResponseWriter, ask *http.Request) {
	// The line may stay open for days, and nothing in here is needed.
	clear(ask.Header)
	host, port, err := splitGoal(ask.Host, "")
	if err != nil {
		d.say(answer, cut(ask.Host), err)
		return
	}
	// A bare number says nothing about the site behind it, so its line opens only after the program said the name.
	parsedAddr, notANumber := netip.ParseAddr(host)
	waitsForName := notANumber == nil && d.router.hasRules()
	var far *keptLine
	if waitsForName {
		_, err = d.router.decide(d.from, host)
	} else {
		far, err = d.line(ask.Context(), host, port, "")
	}
	if err != nil {
		d.say(answer, host, err)
		return
	}
	near, early, err := http.NewResponseController(answer).Hijack()
	if err != nil {
		if far != nil {
			far.Close()
		}
		return
	}
	defer near.Close()
	near.SetDeadline(time.Time{})
	if _, err := io.WriteString(near, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
		if far != nil {
			far.Close()
		}
		return
	}
	from := &readAhead{Conn: near, reader: early.Reader}
	var first []byte
	var name string
	if waitsForName {
		local := d.from.mayBeInside && isInside(parsedAddr)
		// Only a private service configured by the owner may wait for a greeting.
		patience := time.Duration(0)
		if local && !slices.Contains(d.router.webPorts, port) {
			patience = time.Second
		}
		near.SetReadDeadline(time.Now().Add(speakTime))
		first, name, err = d.checkedFirstWords(from, host, patience)
		near.SetReadDeadline(time.Time{})
		if err == nil && !local && name == "" {
			err = refuse("other-name", "A public address needs a site name while routing rules apply.")
		}
		if err == nil {
			// The server ends the request's own time once its line was taken, so this has another one.
			ctx, cancel := context.WithTimeout(context.Background(), proxyTime)
			far, err = d.line(ctx, host, port, name)
			cancel()
		}
		if err != nil {
			d.note(host, err)
			return
		}
	}
	defer far.Close()
	done := passBack(near, far)
	if len(first) == 0 {
		first, name, err = d.checkedFirstWords(from, host, 0)
		if err == nil && name != "" && !d.router.addName(far.open, name) {
			err = refuse("stopped", "The rules for the way out changed, so %s was closed.", host)
		}
		if err != nil {
			d.note(host, err)
			far.Close()
			near.Close()
			<-done
			return
		}
	}
	// A named CONNECT is not proof that the stream is for that site.
	if d.router.hasRules() && name == "" && len(first) > 0 &&
		(first[0] == 22 || slices.Contains(d.router.webPorts, port)) &&
		!(d.from.mayBeInside && (isLocalName(host) || parsedAddr.IsValid() && isInside(parsedAddr))) {
		err = refuse("other-name", "The site did not identify itself.")
		d.note(host, err)
	} else if isPlainRequest(first) {
		err = forwardOneRequest(first, from, far)
	} else if _, err = far.Write(first); err == nil {
		_, err = io.Copy(far, from)
	}
	if err != nil {
		// The program is gone, or the far side takes nothing more. Nobody waits for the rest.
		far.Close()
	} else {
		far.leave()
	}
	<-done
}

// passBack gives everything that the far side says to the program.
func passBack(near net.Conn, far *keptLine) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		if _, err := io.Copy(near, far); err != nil {
			near.Close()
			return
		}
		closeWrite(near)
		// The other side is done. A program that still says nothing after a while has forgotten its line.
		time.AfterFunc(far.router.forgotten, func() { near.Close() })
	}()
	return done
}

// note keeps a refusal that came after the line was promised, when no status can tell the program any more.
func (d *theDoor) note(host string, err error) {
	var why *refusal
	if errors.As(err, &why) {
		d.router.noteRefused(d.from, host, why)
		log.Printf("%s: %s was closed again (%s)", d.from.name, host, why.reason)
	}
}

// checkedFirstWords gives what a program said first, and the name in it where that name is a clear one.
func (d *theDoor) checkedFirstWords(from net.Conn, host string, patience time.Duration) ([]byte, string, error) {
	first, said, err := firstWords(from, patience)
	if err != nil || said == "" {
		return first, "", err
	}
	name, err := readHost(said)
	if err != nil {
		return nil, "", refuse("other-name", "A program said a site name that isn't clear, so its line was closed.")
	}
	return first, name, d.mustGoTheSameWay(host, name)
}

// mustGoTheSameWay looks at the name that a program says inside its line. A program that asks for a bare address, or for
// one name while it means another, would otherwise get past a rule and show a site the wrong address.
func (d *theDoor) mustGoTheSameWay(host, inside string) error {
	outer, err := d.router.decide(d.from, host)
	if err != nil {
		return err
	}
	inner, err := d.router.decide(d.from, inside)
	if err != nil {
		return err
	}
	if !inner.isSame(outer) {
		return refuse("other-name", "A program asked for %s and meant %s, which goes another way. So it was closed.", host, inside)
	}
	return nil
}

const (
	mostFirstWords = 64 << 10
	mostHeaders    = 16 << 10
	speakTime      = 30 * time.Second
)

var errEnough = errors.New("enough")

// firstWords waits for what the program says first and finds the name of the site in it. Programs that let the other side
// speak first, such as mail, are not kept waiting: that side is passed on meanwhile, or the patience ends.
func firstWords(from net.Conn, patience time.Duration) (first []byte, name string, err error) {
	if patience > 0 {
		from.SetReadDeadline(time.Now().Add(patience))
		defer from.SetReadDeadline(time.Time{})
	}
	piece := make([]byte, 16<<10)
	count, err := from.Read(piece)
	if count == 0 {
		if err == io.EOF || patience > 0 && errors.Is(err, os.ErrDeadlineExceeded) {
			err = nil
		}
		return nil, "", err
	}
	first = slices.Clone(piece[:count])
	from.SetReadDeadline(time.Now().Add(20 * time.Second))
	defer from.SetReadDeadline(time.Time{})
	if first[0] == 22 {
		// The start of an encrypted line. Go's own reader understands it, also when it comes in pieces.
		listener := &listener{Conn: from, heard: first}
		listener.next = bytes.NewReader(first)
		seen := false
		tls.Server(listener, &tls.Config{GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			seen, name = true, hello.ServerName
			return nil, errEnough
		}}).Handshake()
		if !seen {
			return nil, "", refuse("other-name", "A program said something that isn't clear, so its line was closed.")
		}
		return listener.heard, name, nil
	}
	var readErr error
	for isPlainRequest(first) && !hasWholeHead(first) && len(first) < mostFirstWords {
		count, err := from.Read(piece)
		first = append(first, piece[:count]...)
		if err != nil {
			readErr = err
			break
		}
	}
	if !isPlainRequest(first) {
		return first, "", nil
	}
	if readErr != nil || !hasWholeHead(first) || !bytes.Contains(first, []byte("\n")) {
		return nil, "", refuse("other-name", "A program said something that isn't clear, so its line was closed.")
	}
	ask, err := http.ReadRequest(bufio.NewReader(bytes.NewReader(first)))
	if err != nil || ask.ProtoMajor != 1 || ask.Host == "" || ask.Method == http.MethodConnect || !strings.HasPrefix(ask.RequestURI, "/") || ask.URL.IsAbs() || ask.Header.Get("Upgrade") != "" {
		// It is a request, and which site it means can't be seen.
		return nil, "", refuse("other-name", "A program said something that isn't clear, so its line was closed.")
	}
	name = ask.Host
	if host, _, err := net.SplitHostPort(name); err == nil {
		name = host
	}
	return first, name, nil
}

// Forward one framed request, never an unchecked stream of subsequent HTTP requests.
// Re-encode through the same parser that selected the destination.
func forwardOneRequest(first []byte, from io.Reader, far io.Writer) error {
	request, err := http.ReadRequest(bufio.NewReader(io.MultiReader(bytes.NewReader(first), from)))
	if err != nil {
		return err
	}
	dropOnlyForThisLine(request.Header)
	request.Close = true
	return request.Write(far)
}

// aRequest is the first line of a plain request, or what may still become one. Any word can be a method, and words like
// these also begin what other programs say, such as "NICK nyx". Only the end of the line tells.
var aRequest = regexp.MustCompile(`^(?:\r?\n)*[!#$%&'*+.^_\x60|~0-9A-Za-z-]{1,32}(?: (?:[^\r\n]*$|[^\r\n]* HTTP/[^\r\n]*\r?(?:\n|$))|$)`)

func isPlainRequest(first []byte) bool { return aRequest.Match(first) }

func hasWholeHead(first []byte) bool {
	return bytes.Contains(first, []byte("\r\n\r\n")) || bytes.Contains(first, []byte("\n\n"))
}

// listener lets Go's reader hear the start of a line, writes down what it heard, and never answers.
type listener struct {
	net.Conn
	next  io.Reader
	heard []byte
}

func (l *listener) Read(into []byte) (int, error) {
	if count, err := l.next.Read(into); err == nil {
		return count, nil
	}
	if len(l.heard) > mostFirstWords {
		return 0, errEnough
	}
	count, err := l.Conn.Read(into)
	l.heard = append(l.heard, into[:count]...)
	return count, err
}
func (l *listener) Write(from []byte) (int, error) { return len(from), nil }
func (l *listener) Close() error                   { return nil }
