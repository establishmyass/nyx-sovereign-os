package egress

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

// UpstreamProxy defines an owner-configured SOCKS5 or HTTP CONNECT proxy (fail-closed if down).
type UpstreamProxy struct {
	Name     string `json:"name"`
	Kind     string `json:"kind"` // "socks5" | "http" | "https"
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user,omitempty"`
	Password string `json:"password,omitempty"` // resolved from Vault v4-PQ, never logged
}

// ScopeLease strictly limits a sandboxed Cairn or Coding worker to explicit approved targets.
type ScopeLease struct {
	TaskID         string    `json:"taskId"`
	Secret         string    `json:"-"`
	AllowedTargets []string  `json:"allowedTargets"` // hostnames, *.wildcards, IPs, or CIDRs
	AllowPrivate   bool      `json:"allowPrivate"`   // only true if owner explicitly approved a private lab CIDR/IP
	ViaProxy       string    `json:"viaProxy,omitempty"`
	ExpiresAt      time.Time `json:"expiresAt"`
}

// Router is Nyx's integrated, fail-closed HTTP CONNECT / HTTP proxy enforcing target allowlists,
// SSRF blocks, and Kokoro-inspired selective outbound routing for AI & high-risk traffic.
type Router struct {
	mu               sync.RWMutex
	ln               net.Listener
	srv              *http.Server
	smartLn          net.Listener
	smartSrv         *http.Server
	allLn            net.Listener
	allSrv           *http.Server
	browserLn        net.Listener
	browserSrv       *http.Server
	localProxySecret string
	store            *store.Store
	vault            *pqcrypto.Vault
	proxies          map[string]UpstreamProxy
	leases           map[string]ScopeLease
	outbound         OutboundPolicy
	policyErr        string // non-empty: the saved policy is unreadable and external dials are refused
	browserAuth      atomic.Bool
	testProbeURL     string
}

// ResolveLoopbackAddr fixes the dual-stack `localhost` bug: if a loopback name resolves to
// both 127.0.0.1 and ::1, deterministically choose 127.0.0.1 so listeners never fail on dual-stack /etc/hosts.
func ResolveLoopbackAddr(spec string) (string, error) {
	host, port, err := net.SplitHostPort(strings.TrimSpace(spec))
	if err != nil {
		return "", fmt.Errorf("egress: invalid listen address %q: %w", spec, err)
	}
	if strings.EqualFold(host, "localhost") {
		return net.JoinHostPort("127.0.0.1", port), nil
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if !ip.IsLoopback() {
			return "", fmt.Errorf("egress: listener must bind loopback only, got %q", host)
		}
		return net.JoinHostPort(ip.String(), port), nil
	}
	ips, err := net.DefaultResolver.LookupNetIP(context.Background(), "ip", host)
	if err != nil || len(ips) == 0 {
		return "", fmt.Errorf("egress: cannot resolve listener host %q", host)
	}
	for _, ip := range ips {
		if ip.IsLoopback() && ip.Is4() {
			return net.JoinHostPort(ip.String(), port), nil
		}
	}
	if ips[0].IsLoopback() {
		return net.JoinHostPort(ips[0].String(), port), nil
	}
	return "", fmt.Errorf("egress: listener host %q is not loopback", host)
}

// IsBlockedPrivateIP blocks loopback, RFC1918, link-local, CGNAT, cloud IMDS (169.254.169.254),
// reserved IPv4 blocks, NAT64/6to4/Teredo transition ranges, and multicast.
func IsBlockedPrivateIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	for _, cidr := range []string{
		"0.0.0.0/8",
		"100.64.0.0/10",
		"169.254.0.0/16",
		"192.0.0.0/24",
		"192.0.2.0/24",
		"198.18.0.0/15",
		"198.51.100.0/24",
		"203.0.113.0/24",
		"240.0.0.0/4",
		"64:ff9b::/96",
		"64:ff9b:1::/48",
		"2001::/32",
		"2001:2::/48",
		"2001:db8::/32",
		"2002::/16",
		"fd00:ec2::/32",
	} {
		if pfx, err := netip.ParsePrefix(cidr); err == nil && pfx.Contains(ip) {
			return true
		}
	}
	return false
}

