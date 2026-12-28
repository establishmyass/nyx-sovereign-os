package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// The app sees and changes the rules through a socket that only its container has. A password goes in here and never
// comes out again.

// shownProxy is a proxy as the app may show it.
type shownProxy struct {
	Name      string  `json:"name"`
	Kind      string  `json:"kind"`
	Host      string  `json:"host"`
	Port      int     `json:"port"`
	HasSignIn bool    `json:"hasSignIn"`
	Health    *health `json:"health,omitempty"`
}

type status struct {
	Ready    bool                `json:"ready"`
	Problem  string              `json:"problem,omitempty"`
	Doors    []string            `json:"doors"`
	Presets  map[string][]string `json:"presets"`
	Proxies  []shownProxy        `json:"proxies"`
	Rules    []Rule              `json:"rules"`
	Bindings []binding           `json:"bindings"`
	Open     int                 `json:"open"`
	Refused  int                 `json:"refused"`
	Last     []refusedOne        `json:"last"`
}

func (r *router) status() status {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := status{Ready: r.problem == nil, Doors: r.doors, Presets: presets, Proxies: []shownProxy{}, Rules: []Rule{}, Open: len(r.tunnels), Refused: r.refused, Last: append([]refusedOne{}, r.last...)}
	now.Bindings = []binding{}
	if r.problem != nil {
		now.Problem = r.problem.Error()
		return now
	}
	for _, proxy := range r.settings.Proxies {
		shown := shownProxy{Name: proxy.Name, Kind: proxy.Kind, Host: proxy.Host, Port: proxy.Port, HasSignIn: proxy.User != "" || proxy.Password != ""}
		if seen := r.health[proxy.Name]; seen != nil {
			copied := *seen
			shown.Health = &copied
		}
		now.Proxies = append(now.Proxies, shown)
	}
	now.Rules = append(now.Rules, r.settings.Rules...)
	now.Bindings = append(now.Bindings, r.settings.Bindings...)
	return now
}

// wantedProxy is a proxy as the app sends it: the line that the provider shows, or its parts. Without a sign-in, the one
// that is known for the same place stays.
type wantedProxy struct {
	Name          string  `json:"name"`
	Kind          string  `json:"kind"`
	Line          string  `json:"line"`
	Host          string  `json:"host"`
	Port          int     `json:"port"`
	User          *string `json:"user"`
	Password      *string `json:"password"`
	WithoutSignIn bool    `json:"withoutSignIn"`
}

type wantedSettings struct {
	Proxies []wantedProxy `json:"proxies"`
	Rules   []Rule        `json:"rules"`
}

func (r *router) read(wanted wantedSettings) (*Settings, error) {
	r.mu.Lock()
	before := r.settings
	r.mu.Unlock()
	next := &Settings{Version: 1, Proxies: []Proxy{}, Rules: wanted.Rules}
	if next.Rules == nil {
		next.Rules = []Rule{}
	}
	for _, want := range wanted.Proxies {
		proxy := Proxy{Kind: want.Kind, Host: want.Host, Port: want.Port}
		if want.Line != "" {
			var err error
			if proxy, err = readProxyLine(want.Line); err != nil {
				return nil, err
			}
			if want.Kind != "" && !strings.Contains(want.Line, "://") {
				proxy.Kind = want.Kind
			}
		} else if host, err := readHost(want.Host); err == nil {
			proxy.Host = host
		}
		proxy.Name = want.Name
		if want.User != nil {
			proxy.User = *want.User
		}
		if want.Password != nil {
			proxy.Password = *want.Password
		}
		// Only at the same place. Otherwise whoever changes the address would be sent the password.
		if proxy.User == "" && proxy.Password == "" && !want.WithoutSignIn && before != nil {
			if known := before.proxy(want.Name); known != nil && known.Host == proxy.Host && known.Port == proxy.Port && known.Kind == proxy.Kind {
				proxy.User, proxy.Password = known.User, known.Password
			}
		}
		next.Proxies = append(next.Proxies, proxy)
	}
	return next, nil
}

