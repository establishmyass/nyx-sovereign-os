package pqcrypto

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/mlkem"
	"crypto/sha3"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	archiveFormat  = "nyx-pq-archive-v4"
	archiveChunkSz = 1024 * 1024 // 1 MiB chunks

)

// MaxArchiveTotalBytes and MaxArchiveFileBytes apply to export and restore alike, so an archive that
// was written can always be read back.
var (
	MaxArchiveTotalBytes int64 = 256 << 30
	MaxArchiveFileBytes  int64 = 16 << 30
)

// GenerateKEM1024 generates a NIST FIPS 203 ML-KEM-1024 decapsulation keypair.
func GenerateKEM1024() (*mlkem.DecapsulationKey1024, error) {
	return mlkem.GenerateKey1024()
}

// LoadOrCreateKEM1024 loads an ML-KEM-1024 64-byte seed from keyPath (mode 0600) or creates one.
func LoadOrCreateKEM1024(keyPath string) (*mlkem.DecapsulationKey1024, error) {
	if data, err := os.ReadFile(keyPath); err == nil {
		seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(data)))
		if err != nil {
			return nil, fmt.Errorf("pqcrypto: corrupt ML-KEM-1024 key: %w", err)
		}
		return mlkem.NewDecapsulationKey1024(seed)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	dk, err := mlkem.GenerateKey1024()
	if err != nil {
		return nil, err
	}
	encoded := base64.StdEncoding.EncodeToString(dk.Bytes()) + "\n"
	if err := writeFileAtomic(keyPath, []byte(encoded), 0o600); err != nil {
		return nil, err
	}
	return dk, nil
}

// SealForKEM encapsulates a fresh 256-bit shared secret with ML-KEM-1024 and encrypts plain via HKDF-SHA3-512 + AES-256-GCM.
func SealForKEM(ek *mlkem.EncapsulationKey1024, plain []byte, domain string) (kemCiphertext []byte, sealed []byte, err error) {
	shared, ct := ek.Encapsulate()
	salt, err := RandomBytes(32)
	if err != nil {
		return nil, nil, err
	}
	nonce, err := RandomBytes(12)
	if err != nil {
		return nil, nil, err
	}
	key, err := hkdf.Key(sha3.New512, shared, salt, "nyx-kem1024:"+domain, 32)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, err
	}
	aad := append([]byte("nyx-kem1024:"+domain+":"), salt...)
	enc := aead.Seal(nil, nonce, plain, aad)
	out := make([]byte, 0, 32+12+len(enc))
	out = append(out, salt...)
	out = append(out, nonce...)
	out = append(out, enc...)
	return ct, out, nil
}

// OpenWithKEM decapsulates the ML-KEM-1024 ciphertext and decrypts the AES-256-GCM payload.
func OpenWithKEM(dk *mlkem.DecapsulationKey1024, kemCiphertext, sealed []byte, domain string) ([]byte, error) {
	if len(sealed) < 32+12+16 {
		return nil, errors.New("pqcrypto: sealed KEM blob too short")
	}
	shared, err := dk.Decapsulate(kemCiphertext)
	if err != nil {
		return nil, fmt.Errorf("pqcrypto: ML-KEM-1024 decapsulation failed: %w", err)
	}
	salt := sealed[:32]
	nonce := sealed[32:44]
	enc := sealed[44:]
	key, err := hkdf.Key(sha3.New512, shared, salt, "nyx-kem1024:"+domain, 32)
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
	aad := append([]byte("nyx-kem1024:"+domain+":"), salt...)
	return aead.Open(nil, nonce, enc, aad)
}

type pqArchiveHeader struct {
	Format    string `json:"format"`
	Mode      string `json:"mode"` // "ml-kem-1024" | "scrypt-pq"
	KEMCT     string `json:"kemCiphertext,omitempty"`
	Salt      string `json:"salt"`
	ScryptN   int    `json:"scryptN,omitempty"`
	ScryptR   int    `json:"scryptR,omitempty"`
	ScryptP   int    `json:"scryptP,omitempty"`
	SignerPub string `json:"signerPub,omitempty"`
	HeaderSig string `json:"headerSig,omitempty"`
	PlainSHA3 string `json:"plainSha3,omitempty"`
}

