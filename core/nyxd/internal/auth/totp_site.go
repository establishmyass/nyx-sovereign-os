package auth

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// SiteTOTP describes the second factor of a third-party website stored in the Personal Safe.
// Unlike the owner's own Nyx login (HMAC-SHA512, see CurrentTOTP/VerifyTOTP), websites use the
// RFC 6238 defaults HMAC-SHA1, 6 digits and 30 seconds unless their otpauth:// URI says otherwise.
type SiteTOTP struct {
	Secret    string // upper-case Base32 without padding
	Algorithm string // "SHA1" | "SHA256" | "SHA512"
	Digits    int
	Period    int // seconds
}

// ParseSiteTOTP accepts a bare Base32 seed or a full otpauth://totp/ URI. Spaces, dashes, padding
// and lower case are tolerated. Errors never contain the seed.
func ParseSiteTOTP(raw string) (SiteTOTP, error) {
	p := SiteTOTP{Algorithm: "SHA1", Digits: 6, Period: 30}
	raw = strings.TrimSpace(raw)
	secret := raw
	if strings.HasPrefix(strings.ToLower(raw), "otpauth:") {
		u, err := url.Parse(raw)
		if err != nil {
			return SiteTOTP{}, errors.New("totp: invalid otpauth URI")
		}
		if !strings.EqualFold(u.Host, "totp") {
			return SiteTOTP{}, errors.New("totp: only otpauth://totp URIs are supported")
		}
		q := make(map[string]string)
		for k, v := range u.Query() {
			if len(v) > 0 {
				q[strings.ToLower(k)] = strings.TrimSpace(v[0])
			}
		}
		secret = q["secret"]
		if v := q["algorithm"]; v != "" {
			alg := strings.ToUpper(strings.NewReplacer("-", "", "_", "").Replace(v))
			p.Algorithm = strings.TrimPrefix(alg, "HMAC")
		}
		if v := q["digits"]; v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				return SiteTOTP{}, errors.New("totp: invalid digits")
			}
			p.Digits = n
		}
		if v := q["period"]; v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				return SiteTOTP{}, errors.New("totp: invalid period")
			}
			p.Period = n
		}
	}
	p.Secret = strings.ToUpper(strings.NewReplacer(" ", "", "\t", "", "\n", "", "\r", "", "-", "", "=", "").Replace(secret))
	if p.hash() == nil {
		return SiteTOTP{}, errors.New("totp: unsupported algorithm (use SHA1, SHA256 or SHA512)")
	}
	if p.Digits < 6 || p.Digits > 8 {
		return SiteTOTP{}, errors.New("totp: digits must be 6, 7 or 8")
	}
	if p.Period < 5 || p.Period > 3600 {
		return SiteTOTP{}, errors.New("totp: period must be between 5 and 3600 seconds")
	}
	if key, err := b32.DecodeString(p.Secret); err != nil || len(key) == 0 {
		return SiteTOTP{}, errors.New("totp: invalid Base32 secret")
	}
	return p, nil
}

func (p SiteTOTP) hash() func() hash.Hash {
	switch p.Algorithm {
	case "SHA1":
		return sha1.New
	case "SHA256":
		return sha256.New
	case "SHA512":
		return sha512.New
	}
	return nil
}

// Canonical returns the form sealed at rest: the bare seed for RFC defaults (readable by older
// releases), otherwise an otpauth URI carrying the parameters.
func (p SiteTOTP) Canonical() string {
	if p.Algorithm == "SHA1" && p.Digits == 6 && p.Period == 30 {
		return p.Secret
	}
	q := url.Values{}
	q.Set("secret", p.Secret)
	q.Set("algorithm", p.Algorithm)
	q.Set("digits", strconv.Itoa(p.Digits))
	q.Set("period", strconv.Itoa(p.Period))
	return "otpauth://totp/site?" + q.Encode()
}

// Code returns the code valid at now and the number of seconds it stays valid.
func (p SiteTOTP) Code(now time.Time) (string, int, error) {
	h := p.hash()
	if h == nil || p.Period <= 0 {
		return "", 0, errors.New("totp: invalid parameters")
	}
	key, err := b32.DecodeString(p.Secret)
	if err != nil {
		return "", 0, errors.New("totp: invalid Base32 secret")
	}
	period := int64(p.Period)
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(now.Unix()/period))
	mac := hmac.New(h, key)
	mac.Write(msg[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	mod := uint32(1)
	for i := 0; i < p.Digits; i++ {
		mod *= 10
	}
	code := (binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff) % mod
	return fmt.Sprintf("%0*d", p.Digits, code), int(period - now.Unix()%period), nil
}
