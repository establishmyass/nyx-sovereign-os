package drive

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha3"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	driveIndexFile = "drive_index.json"
	blobMagic      = "NYXDRV1\x00"
	chunkSize      = 64 * 1024
)

type AIAccess string

const (
	AINone      AIAccess = "none"
	AIRead      AIAccess = "read"
	AIReadWrite AIAccess = "read-write"
)

type Entry struct {
	Path      string   `json:"path"`
	Name      string   `json:"name"`
	IsDir     bool     `json:"isDir"`
	SizeBytes int64    `json:"sizeBytes"`
	MimeType  string   `json:"mimeType,omitempty"`
	SHA3_512  string   `json:"sha3_512,omitempty"`
	BlobID    string   `json:"blobId,omitempty"`
	AIAccess  AIAccess `json:"aiAccess,omitempty"` // explicit override on folders; inherited otherwise
	UpdatedAt int64    `json:"updatedAt"`
}

type ShareLink struct {
	Token            string `json:"token"`
	Path             string `json:"path"`
	FileName         string `json:"fileName"`
	SizeBytes        int64  `json:"sizeBytes"`
	SHA3_512         string `json:"sha3_512"`
	RequiresPasscode bool   `json:"requiresPasscode"`
	PassSalt         string `json:"passSalt,omitempty"`
	PassHash         string `json:"passHash,omitempty"`
	ExpiresAt        int64  `json:"expiresAt"`
	SignerKeyID      string `json:"signerKeyId,omitempty"`
	Signature        string `json:"signature,omitempty"` // ML-DSA-87 over canonical share metadata
	CreatedAt        int64  `json:"createdAt"`
}

type WebDAVToken struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	TokenHash string `json:"tokenHash"` // SHA3-512 hex of nyxdav_... token
	CreatedAt int64  `json:"createdAt"`
}

type persistedDrive struct {
	Entries      map[string]*Entry      `json:"entries"`
	Shares       map[string]*ShareLink  `json:"shares"`
	WebDAVTokens map[string]*WebDAVToken `json:"webdavTokens"`
}

type Drive struct {
	mu         sync.RWMutex
	store      *store.Store
	vault      *pqcrypto.Vault
	signer     *pqcrypto.Signer
	blobDir    string
	trustProxy bool
	state      persistedDrive
	davMu      sync.Mutex
	davFails   map[string][]time.Time
}

func (d *Drive) SetTrustProxy(v bool) {
	d.mu.Lock()
	d.trustProxy = v
	d.mu.Unlock()
}

func New(homeDir string, st *store.Store, vault *pqcrypto.Vault, signer *pqcrypto.Signer) (*Drive, error) {
	blobDir := filepath.Join(homeDir, "drive", "blobs")
	if err := os.MkdirAll(blobDir, 0o700); err != nil {
		return nil, err
	}
	d := &Drive{
		store:    st,
		vault:    vault,
		signer:   signer,
		blobDir:  blobDir,
		davFails: make(map[string][]time.Time),
	}
	if err := d.Reload(); err != nil {
		return nil, err
	}
	return d, nil
}

func (d *Drive) Reload() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.state = persistedDrive{
		Entries:      make(map[string]*Entry),
		Shares:       make(map[string]*ShareLink),
		WebDAVTokens: make(map[string]*WebDAVToken),
	}
	if d.store != nil {
		_, _ = d.store.LoadJSON(driveIndexFile, &d.state)
		if d.state.Entries == nil {
			d.state.Entries = make(map[string]*Entry)
		}
		if d.state.Shares == nil {
			d.state.Shares = make(map[string]*ShareLink)
		}
		if d.state.WebDAVTokens == nil {
			d.state.WebDAVTokens = make(map[string]*WebDAVToken)
		}
	}
	now := time.Now().UnixMilli()
	changed := false
	if _, ok := d.state.Entries["/"]; !ok {
		d.state.Entries["/"] = &Entry{Path: "/", Name: "/", IsDir: true, AIAccess: AINone, UpdatedAt: now}
		changed = true
	}
	if _, ok := d.state.Entries["/Personal"]; !ok {
		d.state.Entries["/Personal"] = &Entry{Path: "/Personal", Name: "Personal", IsDir: true, AIAccess: AINone, UpdatedAt: now}
		changed = true
	}
	if _, ok := d.state.Entries["/Nyx-Shared"]; !ok {
		d.state.Entries["/Nyx-Shared"] = &Entry{Path: "/Nyx-Shared", Name: "Nyx-Shared", IsDir: true, AIAccess: AIReadWrite, UpdatedAt: now}
		changed = true
	}
	if changed {
		_ = d.saveLocked()
	}
	return nil
}