func chunkAAD(headerDigest []byte, index uint64, final bool) []byte {
	aad := make([]byte, len(headerDigest)+9)
	copy(aad, headerDigest)
	binary.BigEndian.PutUint64(aad[len(headerDigest):], index)
	if final {
		aad[len(headerDigest)+8] = 1
	}
	return aad
}

// WriteKEMArchive encrypts a streamed tar.gz of `srcDir` using ML-KEM-1024 + HKDF-SHA3-512 + chunked AES-256-GCM.
// Optional signer signs the header metadata with ML-DSA-87. Zero full-archive RAM buffering.
func WriteKEMArchive(out io.Writer, srcDir string, ek *mlkem.EncapsulationKey1024, signer *Signer) (int, error) {
	tmpPath, plainSHA3, fileCount, err := packDirectoryTarGzToTemp(srcDir)
	if err != nil {
		return 0, err
	}
	defer os.Remove(tmpPath)

	shared, ct := ek.Encapsulate()
	salt, err := RandomBytes(32)
	if err != nil {
		return 0, err
	}
	hdr := pqArchiveHeader{
		Format:    archiveFormat,
		Mode:      "ml-kem-1024",
		KEMCT:     base64.StdEncoding.EncodeToString(ct),
		Salt:      base64.StdEncoding.EncodeToString(salt),
		PlainSHA3: plainSHA3,
	}
	if signer != nil {
		hdr.SignerPub = signer.PublicKeyBase64()
		sig, err := signer.Sign([]byte(hdr.Format + "\n" + hdr.Mode + "\n" + hdr.KEMCT + "\n" + hdr.Salt + "\n" + hdr.PlainSHA3))
		if err != nil {
			return 0, err
		}
		hdr.HeaderSig = sig
	}
	key, err := hkdf.Key(sha3.New512, shared, salt, archiveFormat+":ml-kem-1024", 32)
	if err != nil {
		return 0, err
	}
	f, err := os.Open(tmpPath)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	if err := writeChunkedArchiveFromReader(out, hdr, key, f); err != nil {
		return 0, err
	}
	return fileCount, nil
}

// WritePassphraseArchive encrypts a streamed tar.gz using scrypt-PQ (128 MiB default) + HKDF-SHA3-512 + chunked AES-256-GCM.
func WritePassphraseArchive(out io.Writer, srcDir, passphrase string, scryptN int, signer *Signer) (int, error) {
	if len(passphrase) < 12 {
		return 0, errors.New("pqcrypto: archive passphrase must be at least 12 characters")
	}
	if scryptN <= 0 {
		scryptN = DefaultScryptN
	}
	tmpPath, plainSHA3, fileCount, err := packDirectoryTarGzToTemp(srcDir)
	if err != nil {
		return 0, err
	}
	defer os.Remove(tmpPath)

	salt, err := RandomBytes(32)
	if err != nil {
		return 0, err
	}
	dk, err := ScryptPQ([]byte(passphrase), salt, scryptN, DefaultScryptR, DefaultScryptP, 64)
	if err != nil {
		return 0, err
	}
	key, err := hkdf.Key(sha3.New512, dk, salt, archiveFormat+":scrypt-pq", 32)
	if err != nil {
		return 0, err
	}
	hdr := pqArchiveHeader{
		Format:    archiveFormat,
		Mode:      "scrypt-pq",
		Salt:      base64.StdEncoding.EncodeToString(salt),
		ScryptN:   scryptN,
		ScryptR:   DefaultScryptR,
		ScryptP:   DefaultScryptP,
		PlainSHA3: plainSHA3,
	}
	if signer != nil {
		hdr.SignerPub = signer.PublicKeyBase64()
		sig, err := signer.Sign([]byte(hdr.Format + "\n" + hdr.Mode + "\n" + hdr.Salt + "\n" + hdr.PlainSHA3))
		if err != nil {
			return 0, err
		}
		hdr.HeaderSig = sig
	}
	f, err := os.Open(tmpPath)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	if err := writeChunkedArchiveFromReader(out, hdr, key, f); err != nil {
		return 0, err
	}
	return fileCount, nil
}

