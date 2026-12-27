package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// refusal is why something was not opened. The reason is one word for a program, and the words are for a person. No
// password and no path ever stands in it.
type refusal struct {
	reason string
	status int
	words  string
}

func (r *refusal) Error() string { return r.words }

func refuse(reason string, words string, args ...any) *refusal {
	return &refusal{reason: reason, status: statusOf[reason], words: fmt.Sprintf(words, args...)}
}

// A status of its own for each reason, because the programs that go through here often see nothing else.
var statusOf = map[string]int{
	"not-set-up":    http.StatusServiceUnavailable,
	"stopped":       http.StatusForbidden,
	"inside":        http.StatusForbidden,
	"no-address":    http.StatusBadRequest,
	"other-name":    http.StatusForbidden,
	"proxy-down":    http.StatusBadGateway,
	"proxy-sign-in": http.StatusNetworkAuthenticationRequired,
	"proxy-refused": http.StatusGatewayTimeout,
	"proxy-silent":  http.StatusGatewayTimeout,
	"unreachable":   http.StatusGatewayTimeout,
}

var insideNetworks = func() (networks []netip.Prefix) {
	for _, text := range strings.Fields(`0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24
		192.168.0.0/16 198.18.0.0/15 224.0.0.0/3 168.63.129.16/32 ::/96 ::ffff:0:0:0/96 64:ff9b:1::/48 fc00::/7 fe80::/10 ff00::/8`) {
		networks = append(networks, netip.MustParsePrefix(text))
	}
	return networks
}()

// isInside knows the addresses of the server itself, of a home or company network, and of a hosting company's own services.
func isInside(ip netip.Addr) bool {
	original := ip.WithZone("")
	ip = meantBy(ip)
	for _, network := range insideNetworks {
		if network.Contains(ip) || network.Contains(original) {
			return true
		}
	}
	return false
}

// isHostersOwn is where a hosting company keeps the keys of a server. No door ever leads there.
func isHostersOwn(ip netip.Addr) bool {
	ip = meantBy(ip)
	return netip.MustParsePrefix("169.254.0.0/16").Contains(ip) || ip == netip.MustParseAddr("168.63.129.16") ||
		ip == netip.MustParseAddr("100.100.100.200") || netip.MustParsePrefix("fd00:ec2::/32").Contains(ip) || ip == netip.MustParseAddr("fd20:ce::254")
}

// meantBy gives the IPv4 address that some IPv6 addresses stand for.
func meantBy(ip netip.Addr) netip.Addr {
	ip = ip.Unmap().WithZone("")
	if ip.Is6() {
		raw := ip.As16()
		if raw[0] == 0x20 && raw[1] == 0x02 {
			return netip.AddrFrom4([4]byte(raw[2:6]))
		}
		if netip.MustParsePrefix("64:ff9b::/96").Contains(ip) || netip.MustParsePrefix("64:ff9b:1::/48").Contains(ip) {
			return netip.AddrFrom4([4]byte(raw[12:16]))
		}
		if netip.MustParsePrefix("::/96").Contains(ip) || netip.MustParsePrefix("::ffff:0:0:0/96").Contains(ip) {
			return netip.AddrFrom4([4]byte(raw[12:16]))
		}
	}
	return ip
}

// isLocalName knows names that mean something only inside a network, such as "nas" or "printer.local".
func isLocalName(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	if !strings.Contains(host, ".") {
		return true
	}
	for _, end := range []string{"localhost", "local", "internal", "lan", "home", "intranet", "home.arpa"} {
		if strings.HasSuffix(host, "."+end) {
			return true
		}
	}
	return false
}

const (
	dialTime  = 15 * time.Second
	proxyTime = 25 * time.Second
)

func leadsInside(host string) error {
	return refuse("inside", "%s leads into a private network, so it wasn't opened.", host)
}