func (d *Drive) saveLocked() error {
	if d.store == nil {
		return nil
	}
	return d.store.SaveJSON(driveIndexFile, &d.state)
}

func CleanPath(p string) (string, error) {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if p == "" || p == "/" {
		return "/", nil
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	c := path.Clean(p)
	if strings.Contains(c, "..") || !strings.HasPrefix(c, "/") {
		return "", errors.New("drive: invalid path")
	}
	return c, nil
}

func (d *Drive) effectiveAIAccessLocked(p string) AIAccess {
	cur := p
	for {
		if e, ok := d.state.Entries[cur]; ok && e.IsDir && e.AIAccess != "" {
			return e.AIAccess
		}
		if cur == "/" {
			return AINone
		}
		cur = path.Dir(cur)
	}
}

func (d *Drive) ensureParentsLocked(p string) {
	parent := path.Dir(p)
	if parent == "/" || parent == "." {
		return
	}
	if _, ok := d.state.Entries[parent]; ok {
		return
	}
	d.ensureParentsLocked(parent)
	d.state.Entries[parent] = &Entry{
		Path:      parent,
		Name:      path.Base(parent),
		IsDir:     true,
		UpdatedAt: time.Now().UnixMilli(),
	}
}

func (d *Drive) checkParentsNotFilesLocked(p string) error {
	cur := path.Dir(p)
	for cur != "/" && cur != "." {
		if existing, ok := d.state.Entries[cur]; ok && !existing.IsDir {
			return fmt.Errorf("drive: parent path %q is a file, not a folder", cur)
		}
		cur = path.Dir(cur)
	}
	return nil
}

// Mkdir creates a folder (and parent folders) inside the Drive VFS.
func (d *Drive) Mkdir(rawPath string, access AIAccess) (Entry, error) {
	p, err := CleanPath(rawPath)
	if err != nil || p == "/" {
		return Entry{}, errors.New("drive: invalid folder path")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if existing, ok := d.state.Entries[p]; ok {
		if !existing.IsDir {
			return Entry{}, errors.New("drive: file exists at path")
		}
		return *existing, nil
	}
	if err := d.checkParentsNotFilesLocked(p); err != nil {
		return Entry{}, err
	}
	d.ensureParentsLocked(p)
	e := &Entry{
		Path:      p,
		Name:      path.Base(p),
		IsDir:     true,
		AIAccess:  access,
		UpdatedAt: time.Now().UnixMilli(),
	}
	d.state.Entries[p] = e
	if err := d.saveLocked(); err != nil {
		return Entry{}, err
	}
	cp := *e
	cp.AIAccess = d.effectiveAIAccessLocked(p)
	return cp, nil
}

func (d *Drive) SetFolderAccess(rawPath string, access AIAccess) (Entry, error) {
	p, err := CleanPath(rawPath)
	if err != nil || p == "/" {
		return Entry{}, errors.New("drive: cannot change root access")
	}
	switch access {
	case AINone, AIRead, AIReadWrite:
	default:
		return Entry{}, errors.New("drive: invalid aiAccess value")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	e, ok := d.state.Entries[p]
	if !ok || !e.IsDir {
		return Entry{}, errors.New("drive: folder not found")
	}
	e.AIAccess = access
	e.UpdatedAt = time.Now().UnixMilli()
	_ = d.saveLocked()
	if d.store != nil {
		_, _ = d.store.AppendAudit("owner", "drive.access", p, "allowed", string(access))
	}
	return *e, nil
}

// Put streams a file into AES-256-GCM + HKDF-SHA3-512 64 KiB chunk-encrypted at-rest storage.
func (d *Drive) Put(rawPath string, r io.Reader, mimeType string) (Entry, error) {
	p, err := CleanPath(rawPath)
	if err != nil || p == "/" {
		return Entry{}, errors.New("drive: invalid file path")
	}
	d.mu.RLock()
	if existing, ok := d.state.Entries[p]; ok && existing.IsDir {
		d.mu.RUnlock()
		return Entry{}, errors.New("drive: cannot overwrite directory with file")
	}
	if err := d.checkParentsNotFilesLocked(p); err != nil {
		d.mu.RUnlock()
		return Entry{}, err
	}
	d.mu.RUnlock()
	blobID, err := pqcrypto.RandomHex(12)
	if err != nil {
		return Entry{}, err
	}
	salt, err := pqcrypto.RandomBytes(32)
	if err != nil {
		return Entry{}, err
	}
	key, err := d.vault.DeriveSubkey(salt, "nyx-drive-v1:"+blobID)
	if err != nil {
		return Entry{}, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return Entry{}, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return Entry{}, err
	}

	tmpPath := filepath.Join(d.blobDir, blobID+".tmp")
	finalPath := filepath.Join(d.blobDir, blobID+".nyxblob")
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return Entry{}, err
	}
	cleanup := func() {
		_ = f.Close()
		_ = os.Remove(tmpPath)
	}
	// Header: magic (8) + salt (32)
	if _, err := f.Write([]byte(blobMagic)); err != nil {
		cleanup()
		return Entry{}, err
	}
	if _, err := f.Write(salt); err != nil {
		cleanup()
		return Entry{}, err
	}

	plainHash := sha3.New512()
	buf := make([]byte, chunkSize)
	var totalBytes int64
	var idx uint64
	for {
		n, rerr := io.ReadFull(r, buf)
		if n > 0 {
			plain := buf[:n]
			_, _ = plainHash.Write(plain)
			totalBytes += int64(n)

			nonce, err := pqcrypto.RandomBytes(12)
			if err != nil {
				cleanup()
				return Entry{}, err
			}
			var aad [16]byte
			binary.LittleEndian.PutUint64(aad[0:8], idx)
			binary.LittleEndian.PutUint64(aad[8:16], uint64(n))
			ct := aead.Seal(nil, nonce, plain, aad[:])

			var lenBuf [4]byte
			binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(ct)))
			if _, err := f.Write(lenBuf[:]); err != nil {
				cleanup()
				return Entry{}, err
			}
			if _, err := f.Write(nonce); err != nil {
				cleanup()
				return Entry{}, err
			}
			if _, err := f.Write(ct); err != nil {
				cleanup()
				return Entry{}, err
			}
			idx++
		}
		if rerr == io.EOF || rerr == io.ErrUnexpectedEOF {
			break
		}
		if rerr != nil {
			cleanup()
			return Entry{}, rerr
		}
	}
	if err := f.Sync(); err != nil {
		cleanup()
		return Entry{}, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return Entry{}, err
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return Entry{}, err
	}

	if mimeType == "" {
		mimeType = mime.TypeByExtension(filepath.Ext(p))
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
	}

	d.mu.Lock()
	if prev, ok := d.state.Entries[p]; ok && prev.IsDir {
		d.mu.Unlock()
		_ = os.Remove(finalPath)
		return Entry{}, errors.New("drive: cannot overwrite directory with file")
	}
	if err := d.checkParentsNotFilesLocked(p); err != nil {
		d.mu.Unlock()
		_ = os.Remove(finalPath)
		return Entry{}, err
	}
	var oldBlob string
	if prev, ok := d.state.Entries[p]; ok && !prev.IsDir {
		oldBlob = prev.BlobID
	}
	d.ensureParentsLocked(p)
	e := &Entry{
		Path:      p,
		Name:      path.Base(p),
		IsDir:     false,
		SizeBytes: totalBytes,
		MimeType:  mimeType,
		SHA3_512:  hex.EncodeToString(plainHash.Sum(nil)),
		BlobID:    blobID,
		UpdatedAt: time.Now().UnixMilli(),
	}
	d.state.Entries[p] = e
	err = d.saveLocked()
	eff := d.effectiveAIAccessLocked(p)
	d.mu.Unlock()
	if err != nil {
		_ = os.Remove(finalPath)
		return Entry{}, err
	}
	if oldBlob != "" && oldBlob != blobID {
		_ = os.Remove(filepath.Join(d.blobDir, oldBlob+".nyxblob"))
	}
	cp := *e
	cp.AIAccess = eff
	return cp, nil
}