func writeChunkedArchiveFromReader(out io.Writer, hdr pqArchiveHeader, key []byte, src io.Reader) error {
	hdrBytes, err := json.Marshal(hdr)
	if err != nil {
		return err
	}
	hdrDigest := sha3.Sum512(hdrBytes)
	if _, err := out.Write(append(hdrBytes, '\n')); err != nil {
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
	// Lookahead 1 byte so we always know accurately whether the current chunk is final.
	buf := make([]byte, archiveChunkSz+1)
	var chunkIndex uint64
	var pending []byte
	for {
		n := 0
		if len(pending) > 0 {
			copy(buf, pending)
			n = len(pending)
			pending = nil
		}
		for n < len(buf) {
			rn, rerr := src.Read(buf[n:])
			n += rn
			if rerr == io.EOF {
				break
			}
			if rerr != nil {
				return rerr
			}
		}
		final := n <= archiveChunkSz
		chunkLen := n
		if !final {
			chunkLen = archiveChunkSz
			pending = append([]byte(nil), buf[archiveChunkSz:n]...)
		}
		nonce, err := RandomBytes(12)
		if err != nil {
			return err
		}
		ct := aead.Seal(nil, nonce, buf[:chunkLen], chunkAAD(hdrDigest[:], chunkIndex, final))
		var frameHdr [17]byte
		if final {
			frameHdr[0] = 1
		}
		binary.BigEndian.PutUint32(frameHdr[1:5], uint32(len(ct)))
		copy(frameHdr[5:17], nonce)
		if _, err := out.Write(frameHdr[:]); err != nil {
			return err
		}
		if _, err := out.Write(ct); err != nil {
			return err
		}
		chunkIndex++
		if final {
			break
		}
	}
	return nil
}

// ReadAndExtractArchive decrypts, authenticates (including truncation & ML-DSA-87 header sig if present),
// and safely extracts a `.nyxpqbak` archive into dstDir (rejecting symlinks and path traversal).
func ReadAndExtractArchive(in io.Reader, dstDir string, dk *mlkem.DecapsulationKey1024, passphrase string) (int, error) {
	return ReadAndExtractArchiveWithTrust(in, dstDir, dk, passphrase, "", true)
}

// ReadAndExtractArchiveWithTrust enforces server signer identity pinning unless allowForeignSigner is true
// (disaster recovery onto a newly provisioned VPS), and streams decrypted tar.gz to private disk storage.
func ReadAndExtractArchiveWithTrust(in io.Reader, dstDir string, dk *mlkem.DecapsulationKey1024, passphrase, trustedSignerPub string, allowForeignSigner bool) (int, error) {
	br := bufio.NewReader(in)
	line, err := br.ReadBytes('\n')
	if err != nil {
		return 0, fmt.Errorf("pqcrypto: unreadable archive header: %w", err)
	}
	hdrBytes := bytes.TrimSuffix(line, []byte("\n"))
	var hdr pqArchiveHeader
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil || hdr.Format != archiveFormat {
		return 0, errors.New("pqcrypto: invalid or unsupported archive header")
	}
	salt, err := base64.StdEncoding.DecodeString(hdr.Salt)
	if err != nil || len(salt) != 32 {
		return 0, errors.New("pqcrypto: invalid archive salt")
	}
	if !allowForeignSigner && trustedSignerPub != "" {
		if hdr.SignerPub == "" || hdr.HeaderSig == "" {
			return 0, errors.New("pqcrypto: archive missing required ML-DSA-87 server signature")
		}
		if !EqualConstantTime(strings.TrimSpace(hdr.SignerPub), strings.TrimSpace(trustedSignerPub)) {
			return 0, errors.New("pqcrypto: archive signed by foreign identity key (set allowForeignIdentity=true for cross-server disaster recovery)")
		}
	}
	if hdr.SignerPub != "" || hdr.HeaderSig != "" {
		signedMsg := hdr.Format + "\n" + hdr.Mode + "\n"
		if hdr.Mode == "ml-kem-1024" {
			signedMsg += hdr.KEMCT + "\n"
		}
		signedMsg += hdr.Salt + "\n" + hdr.PlainSHA3
		if err := VerifyMLDSA87(hdr.SignerPub, []byte(signedMsg), hdr.HeaderSig); err != nil {
			return 0, fmt.Errorf("pqcrypto: archive ML-DSA-87 signature invalid: %w", err)
		}
	}
	var key []byte
	switch hdr.Mode {
	case "ml-kem-1024":
		if dk == nil {
			return 0, errors.New("pqcrypto: ML-KEM-1024 recovery key required")
		}
		ct, err := base64.StdEncoding.DecodeString(hdr.KEMCT)
		if err != nil {
			return 0, errors.New("pqcrypto: corrupt ML-KEM-1024 ciphertext")
		}
		shared, err := dk.Decapsulate(ct)
		if err != nil {
			return 0, fmt.Errorf("pqcrypto: ML-KEM-1024 decapsulation failed: %w", err)
		}
		key, err = hkdf.Key(sha3.New512, shared, salt, archiveFormat+":ml-kem-1024", 32)
		if err != nil {
			return 0, err
		}
	case "scrypt-pq":
		if passphrase == "" {
			return 0, errors.New("pqcrypto: passphrase required")
		}
		if hdr.ScryptN < 1024 || hdr.ScryptN > (1<<20) || hdr.ScryptR != DefaultScryptR || hdr.ScryptP != DefaultScryptP {
			return 0, errors.New("pqcrypto: disallowed scrypt work parameters")
		}
		derived, err := ScryptPQ([]byte(passphrase), salt, hdr.ScryptN, hdr.ScryptR, hdr.ScryptP, 64)
		if err != nil {
			return 0, err
		}
		key, err = hkdf.Key(sha3.New512, derived, salt, archiveFormat+":scrypt-pq", 32)
		if err != nil {
			return 0, err
		}
	default:
		return 0, errors.New("pqcrypto: unknown archive mode")
	}

	hdrDigest := sha3.Sum512(hdrBytes)
	block, err := aes.NewCipher(key)
	if err != nil {
		return 0, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return 0, err
	}

	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return 0, err
	}
	tmpDir := filepath.Join(dstDir, ".tmp")
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		return 0, err
	}
	rnd, _ := RandomHex(8)
	tmpTarPath := filepath.Join(tmpDir, "restore-"+rnd+".tar.gz")
	tmpFile, err := os.OpenFile(tmpTarPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return 0, err
	}
	defer func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpTarPath)
	}()

	hasher := sha3.New512()
	var totalPlain int64
	var chunkIndex uint64
	sawFinal := false
	for {
		var frameHdr [17]byte
		_, err := io.ReadFull(br, frameHdr[:])
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return 0, errors.New("pqcrypto: truncated archive chunk header")
		}
		if sawFinal {
			return 0, errors.New("pqcrypto: trailing bytes after final archive chunk")
		}
		final := frameHdr[0] == 1
		ctLen := binary.BigEndian.Uint32(frameHdr[1:5])
		if ctLen < 16 || ctLen > archiveChunkSz+1024 {
			return 0, errors.New("pqcrypto: invalid chunk size")
		}
		nonce := frameHdr[5:17]
		ct := make([]byte, ctLen)
		if _, err := io.ReadFull(br, ct); err != nil {
			return 0, errors.New("pqcrypto: truncated archive chunk body")
		}
		chunkPlain, err := aead.Open(nil, nonce, ct, chunkAAD(hdrDigest[:], chunkIndex, final))
		if err != nil {
			return 0, errors.New("pqcrypto: archive decryption or integrity check failed")
		}
		totalPlain += int64(len(chunkPlain))
		if totalPlain > MaxArchiveTotalBytes {
			return 0, errors.New("pqcrypto: archive exceeds the maximum backup size")
		}
		if _, err := tmpFile.Write(chunkPlain); err != nil {
			return 0, err
		}
		_, _ = hasher.Write(chunkPlain)
		chunkIndex++
		if final {
			sawFinal = true
		}
	}
	if !sawFinal {
		return 0, errors.New("pqcrypto: archive missing authenticated final chunk")
	}
	gotSHA3 := fmt.Sprintf("%x", hasher.Sum(nil))
	if hdr.PlainSHA3 != "" && !EqualConstantTime(gotSHA3, hdr.PlainSHA3) {
		return 0, errors.New("pqcrypto: archive SHA3-512 payload digest mismatch")
	}
	if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
		return 0, err
	}
	count, err := unpackDirectoryTarGzFromReader(tmpFile, dstDir)
	if err != nil {
		return 0, err
	}
	_ = os.Remove(tmpTarPath)
	_ = os.Remove(tmpDir)
	return count, nil
}

