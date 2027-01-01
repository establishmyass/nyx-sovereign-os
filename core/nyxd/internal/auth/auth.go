package auth

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	authStateFile     = "auth.json"
	totpVaultKey      = "NYX_OWNER_TOTP_SECRET"
	MinPasswordLength = 12
	claimTTL          = 10 * time.Minute
	sessionIdleTTL    = 30 * 24 * time.Hour
	failureWindow     = 15 * time.Minute
	maxIPFailures     = 10
	maxStepUpFailures = 5
	stepUpBaseLock    = time.Minute
	stepUpMaxLock     = time.Hour
)

type OwnerRecord struct {
	PasswordSaltHex string   `json:"passwordSaltHex"`
	PasswordHashHex string   `json:"passwordHashHex"`
	ScryptN         int      `json:"scryptN"`
	RecoveryHashes  []string `json:"recoveryHashes"` // SHA3-512 hex of normalized unused codes
	LastTOTPStep    int64    `json:"lastTotpStep"`
	SHA1Compat      bool     `json:"sha1Compat"`
	EnrolledAt      int64    `json:"enrolledAt"`
}

type DeviceSession struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	TokenSHA3      string `json:"tokenSha3"`
	IP             string `json:"ip"`
	CreatedAt      int64  `json:"createdAt"`
	LastSeenAt     int64  `json:"lastSeenAt"`
	ApprovalKeyB64 string `json:"approvalKeyB64,omitempty"` // 512-bit key wrapped in Vault v4-PQ (stored sealed)
	MLDSAPubB64    string `json:"mldsaPubB64,omitempty"`    // optional CLI ML-DSA-87 public key
}

type persistedAuth struct {
	Owner   *OwnerRecord    `json:"owner,omitempty"`
	Devices []DeviceSession `json:"devices,omitempty"`
}

type claimToken struct {
	TokenSHA3 string
	ExpiresAt time.Time
	DraftTOTP string
}

type Service struct {
	mu          sync.Mutex
	store       *store.Store
	vault       *pqcrypto.Vault
	scryptN     int
	scryptSem   chan struct{}
	state       persistedAuth
	claim       *claimToken
	failures    map[string][]time.Time
	lastPersist map[string]time.Time // throttles VerifySession disk fsync to every 15m
	stepUpFails int                  // consecutive wrong step-up codes
	stepUpUntil time.Time            // step-up refused until then
	usedProofs  map[string]int64     // anti-replay cache for consumed PQ approval signatures
	now         func() time.Time
}

type Options struct {
	ScryptN int // defaults to pqcrypto.DefaultScryptN (128 MiB); tests may lower
	Now     func() time.Time
}

func New(st *store.Store, vault *pqcrypto.Vault, opts Options) (*Service, error) {
	scryptN := opts.ScryptN
	if scryptN <= 0 {
		scryptN = pqcrypto.DefaultScryptN
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	s := &Service{
		store:       st,
		vault:       vault,
		scryptN:     scryptN,
		scryptSem:   make(chan struct{}, 4),
		failures:    make(map[string][]time.Time),
		lastPersist: make(map[string]time.Time),
		usedProofs:  make(map[string]int64),
		now:         nowFn,
	}
	if _, err := st.LoadJSON(authStateFile, &s.state); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Service) HasOwner() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state.Owner != nil
}

// IssueClaimLink creates a fresh 10-minute one-use first-owner enrollment token (only when no owner exists).
func (s *Service) IssueClaimLink() (token string, expiresAt time.Time, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Owner != nil {
		return "", time.Time{}, errors.New("owner is already enrolled")
	}
	raw, err := pqcrypto.RandomHex(32)
	if err != nil {
		return "", time.Time{}, err
	}
	totpSec, err := GenerateTOTPSecret()
	if err != nil {
		return "", time.Time{}, err
	}
	exp := s.now().Add(claimTTL)
	s.claim = &claimToken{
		TokenSHA3: pqcrypto.Sum512Hex([]byte(raw)),
		ExpiresAt: exp,
		DraftTOTP: totpSec,
	}
	return raw, exp, nil
}