// PrepareRead resolves a file entry for streaming download so HTTP headers can be written before streaming.
func (d *Drive) PrepareRead(rawPath string) (Entry, error) {
	p, err := CleanPath(rawPath)
	if err != nil {
		return Entry{}, err
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	e, ok := d.state.Entries[p]
	if !ok || e.IsDir {
		return Entry{}, os.ErrNotExist
	}
	return *e, nil
}

// StreamBlob decrypts an already-resolved Entry chunk-by-chunk directly to w (zero full-file RAM buffering).
func (d *Drive) StreamBlob(e Entry, w io.Writer) error {
	return d.decryptBlob(e, w)
}

// ReadStream decrypts a stored file into w, verifying every AES-256-GCM chunk and final SHA3-512 digest.
func (d *Drive) ReadStream(rawPath string, w io.Writer) (Entry, error) {
	cp, err := d.PrepareRead(rawPath)
	if err != nil {
		return Entry{}, err
	}
	return cp, d.decryptBlob(cp, w)
}

func (d *Drive) decryptBlob(e Entry, w io.Writer) error {
	f, err := os.Open(filepath.Join(d.blobDir, e.BlobID+".nyxblob"))
	if err != nil {
		return err
	}
	defer f.Close()

	hdr := make([]byte, len(blobMagic)+32)
	if _, err := io.ReadFull(f, hdr); err != nil {
		return errors.New("drive: corrupt blob header")
	}
	if string(hdr[:len(blobMagic)]) != blobMagic {
		return errors.New("drive: invalid blob magic")
	}
	salt := hdr[len(blobMagic):]
	key, err := d.vault.DeriveSubkey(salt, "nyx-drive-v1:"+e.BlobID)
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

	plainHash := sha3.New512()
	var idx uint64
	var lenBuf [4]byte
	nonce := make([]byte, 12)
	for {
		_, err := io.ReadFull(f, lenBuf[:])
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("drive: truncated chunk length")
		}
		ctLen := binary.LittleEndian.Uint32(lenBuf[:])
		if ctLen < 16 || ctLen > chunkSize+64 {
			return errors.New("drive: invalid chunk size")
		}
		if _, err := io.ReadFull(f, nonce); err != nil {
			return errors.New("drive: truncated chunk nonce")
		}
		ct := make([]byte, ctLen)
		if _, err := io.ReadFull(f, ct); err != nil {
			return errors.New("drive: truncated chunk ciphertext")
		}
		var aad [16]byte
		binary.LittleEndian.PutUint64(aad[0:8], idx)
		binary.LittleEndian.PutUint64(aad[8:16], uint64(ctLen-16))
		plain, err := aead.Open(nil, nonce, ct, aad[:])
		if err != nil {
			return errors.New("drive: AES-256-GCM authentication failed (tampered blob)")
		}
		_, _ = plainHash.Write(plain)
		if _, err := w.Write(plain); err != nil {
			return err
		}
		idx++
	}
	if hex.EncodeToString(plainHash.Sum(nil)) != e.SHA3_512 {
		return errors.New("drive: SHA3-512 plaintext integrity mismatch")
	}
	return nil
}

