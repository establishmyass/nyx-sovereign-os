package main

import (
	"context"
	"errors"
	"io/fs"
	"net"
	"net/netip"
	"os"
	"slices"
	"sync"
	"time"
)

// A door is one place that her containers can come through. The router knows them apart by the address where it listens,
// and each network has only one container and the router in it.
type door struct {
	name string
	// A non-zero port identifies a fixed internal listener, never a client-supplied header.
	port int
	// mayBeInside is only for what the owner set up in the app, such as a model at home. Never for an address that a page
	// or a model named.
	mayBeInside bool
}

// router holds the rules, what is open right now, and how the proxies are.
type router struct {
	path     string
	doors    []string
	profiles profileDoors
	// The server's own addresses on the internet. From inside, only the owner's door leads back to them.
	server    []netip.Addr
	checkHost string
	checkPort int
	tryURL    string
	// forgotten is how long a line may say nothing after one side is done with it.
	forgotten time.Duration
	// webPorts are where a program always speaks first.
	webPorts []int

	places places

	mu       sync.Mutex
	settings *Settings
	problem  error
	tunnels  map[*tunnel]struct{}
	health   map[string]*health
	refused  int
	last     []refusedOne
	changed  chan struct{}
}

type tunnel struct {
	from  door
	names []string // the host that was asked for, and the name that the program said inside the line
	route route
	at    netip.Addr // where a direct line leads
	close func()
}

func (t *tunnel) stillFits(settings *Settings) bool {
	return !slices.ContainsFunc(t.names, func(name string) bool {
		now := settings.routeFor(t.from, name)
		return !now.isSame(t.route) || now.proxy == nil && settings.sendsElsewhere(t.from.name, now.rule, t.at)
	})
}

type health struct {
	Works     bool      `json:"works"`
	Since     time.Time `json:"since"`
	CheckedAt time.Time `json:"checkedAt"`
	Reason    string    `json:"reason,omitempty"`
	Words     string    `json:"words,omitempty"`
}

type refusedOne struct {
	At     time.Time `json:"at"`
	Door   string    `json:"door,omitempty"`
	Host   string    `json:"host,omitempty"`
	Reason string    `json:"reason,omitempty"`
	Words  string    `json:"words,omitempty"`
}

const mostRefused = 30

func newRouter(path string, doors []string) *router {
	r := &router{path: path, doors: doors, tunnels: map[*tunnel]struct{}{}, health: map[string]*health{}, forgotten: 5 * time.Minute, webPorts: []int{80, 443}, changed: make(chan struct{}, 1)}
	r.settings, r.problem = loadSettings(path, doors)
	return r
}

// change puts new settings in place. Whatever is open and would go another way now is closed.
func (r *router) change(settings *Settings) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	// The general settings editor cannot clear a profile or remove a proxy it still needs.
	if r.settings != nil {
		settings.Bindings = r.settings.Bindings
	}
	return r.applyLocked(settings)
}

func (r *router) applyLocked(settings *Settings) error {
	if err := settings.check(r.doors); err != nil {
		return err
	}
	if err := settings.save(r.path); err != nil {
		return errors.New("the settings could not be written down, so everything stays as it was")
	}
	before := r.settings
	r.settings, r.problem = settings, nil
	for name := range r.health {
		if now := settings.proxy(name); now == nil || before == nil || before.proxy(name) == nil || *now != *before.proxy(name) {
			delete(r.health, name)
		}
	}
	for open := range r.tunnels {
		if !open.stillFits(settings) {
			open.close()
		}
	}
	select {
	case r.changed <- struct{}{}:
	default:
	}
	return nil
}

// reset puts the settings aside, and until there are new ones nothing goes out. The old ones stay beside them.
func (r *router) reset() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := os.Rename(r.path, r.path+".before-"+time.Now().UTC().Format("20060102-150405")); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return errors.New("the settings could not be put aside, so everything stays as it was")
	}
	r.settings, r.problem = nil, errNotSetUp
	r.profiles.close()
	clear(r.health)
	for open := range r.tunnels {
		open.close()
	}
	return nil
}