func dialFirstReachable(ctx context.Context, network string, ips []netip.Addr, port int) (net.Conn, error) {
	d := &net.Dialer{Timeout: 15 * time.Second}
	var lastErr error
	pStr := strconv.Itoa(port)
	for _, ip := range ips {
		conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), pStr))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("egress: no dialable IP address")
	}
	return nil, lastErr
}

type halfCloser interface {
	CloseWrite() error
}

func tunnelHijackedConn(w http.ResponseWriter, upstream net.Conn) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, clientBuf, err := hj.Hijack()
	if err != nil {
		_ = upstream.Close()
		return
	}
	if _, err := io.WriteString(clientConn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		_ = clientConn.Close()
		_ = upstream.Close()
		return
	}
	var clientReader io.Reader = clientConn
	if clientBuf != nil && clientBuf.Reader != nil && clientBuf.Reader.Buffered() > 0 {
		clientReader = io.MultiReader(io.LimitReader(clientBuf.Reader, int64(clientBuf.Reader.Buffered())), clientConn)
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(upstream, clientReader)
		if hc, ok := upstream.(halfCloser); ok {
			_ = hc.CloseWrite()
		} else {
			_ = upstream.Close()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(clientConn, upstream)
		if hc, ok := clientConn.(halfCloser); ok {
			_ = hc.CloseWrite()
		} else {
			_ = clientConn.Close()
		}
	}()
	wg.Wait()
	_ = upstream.Close()
	_ = clientConn.Close()
}

// New starts the integrated fail-closed Target Egress Proxy on listenAddr (e.g. "localhost:0" or "127.0.0.1:18080").
func New(listenAddr string, st *store.Store) (*Router, error) {
	resolved, err := ResolveLoopbackAddr(listenAddr)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", resolved)
	if err != nil {
		return nil, err
	}
	smartLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = ln.Close()
		return nil, err
	}
	allLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = smartLn.Close()
		_ = ln.Close()
		return nil, err
	}
	browserLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = allLn.Close()
		_ = smartLn.Close()
		_ = ln.Close()
		return nil, err
	}
	localSecret, err := pqcrypto.RandomHex(24)
	if err != nil {
		_ = browserLn.Close()
		_ = allLn.Close()
		_ = smartLn.Close()
		_ = ln.Close()
		return nil, err
	}
	r := &Router{
		ln:               ln,
		smartLn:          smartLn,
		allLn:            allLn,
		browserLn:        browserLn,
		localProxySecret: localSecret,
		store:            st,
		proxies:          make(map[string]UpstreamProxy),
		leases:           make(map[string]ScopeLease),
		outbound:         DefaultOutboundPolicy(),
	}
	// An unreadable policy must not keep nyxd from starting: the owner repairs it in the settings.
	_ = r.Reload()
	r.srv = &http.Server{
		Handler:           http.HandlerFunc(r.handleProxy),
		ReadHeaderTimeout: 15 * time.Second,
	}
	r.smartSrv = &http.Server{
		Handler:           http.HandlerFunc(r.handleSmartProxy),
		ReadHeaderTimeout: 15 * time.Second,
	}
	r.allSrv = &http.Server{
		Handler:           http.HandlerFunc(r.handleAllTrafficProxy),
		ReadHeaderTimeout: 15 * time.Second,
	}
	r.browserSrv = &http.Server{
		Handler:           http.HandlerFunc(r.handleBrowserProxy),
		ConnContext:       withPeerCheck,
		ReadHeaderTimeout: 15 * time.Second,
	}
	go func() { _ = r.srv.Serve(ln) }()
	go func() { _ = r.smartSrv.Serve(smartLn) }()
	go func() { _ = r.allSrv.Serve(allLn) }()
	go func() { _ = r.browserSrv.Serve(browserLn) }()
	return r, nil
}

func (r *Router) Addr() string { return r.ln.Addr().String() }