// ParseKEMSeed reads a base64 ML-KEM-1024 recovery key as written by `nyx recovery-key new`.
func ParseKEMSeed(seedB64 string) (*mlkem.DecapsulationKey1024, error) {
	seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(seedB64))
	if err != nil {
		return nil, errors.New("pqcrypto: recovery key is not valid base64")
	}
	return mlkem.NewDecapsulationKey1024(seed)
}

// LoadKEM1024 loads an existing server-local recovery key. Unlike LoadOrCreateKEM1024 it never creates one.
func LoadKEM1024(keyPath string) (*mlkem.DecapsulationKey1024, error) {
	data, err := os.ReadFile(keyPath)
	if err != nil {
		return nil, err
	}
	return ParseKEMSeed(string(data))
}

func shouldSkipArchiveEntry(relSlash, base string, isDir bool) bool {
	for _, pfx := range []string{
		".tmp",
		"backups",
		"sandboxes",
		"downloads",
		"browser-profile",
		".restore",
		".pre-restore",
		"cli-plans/bin",
		"cli-plans/npm-global",
		"cli-plans/.exec-sandbox",
		"state/outbound_policy.json",
	} {
		if relSlash == pfx || strings.HasPrefix(relSlash, pfx+"/") {
			return true
		}
	}
	if !isDir && (strings.HasPrefix(base, ".tmp-") || strings.Contains(base, ".tmp-") || strings.HasSuffix(base, ".restore-tmp")) {
		return true
	}
	if strings.HasPrefix(relSlash, "browser-profiles/") || strings.HasPrefix(relSlash, "cli-plans/") {
		switch base {
		case "Cache", "Code Cache", "GPUCache", "ShaderCache", "GrShaderCache",
			"GraphiteDawnCache", "DawnCache", "Crashpad", "BrowserMetrics",
			"component_crx_cache", "OptimizationHints", "optimization_guide_model_store",
			"Safe Browsing", "OnDeviceHeadSuggestModel", "Subresource Filter",
			"Cookies", "Cookies-journal", "History", "History-journal",
			"Login Data", "Login Data-journal", "Web Data", "Web Data-journal",
			"Network Persistent State", "TransportSecurity", "Visited Links",
			"Favicons", "Favicons-journal", "Top Sites", "Top Sites-journal",
			".cache", ".npm", "_cacache", "downloads", "bin", "node_modules", ".local",
			"models_cache.json", "tmp", "log",
			"logs", "SingletonLock", "SingletonSocket", "SingletonCookie":
			return true
		}
		if strings.HasPrefix(base, ".nyx-grok-prompt-") || strings.Contains(base, ".sqlite") {
			return true
		}
	}
	return false
}

