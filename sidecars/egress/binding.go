package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// A profile gets one immutable port on its private bridge. Clearing Via restores the
// normal rules on that same port. Neither host names nor headers select a profile.
const firstProfilePort, lastProfilePort = 18100, 18999

type binding struct {
	Door    string `json:"door"`
	Profile string `json:"profile"`
	Via     string `json:"via"`
	Port    int    `json:"port"`
}

type bindingView struct {
	Port int    `json:"port"`
	Via  string `json:"via"`
}

type wantedBinding struct {
	Door    string       `json:"door"`
	Profile string       `json:"profile"`
	Via     *string      `json:"via"` // Explicit "" only. A missing value must not remove a restriction.
	Proxy   *wantedProxy `json:"proxy,omitempty"`
}

var (
	profileID  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	badBinding = errors.New("invalid profile, door or proxy for this binding")
	noSettings = errors.New("the way out is not ready")
	noPort     = errors.New("the private profile port is unavailable")
)

func validProfile(doors []string, name, profile string) bool {
	return (name == "browser" || name == "workspace") && slices.Contains(doors, name) && profileID.MatchString(profile)
}

// Duplicate keys, including a second "via" that would clear an override, must
// not be resolved by decoder order. Never include the input in an error.
func bindingFields(data []byte, fields map[string]any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') || !utf8.Valid(data) {
		return badBinding
	}
	for dec.More() {
		token, err := dec.Token()
		key, ok := token.(string)
		if err != nil || !ok || fields[key] == nil || dec.Decode(fields[key]) != nil {
			return badBinding
		}
		delete(fields, key)
	}
	if token, err := dec.Token(); err != nil || token != json.Delim('}') {
		return badBinding
	}
	return nil
}

func (b *binding) UnmarshalJSON(data []byte) error {
	var via *string
	if bindingFields(data, map[string]any{"door": &b.Door, "profile": &b.Profile, "port": &b.Port, "via": &via}) != nil || via == nil {
		return badBinding
	}
	b.Via = *via
	return nil
}

func (w *wantedBinding) UnmarshalJSON(data []byte) error {
	var proxy json.RawMessage
	if bindingFields(data, map[string]any{"door": &w.Door, "profile": &w.Profile, "via": &w.Via, "proxy": &proxy}) != nil {
		return badBinding
	}
	if proxy != nil {
		p := new(wantedProxy)
		if bindingFields(proxy, map[string]any{"name": &p.Name, "kind": &p.Kind, "host": &p.Host, "port": &p.Port, "user": &p.User, "password": &p.Password}) != nil {
			return badBinding
		}
		w.Proxy = p
	}
	return nil
}

func (s *Settings) checkBindings(doors []string) error {
	seen := make(map[[2]string]bool)
	ports := make(map[int]bool)
	for _, b := range s.Bindings {
		key := [2]string{b.Door, b.Profile}
		if !validProfile(doors, b.Door, b.Profile) || b.Port < firstProfilePort || b.Port > lastProfilePort ||
			seen[key] || ports[b.Port] || (b.Via != "" && b.Via != stop && s.proxy(b.Via) == nil) {
			return badBinding
		}
		seen[key], ports[b.Port] = true, true
	}
	return nil
}

func (s *Settings) routeFor(from door, host string) route {
	base := s.routeOf(from.name, host)
	if from.port == 0 || base.via == stop {
		return base
	}
	for _, b := range s.Bindings {
		if b.Port != from.port || b.Door != from.name {
			continue
		}
		if b.Via == "" {
			return base
		}
		// A profile can change the upstream, never grant access to a blocked
		// destination or send local names and private addresses to the proxy.
		ip, _ := netip.ParseAddr(host)
		proxy := s.proxy(b.Via)
		if b.Via == stop || proxy == nil || isLocalName(host) || ip.IsValid() && isInside(ip) {
			break
		}
		return route{via: b.Via, proxy: proxy, rule: base.rule}
	}
	return route{via: stop}
}

func (r *router) binding(name, profile string) (bindingView, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !validProfile(r.doors, name, profile) {
		return bindingView{}, badBinding
	}
	if r.settings == nil || r.problem != nil {
		return bindingView{}, noSettings
	}
	for _, b := range r.settings.Bindings {
		if b.Door == name && b.Profile == profile {
			return bindingView{b.Port, b.Via}, nil
		}
	}
	return bindingView{}, nil
}

// Keep the high-water mark across a settings reset. Old processes may keep using
// their port long after the profile disappeared. A failed save may burn a number.
func (r *router) nextPort() (int, error) {
	port := firstProfilePort
	data, err := os.ReadFile(r.path + ".last-port")
	if err == nil {
		used, err := strconv.Atoi(string(data))
		if err != nil || used < firstProfilePort || used >= lastProfilePort {
			return 0, noPort
		}
		port = used + 1
	} else if !errors.Is(err, os.ErrNotExist) {
		return 0, noPort
	}
	for _, b := range r.settings.Bindings {
		port = max(port, b.Port+1)
	}
	if port > lastProfilePort {
		return 0, noPort
	}
	return port, nil
}

