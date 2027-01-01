package auth

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha512"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"hash"
	"net/url"
	"strings"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// GenerateTOTPSecret creates a 256-bit random Base32 TOTP secret (sealed in Vault v4-PQ at rest).
func GenerateTOTPSecret() (string, error) {
	raw, err := pqcrypto.RandomBytes(32)
	if err != nil {
		return "", err
	}
	return b32.EncodeToString(raw), nil
}

// TOTPURI builds an otpauth:// URI compatible with standard authenticator apps.
func TOTPURI(issuer, account, secret, algo string) string {
	if algo == "" {
		algo = "SHA512"
	}
	label := url.PathEscape(issuer + ":" + account)
	q := url.Values{}
	q.Set("secret", secret)
	q.Set("issuer", issuer)
	q.Set("algorithm", algo)
	q.Set("digits", "6")
	q.Set("period", "30")
	return "otpauth://totp/" + label + "?" + q.Encode()
}

func computeTOTP(secret string, step int64, h func() hash.Hash) (string, error) {
	key, err := b32.DecodeString(strings.ToUpper(strings.TrimSpace(secret)))
	if err != nil {
		return "", err
	}
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(step))
	mac := hmac.New(h, key)
	mac.Write(msg[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	code := (binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff) % 1_000_000
	return fmt.Sprintf("%06d", code), nil
}

// CurrentTOTP returns the current 6-digit HMAC-SHA512 TOTP code for secret at time now.
func CurrentTOTP(secret string, now time.Time) (string, error) {
	return computeTOTP(secret, now.Unix()/30, sha512.New)
}

// VerifyTOTP checks a 6-digit TOTP code across [-1, 0, +1] 30-second steps.
// Supports both HMAC-SHA512 (preferred) and HMAC-SHA1 (for authenticator apps that ignore otpauth algorithm).
func VerifyTOTP(secret, code string, now time.Time, allowSHA1Compat bool) (int64, bool) {
	clean := strings.TrimSpace(strings.ReplaceAll(code, " ", ""))
	if len(clean) != 6 {
		return 0, false
	}
	base := now.Unix() / 30
	algos := []func() hash.Hash{sha512.New}
	if allowSHA1Compat {
		algos = append(algos, sha1.New)
	}
	for _, delta := range []int64{0, -1, 1} {
		step := base + delta
		for _, fn := range algos {
			want, err := computeTOTP(secret, step, fn)
			if err == nil && pqcrypto.EqualConstantTime(want, clean) {
				return step, true
			}
		}
	}
	return 0, false
}

// GenerateRecoveryCodes produces 10 high-entropy single-use recovery codes (each 128-bit formatted XXXX-XXXX-XXXX-XXXX).
func GenerateRecoveryCodes() ([]string, error) {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	codes := make([]string, 10)
	for i := range codes {
		b, err := pqcrypto.RandomBytes(16)
		if err != nil {
			return nil, err
		}
		var sb strings.Builder
		for j, v := range b {
			if j > 0 && j%4 == 0 {
				sb.WriteByte('-')
			}
			sb.WriteByte(alphabet[int(v)%len(alphabet)])
		}
		codes[i] = sb.String()
	}
	return codes, nil
}

func normalizeRecoveryCode(code string) string {
	s := strings.ToUpper(strings.TrimSpace(code))
	s = strings.ReplaceAll(s, "-", "")
	s = strings.ReplaceAll(s, " ", "")
	return s
}