func (r *Router) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err1 := r.srv.Shutdown(ctx)
	var err2, err3, err4 error
	if r.smartSrv != nil {
		err2 = r.smartSrv.Shutdown(ctx)
	}
	if r.allSrv != nil {
		err3 = r.allSrv.Shutdown(ctx)
	}
	if r.browserSrv != nil {
		err4 = r.browserSrv.Shutdown(ctx)
	}
	if err1 != nil {
		return err1
	}
	if err2 != nil {
		return err2
	}
	if err3 != nil {
		return err3
	}
	return err4
}

func (r *Router) SetProxy(p UpstreamProxy) error {
	if p.Name == "" || p.Host == "" || p.Port <= 0 || p.Port > 65535 {
		return errors.New("egress: invalid upstream proxy settings")
	}
	if p.Kind != "socks5" && p.Kind != "http" && p.Kind != "https" {
		return errors.New("egress: proxy kind must be socks5, http, or https")
	}
	r.mu.Lock()
	r.proxies[p.Name] = p
	r.mu.Unlock()
	return nil
}

func (r *Router) DeleteProxy(name string) {
	r.mu.Lock()
	delete(r.proxies, name)
	r.mu.Unlock()
}

func (r *Router) ListProxies() []UpstreamProxy {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]UpstreamProxy, 0, len(r.proxies))
	for _, p := range r.proxies {
		p.Password = "" // never leak proxy credentials
		out = append(out, p)
	}
	return out
}

// IssueScope creates a time-bounded proxy credential restricting a sandboxed worker to allowedTargets only.
func (r *Router) IssueScope(taskID string, allowedTargets []string, viaProxy string, ttl time.Duration) (string, ScopeLease, error) {
	if taskID == "" || len(allowedTargets) == 0 {
		return "", ScopeLease{}, errors.New("egress: taskID and non-empty allowedTargets required")
	}
	if ttl <= 0 {
		ttl = time.Hour
	}
	secret, err := pqcrypto.RandomHex(24)
	if err != nil {
		return "", ScopeLease{}, err
	}
	allowPrivate := false
	cleaned := make([]string, 0, len(allowedTargets))
	for _, t := range allowedTargets {
		t = strings.ToLower(strings.TrimSpace(t))
		if t == "" {
			continue
		}
		if ip, err := netip.ParseAddr(t); err == nil && IsBlockedPrivateIP(ip) {
			allowPrivate = true
		} else if pfx, err := netip.ParsePrefix(t); err == nil && IsBlockedPrivateIP(pfx.Addr()) {
			allowPrivate = true
		}
		cleaned = append(cleaned, t)
	}
	if len(cleaned) == 0 {
		return "", ScopeLease{}, errors.New("egress: no valid targets")
	}
	lease := ScopeLease{
		TaskID:         taskID,
		Secret:         secret,
		AllowedTargets: cleaned,
		AllowPrivate:   allowPrivate,
		ViaProxy:       strings.TrimSpace(viaProxy),
		ExpiresAt:      time.Now().Add(ttl),
	}
	r.mu.Lock()
	r.leases[taskID] = lease
	r.mu.Unlock()
	proxyURL := fmt.Sprintf("http://%s:%s@%s", url.UserPassword("nyx-"+taskID, secret).Username(), secret, r.Addr())
	return proxyURL, lease, nil
}

func (r *Router) RevokeScope(taskID string) {
	r.mu.Lock()
	delete(r.leases, taskID)
	r.mu.Unlock()
}

func (r *Router) ListScopes() []ScopeLease {
	r.mu.RLock()
	defer r.mu.RUnlock()
	now := time.Now()
	var out []ScopeLease
	for _, l := range r.leases {
		if now.Before(l.ExpiresAt) {
			l.Secret = ""
			out = append(out, l)
		}
	}
	return out
}

