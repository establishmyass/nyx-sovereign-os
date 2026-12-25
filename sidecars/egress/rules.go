package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net/netip"
	"slices"
	"strings"
)

//go:embed presets.json
var presetsFile []byte

// presets are lists of sites that belong together. `packages/llm/tests` makes sure that every AI provider she knows is in one.
var presets = func() map[string][]string {
	lists := map[string][]string{}
	if err := json.Unmarshal(presetsFile, &lists); err != nil {
		panic(err)
	}
	return lists
}()

// target is one entry of a rule: a site with all below it, a network, a list, or everything.
type target struct {
	all     bool
	site    string
	network netip.Prefix
	sites   []string
}

func readTarget(text string) (target, error) {
	if text == "*" {
		return target{all: true}, nil
	}
	if name, found := strings.CutPrefix(text, "preset:"); found {
		if sites, known := presets[name]; known {
			return target{sites: sites}, nil
		}
		return target{}, fmt.Errorf("there is no list called %q", cut(name))
	}
	if network, err := netip.ParsePrefix(text); err == nil {
		if ip := network.Addr(); ip.Is4In6() {
			// The hosts here are always written in the short way, so a network in the long one would never fit.
			if network.Bits() < 96 {
				return target{}, fmt.Errorf("in a rule, %q is no network", cut(text))
			}
			network = netip.PrefixFrom(ip.Unmap(), network.Bits()-96)
		}
		return target{network: network.Masked()}, nil
	}
	host, err := readHost(strings.TrimPrefix(text, "*."))
	if err != nil {
		return target{}, fmt.Errorf("in a rule, %w", err)
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return target{network: netip.PrefixFrom(ip, ip.BitLen())}, nil
	}
	return target{site: host}, nil
}

func isBelow(host, site string) bool { return host == site || strings.HasSuffix(host, "."+site) }

func (t target) fits(host string) bool {
	if t.all || t.site != "" && isBelow(host, t.site) {
		return true
	}
	if t.network.IsValid() {
		ip, err := netip.ParseAddr(host)
		return err == nil && t.network.Contains(ip)
	}
	return slices.ContainsFunc(t.sites, func(site string) bool { return isBelow(host, site) })
}

// route is what the rules say about one host. Exactly one of the three is true: there is a proxy, it is direct, or it stops.
type route struct {
	via   string
	proxy *Proxy
	// onlyInside is for a name or number of the owner's own network, which a rule sends to a proxy that can't get there. It
	// may open what really is inside, and nothing on the internet, because that belongs to the proxy.
	onlyInside bool
	// rule is the place of the rule that fits. Rules in front of it about networks hold for where a name leads, too.
	rule int
}

func (r route) isSame(other route) bool {
	return r.via == other.via && r.onlyInside == other.onlyInside && (r.proxy == nil) == (other.proxy == nil) && (r.proxy == nil || *r.proxy == *other.proxy)
}

// routeOf looks for the first rule that fits. What no rule names stays closed, so a rule that got lost never opens the
// way with the address of this server. The host is one that readHost gave.
func (s *Settings) routeOf(door, host string) route {
	for place, rule := range s.Rules {
		if !rule.isFor(door) {
			continue
		}
		for _, to := range rule.To {
			goal, err := readTarget(to)
			if err != nil {
				return route{via: stop}
			}
			if !goal.fits(host) {
				continue
			}
			if rule.Via == direct || rule.Via == stop {
				return route{via: rule.Via, rule: place}
			}
			proxy := s.proxy(rule.Via)
			if proxy == nil {
				return route{via: stop}
			}
			if ip, err := netip.ParseAddr(host); err == nil && isInside(ip) || isLocalName(host) {
				return route{via: direct, onlyInside: true, rule: place}
			}
			return route{via: rule.Via, proxy: proxy, rule: place}
		}
	}
	return route{via: stop}
}

func (r Rule) isFor(door string) bool { return len(r.From) == 0 || slices.Contains(r.From, door) }

// sendsElsewhere is true for an address that a rule about its network, in front of the one for the name, doesn't let out
// directly. Otherwise a rule for a network would hold only for programs that say the number.
func (s *Settings) sendsElsewhere(door string, before int, ip netip.Addr) bool {
	for _, rule := range s.Rules[:min(before, len(s.Rules))] {
		if !rule.isFor(door) {
			continue
		}
		for _, to := range rule.To {
			if goal, err := readTarget(to); err != nil || goal.network.IsValid() && goal.network.Contains(ip.Unmap().WithZone("")) {
				return rule.Via != direct
			}
		}
	}
	return false
}