// Bind the port before committing settings. No handler starts until the new
// credentials, routing policy and port assignment have all been saved.
func (r *router) bind(w wantedBinding) (bindingView, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !validProfile(r.doors, w.Door, w.Profile) || w.Via == nil {
		return bindingView{}, badBinding
	}
	if r.settings == nil || r.problem != nil {
		return bindingView{}, noSettings
	}
	next := *r.settings
	if p := w.Proxy; p != nil {
		host, err := readHost(p.Host)
		if err != nil || p.Name != *w.Via || next.proxy(p.Name) != nil || p.Line != "" || p.WithoutSignIn {
			return bindingView{}, badBinding
		}
		proxy := Proxy{Name: p.Name, Kind: p.Kind, Host: host, Port: p.Port}
		if p.User != nil {
			proxy.User = *p.User
		}
		if p.Password != nil {
			proxy.Password = *p.Password
		}
		if proxy.User == "" && proxy.Password != "" || proxy.Kind != "socks5" && strings.Contains(proxy.User, ":") {
			return bindingView{}, badBinding
		}
		next.Proxies = append(slices.Clone(next.Proxies), proxy)
	}
	next.Bindings = slices.Clone(next.Bindings)
	i := slices.IndexFunc(next.Bindings, func(b binding) bool { return b.Door == w.Door && b.Profile == w.Profile })
	var opened []net.Listener
	if i < 0 {
		port, err := r.nextPort()
		if err != nil {
			return bindingView{}, err
		}
		i = len(next.Bindings)
		next.Bindings = append(next.Bindings, binding{Door: w.Door, Profile: w.Profile, Port: port})
	}
	next.Bindings[i].Via = *w.Via
	b := next.Bindings[i]
	if next.check(r.doors) != nil {
		return bindingView{}, badBinding
	}
	if i == len(r.settings.Bindings) {
		var err error
		opened, err = r.profiles.listen(b)
		if err != nil {
			return bindingView{}, err
		}
		if savePrivate(r.path+".last-port", []byte(strconv.Itoa(b.Port))) != nil {
			closePorts(opened)
			return bindingView{}, noPort
		}
	}
	if err := r.applyLocked(&next); err != nil {
		closePorts(opened)
		return bindingView{}, err
	}
	r.serveProfile(b, opened)
	return bindingView{b.Port, b.Via}, nil
}

type profileDoors struct {
	addresses map[string]string
	serve     func(net.Listener, http.Handler)
	open      []net.Listener
}

func closePorts(listeners []net.Listener) {
	for _, l := range listeners {
		l.Close()
	}
}

func (p *profileDoors) close() {
	closePorts(p.open)
	p.open = nil
}

func (p *profileDoors) listen(b binding) ([]net.Listener, error) {
	hosts := []string{p.addresses[b.Door]}
	// The coding key broker runs on the app bridge. Its mirror uses the
	// workspace policy, never the owner's private-network permissions.
	if b.Door == "workspace" && p.addresses["app"] != "" && p.addresses["app"] != hosts[0] {
		hosts = append(hosts, p.addresses["app"])
	}
	var opened []net.Listener
	for _, host := range hosts {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.IsPrivate() && !ip.IsLoopback() || p.serve == nil {
			closePorts(opened)
			return nil, noPort
		}
		l, err := net.Listen("tcp4", net.JoinHostPort(host, strconv.Itoa(b.Port)))
		if err != nil {
			closePorts(opened)
			return nil, noPort
		}
		opened = append(opened, l)
	}
	return opened, nil
}

func (r *router) serveProfile(b binding, listeners []net.Listener) {
	for _, l := range listeners {
		r.profiles.open = append(r.profiles.open, l)
		go r.profiles.serve(&crowded{Listener: l, places: make(chan struct{}, mostLines)}, r.openDoor(door{name: b.Door, port: b.Port}))
	}
}

func (r *router) restoreProfiles(doors []listening, serve func(net.Listener, http.Handler)) error {
	r.profiles = profileDoors{addresses: map[string]string{}, serve: serve}
	for _, d := range doors {
		r.profiles.addresses[d.from.name] = d.Addr().(*net.TCPAddr).IP.String()
	}
	if r.problem != nil || r.settings == nil {
		return nil
	}
	for _, b := range r.settings.Bindings {
		opened, err := r.profiles.listen(b)
		if err != nil {
			r.profiles.close()
			return err
		}
		r.serveProfile(b, opened)
	}
	return nil
}

func (r *router) closeProfiles() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.profiles.close()
	r.profiles.serve = nil
}