func matchTarget(host string, ip netip.Addr, patterns []string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	for _, pat := range patterns {
		if strings.HasPrefix(pat, "*.") {
			suffix := pat[1:] // ".example.com"
			if h == pat[2:] || strings.HasSuffix(h, suffix) {
				return true
			}
			continue
		}
		if pfx, err := netip.ParsePrefix(pat); err == nil {
			if ip.IsValid() && pfx.Contains(ip.Unmap()) {
				return true
			}
			if parsed, err := netip.ParseAddr(h); err == nil && pfx.Contains(parsed.Unmap()) {
				return true
			}
			continue
		}
		if h == pat {
			return true
		}
		if ip.IsValid() {
			if pIP, err := netip.ParseAddr(pat); err == nil && pIP.Unmap() == ip.Unmap() {
				return true
			}
		}
	}
	return false
}

func (r *Router) authenticateProxyRequest(req *http.Request) (ScopeLease, error) {
	raw := req.Header.Get("Proxy-Authorization")
	if !strings.HasPrefix(raw, "Basic ") {
		return ScopeLease{}, errors.New("missing proxy authorization")
	}
	dec, err := base64.StdEncoding.DecodeString(strings.TrimSpace(strings.TrimPrefix(raw, "Basic ")))
	if err != nil {
		return ScopeLease{}, errors.New("invalid proxy authorization encoding")
	}
	user, pass, ok := strings.Cut(string(dec), ":")
	if !ok || !strings.HasPrefix(user, "nyx-") {
		return ScopeLease{}, errors.New("invalid proxy credentials")
	}
	taskID := strings.TrimPrefix(user, "nyx-")
	r.mu.RLock()
	lease, exists := r.leases[taskID]
	r.mu.RUnlock()
	if !exists || time.Now().After(lease.ExpiresAt) || !pqcrypto.EqualConstantTime(lease.Secret, pass) {
		return ScopeLease{}, errors.New("expired or invalid target scope lease")
	}
	return lease, nil
}

func (r *Router) dialAuthorized(ctx context.Context, lease ScopeLease, host string, port int) (net.Conn, error) {
	cleanHost := strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
	if cleanHost == "" || port <= 0 || port > 65535 {
		return nil, errors.New("invalid destination")
	}
	if !matchTarget(cleanHost, netip.Addr{}, lease.AllowedTargets) {
		if r.store != nil {
			_, _ = r.store.AppendAudit("egress", "scope.block", cleanHost, "denied", "host outside approved target scope for "+lease.TaskID)
		}
		return nil, fmt.Errorf("egress fail-closed: %s is outside approved target scope", cleanHost)
	}

	if lease.ViaProxy != "" {
		if _, err := r.activePolicy(); err != nil {
			return nil, err
		}
		if !lease.AllowPrivate && isBlockedInternalHostname(cleanHost) {
			return nil, fmt.Errorf("egress fail-closed: blocked internal/private target %s", cleanHost)
		}
		r.mu.RLock()
		proxy, ok := r.proxies[lease.ViaProxy]
		r.mu.RUnlock()
		if !ok {
			return nil, fmt.Errorf("egress fail-closed: assigned proxy %q not found", lease.ViaProxy)
		}
		// Fail-closed: if the upstream proxy is unreachable, NEVER fall back to direct VPS IP!
		return dialViaUpstream(ctx, proxy, cleanHost, port)
	}

	// Approved private lab targets are reached directly: an external proxy cannot route to them.
	// Every other target follows the owner's outbound policy, with DNS resolved by the proxy.
	if _, err := r.activePolicy(); err != nil {
		return nil, err
	}
	if !isBlockedInternalHostname(cleanHost) && r.ShouldProxyHost(cleanHost) {
		up, _, err := r.upstreamFromOutbound()
		if err != nil {
			return nil, err
		}
		return dialViaUpstream(ctx, up, cleanHost, port)
	}

	// Resolve DNS and enforce per-IP SSRF/private IP rules (prevents DNS-rebinding SSRF even when one lab IP is in scope).
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", cleanHost)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("egress: DNS lookup failed for %s", cleanHost)
	}
	for _, ip := range ips {
		if IsBlockedPrivateIP(ip) && !matchExplicitIPOrCIDR(ip, lease.AllowedTargets) {
			if r.store != nil {
				_, _ = r.store.AppendAudit("egress", "ssrf.block", cleanHost+"->"+ip.String(), "denied", "private/IMDS IP blocked (not explicitly allowlisted)")
			}
			return nil, fmt.Errorf("egress fail-closed: %s resolved to blocked private IP %s", cleanHost, ip.String())
		}
	}
	return dialFirstReachable(ctx, "tcp", ips, port)
}