// IsArchiveExcluded reports whether a path relative to the Nyx home stays machine-local (never in backups).
func IsArchiveExcluded(relSlash string, isDir bool) bool {
	return shouldSkipArchiveEntry(relSlash, filepath.Base(relSlash), isDir)
}

// ErrArchiveTooLarge is returned at export time, before a backup is produced that could not be restored.
var ErrArchiveTooLarge = errors.New("pqcrypto: state is larger than the maximum backup size")

type snapshotFile struct {
	rel  string
	path string
	size int64
	mode os.FileMode
}

// snapshotTree freezes srcDir by hard-linking every file into snapDir. Nyx replaces state files by rename,
// so a linked file keeps the version it had; append-only logs are cut at the size seen here.
// Blob directories are visited before and after the indexes that refer to them, so an index in the
// snapshot never points at a blob that is missing from it.
func snapshotTree(srcDir, snapDir string) ([]string, []snapshotFile, error) {
	var dirs []string
	files := make(map[string]snapshotFile)
	seenDir := make(map[string]bool)
	pass := func(onlyBlobs bool) error {
		return filepath.WalkDir(srcDir, func(path string, d os.DirEntry, walkErr error) error {
			if walkErr != nil {
				if errors.Is(walkErr, os.ErrNotExist) {
					return nil
				}
				return walkErr
			}
			rel, err := filepath.Rel(srcDir, path)
			if err != nil || rel == "." {
				return err
			}
			relSlash := filepath.ToSlash(rel)
			if d.Type()&os.ModeSymlink != 0 {
				return nil // never archive symlinks
			}
			if shouldSkipArchiveEntry(relSlash, d.Name(), d.IsDir()) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() {
				if !seenDir[relSlash] {
					seenDir[relSlash] = true
					dirs = append(dirs, relSlash)
				}
				return os.MkdirAll(filepath.Join(snapDir, rel), 0o700)
			}
			if !d.Type().IsRegular() {
				return nil
			}
			if onlyBlobs && !strings.Contains(relSlash, "blob") {
				return nil
			}
			if _, done := files[relSlash]; done {
				return nil
			}
			dst := filepath.Join(snapDir, rel)
			if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
				return err
			}
			if err := os.Link(path, dst); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return nil // deleted meanwhile
				}
				if cerr := copyRegular(path, dst); cerr != nil {
					if errors.Is(cerr, os.ErrNotExist) {
						return nil
					}
					return cerr
				}
			}
			info, err := os.Lstat(dst)
			if err != nil {
				return err
			}
			files[relSlash] = snapshotFile{rel: relSlash, path: dst, size: info.Size(), mode: info.Mode()}
			return nil
		})
	}
	for _, onlyBlobs := range []bool{true, false, true} {
		if err := pass(onlyBlobs); err != nil {
			return nil, nil, err
		}
	}
	out := make([]snapshotFile, 0, len(files))
	for _, f := range files {
		out = append(out, f)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rel < out[j].rel })
	sort.Strings(dirs)
	return dirs, out, nil
}