func (d *Drive) Stat(rawPath string) (Entry, bool) {
	p, err := CleanPath(rawPath)
	if err != nil {
		return Entry{}, false
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	e, ok := d.state.Entries[p]
	if !ok {
		return Entry{}, false
	}
	cp := *e
	cp.AIAccess = d.effectiveAIAccessLocked(p)
	return cp, true
}

func (d *Drive) List(rawPath string) ([]Entry, AIAccess, error) {
	p, err := CleanPath(rawPath)
	if err != nil {
		return nil, AINone, err
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	dir, ok := d.state.Entries[p]
	if !ok || !dir.IsDir {
		return nil, AINone, os.ErrNotExist
	}
	var out []Entry
	for k, e := range d.state.Entries {
		if k == p {
			continue
		}
		if path.Dir(k) == p {
			cp := *e
			cp.AIAccess = d.effectiveAIAccessLocked(k)
			out = append(out, cp)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, d.effectiveAIAccessLocked(p), nil
}

func (d *Drive) Delete(rawPath string) error {
	p, err := CleanPath(rawPath)
	if err != nil || p == "/" || p == "/Personal" || p == "/Nyx-Shared" {
		return errors.New("drive: cannot delete protected root space")
	}
	d.mu.Lock()
	if _, ok := d.state.Entries[p]; !ok {
		d.mu.Unlock()
		return os.ErrNotExist
	}
	prefix := p + "/"
	var blobs []string
	for k, e := range d.state.Entries {
		if k == p || strings.HasPrefix(k, prefix) {
			if !e.IsDir && e.BlobID != "" {
				blobs = append(blobs, e.BlobID)
			}
			delete(d.state.Entries, k)
		}
	}
	_ = d.saveLocked()
	d.mu.Unlock()
	for _, bid := range blobs {
		_ = os.Remove(filepath.Join(d.blobDir, bid+".nyxblob"))
	}
	return nil
}

func (d *Drive) Move(srcRaw, dstRaw string) error {
	src, err := CleanPath(srcRaw)
	if err != nil || src == "/" || src == "/Personal" || src == "/Nyx-Shared" {
		return errors.New("drive: invalid source path")
	}
	dst, err := CleanPath(dstRaw)
	if err != nil || dst == "/" || dst == src || strings.HasPrefix(dst, src+"/") {
		return errors.New("drive: invalid destination path")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, ok := d.state.Entries[src]; !ok {
		return os.ErrNotExist
	}
	d.ensureParentsLocked(dst)
	prefix := src + "/"
	moves := make(map[string]*Entry)
	for k, e := range d.state.Entries {
		if k == src || strings.HasPrefix(k, prefix) {
			newPath := dst + strings.TrimPrefix(k, src)
			cp := *e
			cp.Path = newPath
			cp.Name = path.Base(newPath)
			cp.UpdatedAt = time.Now().UnixMilli()
			moves[newPath] = &cp
			delete(d.state.Entries, k)
		}
	}
	for k, e := range moves {
		d.state.Entries[k] = e
	}
	return d.saveLocked()
}

// --- AI-Scoped Operations (Strict Folder-Level Authorization!) ---

func (d *Drive) ListForAI(rawPath string) ([]Entry, error) {
	p, err := CleanPath(rawPath)
	if err != nil {
		return nil, err
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	if p == "/" {
		var out []Entry
		for k, e := range d.state.Entries {
			if k != "/" && path.Dir(k) == "/" && d.effectiveAIAccessLocked(k) != AINone {
				cp := *e
				cp.AIAccess = d.effectiveAIAccessLocked(k)
				out = append(out, cp)
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
		return out, nil
	}
	if d.effectiveAIAccessLocked(p) == AINone {
		return nil, errors.New("drive: access denied — folder is owner-private")
	}
	var out []Entry
	for k, e := range d.state.Entries {
		if k != p && path.Dir(k) == p && d.effectiveAIAccessLocked(k) != AINone {
			cp := *e
			cp.AIAccess = d.effectiveAIAccessLocked(k)
			out = append(out, cp)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (d *Drive) ReadTextForAI(rawPath string, maxBytes int) (string, error) {
	p, err := CleanPath(rawPath)
	if err != nil {
		return "", err
	}
	d.mu.RLock()
	acc := d.effectiveAIAccessLocked(p)
	d.mu.RUnlock()
	if acc == AINone {
		return "", errors.New("drive: access denied — file is inside an owner-private folder")
	}
	cp, err := d.PrepareRead(p)
	if err != nil {
		return "", err
	}
	if maxBytes <= 0 {
		maxBytes = 24000
	}
	var buf bytes.Buffer
	truncated := false
	err = d.decryptBlobBounded(cp, int64(maxBytes)+1, func(chunk []byte) error {
		if buf.Len() >= maxBytes {
			truncated = true
			return errBoundedStop
		}
		remain := maxBytes - buf.Len()
		if len(chunk) > remain {
			buf.Write(chunk[:remain])
			truncated = true
			return errBoundedStop
		}
		buf.Write(chunk)
		return nil
	})
	if err != nil && !errors.Is(err, errBoundedStop) {
		return "", err
	}
	out := buf.String()
	if truncated {
		// Trim trailing incomplete UTF-8 rune boundary cleanly.
		for len(out) > 0 && (out[len(out)-1]&0xc0) == 0x80 {
			out = out[:len(out)-1]
		}
		return out + "\n...[truncated]", nil
	}
	return out, nil
}

var errBoundedStop = errors.New("drive: bounded read limit reached")

func (d *Drive) decryptBlobBounded(e Entry, maxPlainBytes int64, onChunk func([]byte) error) error {
	f, err := os.Open(filepath.Join(d.blobDir, e.BlobID+".nyxblob"))
	if err != nil {
		return err
	}
	defer f.Close()

	hdr := make([]byte, len(blobMagic)+32)
	if _, err := io.ReadFull(f, hdr); err != nil {
		return errors.New("drive: corrupt blob header")
	}
	if string(hdr[:len(blobMagic)]) != blobMagic {
		return errors.New("drive: invalid blob magic")
	}
	salt := hdr[len(blobMagic):]
	key, err := d.vault.DeriveSubkey(salt, "nyx-drive-v1:"+e.BlobID)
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

	var idx uint64
	var lenBuf [4]byte
	var readTotal int64
	nonce := make([]byte, 12)
	for {
		_, err := io.ReadFull(f, lenBuf[:])
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("drive: truncated chunk length")
		}
		ctLen := binary.LittleEndian.Uint32(lenBuf[:])
		if ctLen < 16 || ctLen > chunkSize+64 {
			return errors.New("drive: invalid chunk size")
		}
		if _, err := io.ReadFull(f, nonce); err != nil {
			return errors.New("drive: truncated chunk nonce")
		}
		ct := make([]byte, ctLen)
		if _, err := io.ReadFull(f, ct); err != nil {
			return errors.New("drive: truncated chunk ciphertext")
		}
		var aad [16]byte
		binary.LittleEndian.PutUint64(aad[0:8], idx)
		binary.LittleEndian.PutUint64(aad[8:16], uint64(ctLen-16))
		plain, err := aead.Open(nil, nonce, ct, aad[:])
		if err != nil {
			return errors.New("drive: AES-256-GCM authentication failed (tampered blob)")
		}
		readTotal += int64(len(plain))
		if err := onChunk(plain); err != nil {
			return err
		}
		if maxPlainBytes > 0 && readTotal >= maxPlainBytes {
			return errBoundedStop
		}
		idx++
	}
	return nil
}

// ReadImageForAI decrypts an AI-accessible image file from Drive (capped at maxBytes) for multimodal vision.
func (d *Drive) ReadImageForAI(rawPath string, maxBytes int64) (mimeType, dataB64 string, err error) {
	p, err := CleanPath(rawPath)
	if err != nil {
		return "", "", err
	}
	d.mu.RLock()
	acc := d.effectiveAIAccessLocked(p)
	d.mu.RUnlock()
	if acc == AINone {
		return "", "", errors.New("drive: access denied — image is inside an owner-private folder")
	}
	cp, err := d.PrepareRead(p)
	if err != nil {
		return "", "", err
	}
	if maxBytes <= 0 {
		maxBytes = 2 * 1024 * 1024
	}
	if cp.SizeBytes > maxBytes {
		return "", "", fmt.Errorf("drive: image %s (%d bytes) exceeds %d byte vision limit", cp.Name, cp.SizeBytes, maxBytes)
	}
	mt := strings.ToLower(strings.TrimSpace(strings.Split(cp.MimeType, ";")[0]))
	if !strings.HasPrefix(mt, "image/") {
		switch strings.ToLower(filepath.Ext(cp.Name)) {
		case ".png":
			mt = "image/png"
		case ".jpg", ".jpeg":
			mt = "image/jpeg"
		case ".webp":
			mt = "image/webp"
		case ".gif":
			mt = "image/gif"
		default:
			return "", "", errors.New("drive: file is not a supported image type")
		}
	}
	var buf bytes.Buffer
	if err := d.decryptBlob(cp, &buf); err != nil {
		return "", "", err
	}
	return mt, base64.StdEncoding.EncodeToString(buf.Bytes()), nil
}

func (d *Drive) WriteForAI(rawPath, content string) (Entry, error) {
	p, err := CleanPath(rawPath)
	if err != nil || p == "/" {
		return Entry{}, errors.New("drive: invalid path")
	}
	d.mu.RLock()
	acc := d.effectiveAIAccessLocked(path.Dir(p))
	d.mu.RUnlock()
	if acc != AIReadWrite {
		return Entry{}, errors.New("drive: access denied — AI write requires read-write folder authorization (e.g. /Nyx-Shared/...)")
	}
	return d.Put(p, strings.NewReader(content), "text/markdown; charset=utf-8")
}

// --- ML-DSA-87 Signed Expiring Share Links ---

func (d *Drive) CreateShare(rawPath string, ttlHours int, passcode string) (ShareLink, error) {
	p, err := CleanPath(rawPath)
	if err != nil {
		return ShareLink{}, err
	}
	if ttlHours <= 0 {
		ttlHours = 24
	}
	if ttlHours > 24*30 {
		ttlHours = 24 * 30
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	e, ok := d.state.Entries[p]
	if !ok || e.IsDir {
		return ShareLink{}, errors.New("drive: share target must be an existing file")
	}
	tok, _ := pqcrypto.RandomHex(16)
	now := time.Now().UnixMilli()
	exp := time.Now().Add(time.Duration(ttlHours) * time.Hour).UnixMilli()
	sh := &ShareLink{
		Token:            tok,
		Path:             e.Path,
		FileName:         e.Name,
		SizeBytes:        e.SizeBytes,
		SHA3_512:         e.SHA3_512,
		RequiresPasscode: strings.TrimSpace(passcode) != "",
		ExpiresAt:        exp,
		CreatedAt:        now,
	}
	if sh.RequiresPasscode {
		salt, _ := pqcrypto.RandomHex(12)
		sh.PassSalt = salt
		sh.PassHash = pqcrypto.Sum512Hex([]byte(salt + ":" + strings.TrimSpace(passcode)))
	}
	if d.signer != nil {
		canonical := fmt.Sprintf("nyx-share-v1|%s|%s|%d|%s|%d", sh.Token, sh.FileName, sh.SizeBytes, sh.SHA3_512, sh.ExpiresAt)
		if sig, err := d.signer.Sign([]byte(canonical)); err == nil {
			sh.SignerKeyID = d.signer.KeyID()
			sh.Signature = sig
		}
	}
	d.state.Shares[tok] = sh
	_ = d.saveLocked()
	if d.store != nil {
		_, _ = d.store.AppendAudit("owner", "drive.share", e.Path, "allowed", tok[:10])
	}
	return redactShare(*sh), nil
}

func redactShare(sh ShareLink) ShareLink {
	sh.PassSalt = ""
	sh.PassHash = ""
	return sh
}

func (d *Drive) ListShares() []ShareLink {
	d.mu.RLock()
	defer d.mu.RUnlock()
	now := time.Now().UnixMilli()
	var out []ShareLink
	for _, sh := range d.state.Shares {
		if sh.ExpiresAt > now {
			out = append(out, redactShare(*sh))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

func (d *Drive) RevokeShare(token string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, ok := d.state.Shares[token]; !ok {
		return false
	}
	delete(d.state.Shares, token)
	_ = d.saveLocked()
	return true
}

func (d *Drive) InspectShare(token string) (ShareLink, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	sh, ok := d.state.Shares[token]
	if !ok || time.Now().UnixMilli() > sh.ExpiresAt {
		return ShareLink{}, errors.New("share link not found or expired")
	}
	return redactShare(*sh), nil
}

// PrepareShare validates a share token & passcode and returns metadata for direct streaming without buffering.
func (d *Drive) PrepareShare(token, passcode string) (ShareLink, Entry, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	sh, ok := d.state.Shares[token]
	if !ok || time.Now().UnixMilli() > sh.ExpiresAt {
		return ShareLink{}, Entry{}, errors.New("share link not found or expired")
	}
	if sh.RequiresPasscode {
		got := pqcrypto.Sum512Hex([]byte(sh.PassSalt + ":" + strings.TrimSpace(passcode)))
		if !pqcrypto.EqualConstantTime(got, sh.PassHash) {
			return ShareLink{}, Entry{}, errors.New("invalid share passcode")
		}
	}
	e, ok := d.state.Entries[sh.Path]
	if !ok || e.IsDir {
		return ShareLink{}, Entry{}, os.ErrNotExist
	}
	return redactShare(*sh), *e, nil
}

func (d *Drive) StreamShare(token, passcode string, w io.Writer) (ShareLink, Entry, error) {
	cpSh, cpE, err := d.PrepareShare(token, passcode)
	if err != nil {
		return ShareLink{}, Entry{}, err
	}
	return cpSh, cpE, d.decryptBlob(cpE, w)
}

// --- WebDAV Dedicated Mount Tokens ---

func (d *Drive) MintWebDAVToken(label string) (id string, plainToken string, err error) {
	label = strings.TrimSpace(label)
	if label == "" {
		label = "WebDAV Mount"
	}
	idRaw, _ := pqcrypto.RandomHex(5)
	tokRaw, _ := pqcrypto.RandomHex(24)
	id = "dav_" + idRaw
	plainToken = "nyxdav_" + tokRaw
	d.mu.Lock()
	d.state.WebDAVTokens[id] = &WebDAVToken{
		ID:        id,
		Label:     label,
		TokenHash: pqcrypto.Sum512Hex([]byte(plainToken)),
		CreatedAt: time.Now().UnixMilli(),
	}
	err = d.saveLocked()
	d.mu.Unlock()
	if err == nil && d.store != nil {
		_, _ = d.store.AppendAudit("owner", "drive.webdav_mint", id, "allowed", label)
	}
	return id, plainToken, err
}

func (d *Drive) ListWebDAVTokens() []WebDAVToken {
	d.mu.RLock()
	defer d.mu.RUnlock()
	out := make([]WebDAVToken, 0, len(d.state.WebDAVTokens))
	for _, t := range d.state.WebDAVTokens {
		out = append(out, WebDAVToken{ID: t.ID, Label: t.Label, CreatedAt: t.CreatedAt})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

func (d *Drive) RevokeWebDAVToken(id string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, ok := d.state.WebDAVTokens[id]; !ok {
		return false
	}
	delete(d.state.WebDAVTokens, id)
	_ = d.saveLocked()
	return true
}

func (d *Drive) verifyWebDAVToken(plain string) bool {
	if plain == "" {
		return false
	}
	want := pqcrypto.Sum512Hex([]byte(plain))
	d.mu.RLock()
	defer d.mu.RUnlock()
	for _, t := range d.state.WebDAVTokens {
		if pqcrypto.EqualConstantTime(want, t.TokenHash) {
			return true
		}
	}
	return false
}
