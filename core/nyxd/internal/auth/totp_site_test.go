package auth

import (
	"encoding/base32"
	"net/url"
	"strings"
	"testing"
	"time"
)

// RFC 6238 Appendix B vectors (8 digits, 30 s) for SHA1, SHA256 and SHA512.
func TestSiteTOTPRFC6238Vectors(t *testing.T) {
	seed := func(n int) string {
		return base32.StdEncoding.EncodeToString([]byte(strings.Repeat("1234567890", 7)[:n]))
	}
	secrets := map[string]string{"SHA1": seed(20), "SHA256": seed(32), "SHA512": seed(64)}
	for _, tc := range []struct {
		at   int64
		want map[string]string
	}{
		{59, map[string]string{"SHA1": "94287082", "SHA256": "46119246", "SHA512": "90693936"}},
		{1111111109, map[string]string{"SHA1": "07081804", "SHA256": "68084774", "SHA512": "25091201"}},
		{1111111111, map[string]string{"SHA1": "14050471", "SHA256": "67062674", "SHA512": "99943326"}},
		{1234567890, map[string]string{"SHA1": "89005924", "SHA256": "91819424", "SHA512": "93441116"}},
		{2000000000, map[string]string{"SHA1": "69279037", "SHA256": "90698825", "SHA512": "38618901"}},
		{20000000000, map[string]string{"SHA1": "65353130", "SHA256": "77737706", "SHA512": "47863826"}},
	} {
		for alg, want := range tc.want {
			uri := "otpauth://totp/Example:alice?secret=" + url.QueryEscape(secrets[alg]) + "&algorithm=" + alg + "&digits=8&period=30"
			p, err := ParseSiteTOTP(uri)
			if err != nil {
				t.Fatalf("%s: %v", alg, err)
			}
			got, _, err := p.Code(time.Unix(tc.at, 0))
			if err != nil || got != want {
				t.Fatalf("%s at %d: got %q want %q (%v)", alg, tc.at, got, want, err)
			}
			again, err := ParseSiteTOTP(p.Canonical())
			if err != nil || again != p {
				t.Fatalf("canonical form does not round-trip: %+v vs %+v (%v)", again, p, err)
			}
		}
	}
}

func TestParseSiteTOTPFormsAndLimits(t *testing.T) {
	const clean = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	for _, in := range []string{
		clean,
		"gezd gnbv gy3t qojq gezd gnbv gy3t qojq",
		"otpauth://totp/x?secret=gezdgnbvgy3tqojqgezdgnbvgy3tqojq%3D%3D%3D%3D&issuer=Ex",
		"OTPAUTH://totp/x?secret=GEZD+GNBV+GY3T+QOJQ+GEZD+GNBV+GY3T+QOJQ",
	} {
		p, err := ParseSiteTOTP(in)
		if err != nil || p.Secret != clean || p.Algorithm != "SHA1" || p.Digits != 6 || p.Period != 30 {
			t.Fatalf("%q: %+v %v", in, p, err)
		}
		if p.Canonical() != clean {
			t.Fatalf("default parameters must stay a bare seed, got %q", p.Canonical())
		}
	}
	p, err := ParseSiteTOTP("otpauth://totp/x?secret=" + clean + "&period=60&algorithm=sha-256")
	if err != nil || p.Algorithm != "SHA256" {
		t.Fatalf("%+v %v", p, err)
	}
	if _, rem, _ := p.Code(time.Unix(61, 0)); rem != 59 {
		t.Fatalf("remaining seconds must honour a 60 s period, got %d", rem)
	}
	for _, bad := range []string{
		"", "not base32 !!", "otpauth://hotp/x?secret=" + clean, "otpauth://totp/x?digits=6",
		"otpauth://totp/x?secret=" + clean + "&algorithm=MD5",
		"otpauth://totp/x?secret=" + clean + "&digits=12",
		"otpauth://totp/x?secret=" + clean + "&period=0",
	} {
		if _, err := ParseSiteTOTP(bad); err == nil {
			t.Fatalf("expected %q to be rejected", bad)
		} else if strings.Contains(err.Error(), clean) {
			t.Fatal("error leaks the seed")
		}
	}
}
