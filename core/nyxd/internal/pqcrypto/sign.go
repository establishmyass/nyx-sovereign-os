package pqcrypto

import (
	"crypto/hmac"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/sha3"
	"crypto/sha512"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// CryptoSuiteInfo documents the active CNSA 2.0 / NIST Category 5 Post-Quantum algorithms.
type CryptoSuiteInfo struct {
	Standard         string `json:"standard"`
	KEM              string `json:"kem"`
	Signature        string `json:"signature"`
	BrowserApproval  string `json:"browserApproval"`
	SymmetricCipher  string `json:"symmetricCipher"`
	PerWriteKDF      string `json:"perWriteKdf"`
	PasswordKDF      string `json:"passwordKdf"`
	HashAndAudit     string `json:"hashAndAudit"`
	TransportTLS     string `json:"transportTls"`
	StrictPQTLS      bool   `json:"strictPqTls"`
	ClassicalAllowed bool   `json:"classicalAllowed"` // true while TLS may fall back to classical X25519
}

// StrictPQTLS reports whether NYX_STRICT_PQ_TLS=1 limits outgoing TLS to the hybrid key exchange. It is off by
// default, because many providers and mail servers still offer only classical X25519.
func StrictPQTLS() bool { return os.Getenv("NYX_STRICT_PQ_TLS") == "1" }

func SuiteInfo() CryptoSuiteInfo {
	strict := StrictPQTLS()
	transport := "TLS 1.3 (X25519MLKEM768 hybrid preferred, classical X25519 accepted from peers without it)"
	if strict {
		transport = "TLS 1.3 outgoing: X25519MLKEM768 hybrid only; incoming: hybrid preferred"
	}
	return CryptoSuiteInfo{
		Standard:         "NIST Post-Quantum Category 5 / CNSA 2.0",
		KEM:              "ML-KEM-1024 (FIPS 203)",
		Signature:        "ML-DSA-87 (FIPS 204)",
		BrowserApproval:  "WebCrypto non-exportable 512-bit HMAC-SHA-512",
		SymmetricCipher:  "AES-256-GCM",
		PerWriteKDF:      "HKDF-SHA3-512",
		PasswordKDF:      "scrypt (N=131072, r=8, p=1, 128 MiB) + PBKDF2-HMAC-SHA3-512",
		HashAndAudit:     "SHA3-512 (FIPS 202)",
		TransportTLS:     transport,
		StrictPQTLS:      strict,
		ClassicalAllowed: !strict,
	}
}

// ClientTLSConfig enforces TLS 1.3 and prefers the ML-KEM hybrid key exchange; in strict mode it accepts nothing else.
func ClientTLSConfig() *tls.Config {
	if StrictPQTLS() {
		return &tls.Config{MinVersion: tls.VersionTLS13, CurvePreferences: []tls.CurveID{tls.X25519MLKEM768}}
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{
			tls.X25519MLKEM768,
			tls.X25519,
		},
	}
}

// Sum512Hex computes a lowercase hex-encoded SHA3-512 digest (512-bit / 256-bit PQ collision security).
func Sum512Hex(data []byte) string {
	sum := sha3.Sum512(data)
	return hex.EncodeToString(sum[:])
}

// EqualHex performs constant-time comparison of two strings.
func EqualConstantTime(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// RandomBytes reads n cryptographically secure random bytes.
func RandomBytes(n int) ([]byte, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return nil, err
	}
	return b, nil
}

// RandomHex returns n random bytes hex-encoded (2*n hex chars).
func RandomHex(n int) (string, error) {
	b, err := RandomBytes(n)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// Signer wraps a NIST FIPS 204 ML-DSA-87 signing keypair.
type Signer struct {
	mu   sync.RWMutex
	path string
	priv *mldsa.PrivateKey
	pub  *mldsa.PublicKey
}

// LoadOrCreateSigner loads an ML-DSA-87 32-byte seed from path or generates a fresh keypair atomically.
func LoadOrCreateSigner(path string) (*Signer, error) {
	if data, err := os.ReadFile(path); err == nil {
		seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(data)))
		if err != nil {
			return nil, fmt.Errorf("pqcrypto: corrupt ML-DSA-87 key file: %w", err)
		}
		priv, err := mldsa.NewPrivateKey(mldsa.MLDSA87(), seed)
		if err != nil {
			return nil, fmt.Errorf("pqcrypto: invalid ML-DSA-87 seed: %w", err)
		}
		return &Signer{path: path, priv: priv, pub: priv.PublicKey()}, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	priv, err := mldsa.GenerateKey(mldsa.MLDSA87())
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	encoded := base64.StdEncoding.EncodeToString(priv.Bytes()) + "\n"
	if err := writeFileAtomic(path, []byte(encoded), 0o600); err != nil {
		return nil, err
	}
	return &Signer{path: path, priv: priv, pub: priv.PublicKey()}, nil
}

// Reload reloads the ML-DSA-87 identity keypair from disk (required after backup restore!).
func (s *Signer) Reload() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return nil
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		return err
	}
	seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(data)))
	if err != nil {
		return fmt.Errorf("pqcrypto: corrupt ML-DSA-87 key file: %w", err)
	}
	priv, err := mldsa.NewPrivateKey(mldsa.MLDSA87(), seed)
	if err != nil {
		return fmt.Errorf("pqcrypto: invalid ML-DSA-87 seed: %w", err)
	}
	s.priv = priv
	s.pub = priv.PublicKey()
	return nil
}