func copyRegular(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return err
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func packDirectoryTarGzToTemp(srcDir string) (tmpPath, plainSHA3 string, count int, err error) {
	tmpDir := filepath.Join(srcDir, ".tmp")
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		return "", "", 0, err
	}
	rnd, err := RandomHex(8)
	if err != nil {
		return "", "", 0, err
	}
	snapDir := filepath.Join(tmpDir, "snapshot-"+rnd)
	if err := os.Mkdir(snapDir, 0o700); err != nil {
		return "", "", 0, err
	}
	defer os.RemoveAll(snapDir)
	dirs, files, err := snapshotTree(srcDir, snapDir)
	if err != nil {
		return "", "", 0, fmt.Errorf("pqcrypto: could not snapshot state: %w", err)
	}
	var total int64
	for _, f := range files {
		if f.size > MaxArchiveFileBytes {
			return "", "", 0, fmt.Errorf("%w: %s is %d bytes", ErrArchiveTooLarge, f.rel, f.size)
		}
		total += f.size
	}
	if total > MaxArchiveTotalBytes {
		return "", "", 0, fmt.Errorf("%w (%d bytes)", ErrArchiveTooLarge, total)
	}

	tmpPath = filepath.Join(tmpDir, "backup-"+rnd+".tar.gz")
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", "", 0, err
	}
	defer func() {
		if err != nil {
			_ = f.Close()
			_ = os.Remove(tmpPath)
			tmpPath = ""
		}
	}()
	h := sha3.New512()
	gw, err := gzip.NewWriterLevel(io.MultiWriter(f, h), gzip.BestSpeed)
	if err != nil {
		return "", "", 0, err
	}
	tw := tar.NewWriter(gw)
	writeBytes := func(name string, data []byte) error {
		if err := tw.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o600, Size: int64(len(data))}); err != nil {
			return err
		}
		_, err := tw.Write(data)
		count++
		return err
	}
	for _, d := range dirs {
		if err = tw.WriteHeader(&tar.Header{Name: d + "/", Typeflag: tar.TypeDir, Mode: 0o700}); err != nil {
			return "", "", 0, err
		}
	}
	hasMasterKey := false
	for _, sf := range files {
		if sf.rel == "vault.pq.json" {
			// P4: machine-local outbound proxy passwords stay strictly outside backup archives.
			scrubbed, serr := scrubVaultFileForArchive(sf.path, filepath.Join(snapDir, ".master.key"), "OUTBOUND_PROXY_PASSWORD")
			if serr != nil {
				err = serr
				return "", "", 0, err
			}
			if err = writeBytes(sf.rel, scrubbed); err != nil {
				return "", "", 0, err
			}
			continue
		}
		hasMasterKey = hasMasterKey || sf.rel == ".master.key"
		if err = packSnapshotFile(tw, sf); err != nil {
			return "", "", 0, err
		}
		count++
	}
	if !hasMasterKey {
		// The key was injected through the environment. Without it the archive could never be opened elsewhere.
		if key, external, kerr := externalMasterKey(); kerr != nil {
			err = kerr
			return "", "", 0, err
		} else if external {
			if err = writeBytes(".master.key", []byte(hex.EncodeToString(key)+"\n")); err != nil {
				return "", "", 0, err
			}
		}
	}
	if err = tw.Close(); err != nil {
		return "", "", 0, err
	}
	if err = gw.Close(); err != nil {
		return "", "", 0, err
	}
	if err = f.Sync(); err != nil {
		return "", "", 0, err
	}
	if err = f.Close(); err != nil {
		return "", "", 0, err
	}
	return tmpPath, fmt.Sprintf("%x", h.Sum(nil)), count, nil
}