func matchExplicitIPOrCIDR(ip netip.Addr, patterns []string) bool {
	if !ip.IsValid() {
		return false
	}
	uip := ip.Unmap()
	for _, pat := range patterns {
		if pfx, err := netip.ParsePrefix(pat); err == nil && pfx.Contains(uip) {
			return true
		}
		if pIP, err := netip.ParseAddr(pat); err == nil && pIP.Unmap() == uip {
			return true
		}
	}
	return false
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufferedConn) Read(p []byte) (int, error) { return b.r.Read(p) }

func dialViaUpstream(ctx context.Context, p UpstreamProxy, targetHost string, targetPort int) (net.Conn, error) {
	d := &net.Dialer{Timeout: 12 * time.Second}
	addr := net.JoinHostPort(p.Host, strconv.Itoa(p.Port))
	var conn net.Conn
	var err error
	if p.Kind == "https" {
		td := &tls.Dialer{
			NetDialer: d,
			Config:    pqcrypto.ClientTLSConfig(),
		}
		conn, err = td.DialContext(ctx, "tcp", addr)
	} else {
		conn, err = d.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return nil, fmt.Errorf("egress fail-closed: upstream proxy %s unreachable (no direct fallback)", p.Name)
	}

	if p.Kind == "socks5" {
		if err := handshakeSOCKS5(conn, p.User, p.Password, targetHost, targetPort); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("egress fail-closed: socks5 proxy %s failed: %w", p.Name, err)
		}
		return conn, nil
	}

	// HTTP / HTTPS CONNECT tunnel with bounded handshake deadline
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	target := net.JoinHostPort(targetHost, strconv.Itoa(targetPort))
	var sb strings.Builder
	sb.WriteString("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n")
	if p.User != "" {
		cred := base64.StdEncoding.EncodeToString([]byte(p.User + ":" + p.Password))
		sb.WriteString("Proxy-Authorization: Basic " + cred + "\r\n")
	}
	sb.WriteString("\r\n")
	if _, err := io.WriteString(conn, sb.String()); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("egress fail-closed: upstream CONNECT write failed: %w", err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("egress fail-closed: upstream CONNECT read failed: %w", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = conn.Close()
		return nil, fmt.Errorf("egress fail-closed: upstream proxy refused CONNECT (%d)", resp.StatusCode)
	}
	_ = conn.SetDeadline(time.Time{})
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}

func handshakeSOCKS5(conn net.Conn, user, pass, host string, port int) error {
	_ = conn.SetDeadline(time.Now().Add(12 * time.Second))
	defer func() { _ = conn.SetDeadline(time.Time{}) }()
	methods := []byte{0x05, 0x01, 0x00}
	if user != "" {
		methods = []byte{0x05, 0x02, 0x00, 0x02}
	}
	if _, err := conn.Write(methods); err != nil {
		return err
	}
	var resp [2]byte
	if _, err := io.ReadFull(conn, resp[:]); err != nil {
		return err
	}
	if resp[0] != 0x05 {
		return errors.New("not socks5")
	}
	if resp[1] == 0x02 {
		if len(user) > 255 || len(pass) > 255 {
			return errors.New("socks5 credentials too long")
		}
		authBuf := append([]byte{0x01, byte(len(user))}, []byte(user)...)
		authBuf = append(authBuf, byte(len(pass)))
		authBuf = append(authBuf, []byte(pass)...)
		if _, err := conn.Write(authBuf); err != nil {
			return err
		}
		if _, err := io.ReadFull(conn, resp[:]); err != nil || resp[1] != 0x00 {
			return errors.New("socks5 authentication failed")
		}
	} else if resp[1] != 0x00 {
		return errors.New("socks5 rejected auth methods")
	}
	if len(host) > 255 {
		return errors.New("hostname too long")
	}
	req := make([]byte, 0, 7+len(host))
	req = append(req, 0x05, 0x01, 0x00, 0x03, byte(len(host)))
	req = append(req, []byte(host)...)
	var pb [2]byte
	binary.BigEndian.PutUint16(pb[:], uint16(port))
	req = append(req, pb[:]...)
	if _, err := conn.Write(req); err != nil {
		return err
	}
	var head [4]byte
	if _, err := io.ReadFull(conn, head[:]); err != nil {
		return err
	}
	if head[1] != 0x00 {
		return fmt.Errorf("socks5 connect refused (code %d)", head[1])
	}
	var skip int
	switch head[3] {
	case 0x01:
		skip = 4 + 2
	case 0x04:
		skip = 16 + 2
	case 0x03:
		var l [1]byte
		if _, err := io.ReadFull(conn, l[:]); err != nil {
			return err
		}
		skip = int(l[0]) + 2
	default:
		return errors.New("invalid socks5 atyp")
	}
	_, err := io.CopyN(io.Discard, conn, int64(skip))
	return err
}