// InspectClaim validates a live claim token and returns the pending TOTP secret & otpauth URI.
func (s *Service) InspectClaim(token, issuer string) (secret, uri string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Owner != nil {
		return "", "", errors.New("owner is already enrolled")
	}
	if s.claim == nil || s.now().After(s.claim.ExpiresAt) || !pqcrypto.EqualConstantTime(pqcrypto.Sum512Hex([]byte(token)), s.claim.TokenSHA3) {
		return "", "", errors.New("setup link expired or invalid; run `nyx link` on the server")
	}
	if issuer == "" {
		issuer = "Nyx Sovereign OS"
	}
	return s.claim.DraftTOTP, TOTPURI(issuer, "owner", s.claim.DraftTOTP, "SHA1"), nil
}

// CompleteEnrollment finalizes owner setup (password >= 12 chars + verified TOTP code),
// returning 10 single-use recovery codes and an authenticated device session cookie token.
func (s *Service) CompleteEnrollment(claimTok, password, totpCode, deviceName, ip string) (sessionToken string, recoveryCodes []string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Owner != nil {
		return "", nil, errors.New("owner is already enrolled")
	}
	if s.claim == nil || s.now().After(s.claim.ExpiresAt) || !pqcrypto.EqualConstantTime(pqcrypto.Sum512Hex([]byte(claimTok)), s.claim.TokenSHA3) {
		return "", nil, errors.New("setup link expired or invalid")
	}
	if len(password) < MinPasswordLength {
		return "", nil, fmt.Errorf("password must be at least %d characters", MinPasswordLength)
	}
	step, ok := VerifyTOTP(s.claim.DraftTOTP, totpCode, s.now(), true)
	if !ok {
		return "", nil, errors.New("invalid authenticator code")
	}

	salt, err := pqcrypto.RandomBytes(32)
	if err != nil {
		return "", nil, err
	}
	dk, err := pqcrypto.ScryptPQ([]byte(password), salt, s.scryptN, pqcrypto.DefaultScryptR, pqcrypto.DefaultScryptP, 64)
	if err != nil {
		return "", nil, err
	}
	codes, err := GenerateRecoveryCodes()
	if err != nil {
		return "", nil, err
	}
	hashes := make([]string, len(codes))
	for i, c := range codes {
		hashes[i] = pqcrypto.Sum512Hex([]byte("nyx-recovery:" + normalizeRecoveryCode(c)))
	}
	if err := s.vault.Set(totpVaultKey, s.claim.DraftTOTP); err != nil {
		return "", nil, err
	}

	s.state.Owner = &OwnerRecord{
		PasswordSaltHex: hex.EncodeToString(salt),
		PasswordHashHex: hex.EncodeToString(dk),
		ScryptN:         s.scryptN,
		RecoveryHashes:  hashes,
		LastTOTPStep:    step,
		SHA1Compat:      true,
		EnrolledAt:      s.now().UnixMilli(),
	}
	s.claim = nil

	anonIP := ip
	if s.vault != nil {
		anonIP = s.vault.AnonymizeIP(ip)
	}
	tok, _, err := s.createSessionLocked(deviceName, anonIP)
	if err != nil {
		return "", nil, err
	}
	_, _ = s.store.AppendAudit("owner", "auth.enroll", anonIP, "allowed", "owner enrolled with PQ scrypt+SHA3-512 & TOTP")
	return tok, codes, nil
}

func (s *Service) checkRateLimitLocked(ip string) error {
	if ip == "" {
		ip = "unknown"
	}
	cutoff := s.now().Add(-failureWindow)
	// Periodically prune expired IP buckets to bound memory.
	if len(s.failures) > 64 {
		for k, v := range s.failures {
			nkept := v[:0]
			for _, ts := range v {
				if ts.After(cutoff) {
					nkept = append(nkept, ts)
				}
			}
			if len(nkept) == 0 {
				delete(s.failures, k)
			} else {
				s.failures[k] = nkept
			}
		}
	}
	list := s.failures[ip]
	kept := list[:0]
	for _, ts := range list {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		delete(s.failures, ip)
	} else {
		s.failures[ip] = kept
	}
	if len(kept) >= maxIPFailures {
		return errors.New("too many failed sign-in attempts; wait 15 minutes")
	}
	return nil
}

