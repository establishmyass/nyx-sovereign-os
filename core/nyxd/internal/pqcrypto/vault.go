package pqcrypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha3"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

const vaultContextV4 = "nyx-vault-v4-pq"

type vaultEnvelope struct {
	Version    int    `json:"version"`
	Cipher     string `json:"cipher"`
	KDF        string `json:"kdf"`
	Salt       string `json:"salt"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

// Vault is a concurrency-safe post-quantum encrypted secret store (AES-256-GCM + HKDF-SHA3-512).
type Vault struct {
	mu        sync.RWMutex
	homeDir   string
	vaultPath string
	keyPath   string
	masterKey []byte
	secrets   map[string]string
	sensitive map[string]*regexp.Regexp // unsealed form values, matched as whole tokens when short
	transient map[string]struct{}       // runtime-only secrets (e.g. CLI OAuth tokens) scrubbed by Redact, never saved
}

// OpenVault initializes or opens Vault v4-PQ inside homeDir (mode 0700).
func OpenVault(homeDir string) (*Vault, error) {
	if err := os.MkdirAll(homeDir, 0o700); err != nil {
		return nil, err
	}
	keyPath := filepath.Join(homeDir, ".master.key")
	vaultPath := filepath.Join(homeDir, "vault.pq.json")

	masterKey, err := loadOrCreateMasterKey(keyPath, vaultPath)
	if err != nil {
		return nil, err
	}
	v := &Vault{
		homeDir:   homeDir,
		vaultPath: vaultPath,
		keyPath:   keyPath,
		masterKey: masterKey,
		secrets:   make(map[string]string),
		transient: make(map[string]struct{}),
	}
	if err := v.load(); err != nil {
		return nil, err
	}
	return v, nil
}

// externalMasterKey returns a master key injected through the environment, if one is configured.
func externalMasterKey() (key []byte, external bool, err error) {
	// Optional external secret injection via systemd LoadCredential / NYX_MASTER_KEY_FILE or NYX_MASTER_KEY.
	if envFile := strings.TrimSpace(os.Getenv("NYX_MASTER_KEY_FILE")); envFile != "" {
		data, err := os.ReadFile(envFile)
		if err != nil {
			return nil, true, fmt.Errorf("pqcrypto: cannot read NYX_MASTER_KEY_FILE: %w", err)
		}
		raw, err := hex.DecodeString(strings.TrimSpace(string(data)))
		if err != nil || len(raw) < 32 {
			return nil, true, errors.New("pqcrypto: invalid NYX_MASTER_KEY_FILE hex seed")
		}
		return raw, true, nil
	}
	if envHex := strings.TrimSpace(os.Getenv("NYX_MASTER_KEY")); envHex != "" {
		raw, err := hex.DecodeString(envHex)
		if err != nil || len(raw) < 32 {
			return nil, true, errors.New("pqcrypto: invalid NYX_MASTER_KEY hex seed")
		}
		return raw, true, nil
	}
	return nil, false, nil
}

func loadOrCreateMasterKey(keyPath, vaultPath string) ([]byte, error) {
	if raw, external, err := externalMasterKey(); err != nil || external {
		return raw, err
	}
	if data, err := os.ReadFile(keyPath); err == nil {
		raw, err := hex.DecodeString(strings.TrimSpace(string(data)))
		if err != nil || len(raw) < 32 {
			return nil, errors.New("pqcrypto: corrupt .master.key; restore original key before starting")
		}
		return raw, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if _, err := os.Stat(vaultPath); err == nil {
		return nil, errors.New("pqcrypto: vault.pq.json exists without .master.key")
	}
	// 512-bit (64-byte) master key seed.
	raw, err := RandomBytes(64)
	if err != nil {
		return nil, err
	}
	if err := writeFileAtomic(keyPath, []byte(hex.EncodeToString(raw)+"\n"), 0o600); err != nil {
		return nil, err
	}
	return raw, nil
}

func deriveVaultKey(masterKey, salt []byte, context string) ([]byte, error) {
	return hkdf.Key(sha3.New512, masterKey, salt, context, 32)
}

func (v *Vault) load() error {
	raw, err := os.ReadFile(v.vaultPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var env vaultEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("pqcrypto: invalid vault envelope: %w", err)
	}
	if env.Version != 4 || env.Cipher != "AES-256-GCM" || env.KDF != "HKDF-SHA3-512" {
		return errors.New("pqcrypto: unsupported vault format")
	}
	salt, err := base64.StdEncoding.DecodeString(env.Salt)
	if err != nil || len(salt) != 32 {
		return errors.New("pqcrypto: invalid vault salt")
	}
	nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
	if err != nil || len(nonce) != 12 {
		return errors.New("pqcrypto: invalid vault nonce")
	}
	ct, err := base64.StdEncoding.DecodeString(env.Ciphertext)
	if err != nil {
		return errors.New("pqcrypto: invalid vault ciphertext")
	}
	key, err := deriveVaultKey(v.masterKey, salt, vaultContextV4)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	aad := append([]byte(vaultContextV4), salt...)
	plain, err := aead.Open(nil, nonce, ct, aad)
	if err != nil {
		return errors.New("pqcrypto: vault authentication failed (wrong key or tampered file)")
	}
	var loaded map[string]string
	if err := json.Unmarshal(plain, &loaded); err != nil {
		return err
	}
	for k, val := range loaded {
		if val != "" {
			v.secrets[k] = val
		}
	}
	return nil
}

func (v *Vault) saveLocked() error {
	plain, err := json.Marshal(v.secrets)
	if err != nil {
		return err
	}
	salt, err := RandomBytes(32)
	if err != nil {
		return err
	}
	nonce, err := RandomBytes(12)
	if err != nil {
		return err
	}
	key, err := deriveVaultKey(v.masterKey, salt, vaultContextV4)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	aad := append([]byte(vaultContextV4), salt...)
	ct := aead.Seal(nil, nonce, plain, aad)
	env := vaultEnvelope{
		Version:    4,
		Cipher:     "AES-256-GCM",
		KDF:        "HKDF-SHA3-512",
		Salt:       base64.StdEncoding.EncodeToString(salt),
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ct),
	}
	encoded, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(v.vaultPath, append(encoded, '\n'), 0o600)
}

func (v *Vault) Set(name, value string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New("pqcrypto: secret name required")
	}
	if strings.TrimSpace(value) == "" {
		value = ""
	}
	return v.change(name, value)
}

func (v *Vault) Delete(name string) error {
	return v.change(strings.TrimSpace(name), "")
}

// change sets or (for an empty value) removes one secret, and undoes it in memory if the disk write fails.
func (v *Vault) change(name, value string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	prev, had := v.secrets[name]
	if value == "" {
		delete(v.secrets, name)
	} else {
		v.secrets[name] = value
	}
	err := v.saveLocked()
	if err != nil {
		if had {
			v.secrets[name] = prev
		} else {
			delete(v.secrets, name)
		}
	}
	return err
}

// Get resolves a secret from Vault v4-PQ first, falling back to process env if unset.
func (v *Vault) Get(name string) string {
	v.mu.RLock()
	val := v.secrets[name]
	v.mu.RUnlock()
	if val != "" {
		return val
	}
	return strings.TrimSpace(os.Getenv(name))
}

// IsReservedSystemKey identifies internal security/infrastructure secrets that MUST NEVER be
// bound to custom LLM providers or exposed for accidental deletion in the generic API keys UI.
func IsReservedSystemKey(name string) bool {
	u := strings.ToUpper(strings.TrimSpace(name))
	if u == "NYX_OWNER_TOTP_SECRET" || u == "OUTBOUND_PROXY_PASSWORD" {
		return true
	}
	return strings.HasPrefix(u, "MAIL_PASS_") || strings.HasPrefix(u, "NYX_")
}

// Keys returns the sorted names of secrets stored in the vault (never values).
func (v *Vault) Keys() []string {
	v.mu.RLock()
	defer v.mu.RUnlock()
	out := make([]string, 0, len(v.secrets))
	for k := range v.secrets {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// PublicKeys returns sorted non-system secret key names safe to list in the Settings API-keys panel.
func (v *Vault) PublicKeys() []string {
	all := v.Keys()
	out := make([]string, 0, len(all))
	for _, k := range all {
		if !IsReservedSystemKey(k) {
			out = append(out, k)
		}
	}
	return out
}

// AnonymizeIP replaces external client IPs with a keyed SHA3-512 short fingerprint so the owner's
// residential IP is never stored in cleartext inside auth.json or audit_chain.jsonl.
func (v *Vault) AnonymizeIP(ip string) string {
	clean := strings.TrimSpace(ip)
	if clean == "" || clean == "127.0.0.1" || clean == "::1" || clean == "localhost" || clean == "admin-cli" || strings.HasPrefix(clean, "ip#") {
		return clean
	}
	v.mu.RLock()
	mk := append([]byte(nil), v.masterKey...)
	v.mu.RUnlock()
	h := sha3.New512()
	_, _ = h.Write(mk)
	_, _ = h.Write([]byte("|nyx-ip-v1|"))
	_, _ = h.Write([]byte(clean))
	return "ip#" + hex.EncodeToString(h.Sum(nil))[:12]
}

// RegisterTransientSecret registers an in-memory secret (such as a Code Plan CLI OAuth token)
// so Redact scrubs it from model/tool output without persisting it into vault.pq.json.
func (v *Vault) RegisterTransientSecret(secret string) {
	s := strings.TrimSpace(secret)
	if len(s) < 12 {
		return
	}
	v.mu.Lock()
	if v.transient == nil {
		v.transient = make(map[string]struct{})
	}
	v.transient[s] = struct{}{}
	v.mu.Unlock()
}

// RegisterSensitiveValue makes Redact scrub a short value (a CVC, card number or short password) that was
// unsealed for a form. Values under 12 characters only match as a whole token, so "123" never damages "41234".
// Card numbers also match when grouped with spaces or dashes.
func (v *Vault) RegisterSensitiveValue(value string) {
	s := strings.TrimSpace(value)
	if len([]rune(s)) < 3 {
		return
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.sensitive == nil {
		v.sensitive = make(map[string]*regexp.Regexp)
	}
	if _, ok := v.sensitive[s]; ok {
		return
	}
	pattern := regexp.QuoteMeta(s)
	digits := strings.NewReplacer(" ", "", "-", "").Replace(s)
	if len(digits) >= 12 && strings.Trim(digits, "0123456789") == "" {
		pattern = strings.Join(strings.Split(digits, ""), `[ -]?`)
	}
	if len([]rune(s)) < 12 {
		pattern = `(^|[^\pL\pN])` + pattern + `($|[^\pL\pN])`
		v.sensitive[s] = regexp.MustCompile(pattern)
		return
	}
	v.sensitive[s] = regexp.MustCompile(`()` + pattern + `()`)
}

// ClearTransientSecrets removes all runtime-only transient redaction tokens.
func (v *Vault) ClearTransientSecrets() {
	v.mu.Lock()
	v.transient = make(map[string]struct{})
	v.mu.Unlock()
}

// Redact replaces any stored vault secret (>= 8 chars) or transient runtime token (>= 12 chars)
// found in text with an opaque reference.
func (v *Vault) Redact(text string) string {
	if text == "" {
		return text
	}
	v.mu.RLock()
	defer v.mu.RUnlock()
	out := text
	for _, val := range v.secrets {
		if len(val) >= 8 && strings.Contains(out, val) {
			out = strings.ReplaceAll(out, val, "[REDACTED:NYX_PQ_REF]")
		}
	}
	for val := range v.transient {
		if len(val) >= 12 && strings.Contains(out, val) {
			out = strings.ReplaceAll(out, val, "[REDACTED:NYX_PQ_REF]")
		}
	}
	for _, re := range v.sensitive {
		// Twice, because adjacent short matches share their separator.
		for i := 0; i < 2; i++ {
			out = re.ReplaceAllString(out, "${1}[REDACTED:NYX_PQ_REF]${2}")
		}
	}
	return out
}

// DeriveSubkey derives a 32-byte domain-separated AES-256 key via HKDF-SHA3-512 from the vault master key.
func (v *Vault) DeriveSubkey(salt []byte, purpose string) ([]byte, error) {
	v.mu.RLock()
	mk := append([]byte(nil), v.masterKey...)
	v.mu.RUnlock()
	return deriveVaultKey(mk, salt, purpose)
}

// SealBytes encrypts arbitrary bytes bound to a domain purpose using AES-256-GCM + HKDF-SHA3-512.
func (v *Vault) SealBytes(purpose string, plain []byte) ([]byte, error) {
	salt, err := RandomBytes(32)
	if err != nil {
		return nil, err
	}
	nonce, err := RandomBytes(12)
	if err != nil {
		return nil, err
	}
	key, err := v.DeriveSubkey(salt, "nyx-seal-v4:"+purpose)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	aad := append([]byte("nyx-seal-v4:"+purpose+":"), salt...)
	ct := aead.Seal(nil, nonce, plain, aad)
	out := make([]byte, 0, 32+12+len(ct))
	out = append(out, salt...)
	out = append(out, nonce...)
	out = append(out, ct...)
	return out, nil
}

// UnsealBytes decrypts bytes sealed by SealBytes with matching purpose.
func (v *Vault) UnsealBytes(purpose string, sealed []byte) ([]byte, error) {
	if len(sealed) < 32+12+16 {
		return nil, errors.New("pqcrypto: sealed blob too short")
	}
	salt := sealed[:32]
	nonce := sealed[32:44]
	ct := sealed[44:]
	key, err := v.DeriveSubkey(salt, "nyx-seal-v4:"+purpose)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	aad := append([]byte("nyx-seal-v4:"+purpose+":"), salt...)
	return aead.Open(nil, nonce, ct, aad)
}

// Reload refreshes the master key and decrypted secrets from disk (e.g. after backup restore).
func (v *Vault) Reload() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	mk, err := loadOrCreateMasterKey(v.keyPath, v.vaultPath)
	if err != nil {
		return err
	}
	v.masterKey = mk
	v.secrets = make(map[string]string)
	return v.load()
}

// scrubVaultFileForArchive creates an in-memory Vault v4-PQ JSON envelope excluding machine-local secrets
// (such as OUTBOUND_PROXY_PASSWORD under P4) without altering vault.pq.json on disk.
func scrubVaultFileForArchive(vaultPath, keyPath string, excludeKeys ...string) ([]byte, error) {
	if _, err := os.Stat(keyPath); err != nil {
		if _, external, kerr := externalMasterKey(); kerr != nil || !external {
			return nil, errors.New("pqcrypto: vault.pq.json cannot be backed up without its master key")
		}
	}
	mk, err := loadOrCreateMasterKey(keyPath, vaultPath)
	if err != nil {
		return nil, err
	}
	tmp := &Vault{
		vaultPath: vaultPath,
		keyPath:   keyPath,
		masterKey: mk,
		secrets:   make(map[string]string),
	}
	if err := tmp.load(); err != nil {
		return nil, err
	}
	for _, k := range excludeKeys {
		delete(tmp.secrets, k)
	}
	plain, err := json.Marshal(tmp.secrets)
	if err != nil {
		return nil, err
	}
	salt, err := RandomBytes(32)
	if err != nil {
		return nil, err
	}
	nonce, err := RandomBytes(12)
	if err != nil {
		return nil, err
	}
	key, err := deriveVaultKey(mk, salt, vaultContextV4)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	aad := append([]byte(vaultContextV4), salt...)
	ct := aead.Seal(nil, nonce, plain, aad)
	env := vaultEnvelope{
		Version:    4,
		Cipher:     "AES-256-GCM",
		KDF:        "HKDF-SHA3-512",
		Salt:       base64.StdEncoding.EncodeToString(salt),
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ct),
	}
	encoded, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(encoded, '\n'), nil
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	rnd := make([]byte, 8)
	_, _ = rand.Read(rnd)
	tmp := filepath.Join(dir, fmt.Sprintf(".tmp-%x", rnd))
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync() // make the rename itself durable; not every filesystem supports it
		_ = d.Close()
	}
	return nil
}
