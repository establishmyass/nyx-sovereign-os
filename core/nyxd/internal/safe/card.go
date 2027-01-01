package safe

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
)

// ErrPersist marks a change that could not be written to disk and was rolled back in memory.
var ErrPersist = errors.New("safe: change could not be saved to disk")

// CardSecret holds unsealed card data. It is meant for the blind-fill engine and the owner reveal
// endpoint only; printing it with %v or %#v shows nothing.
type CardSecret struct {
	Holder     string
	Number     string
	ExpMonth   string // "MM"
	ExpYear    string // "YYYY"
	CVC        string
	BillingZip string
}

func (CardSecret) String() string   { return "[card redacted]" }
func (CardSecret) GoString() string { return "[card redacted]" }

// Expiry returns MM/YY, or "" if the card has no complete expiry date.
func (c CardSecret) Expiry() string {
	if c.ExpMonth == "" || len(c.ExpYear) < 2 {
		return ""
	}
	return c.ExpMonth + "/" + c.ExpYear[len(c.ExpYear)-2:]
}

type sensitiveRegistrar interface{ RegisterSensitiveValue(string) }

// registerSensitive makes the redactor scrub value from model and tool output.
func (s *Safe) registerSensitive(value string) {
	if value == "" || s.vault == nil {
		return
	}
	if r, ok := any(s.vault).(sensitiveRegistrar); ok {
		r.RegisterSensitiveValue(value)
		return
	}
	s.vault.RegisterTransientSecret(value)
}

// ResolveCardSecret unseals a card inside Go memory and registers number and CVC with the redactor.
func (s *Safe) ResolveCardSecret(id string) (CardSecret, error) {
	s.mu.RLock()
	it, ok := s.items[id]
	s.mu.RUnlock()
	if !ok || it.Kind != KindCard {
		return CardSecret{}, errors.New("safe: card not found")
	}
	c := CardSecret{
		Holder: it.Holder, BillingZip: it.BillingZip,
		ExpMonth: normalizeMonth(it.ExpMonth), ExpYear: normalizeYear(it.ExpYear),
	}
	var err error
	if it.SealedNumber != "" {
		if c.Number, err = s.unsealField(id, "number", it.SealedNumber); err != nil {
			return CardSecret{}, errors.New("safe: card number could not be decrypted")
		}
		s.registerSensitive(c.Number)
		s.registerSensitive(GroupDigits(c.Number, " "))
		s.registerSensitive(GroupDigits(c.Number, "-"))
	}
	if it.SealedCVC != "" {
		if c.CVC, err = s.unsealField(id, "cvc", it.SealedCVC); err != nil {
			return CardSecret{}, errors.New("safe: card CVC could not be decrypted")
		}
		s.registerSensitive(c.CVC)
	}
	return c, nil
}

// RevealCard returns the unsealed card to the owner. The caller must have verified a step-up code.
func (s *Safe) RevealCard(id, actor string) (CardSecret, error) {
	c, err := s.ResolveCardSecret(id)
	if err != nil {
		return CardSecret{}, err
	}
	if s.store != nil {
		// No audit entry, no reveal.
		if _, err := s.store.AppendAudit(actor, "safe.card_reveal", id, "allowed", "card shown to owner after step-up"); err != nil {
			return CardSecret{}, errors.New("safe: reveal could not be audited")
		}
	}
	return c, nil
}

// Item returns the sanitized metadata of one item.
func (s *Safe) Item(id string) (ItemView, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	it, ok := s.items[id]
	if !ok {
		return ItemView{}, false
	}
	return toView(it), true
}

// GroupDigits formats a card number the way it is usually displayed (4-6-5 for 15 digits, else fours).
func GroupDigits(digits, sep string) string {
	if len(digits) == 15 {
		return digits[:4] + sep + digits[4:10] + sep + digits[10:]
	}
	var parts []string
	for len(digits) > 4 {
		parts = append(parts, digits[:4])
		digits = digits[4:]
	}
	return strings.Join(append(parts, digits), sep)
}

func normalizeMonth(m string) string {
	m = onlyDigits(m)
	if len(m) == 1 {
		m = "0" + m
	}
	if len(m) != 2 || m < "01" || m > "12" {
		return ""
	}
	return m
}

func normalizeYear(y string) string {
	y = onlyDigits(y)
	switch len(y) {
	case 2:
		return "20" + y
	case 4:
		return y
	}
	return ""
}

var sharedSecondLevel = map[string]bool{"co": true, "com": true, "org": true, "net": true, "gov": true, "edu": true, "ac": true, "gob": true, "or": true, "ne": true}

// normalizeSites turns owner input (hosts or URLs) into lower-case host names and refuses entries that
// would cover a whole top-level domain.
func normalizeSites(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool)
	for _, raw := range in {
		h := strings.ToLower(strings.TrimSpace(raw))
		if h == "" {
			continue
		}
		if !strings.Contains(h, "://") {
			h = "https://" + h
		}
		u, err := url.Parse(h)
		if err != nil {
			return nil, fmt.Errorf("safe: %q is not a website", raw)
		}
		h = strings.TrimSuffix(strings.TrimPrefix(u.Hostname(), "*."), ".")
		h = strings.TrimPrefix(h, "www.")
		labels := strings.Split(h, ".")
		n := len(labels)
		if net.ParseIP(h) == nil {
			if n < 2 || labels[n-1] == "" || (n == 2 && len(labels[1]) == 2 && sharedSecondLevel[labels[0]]) {
				return nil, fmt.Errorf("safe: %q is too broad; enter a full site such as shop.example.com", raw)
			}
			if strings.ContainsAny(h, "*%@ /\\") {
				return nil, fmt.Errorf("safe: %q is not a website", raw)
			}
		}
		if !seen[h] {
			seen[h] = true
			out = append(out, h)
		}
	}
	return out, nil
}