// dialDirect opens an address from this server itself. What was checked is the address that is connected to, and not
// what the name led to a moment before.
func dialDirect(ctx context.Context, host string, port int, check func(netip.AddrPort) error) (net.Conn, error) {
	// A name can have several addresses, and two of them can be tried at once.
	var mu sync.Mutex
	var met error
	dialer := net.Dialer{Timeout: dialTime, Control: func(_, address string, _ syscall.RawConn) error {
		at, err := netip.ParseAddrPort(address)
		if err != nil {
			err = leadsInside(host)
		} else {
			err = check(at)
		}
		if err != nil {
			mu.Lock()
			met = err
			mu.Unlock()
		}
		return err
	}}
	conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err == nil {
		return conn, nil
	}
	mu.Lock()
	defer mu.Unlock()
	if met != nil {
		return nil, met
	}
	var unknown *net.DNSError
	if errors.As(err, &unknown) && unknown.IsNotFound {
		return nil, refuse("unreachable", "Nobody knows the address %s.", host)
	}
	return nil, refuse("unreachable", "%s can't be reached.", host)
}

// dialProxy opens an address through a proxy. The proxy looks the name up, so not even the question for it leaves from here.
func dialProxy(ctx context.Context, proxy *Proxy, host string, port int) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, proxyTime)
	defer cancel()
	down := func() error {
		return refuse("proxy-down", "The proxy %q can't be reached, so %s was not opened. Nothing went out another way.", proxy.Name, host)
	}
	proxyDialer := &net.Dialer{
		Timeout: dialTime,
		Control: func(_, address string, _ syscall.RawConn) error {
			at, err := netip.ParseAddrPort(address)
			if err != nil || isHostersOwn(at.Addr()) {
				return leadsInside(proxy.Host)
			}
			return nil
		},
	}
	conn, err := proxyDialer.DialContext(ctx, "tcp", net.JoinHostPort(proxy.Host, strconv.Itoa(proxy.Port)))
	if err != nil {
		return nil, down()
	}
	// Whoever stops waiting ends the talk with the proxy too.
	stopWatching := context.AfterFunc(ctx, func() { conn.SetDeadline(time.Unix(1, 0)) })
	if proxy.Kind == "https" {
		secure := tls.Client(conn, &tls.Config{ServerName: proxy.Host, NextProtos: []string{"http/1.1"}})
		if err := secure.HandshakeContext(ctx); err != nil {
			conn.Close()
			return nil, refuse("proxy-down", "The proxy %q has no certificate that can be trusted, so %s was not opened. Nothing went out another way.", proxy.Name, host)
		}
		conn = secure
	}
	// From here on the proxy is there. If it says nothing now, that is most often about the site.
	var opened net.Conn
	if proxy.Kind == "socks5" {
		opened, err = askSocks(conn, proxy, host, port)
	} else {
		opened, err = askConnect(conn, proxy, host, port)
	}
	if !stopWatching() && err == nil {
		err = ctx.Err()
	}
	if err != nil {
		conn.Close()
		var known *refusal
		if errors.As(err, &known) {
			return nil, known
		}
		var late net.Error
		if errors.As(err, &late) && late.Timeout() || errors.Is(err, context.DeadlineExceeded) {
			return nil, refuse("proxy-silent", "The proxy %q didn't say in time whether it can open %s. Nothing went out another way.", proxy.Name, host)
		}
		return nil, down()
	}
	return opened, nil
}

func signInRefused(proxy *Proxy, host string) error {
	return refuse("proxy-sign-in", "The proxy %q didn't accept its user name and password, so %s was not opened. Nothing went out another way.", proxy.Name, host)
}

func targetRefused(proxy *Proxy, host string) error {
	return refuse("proxy-refused", "The proxy %q didn't open %s. Nothing went out another way.", proxy.Name, host)
}

// readAhead is a connection of which a piece was already read.
type readAhead struct {
	net.Conn
	reader io.Reader
}

func (r *readAhead) Read(into []byte) (int, error) { return r.reader.Read(into) }
func (r *readAhead) CloseWrite() error             { return closeWrite(r.Conn) }

func closeWrite(conn net.Conn) error {
	if half, ok := conn.(interface{ CloseWrite() error }); ok {
		return half.CloseWrite()
	}
	return conn.Close()
}