// decide says which way a host goes. Without clear settings nothing goes anywhere.
func (r *router) decide(from door, host string) (route, error) {
	r.mu.Lock()
	settings, problem := r.settings, r.problem
	r.mu.Unlock()
	return r.decideWith(settings, problem, from, host)
}

func (r *router) decideWith(settings *Settings, problem error, from door, host string) (route, error) {
	if errors.Is(problem, errNotSetUp) {
		return route{}, refuse("not-set-up", "The way out has no settings yet, so %s was not opened.", host)
	}
	if problem != nil || settings == nil {
		return route{}, refuse("not-set-up", "The settings of the way out can't be read, so %s was not opened.", host)
	}
	found := settings.routeFor(from, host)
	if found.via == stop {
		return route{}, refuse("stopped", "The owner's rules for the way out keep %s closed.", host)
	}
	if ip, err := netip.ParseAddr(host); err == nil && found.proxy == nil && r.isClosedTo(from, ip) || found.onlyInside && !from.mayBeInside {
		return route{}, leadsInside(host)
	}
	return found, nil
}

// isClosedTo says which addresses a door never leads to directly.
func (r *router) isClosedTo(from door, ip netip.Addr) bool {
	return isHostersOwn(ip) || !from.mayBeInside && (isInside(ip) || slices.Contains(r.server, ip.Unmap()))
}

// hasRules says whether any site goes another way than the rest.
func (r *router) hasRules() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.settings == nil || len(r.settings.Rules) > 0
}

// open connects to a host on the one way that the rules allow. When that way is closed, there is no other.
func (r *router) open(ctx context.Context, from door, host string, port int) (net.Conn, route, error) {
	r.mu.Lock()
	settings, problem := r.settings, r.problem
	r.mu.Unlock()
	way, err := r.decideWith(settings, problem, from, host)
	if err != nil {
		return nil, way, err
	}
	itself := refuse("stopped", "%s is the owner's proxy itself, and only the router may use it.", host)
	if !from.mayBeInside && slices.ContainsFunc(settings.Proxies, func(proxy Proxy) bool { return proxy.Host == host && proxy.Port == port }) {
		return nil, way, itself
	}
	if way.proxy == nil {
		conn, err := dialDirect(ctx, host, port, func(at netip.AddrPort) error {
			ip := at.Addr()
			switch {
			case way.onlyInside && (isHostersOwn(ip) || !isInside(ip)) || !way.onlyInside && r.isClosedTo(from, ip):
				return leadsInside(host)
			case settings.sendsElsewhere(from.name, way.rule, ip):
				return refuse("stopped", "%s leads to an address that the owner's rules send another way, so it was not opened.", host)
			case !from.mayBeInside && r.places.isProxy(ctx, settings, at):
				return itself
			}
			return nil
		})
		return conn, way, err
	}
	conn, err := dialProxy(ctx, way.proxy, host, port)
	if ctx.Err() == nil {
		r.saw(way.proxy, err, false)
	}
	return conn, way, err
}

// places remembers for a minute where the names of the proxies lead, because a program can reach a proxy by its number.
type places struct {
	mu    sync.Mutex
	known map[string]placeOf
}

type placeOf struct {
	at    time.Time
	addrs []netip.Addr
}

func (p *places) isProxy(ctx context.Context, settings *Settings, at netip.AddrPort) bool {
	return slices.ContainsFunc(settings.Proxies, func(proxy Proxy) bool {
		return proxy.Port == int(at.Port()) && slices.Contains(p.of(ctx, proxy.Host), at.Addr().Unmap().WithZone(""))
	})
}

