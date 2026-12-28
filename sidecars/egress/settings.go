package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Proxy is one way out through a computer that the owner rents or has somewhere else.
type Proxy struct {
	Name     string `json:"name"`
	Kind     string `json:"kind"` // "http", "https" or "socks5": how to speak to the proxy itself
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user,omitempty"`
	Password string `json:"password,omitempty"`
}

// Rule says which way the addresses in To go. The first rule that fits counts.
type Rule struct {
	From []string `json:"from,omitempty"` // doors; none means all of them
	To   []string `json:"to"`             // "example.com" with all below it, an address or a network, "preset:ai", or "*"
	Via  string   `json:"via"`            // the name of a proxy, "direct" or "stop"
}

// Settings are all that the router keeps. The file is the only place where the sign-in of a proxy stands.
type Settings struct {
	Version  int       `json:"version"`
	Proxies  []Proxy   `json:"proxies"`
	Rules    []Rule    `json:"rules"`
	Bindings []binding `json:"bindings,omitempty"`
}

const (
	direct = "direct"
	stop   = "stop"
)

var (
	errNotSetUp = errors.New("the router has no settings yet. On the server, run: nyx egress on")
	aName       = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	kinds       = []string{"http", "https", "socks5"}
)

func (s *Settings) proxy(name string) *Proxy {
	for i := range s.Proxies {
		if s.Proxies[i].Name == name {
			return &s.Proxies[i]
		}
	}
	return nil
}

// check refuses whatever isn't clear, because a rule that nobody understands would open a way that nobody wanted.
func (s *Settings) check(doors []string) error {
	if s.Version != 1 {
		return fmt.Errorf("these settings are of version %d, and this router knows version 1", s.Version)
	}
	for i, proxy := range s.Proxies {
		switch {
		case !aName.MatchString(proxy.Name) || proxy.Name == direct || proxy.Name == stop:
			return errors.New("a proxy needs a short name of small letters, digits and hyphens")
		case s.proxy(proxy.Name) != &s.Proxies[i]:
			return fmt.Errorf("two proxies are called %q", proxy.Name)
		case !slices.Contains(kinds, proxy.Kind):
			return fmt.Errorf("the proxy %q needs a kind: http, https or socks5", proxy.Name)
		case proxy.Port < 1 || proxy.Port > 65535:
			return fmt.Errorf("the proxy %q needs a port", proxy.Name)
		case strings.ContainsAny(proxy.User+proxy.Password, "\r\n\x00") || len(proxy.User) > 255 || len(proxy.Password) > 255:
			return fmt.Errorf("the sign-in of the proxy %q can't be used", proxy.Name)
		}
		if _, err := readHost(proxy.Host); err != nil {
			return fmt.Errorf("the address of the proxy %q: %w", proxy.Name, err)
		}
	}
	for _, rule := range s.Rules {
		if len(rule.To) == 0 {
			return errors.New("a rule says nothing about where to")
		}
		if rule.Via != direct && rule.Via != stop && s.proxy(rule.Via) == nil {
			return fmt.Errorf("a rule leads to %q, and there is no such proxy", rule.Via)
		}
		for _, door := range rule.From {
			if !slices.Contains(doors, door) {
				return fmt.Errorf("a rule is for %q, and nobody comes from there", door)
			}
		}
		for _, to := range rule.To {
			if _, err := readTarget(to); err != nil {
				return err
			}
		}
	}
	return s.checkBindings(doors)
}

func loadSettings(path string, doors []string) (*Settings, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, errNotSetUp
	}
	if err != nil {
		return nil, err
	}
	return readSettings(data, doors)
}

func readSettings(data []byte, doors []string) (*Settings, error) {
	var settings Settings
	reader := json.NewDecoder(strings.NewReader(string(data)))
	reader.DisallowUnknownFields()
	if err := reader.Decode(&settings); err != nil {
		// The decoder's own words may repeat a piece of the file, and passwords stand in it.
		return nil, errors.New("the settings can't be read")
	}
	if reader.Decode(new(any)) != io.EOF {
		return nil, errors.New("something stands behind the settings")
	}
	return &settings, settings.check(doors)
}

// save writes a new file first, so that a computer that goes off in between leaves a whole one.
func (s *Settings) save(path string) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return savePrivate(path, data)
}

func savePrivate(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".new-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

// readProxyLine understands the line that a provider shows: an address with or without a sign-in, in the usual orders.
func readProxyLine(line string) (Proxy, error) {
	proxy := Proxy{Kind: "http"}
	line = strings.TrimSpace(line)
	if scheme, rest, found := strings.Cut(line, "://"); found {
		switch scheme = strings.ToLower(scheme); scheme {
		case "http", "https", "socks5":
			proxy.Kind = scheme
		case "socks5h", "socks":
			proxy.Kind = "socks5"
		default:
			return proxy, errors.New("only http, https and socks5 proxies work")
		}
		line = strings.TrimSuffix(rest, "/")
	}
	unclear := errors.New("write it like one of these: host:port, host:port:user:password, or socks5://user:password@host:port")
	place := line
	if at := strings.LastIndex(line, "@"); at >= 0 {
		signIn := line[:at]
		place = line[at+1:]
		user, password, _ := strings.Cut(signIn, ":")
		// In an address, signs such as @ stand as %40.
		var one, two error
		proxy.User, one = url.PathUnescape(user)
		proxy.Password, two = url.PathUnescape(password)
		if one != nil || two != nil {
			proxy.User, proxy.Password = user, password
		}
	} else if strings.Count(line, ":") >= 3 && !strings.HasPrefix(line, "[") {
		parts := strings.SplitN(line, ":", 4)
		last := strings.LastIndex(line, ":")
		before := strings.LastIndex(line[:last], ":")
		// Some providers put the sign-in first. A password may be a number too, so the place is where a real host stands.
		if isPlace(parts[0], parts[1]) || !isPlace(line[before+1:last], line[last+1:]) {
			place, proxy.User, proxy.Password = parts[0]+":"+parts[1], parts[2], parts[3]
		} else {
			place = line[before+1:]
			proxy.User, proxy.Password, _ = strings.Cut(line[:before], ":")
		}
	}
	host, port, err := net.SplitHostPort(place)
	if err != nil {
		return proxy, unclear
	}
	if proxy.Port, err = strconv.Atoi(port); err != nil {
		return proxy, unclear
	}
	if proxy.Host, err = readHost(host); err != nil {
		return proxy, unclear
	}
	return proxy, nil
}

func isPlace(host, port string) bool {
	name, err := readHost(host)
	number, notANumber := strconv.ParseUint(port, 10, 16)
	return err == nil && strings.Contains(name, ".") && notANumber == nil && number > 0
}

// readHost gives the one way in which a host is written here. A name that some programs take for a number is refused,
// because they and this router would not mean the same place.
func readHost(text string) (string, error) {
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSuffix(strings.TrimPrefix(text, "["), "]"), "."))
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Unmap().WithZone("").String(), nil
	}
	if host == "" || len(host) > 253 {
		return "", fmt.Errorf("%q is no address", cut(text))
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if label == "" || len(label) > 63 || strings.Trim(label, "abcdefghijklmnopqrstuvwxyz0123456789-_") != "" {
			return "", fmt.Errorf("%q is no address", cut(text))
		}
	}
	if last := labels[len(labels)-1]; strings.Trim(last, "0123456789") == "" || strings.HasPrefix(last, "0x") {
		return "", fmt.Errorf("%q is no address", cut(text))
	}
	return host, nil
}

func cut(text string) string {
	if len(text) > 80 {
		return text[:80] + "…"
	}
	return text
}