func askConnect(conn net.Conn, proxy *Proxy, host string, port int) (net.Conn, error) {
	goal := net.JoinHostPort(host, strconv.Itoa(port))
	ask := "CONNECT " + goal + " HTTP/1.1\r\nHost: " + goal + "\r\n"
	if proxy.User != "" || proxy.Password != "" {
		ask += "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(proxy.User+":"+proxy.Password)) + "\r\n"
	}
	if _, err := io.WriteString(conn, ask+"\r\n"); err != nil {
		return nil, err
	}
	limited := io.LimitReader(conn, mostHeaders)
	reader := bufio.NewReader(limited)
	answer, err := http.ReadResponse(reader, &http.Request{Method: http.MethodConnect})
	if err != nil {
		return nil, err
	}
	switch {
	case answer.StatusCode == http.StatusProxyAuthRequired || answer.StatusCode == http.StatusUnauthorized:
		return nil, signInRefused(proxy, host)
	case answer.StatusCode < 200 || answer.StatusCode > 299:
		return nil, targetRefused(proxy, host)
	}
	if buffered := reader.Buffered(); buffered > 0 {
		early := make([]byte, buffered)
		if _, err := io.ReadFull(reader, early); err != nil {
			return nil, err
		}
		return &readAhead{Conn: conn, reader: io.MultiReader(bytes.NewReader(early), conn)}, nil
	}
	return conn, nil
}

// askSocks speaks SOCKS5 (RFC 1928, and RFC 1929 for the sign-in).
func askSocks(conn net.Conn, proxy *Proxy, host string, port int) (net.Conn, error) {
	hasSignIn := proxy.User != "" || proxy.Password != ""
	methods := []byte{5, 1, 0}
	if hasSignIn {
		methods = []byte{5, 2, 0, 2}
	}
	if _, err := conn.Write(methods); err != nil {
		return nil, err
	}
	var two [2]byte
	if _, err := io.ReadFull(conn, two[:]); err != nil {
		return nil, err
	}
	if two[0] != 5 {
		return nil, errors.New("this is no SOCKS5 proxy")
	}
	switch {
	case two[1] == 2 && hasSignIn:
		message := append([]byte{1, byte(len(proxy.User))}, proxy.User...)
		message = append(append(message, byte(len(proxy.Password))), proxy.Password...)
		if _, err := conn.Write(message); err != nil {
			return nil, err
		}
		if _, err := io.ReadFull(conn, two[:]); err != nil {
			return nil, err
		}
		if two[1] != 0 {
			return nil, signInRefused(proxy, host)
		}
	case two[1] != 0:
		return nil, signInRefused(proxy, host)
	}

	ask := []byte{5, 1, 0}
	if ip, err := netip.ParseAddr(host); err != nil {
		ask = append(append(ask, 3, byte(len(host))), host...)
	} else if ip.Is4() {
		ask = append(append(ask, 1), ip.AsSlice()...)
	} else {
		ask = append(append(ask, 4), ip.AsSlice()...)
	}
	if _, err := conn.Write(append(ask, byte(port>>8), byte(port))); err != nil {
		return nil, err
	}
	var head [4]byte
	if _, err := io.ReadFull(conn, head[:]); err != nil {
		return nil, err
	}
	if head[0] != 5 {
		return nil, errors.New("this is no SOCKS5 proxy")
	}
	if head[1] != 0 {
		return nil, targetRefused(proxy, host)
	}
	// Where the proxy says that it sits. Nobody needs it, and it has to be read.
	length := 0
	switch head[3] {
	case 1:
		length = 4
	case 4:
		length = 16
	case 3:
		var one [1]byte
		if _, err := io.ReadFull(conn, one[:]); err != nil {
			return nil, err
		}
		length = int(one[0])
	default:
		return nil, errors.New("this is no SOCKS5 proxy")
	}
	if _, err := io.CopyN(io.Discard, conn, int64(length)+2); err != nil {
		return nil, err
	}
	return conn, nil
}