func (r *Router) handleProxy(w http.ResponseWriter, req *http.Request) {
	lease, err := r.authenticateProxyRequest(req)
	if err != nil {
		w.Header().Set("Proxy-Authenticate", `Basic realm="nyx-egress"`)
		http.Error(w, err.Error(), http.StatusProxyAuthRequired)
		return
	}

	if req.Method == http.MethodConnect {
		host, portStr, err := net.SplitHostPort(req.Host)
		if err != nil {
			http.Error(w, "invalid CONNECT target", http.StatusBadRequest)
			return
		}
		port, err := strconv.Atoi(portStr)
		if err != nil {
			http.Error(w, "invalid port", http.StatusBadRequest)
			return
		}
		upstream, err := r.dialAuthorized(req.Context(), lease, host, port)
		if err != nil {
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		tunnelHijackedConn(w, upstream)
		return
	}

	// Plain HTTP proxy request
	if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
		http.Error(w, "unsupported scheme", http.StatusForbidden)
		return
	}
	host := req.URL.Hostname()
	portStr := req.URL.Port()
	if portStr == "" {
		if req.URL.Scheme == "https" {
			portStr = "443"
		} else {
			portStr = "80"
		}
	}
	port, _ := strconv.Atoi(portStr)
	tr := &http.Transport{
		TLSClientConfig: pqcrypto.ClientTLSConfig(),
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return r.dialAuthorized(ctx, lease, host, port)
		},
	}
	defer tr.CloseIdleConnections()
	outReq := req.Clone(req.Context())
	outReq.RequestURI = ""
	outReq.Header.Del("Proxy-Authorization")
	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	defer resp.Body.Close()
	for k, vals := range resp.Header {
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(resp.Body, 16*1024*1024))
}

// NewSafeExternalClient returns an HTTP client (TLS 1.3 + X25519MLKEM768 + SSRF block) safe for outbound webhooks & web_fetch.
func NewSafeExternalClient(timeout time.Duration) *http.Client {
	tr := &http.Transport{
		TLSClientConfig: pqcrypto.ClientTLSConfig(),
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, portStr, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			port, err := strconv.Atoi(portStr)
			if err != nil || port <= 0 || port > 65535 {
				return nil, fmt.Errorf("ssrf guard: invalid port %q", portStr)
			}
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("ssrf guard: cannot resolve %s", host)
			}
			for _, ip := range ips {
				if IsBlockedPrivateIP(ip) {
					return nil, fmt.Errorf("ssrf guard: blocked private/IMDS IP %s for host %s", ip.String(), host)
				}
			}
			return dialFirstReachable(ctx, network, ips, port)
		},
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if len(via) > 0 && !strings.EqualFold(req.URL.Host, via[0].URL.Host) {
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
				req.Header.Del("x-api-key")
			}
			return nil
		},
	}
}