func (s *Service) recordFailureLocked(ip string) {
	if ip == "" {
		ip = "unknown"
	}
	s.failures[ip] = append(s.failures[ip], s.now())
}

// SignIn verifies password + TOTP (or single-use recovery code) and issues a per-device session token.
// ScryptPQ runs outside s.mu behind a concurrency semaphore so brute-force requests never stall active sessions.
func (s *Service) SignIn(password, code, deviceName, ip string) (string, DeviceSession, error) {
	s.mu.Lock()
	if s.state.Owner == nil {
		s.mu.Unlock()
		return "", DeviceSession{}, errors.New("server is not enrolled yet")
	}
	if err := s.checkRateLimitLocked(ip); err != nil {
		s.mu.Unlock()
		return "", DeviceSession{}, err
	}
	// Count the attempt before the slow KDF, so parallel guesses cannot all pass the check at once.
	// A successful sign-in takes its own entry back.
	attemptAt := s.now()
	s.recordFailureLocked(ip)
	saltHex := s.state.Owner.PasswordSaltHex
	wantHashHex := s.state.Owner.PasswordHashHex
	scryptN := s.state.Owner.ScryptN
	s.mu.Unlock()

	salt, err := hex.DecodeString(saltHex)
	if err != nil {
		return "", DeviceSession{}, errors.New("corrupt owner credentials")
	}
	anonIP := ip
	if s.vault != nil {
		anonIP = s.vault.AnonymizeIP(ip)
	}

	s.scryptSem <- struct{}{}
	dk, scryptErr := pqcrypto.ScryptPQ([]byte(password), salt, scryptN, pqcrypto.DefaultScryptR, pqcrypto.DefaultScryptP, 64)
	<-s.scryptSem

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Owner == nil {
		return "", DeviceSession{}, errors.New("server is not enrolled yet")
	}
	if scryptErr != nil || !pqcrypto.EqualConstantTime(hex.EncodeToString(dk), wantHashHex) {
		_, _ = s.store.AppendAudit("anonymous", "auth.signin", anonIP, "denied", "wrong password")
		return "", DeviceSession{}, errors.New("invalid password or verification code")
	}

	totpSecret := s.vault.Get(totpVaultKey)
	step, totpOK := VerifyTOTP(totpSecret, code, s.now(), s.state.Owner.SHA1Compat)
	usedRecovery := false
	if totpOK {
		if step <= s.state.Owner.LastTOTPStep {
			return "", DeviceSession{}, errors.New("authenticator code already used; wait for the next 30-second code")
		}
		s.state.Owner.LastTOTPStep = step
	} else {
		norm := normalizeRecoveryCode(code)
		h := pqcrypto.Sum512Hex([]byte("nyx-recovery:" + norm))
		idx := -1
		for i, existing := range s.state.Owner.RecoveryHashes {
			if pqcrypto.EqualConstantTime(existing, h) {
				idx = i
				break
			}
		}
		if idx < 0 {
			_, _ = s.store.AppendAudit("owner", "auth.signin", anonIP, "denied", "wrong TOTP/recovery code")
			return "", DeviceSession{}, errors.New("invalid password or verification code")
		}
		s.state.Owner.RecoveryHashes = append(s.state.Owner.RecoveryHashes[:idx], s.state.Owner.RecoveryHashes[idx+1:]...)
		usedRecovery = true
	}

	tok, dev, err := s.createSessionLocked(deviceName, anonIP)
	if err != nil {
		return "", DeviceSession{}, err
	}
	s.forgiveAttemptLocked(ip, attemptAt)
	note := "TOTP verified"
	if usedRecovery {
		note = "single-use recovery code consumed"
	}
	_, _ = s.store.AppendAudit("owner", "auth.signin", anonIP, "allowed", note)
	return tok, dev, nil
}

func (s *Service) forgiveAttemptLocked(ip string, at time.Time) {
	if ip == "" {
		ip = "unknown"
	}
	for i, ts := range s.failures[ip] {
		if ts.Equal(at) {
			s.failures[ip] = append(s.failures[ip][:i], s.failures[ip][i+1:]...)
			return
		}
	}
}

func (s *Service) createSessionLocked(deviceName, ip string) (string, DeviceSession, error) {
	rawTok, err := pqcrypto.RandomHex(32)
	if err != nil {
		return "", DeviceSession{}, err
	}
	devID, err := pqcrypto.RandomHex(8)
	if err != nil {
		return "", DeviceSession{}, err
	}
	if strings.TrimSpace(deviceName) == "" {
		deviceName = "Browser"
	}
	nowMs := s.now().UnixMilli()
	dev := DeviceSession{
		ID:         "dev_" + devID,
		Name:       deviceName,
		TokenSHA3:  pqcrypto.Sum512Hex([]byte(rawTok)),
		IP:         ip,
		CreatedAt:  nowMs,
		LastSeenAt: nowMs,
	}
	s.state.Devices = append(s.state.Devices, dev)
	if err := s.store.SaveJSON(authStateFile, &s.state); err != nil {
		return "", DeviceSession{}, err
	}
	return rawTok, dev, nil
}

// VerifySession validates a session token and refreshes LastSeenAt.
func (s *Service) VerifySession(rawToken string) (DeviceSession, bool) {
	if rawToken == "" {
		return DeviceSession{}, false
	}
	wantHash := pqcrypto.Sum512Hex([]byte(rawToken))
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for i := range s.state.Devices {
		if pqcrypto.EqualConstantTime(s.state.Devices[i].TokenSHA3, wantHash) {
			if now.Sub(time.UnixMilli(s.state.Devices[i].LastSeenAt)) > sessionIdleTTL {
				s.state.Devices = append(s.state.Devices[:i], s.state.Devices[i+1:]...)
				_ = s.store.SaveJSON(authStateFile, &s.state)
				return DeviceSession{}, false
			}
			if now.Sub(time.UnixMilli(s.state.Devices[i].LastSeenAt)) > time.Minute {
				s.state.Devices[i].LastSeenAt = now.UnixMilli()
				devID := s.state.Devices[i].ID
				if lastP, ok := s.lastPersist[devID]; !ok || now.Sub(lastP) >= 15*time.Minute {
					s.lastPersist[devID] = now
					_ = s.store.SaveJSON(authStateFile, &s.state)
				}
			}
			return s.state.Devices[i], true
		}
	}
	return DeviceSession{}, false
}

// EnrollBrowserApprovalKey generates a fresh 512-bit key for WebCrypto non-exportable HMAC-SHA-512 signing,
// seals it into Vault v4-PQ for server-side verification, and returns raw base64 once over TLS 1.3.
func (s *Service) EnrollBrowserApprovalKey(deviceID string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i := range s.state.Devices {
		if s.state.Devices[i].ID == deviceID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", errors.New("unknown device session")
	}
	key, err := pqcrypto.RandomBytes(64)
	if err != nil {
		return "", err
	}
	sealed, err := s.vault.SealBytes("device-approval:"+deviceID, key)
	if err != nil {
		return "", err
	}
	s.state.Devices[idx].ApprovalKeyB64 = base64.StdEncoding.EncodeToString(sealed)
	if err := s.store.SaveJSON(authStateFile, &s.state); err != nil {
		return "", err
	}
	_, _ = s.store.AppendAudit("owner", "auth.device_enroll_hmac512", deviceID, "allowed", "512-bit WebCrypto HMAC-SHA-512 approval key enrolled")
	return base64.StdEncoding.EncodeToString(key), nil
}