func packSnapshotFile(tw *tar.Writer, sf snapshotFile) error {
	in, err := os.Open(sf.path)
	if err != nil {
		return err
	}
	defer in.Close()
	mode := int64(0o600)
	if sf.mode&0o111 != 0 {
		mode = 0o700
	}
	if err := tw.WriteHeader(&tar.Header{Name: sf.rel, Typeflag: tar.TypeReg, Mode: mode, Size: sf.size}); err != nil {
		return err
	}
	// The size from the snapshot is authoritative: a log that grew since is cut there.
	n, err := io.CopyN(tw, in, sf.size)
	if errors.Is(err, io.EOF) && (strings.HasPrefix(sf.rel, "browser-profiles/") || strings.HasPrefix(sf.rel, "cli-plans/")) {
		// Foreign programs may truncate their own cache files in place; keep the archive well-formed.
		_, err = io.CopyN(tw, zeroReader{}, sf.size-n)
	}
	if err != nil {
		return fmt.Errorf("pqcrypto: %s changed while it was being archived: %w", sf.rel, err)
	}
	return nil
}

func unpackDirectoryTarGzFromReader(r io.Reader, dstDir string) (int, error) {
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return 0, err
	}
	canonDst, err := filepath.Abs(dstDir)
	if err != nil {
		return 0, err
	}
	gr, err := gzip.NewReader(r)
	if err != nil {
		return 0, err
	}
	defer gr.Close()
	tr := tar.NewReader(gr)
	count := 0
	var totalExtracted int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return 0, err
		}
		clean := filepath.Clean(hdr.Name)
		if clean == "." || strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
			return 0, fmt.Errorf("pqcrypto: unsafe archive path %q", hdr.Name)
		}
		target := filepath.Join(canonDst, clean)
		if !strings.HasPrefix(target, canonDst+string(os.PathSeparator)) {
			return 0, fmt.Errorf("pqcrypto: archive path escape %q", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o700); err != nil {
				return 0, err
			}
		case tar.TypeReg:
			if hdr.Size < 0 || hdr.Size > MaxArchiveFileBytes {
				return 0, fmt.Errorf("pqcrypto: archive entry %q exceeds max file size (%d bytes)", hdr.Name, MaxArchiveFileBytes)
			}
			totalExtracted += hdr.Size
			if totalExtracted > MaxArchiveTotalBytes {
				return 0, errors.New("pqcrypto: extracted archive exceeds the maximum backup size")
			}
			parent := filepath.Dir(target)
			if err := os.MkdirAll(parent, 0o700); err != nil {
				return 0, err
			}
			mode := os.FileMode(0o600)
			if hdr.Mode&0o111 != 0 {
				mode = 0o700
			}
			rnd, _ := RandomHex(6)
			tmp := filepath.Join(parent, ".tmp-extract-"+rnd)
			outF, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
			if err != nil {
				return 0, err
			}
			written, cpErr := io.Copy(outF, io.LimitReader(tr, hdr.Size+1))
			if cpErr == nil && written != hdr.Size {
				cpErr = fmt.Errorf("pqcrypto: size mismatch for %q (got %d want %d)", hdr.Name, written, hdr.Size)
			}
			if cpErr == nil {
				cpErr = outF.Sync()
			}
			closeErr := outF.Close()
			if cpErr != nil || closeErr != nil {
				_ = os.Remove(tmp)
				if cpErr != nil {
					return 0, cpErr
				}
				return 0, closeErr
			}
			if err := os.Chmod(tmp, mode); err != nil {
				_ = os.Remove(tmp)
				return 0, err
			}
			if err := os.Rename(tmp, target); err != nil {
				_ = os.Remove(tmp)
				return 0, err
			}
			count++
		default:
			return 0, fmt.Errorf("pqcrypto: disallowed tar entry type %d", hdr.Typeflag)
		}
	}
	return count, nil
}