func (r *router) control() http.Handler {
	routes := http.NewServeMux()
	reply := func(answer http.ResponseWriter, code int, body any) {
		answer.Header().Set("Content-Type", "application/json")
		answer.WriteHeader(code)
		json.NewEncoder(answer).Encode(body)
	}
	fail := func(answer http.ResponseWriter, err error) {
		reply(answer, http.StatusBadRequest, map[string]string{"error": err.Error()})
	}
	routes.HandleFunc("GET /status", func(answer http.ResponseWriter, _ *http.Request) { reply(answer, http.StatusOK, r.status()) })
	routes.HandleFunc("GET /binding", func(answer http.ResponseWriter, ask *http.Request) {
		query, err := url.ParseQuery(ask.URL.RawQuery)
		if err != nil || len(query) != 2 || len(query["door"]) != 1 || len(query["profile"]) != 1 {
			fail(answer, badBinding)
			return
		}
		view, err := r.binding(query.Get("door"), query.Get("profile"))
		if err != nil {
			fail(answer, err)
			return
		}
		reply(answer, http.StatusOK, view)
	})
	routes.HandleFunc("PUT /binding", func(answer http.ResponseWriter, ask *http.Request) {
		var wanted wantedBinding
		reader := json.NewDecoder(http.MaxBytesReader(answer, ask.Body, 16<<10))
		reader.DisallowUnknownFields()
		if reader.Decode(&wanted) != nil || reader.Decode(new(any)) != io.EOF {
			fail(answer, badBinding)
			return
		}
		view, err := r.bind(wanted)
		if err != nil {
			fail(answer, err)
			return
		}
		reply(answer, http.StatusOK, view)
	})
	routes.HandleFunc("PUT /settings", func(answer http.ResponseWriter, ask *http.Request) {
		var wanted wantedSettings
		reader := json.NewDecoder(http.MaxBytesReader(answer, ask.Body, 1<<20))
		reader.DisallowUnknownFields()
		if reader.Decode(&wanted) != nil || reader.Decode(new(any)) != io.EOF {
			fail(answer, errors.New("these settings can't be read"))
			return
		}
		next, err := r.read(wanted)
		if err == nil {
			err = r.change(next)
		}
		if err != nil {
			fail(answer, err)
			return
		}
		reply(answer, http.StatusOK, r.status())
	})
	routes.HandleFunc("POST /reset", func(answer http.ResponseWriter, _ *http.Request) {
		if err := r.reset(); err != nil {
			fail(answer, err)
			return
		}
		reply(answer, http.StatusOK, r.status())
	})
	routes.HandleFunc("POST /try", func(answer http.ResponseWriter, ask *http.Request) {
		seen, err := r.try(ask.Context(), ask.URL.Query().Get("via"))
		if err != nil {
			fail(answer, err)
			return
		}
		reply(answer, http.StatusOK, seen)
	})
	routes.HandleFunc("GET /lookup", func(answer http.ResponseWriter, ask *http.Request) {
		reply(answer, http.StatusOK, map[string][]string{"addresses": r.lookUp(ask.Context(), ask.URL.Query().Get("name"))})
	})
	routes.HandleFunc("GET /why", func(answer http.ResponseWriter, ask *http.Request) {
		reply(answer, http.StatusOK, r.why(ask.URL.Query().Get("host")))
	})
	return routes
}

// lookUp finds the addresses of a name for the app, which can't ask that itself any more. A name that goes through a
// proxy has none here, because the question alone would show where she goes. Calling code cannot override that policy.
func (r *router) lookUp(ctx context.Context, name string) []string {
	host, err := readHost(name)
	if err != nil {
		return []string{}
	}
	if way, err := r.decide(door{name: "owner", mayBeInside: true}, host); err != nil || way.proxy != nil {
		return []string{}
	}
	ctx, cancel := context.WithTimeout(ctx, dialTime)
	defer cancel()
	found, err := net.DefaultResolver.LookupHost(ctx, host)
	if err != nil {
		return []string{}
	}
	return found
}

// why says what kept a host closed for the app right now. Node only tells it that the request was cancelled.
func (r *router) why(name string) refusedOne {
	r.mu.Lock()
	defer r.mu.Unlock()
	host, err := readHost(name)
	for i := len(r.last) - 1; err == nil && i >= 0; i-- {
		if r.last[i].Host == host && r.last[i].Door == "owner" && time.Since(r.last[i].At) < 5*time.Second {
			return r.last[i]
		}
	}
	return refusedOne{}
}

type tried struct {
	Via     string `json:"via"`
	Address string `json:"address"`
	Country string `json:"country,omitempty"`
}

// try asks a page that says who is asking. It shows the owner which address a site sees on this way.
func (r *router) try(ctx context.Context, via string) (tried, error) {
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	r.mu.Lock()
	var proxy *Proxy
	if r.settings != nil && r.settings.proxy(via) != nil {
		copied := *r.settings.proxy(via)
		proxy = &copied
	}
	r.mu.Unlock()
	if proxy == nil && via != direct {
		return tried{}, errors.New("there is no such way")
	}
	goal, err := url.Parse(r.tryURL)
	if err != nil {
		return tried{}, err
	}
	client := http.Client{Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
		host, port, err := splitGoal(address, "")
		if err != nil {
			return nil, err
		}
		if proxy == nil {
			return dialDirect(ctx, host, port, func(at netip.AddrPort) error {
				if isInside(at.Addr()) {
					return leadsInside(host)
				}
				return nil
			})
		}
		conn, err := dialProxy(ctx, proxy, host, port)
		if ctx.Err() == nil {
			r.saw(proxy, err, true)
		}
		return conn, err
	}}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	ask, _ := http.NewRequestWithContext(ctx, http.MethodGet, goal.String(), nil)
	ask.Header.Set("User-Agent", "")
	answer, err := client.Do(ask)
	if err != nil {
		return tried{}, errors.New(asRefusal(err, goal.Hostname()).words)
	}
	defer answer.Body.Close()
	seen := tried{Via: via}
	lines := bufio.NewScanner(io.LimitReader(answer.Body, 64<<10))
	for lines.Scan() {
		name, value, _ := strings.Cut(lines.Text(), "=")
		switch name {
		case "ip":
			if host, err := readHost(value); err == nil {
				seen.Address = host
			}
		case "loc":
			if len(value) == 2 {
				seen.Country = value
			}
		}
	}
	if seen.Address == "" {
		return tried{}, errors.New("the way works, but " + goal.Hostname() + " didn't say which address it saw")
	}
	return seen, nil
}

func splitURLHost(text string) (string, int, error) {
	goal, err := url.Parse(text)
	if err != nil {
		return "", 0, err
	}
	port := goal.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[goal.Scheme]
	}
	number, err := strconv.Atoi(port)
	return goal.Hostname(), number, err
}
