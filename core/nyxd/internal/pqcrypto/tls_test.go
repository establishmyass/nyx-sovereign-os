package pqcrypto

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTLSReportMatchesWhatIsNegotiated(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.NotFoundHandler())
	srv.TLS = &tls.Config{CurvePreferences: []tls.CurveID{tls.X25519}} // a peer without ML-KEM
	srv.StartTLS()
	defer srv.Close()
	dial := func() error {
		cfg := ClientTLSConfig()
		cfg.InsecureSkipVerify = true // the test server's certificate is self-signed
		c, err := tls.Dial("tcp", srv.Listener.Addr().String(), cfg)
		if err == nil {
			_ = c.Close()
		}
		return err
	}
	for _, strict := range []string{"0", "1"} {
		t.Setenv("NYX_STRICT_PQ_TLS", strict)
		if worked := dial() == nil; worked != SuiteInfo().ClassicalAllowed {
			t.Fatalf("strict=%s: classical peer accepted=%v, but reported classicalAllowed=%v", strict, worked, SuiteInfo().ClassicalAllowed)
		}
	}
}