// GenerateEphemeralSigner creates an in-memory ML-DSA-87 keypair (for CLI/tests).
func GenerateEphemeralSigner() (*Signer, error) {
	priv, err := mldsa.GenerateKey(mldsa.MLDSA87())
	if err != nil {
		return nil, err
	}
	return &Signer{priv: priv, pub: priv.PublicKey()}, nil
}

// PublicKeyBase64 returns the raw ML-DSA-87 public key encoded as standard base64.
func (s *Signer) PublicKeyBase64() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return base64.StdEncoding.EncodeToString(s.pub.Bytes())
}

// KeyID returns the truncated SHA3-512 fingerprint of the ML-DSA-87 public key.
func (s *Signer) KeyID() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return Sum512Hex(s.pub.Bytes())[:32]
}

// Sign signs message using ML-DSA-87 (FIPS 204) and returns standard base64 signature.
func (s *Signer) Sign(message []byte) (string, error) {
	s.mu.RLock()
	priv := s.priv
	s.mu.RUnlock()
	sig, err := priv.Sign(rand.Reader, message, nil)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(sig), nil
}

// VerifyMLDSA87 verifies a base64 ML-DSA-87 signature against a base64 ML-DSA-87 public key.
func VerifyMLDSA87(pubB64 string, message []byte, sigB64 string) error {
	pubBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(pubB64))
	if err != nil {
		return errors.New("pqcrypto: invalid ML-DSA-87 public key encoding")
	}
	pub, err := mldsa.NewPublicKey(mldsa.MLDSA87(), pubBytes)
	if err != nil {
		return fmt.Errorf("pqcrypto: invalid ML-DSA-87 public key: %w", err)
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sigB64))
	if err != nil {
		return errors.New("pqcrypto: invalid ML-DSA-87 signature encoding")
	}
	if err := mldsa.Verify(pub, message, sigBytes, nil); err != nil {
		return errors.New("pqcrypto: ML-DSA-87 signature verification failed")
	}
	return nil
}

// ApprovalPayload builds the canonical domain-separated bytes signed for high-risk Sentinel approvals.
func ApprovalPayload(code, argsSHA3 string, timestamp int64) []byte {
	return []byte("nyx-pq-approval-v1\n" + strings.ToUpper(strings.TrimSpace(code)) + "\n" + argsSHA3 + "\n" + strconv.FormatInt(timestamp, 10))
}

// ComputeDeviceHMAC signs an approval payload using a 512-bit device key and HMAC-SHA-512
// (WebCrypto compatible, immune to Shor's algorithm, >= 256-bit post-quantum security).
func ComputeDeviceHMAC(key []byte, code, argsSHA3 string, timestamp int64) string {
	mac := hmac.New(sha512.New, key)
	mac.Write(ApprovalPayload(code, argsSHA3, timestamp))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// VerifyDeviceHMAC verifies a browser device's HMAC-SHA-512 approval proof within +/- 120 seconds.
func VerifyDeviceHMAC(key []byte, code, argsSHA3 string, timestamp int64, sigB64 string, now time.Time) error {
	if len(key) < 32 {
		return errors.New("pqcrypto: device approval key too short")
	}
	delta := now.Unix() - timestamp
	if delta < -120 || delta > 120 {
		return errors.New("pqcrypto: approval signature timestamp out of window")
	}
	got, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sigB64))
	if err != nil || len(got) != sha512.Size {
		return errors.New("pqcrypto: malformed HMAC-SHA-512 approval proof")
	}
	mac := hmac.New(sha512.New, key)
	mac.Write(ApprovalPayload(code, argsSHA3, timestamp))
	expected := mac.Sum(nil)
	if subtle.ConstantTimeCompare(got, expected) != 1 {
		return errors.New("pqcrypto: invalid HMAC-SHA-512 approval proof")
	}
	return nil
}

// SelfTest executes a live roundtrip test of ML-KEM-1024, ML-DSA-87, AES-256-GCM, and SHA3-512.
func SelfTest() error {
	signer, err := GenerateEphemeralSigner()
	if err != nil {
		return fmt.Errorf("mldsa87 keygen: %w", err)
	}
	msg := []byte("nyx-pq-selftest-v4")
	sig, err := signer.Sign(msg)
	if err != nil {
		return fmt.Errorf("mldsa87 sign: %w", err)
	}
	if err := VerifyMLDSA87(signer.PublicKeyBase64(), msg, sig); err != nil {
		return fmt.Errorf("mldsa87 verify: %w", err)
	}
	dk, err := GenerateKEM1024()
	if err != nil {
		return fmt.Errorf("mlkem1024 keygen: %w", err)
	}
	ct, sealed, err := SealForKEM(dk.EncapsulationKey(), msg, "selftest")
	if err != nil {
		return fmt.Errorf("mlkem1024 seal: %w", err)
	}
	plain, err := OpenWithKEM(dk, ct, sealed, "selftest")
	if err != nil || string(plain) != string(msg) {
		return errors.New("mlkem1024 open mismatch")
	}
	return nil
}
