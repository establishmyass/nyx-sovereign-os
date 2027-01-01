package llm

import (
	"crypto/tls"
	"net/http"
	"sync"
)

// tlsReport remembers which key exchange each provider host really negotiated. The client offers
// the post-quantum hybrid first, but a server may choose the classical group.
type tlsReport struct {
	mu     sync.Mutex
	groups map[string]tls.CurveID
}

func (r *tlsReport) wrap(next http.RoundTripper) http.RoundTripper {
	return roundTripFunc(func(req *http.Request) (*http.Response, error) {
		resp, err := next.RoundTrip(req)
		if err == nil && resp.TLS != nil {
			r.mu.Lock()
			if r.groups == nil {
				r.groups = make(map[string]tls.CurveID)
			}
			r.groups[req.URL.Host] = resp.TLS.CurveID
			r.mu.Unlock()
		}
		return resp, err
	})
}

// lookup returns the group name, or "" before the first TLS connection to host.
func (r *tlsReport) lookup(host string) (group string, postQuantum bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	id, ok := r.groups[host]
	if !ok {
		return "", false
	}
	return id.String(), id == tls.X25519MLKEM768
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }
