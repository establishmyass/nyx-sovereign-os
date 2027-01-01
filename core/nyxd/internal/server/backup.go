package server

import (
	"crypto/mlkem"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/egress"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	backupTicketTTL    = 10 * time.Minute
	outboundPolicyFile = "outbound_policy.json"
)

// backupTicket is a finished archive waiting for one download by the device that asked for it.
type backupTicket struct {
	path     string
	deviceID string
	expires  time.Time
}

// requireStepUp demands a fresh authenticator code. The local admin socket is exempt: reaching it already takes
// root or the nyx account on the server itself.
func (s *Server) requireStepUp(w http.ResponseWriter, isAdmin bool, code string) bool {
	if isAdmin {
		return true
	}
	err := s.auth.VerifyOwnerTOTP(code)
	if err == nil {
		return true
	}
	status := http.StatusForbidden
	if errors.Is(err, auth.ErrStepUpLocked) {
		status = http.StatusTooManyRequests
	}
	writeJSON(w, status, map[string]any{"error": "step-up verification failed: " + err.Error(), "code": "step_up_required"})
	return false
}

func (s *Server) handleBackupExport(w http.ResponseWriter, r *http.Request, dev auth.DeviceSession, isAdmin bool) {
	var body struct {
		Mode            string `json:"mode"` // "scrypt-pq" (default) | "ml-kem-1024"
		Passphrase      string `json:"passphrase"`
		KEMPublicKeyB64 string `json:"kemPublicKeyB64"`
		StepUpCode      string `json:"stepUpCode"`
		Ticket          bool   `json:"ticket"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	var ek *mlkem.EncapsulationKey1024
	switch body.Mode {
	case "", "scrypt-pq":
		if len(body.Passphrase) < 12 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "choose a recovery passphrase of at least 12 characters; without it the backup cannot be opened on a new server"})
			return
		}
	case "ml-kem-1024":
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(body.KEMPublicKeyB64))
		if err == nil {
			ek, err = mlkem.NewEncapsulationKey1024(raw)
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "this mode needs the public half of an offline recovery key (see `nyx recovery-key new`); a key that only exists on this server would be lost together with it"})
			return
		}
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "mode must be scrypt-pq or ml-kem-1024"})
		return
	}
	if !s.requireStepUp(w, isAdmin, body.StepUpCode) {
		return
	}

	rnd, err := pqcrypto.RandomHex(24)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	dir := filepath.Join(s.cfg.HomeDir, ".tmp")
	path := filepath.Join(dir, "export-"+rnd+".nyxpqbak")
	files, err := s.writeArchive(path, body.Passphrase, ek)
	if err != nil {
		_ = os.Remove(path)
		status := http.StatusInternalServerError
		if errors.Is(err, pqcrypto.ErrArchiveTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeJSON(w, status, map[string]any{"error": err.Error()})
		return
	}
	_, _ = s.store.AppendAudit(dev.Name, "backup.export", "nyxpqbak", "allowed", fmt.Sprintf("%d files, mode=%s", files, body.Mode))
	if !body.Ticket {
		defer os.Remove(path)
		s.sendArchive(w, r, path)
		return
	}
	st, err := os.Stat(path)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	s.ticketMu.Lock()
	s.tickets[rnd] = backupTicket{path: path, deviceID: dev.ID, expires: time.Now().Add(backupTicketTTL)}
	s.ticketMu.Unlock()
	time.AfterFunc(backupTicketTTL, func() { s.dropTicket(rnd) })
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "downloadUrl": "/api/v1/backup/download/" + rnd, "sizeBytes": st.Size()})
}

func (s *Server) writeArchive(path, passphrase string, ek *mlkem.EncapsulationKey1024) (int, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return 0, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	var n int
	if ek != nil {
		n, err = pqcrypto.WriteKEMArchive(f, s.cfg.HomeDir, ek, s.signer)
	} else {
		n, err = pqcrypto.WritePassphraseArchive(f, s.cfg.HomeDir, passphrase, s.backupScryptN, s.signer)
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return n, err
}

func (s *Server) sendArchive(w http.ResponseWriter, r *http.Request, path string) {
	f, err := os.Open(path)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "backup is no longer available"})
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="nyx-backup-`+time.Now().UTC().Format("20060102-150405")+`.nyxpqbak"`)
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "", time.Time{}, f)
}

func (s *Server) dropTicket(id string) {
	s.ticketMu.Lock()
	t, ok := s.tickets[id]
	delete(s.tickets, id)
	s.ticketMu.Unlock()
	if ok {
		_ = os.Remove(t.path)
	}
}

// handleBackupDownload serves a prepared archive once. The ticket is taken before the first byte goes out, so two
// requests can never share it.
func (s *Server) handleBackupDownload(w http.ResponseWriter, r *http.Request, dev auth.DeviceSession, id string) {
	s.ticketMu.Lock()
	t, ok := s.tickets[id]
	ok = ok && t.deviceID == dev.ID && time.Now().Before(t.expires)
	if ok && r.Method == http.MethodGet {
		delete(s.tickets, id)
	}
	s.ticketMu.Unlock()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "this download link has expired or was already used"})
		return
	}
	if r.Method == http.MethodGet {
		defer os.Remove(t.path)
	}
	s.sendArchive(w, r, t.path)
}

func (s *Server) handleBackupRestore(w http.ResponseWriter, r *http.Request, dev auth.DeviceSession, isAdmin bool) {
	if !s.requireStepUp(w, isAdmin, r.Header.Get("X-Nyx-Step-Up-Code")) {
		return
	}
	passphrase := r.Header.Get("X-Nyx-Passphrase")
	if b64 := strings.TrimSpace(r.Header.Get("X-Nyx-Passphrase-B64")); b64 != "" {
		dec, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "passphrase header is not valid base64"})
			return
		}
		passphrase = string(dec)
	}
	var dk *mlkem.DecapsulationKey1024
	if seed := strings.TrimSpace(r.Header.Get("X-Nyx-KEM-Seed-B64")); seed != "" {
		var err error
		if dk, err = pqcrypto.ParseKEMSeed(seed); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
	} else if passphrase == "" {
		// Archives from before 8.0.0 may be bound to the key file on this same server.
		keyPath := s.cfg.RecoveryKeyPath
		if keyPath == "" {
			keyPath = filepath.Join(s.cfg.HomeDir, ".kem.mlkem1024")
		}
		dk, _ = pqcrypto.LoadKEM1024(keyPath)
	}
	if !s.restoring.CompareAndSwap(false, true) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "another restore is already running"})
		return
	}
	defer s.restoring.Store(false)

	home := s.cfg.HomeDir
	spool, err := os.CreateTemp(s.tmpDir(), "restore-*.nyxpqbak")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer os.Remove(spool.Name())
	defer spool.Close()
	// Encryption adds a few bytes per chunk, never 1/64 of the content.
	limit := pqcrypto.MaxArchiveTotalBytes + pqcrypto.MaxArchiveTotalBytes/64
	if _, err := io.Copy(spool, http.MaxBytesReader(w, r.Body, limit)); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "backup is larger than the maximum size"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "the backup was not received completely: " + err.Error()})
		return
	}
	if _, err := spool.Seek(0, io.SeekStart); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	stage, err := pqcrypto.RestoreStageDir(home)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	allowForeign := r.Header.Get("X-Nyx-Allow-Foreign-Identity") == "1" || r.URL.Query().Get("allowForeignIdentity") == "1"
	count, err := pqcrypto.ReadAndExtractArchiveWithTrust(spool, stage, dk, passphrase, s.signer.PublicKeyBase64(), allowForeign)
	if err == nil {
		err = s.prepareRestoreStage(stage)
	}
	if err != nil {
		pqcrypto.DiscardRestoreStage(home)
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if err := s.applyRestore(stage); err != nil {
		log.Printf("server: restore failed: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "restore failed, the previous state is still active: " + err.Error()})
		return
	}
	_, _ = s.store.AppendAudit(dev.Name, "backup.restore", "nyxpqbak", "allowed", fmt.Sprintf("%d files restored, previous state kept in .pre-restore", count))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "filesVerified": count, "sessionsRevoked": true})
}