// EnrollCLIMLDSAKey binds a CLI's NIST FIPS 204 ML-DSA-87 public key to a device session.
func (s *Service) EnrollCLIMLDSAKey(deviceID, pubB64 string) error {
	// Validate public key format strictly.
	if err := pqcrypto.VerifyMLDSA87(pubB64, []byte("probe"), "invalid"); err != nil && strings.Contains(err.Error(), "public key") {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.state.Devices {
		if s.state.Devices[i].ID == deviceID {
			s.state.Devices[i].MLDSAPubB64 = strings.TrimSpace(pubB64)
			return s.store.SaveJSON(authStateFile, &s.state)
		}
	}
	return errors.New("unknown device session")
}

// ErrStepUpLocked is returned while step-up verification is paused after repeated wrong codes.
var ErrStepUpLocked = errors.New("too many wrong authenticator codes")

// VerifyOwnerTOTP checks a live owner authenticator code before a high-risk action (enrolling an approval key,
// exporting or restoring a backup, revealing a card). Five wrong codes in a row pause it for a minute, and every
// further wrong code doubles the pause up to an hour. While paused even a correct code is refused.
func (s *Service) VerifyOwnerTOTP(code string) error {
	code = strings.TrimSpace(code)
	if code == "" {
		return errors.New("authenticator TOTP code required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Owner == nil {
		return errors.New("server is not enrolled yet")
	}
	now := s.now()
	if now.Before(s.stepUpUntil) {
		return fmt.Errorf("%w; try again in %d seconds", ErrStepUpLocked, int(s.stepUpUntil.Sub(now).Seconds())+1)
	}
	step, ok := VerifyTOTP(s.vault.Get(totpVaultKey), code, now, s.state.Owner.SHA1Compat)
	if !ok {
		s.stepUpFails++
		if over := s.stepUpFails - maxStepUpFailures; over >= 0 {
			lock := stepUpMaxLock
			if over < 6 {
				lock = min(stepUpBaseLock<<over, stepUpMaxLock)
			}
			s.stepUpUntil = now.Add(lock)
			_, _ = s.store.AppendAudit("owner", "auth.step_up", "totp", "denied", fmt.Sprintf("%d wrong codes in a row; paused for %s", s.stepUpFails, lock))
		}
		return errors.New("invalid authenticator code")
	}
	if step <= s.state.Owner.LastTOTPStep {
		return errors.New("authenticator code already used; wait for the next 30-second code")
	}
	prev := s.state.Owner.LastTOTPStep
	s.state.Owner.LastTOTPStep = step
	if err := s.store.SaveJSON(authStateFile, &s.state); err != nil {
		s.state.Owner.LastTOTPStep = prev
		return fmt.Errorf("could not record the used code: %w", err)
	}
	s.stepUpFails = 0
	s.stepUpUntil = time.Time{}
	return nil
}

// VerifyApprovalProof cryptographically verifies either a browser HMAC-SHA-512 proof or a CLI ML-DSA-87 proof,
// enforcing single-use anti-replay within the validity window.
func (s *Service) VerifyApprovalProof(deviceID, code, argsSHA3 string, timestamp int64, alg, sigB64 string) error {
	now := s.now()
	nowSec := now.Unix()
	proofKey := deviceID + "|" + strings.ToUpper(strings.TrimSpace(code)) + "|" + strings.TrimSpace(sigB64)

	s.mu.Lock()
	for k, exp := range s.usedProofs {
		if nowSec > exp {
			delete(s.usedProofs, k)
		}
	}
	if _, replayed := s.usedProofs[proofKey]; replayed {
		s.mu.Unlock()
		return errors.New("approval signature proof already consumed (replay rejected)")
	}
	var dev *DeviceSession
	for i := range s.state.Devices {
		if s.state.Devices[i].ID == deviceID {
			d := s.state.Devices[i]
			dev = &d
			break
		}
	}
	s.mu.Unlock()
	if dev == nil {
		return errors.New("device session not found or revoked")
	}
	var verifyErr error
	switch alg {
	case "HMAC-SHA-512":
		if dev.ApprovalKeyB64 == "" {
			return errors.New("browser device is not enrolled for high-risk approvals")
		}
		sealed, err := base64.StdEncoding.DecodeString(dev.ApprovalKeyB64)
		if err != nil {
			return errors.New("corrupt device approval key")
		}
		key, err := s.vault.UnsealBytes("device-approval:"+dev.ID, sealed)
		if err != nil {
			return errors.New("could not unseal device approval key")
		}
		verifyErr = pqcrypto.VerifyDeviceHMAC(key, code, argsSHA3, timestamp, sigB64, now)
	case "ML-DSA-87":
		if dev.MLDSAPubB64 == "" {
			return errors.New("CLI ML-DSA-87 key is not enrolled for this device")
		}
		delta := nowSec - timestamp
		if delta < -120 || delta > 120 {
			return errors.New("ML-DSA-87 approval signature timestamp expired")
		}
		verifyErr = pqcrypto.VerifyMLDSA87(dev.MLDSAPubB64, pqcrypto.ApprovalPayload(code, argsSHA3, timestamp), sigB64)
	default:
		return errors.New("unsupported post-quantum approval algorithm (use HMAC-SHA-512 or ML-DSA-87)")
	}
	if verifyErr != nil {
		return verifyErr
	}
	s.mu.Lock()
	s.usedProofs[proofKey] = nowSec + 300
	s.mu.Unlock()
	return nil
}

// DeviceView is the only form in which a device session leaves this package's API consumers:
// no token hash and no sealed approval key.
type DeviceView struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	IP             string `json:"ip"`
	CreatedAt      int64  `json:"createdAt"`
	LastSeenAt     int64  `json:"lastSeenAt"`
	ApprovalKeyB64 string `json:"approvalKeyB64,omitempty"` // "enrolled" or empty, never key material
	MLDSAPubB64    string `json:"mldsaPubB64,omitempty"`    // "enrolled" or empty
}

func (d DeviceSession) View() DeviceView {
	return DeviceView{
		ID:             d.ID,
		Name:           d.Name,
		IP:             d.IP,
		CreatedAt:      d.CreatedAt,
		LastSeenAt:     d.LastSeenAt,
		ApprovalKeyB64: enrolledMarker(d.ApprovalKeyB64),
		MLDSAPubB64:    enrolledMarker(d.MLDSAPubB64),
	}
}

func enrolledMarker(v string) string {
	if v != "" {
		return "enrolled"
	}
	return ""
}

func (s *Service) ListDevices() []DeviceView {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]DeviceView, len(s.state.Devices))
	for i, d := range s.state.Devices {
		out[i] = d.View()
	}
	return out
}