func (p *places) of(ctx context.Context, host string) []netip.Addr {
	if ip, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{ip.Unmap()}
	}
	p.mu.Lock()
	seen := p.known[host]
	p.mu.Unlock()
	if time.Since(seen.at) < time.Minute {
		return seen.addrs
	}
	found, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		// Nobody can say it right now. What was known last still counts.
		return seen.addrs
	}
	next := placeOf{at: time.Now()}
	for _, ip := range found {
		next.addrs = append(next.addrs, ip.Unmap().WithZone(""))
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.known == nil || len(p.known) > 100 {
		p.known = map[string]placeOf{}
	}
	p.known[host] = next
	return next.addrs
}

// saw notes how a proxy is, from everything that goes through it and from the looks in between. That a proxy doesn't open
// one site for a program says nothing about the proxy. When it doesn't open the site of the look, it doesn't work.
func (r *router) saw(proxy *Proxy, err error, isLook bool) {
	var known *refusal
	if errors.As(err, &known) && !isLook && (known.reason == "proxy-refused" || known.reason == "proxy-silent") {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.settings == nil || r.settings.proxy(proxy.Name) == nil || *r.settings.proxy(proxy.Name) != *proxy {
		return
	}
	now := time.Now().UTC().Truncate(time.Second)
	next := health{Works: true, Since: now, CheckedAt: now}
	if known != nil {
		next.Works, next.Reason, next.Words = false, known.reason, known.words
	}
	if before := r.health[proxy.Name]; before != nil && before.Works == next.Works && before.Reason == next.Reason {
		next.Since = before.Since
	}
	r.health[proxy.Name] = &next
}

// keep remembers what is open, so that new rules can close it. It is false when the rules changed on the way here.
func (r *router) keep(open *tunnel) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.settings == nil || r.problem != nil {
		return false
	}
	if !open.stillFits(r.settings) {
		return false
	}
	r.tunnels[open] = struct{}{}
	return true
}

// addName remembers the name inside an open line. It is false when the rules changed meanwhile and send that name elsewhere.
func (r *router) addName(open *tunnel, name string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	open.names = append(open.names, name)
	return r.settings != nil && r.problem == nil && open.stillFits(r.settings)
}

func (r *router) forget(open *tunnel) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.tunnels, open)
}

func (r *router) noteRefused(from door, host string, why *refusal) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.refused++
	r.last = append(r.last, refusedOne{At: time.Now().UTC().Truncate(time.Second), Door: from.name, Host: cut(host), Reason: why.reason, Words: why.words})
	if len(r.last) > mostRefused {
		r.last = r.last[len(r.last)-mostRefused:]
	}
}

const (
	lookWhenDown = 30 * time.Second
	lookWhenFine = 5 * time.Minute
)

// watch looks after the proxies that a rule uses, so that the owner hears of a proxy that is gone before he needs it.
func (r *router) watch(ctx context.Context) {
	for {
		for _, proxy := range r.due(time.Now()) {
			conn, err := dialProxy(ctx, &proxy, r.checkHost, r.checkPort)
			if err == nil {
				conn.Close()
			}
			if ctx.Err() != nil {
				return
			}
			r.saw(&proxy, err, true)
		}
		select {
		case <-ctx.Done():
			return
		case <-r.changed:
		case <-time.After(5 * time.Second):
		}
	}
}

func (r *router) due(now time.Time) (proxies []Proxy) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.settings == nil {
		return nil
	}
	used := map[string]bool{}
	for _, rule := range r.settings.Rules {
		used[rule.Via] = true
	}
	for _, b := range r.settings.Bindings {
		used[b.Via] = true
	}
	for _, proxy := range r.settings.Proxies {
		seen := r.health[proxy.Name]
		wait := lookWhenFine
		if seen != nil && !seen.Works {
			wait = lookWhenDown
		}
		if used[proxy.Name] && (seen == nil || now.Sub(seen.CheckedAt) >= wait) {
			proxies = append(proxies, proxy)
		}
	}
	return proxies
}