func (s *Server) tmpDir() string {
	dir := filepath.Join(s.cfg.HomeDir, ".tmp")
	_ = os.MkdirAll(dir, 0o700)
	return dir
}

// prepareRestoreStage opens the unpacked backup exactly as nyxd would, before the live state is touched. It fails on
// anything that could not be loaded later, signs every device out, and carries this machine's own proxy settings
// over, re-sealed with the key from the backup. Without them a restore would silently switch the proxy off.
func (s *Server) prepareRestoreStage(stage string) error {
	signer, err := pqcrypto.LoadOrCreateSigner(filepath.Join(stage, ".identity.mldsa87"))
	if err != nil {
		return err
	}
	vault, err := pqcrypto.OpenVault(stage)
	if err != nil {
		return fmt.Errorf("the backup's vault cannot be opened: %w", err)
	}
	st, err := store.Open(stage, signer)
	if err != nil {
		return err
	}
	if err := st.AttachVault(vault); err != nil {
		return err
	}
	entries, err := os.ReadDir(st.StateDir())
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var v any
		if _, err := st.LoadJSON(e.Name(), &v); err != nil {
			return fmt.Errorf("the backup holds unreadable state (%s): %w", e.Name(), err)
		}
	}
	if err := auth.RevokeAllInStore(st); err != nil {
		return err
	}
	var policy json.RawMessage
	ok, err := s.store.LoadJSON(outboundPolicyFile, &policy)
	if err != nil {
		return fmt.Errorf("this server's proxy settings cannot be read; save them again before restoring: %w", err)
	}
	if ok {
		if err := st.SaveJSON(outboundPolicyFile, policy); err != nil {
			return err
		}
		if pass := s.vault.Get(egress.OutboundProxyVaultKey); pass != "" {
			if err := vault.Set(egress.OutboundProxyVaultKey, pass); err != nil {
				return err
			}
		}
	}
	return pqcrypto.CarryOverLocalState(s.cfg.HomeDir, stage)
}

// applyRestore stops everything that writes state, swaps the directories and reloads every module. If any module
// cannot load the new state, the old one is put back.
func (s *Server) applyRestore(stage string) error {
	home := s.cfg.HomeDir
	s.pauseEngines()
	defer s.resumeEngines()
	s.browser.Stop()
	if err := pqcrypto.SwapInRestoredState(home, stage); err != nil {
		return errors.Join(err, s.reloadAll())
	}
	if err := s.reloadAll(); err != nil {
		if rerr := pqcrypto.RollbackRestore(home); rerr != nil {
			return errors.Join(err, rerr)
		}
		return errors.Join(err, s.reloadAll())
	}
	if err := s.auth.RevokeAllOnRestore(); err != nil {
		return err
	}
	if err := pqcrypto.CommitRestore(home); err != nil {
		return err
	}
	s.disconnectAllSSE()
	s.sentinel.ClearOnRestore()
	return nil
}

func (s *Server) reloadAll() error {
	for _, m := range []struct {
		name   string
		reload func() error
	}{
		{"vault", s.vault.Reload},
		{"identity", s.signer.Reload},
		{"store", s.store.Reload},
		{"auth", s.auth.Reload},
		{"network policy", s.egress.Reload},
		{"models", s.gateway.ReloadDiscovered},
		{"router", s.router.Reload},
		{"cairn", s.board.Reload},
		{"coding jobs", s.coding.Reload},
		{"chats", s.orch.Reload},
		{"safe", s.safe.Reload},
		{"drive", s.drive.Reload},
		{"mail", s.mail.Reload},
		{"skydive", s.skydive.Reload},
		{"pulse", s.pulse.Reload},
		{"code plans", s.plans.Reload},
	} {
		if err := m.reload(); err != nil {
			return fmt.Errorf("%s could not load: %w", m.name, err)
		}
	}
	return nil
}