// RevokeDevice removes a device session. A disk error is returned and leaves the session in place, because a
// revocation that only exists in memory would come back after a restart.
func (s *Service) RevokeDevice(deviceID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.state.Devices {
		if s.state.Devices[i].ID != deviceID {
			continue
		}
		prev := s.state.Devices
		next := append(append([]DeviceSession(nil), prev[:i]...), prev[i+1:]...)
		s.state.Devices = next
		if err := s.store.SaveJSON(authStateFile, &s.state); err != nil {
			s.state.Devices = prev
			return false, err
		}
		_, _ = s.store.AppendAudit("owner", "auth.revoke_device", deviceID, "allowed", "device session revoked")
		return true, nil
	}
	return false, nil
}

// RevokeAllInStore clears every device session in a state store that is not live yet (a staged restore).
func RevokeAllInStore(st *store.Store) error {
	var state persistedAuth
	ok, err := st.LoadJSON(authStateFile, &state)
	if err != nil || !ok {
		return err
	}
	state.Devices = nil
	return st.SaveJSON(authStateFile, &state)
}

// Reload refreshes owner and device records from disk (must be followed by RevokeAllOnRestore on backup restore).
func (s *Service) Reload() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state = persistedAuth{}
	s.claim = nil
	_, err := s.store.LoadJSON(authStateFile, &s.state)
	return err
}

// RevokeAllOnRestore clears every prior device session and claim token after backup restoration.
func (s *Service) RevokeAllOnRestore() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state.Devices = nil
	s.claim = nil
	if err := s.store.SaveJSON(authStateFile, &s.state); err != nil {
		return err
	}
	_, _ = s.store.AppendAudit("system", "auth.restore_reset", "all-devices", "allowed", "all pre-restore device sessions revoked")
	return nil
}
