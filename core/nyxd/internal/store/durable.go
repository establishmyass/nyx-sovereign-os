package store

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

var reBlobID = regexp.MustCompile(`^[a-f0-9]{32,128}$`)

// writeFileDurable replaces path atomically: temp file + fsync + rename + directory fsync (mode 0600).
func writeFileDurable(path string, data []byte) error {
	rnd, err := pqcrypto.RandomHex(6)
	if err != nil {
		return err
	}
	tmp := path + ".tmp-" + rnd
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return syncDir(filepath.Dir(path))
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	// Some filesystems reject fsync on directories; the rename itself already succeeded.
	_ = d.Sync()
	return nil
}

func removeDurable(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// appendLineDurable appends one line and fsyncs. If anything fails the file is cut back to its
// previous size, so a short write (ENOSPC) can never merge with the next record.
// The returned undo removes the line again.
func appendLineDurable(path string, line []byte) (undo func() error, err error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	size := st.Size()
	_, err = f.Write(append(append([]byte(nil), line...), '\n'))
	if err == nil {
		err = f.Sync()
	}
	if err != nil {
		if terr := f.Truncate(size); terr != nil {
			err = fmt.Errorf("%w (and could not undo the partial write: %v)", err, terr)
		}
		_ = f.Close()
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	return func() error { return os.Truncate(path, size) }, nil
}

// repairTornTail handles a crash or full disk in the middle of an append to a JSONL file.
// Only an unterminated last line (or one holding NUL bytes from a lost block) counts as torn: its bytes
// move to <file>.torn-<unixms>. A complete line that is corrupt is left alone, so callers still fail closed.
func repairTornTail(path string) (bool, error) {
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return false, err
	}
	size := st.Size()
	if size == 0 {
		return false, nil
	}
	// Read backwards until the window holds the whole last line.
	var tail []byte
	start := size
	for start > 0 {
		step := int64(64 * 1024)
		if step > start {
			step = start
		}
		start -= step
		buf := make([]byte, step)
		if _, err := f.ReadAt(buf, start); err != nil && !errors.Is(err, io.EOF) {
			return false, err
		}
		tail = append(buf, tail...)
		if bytes.IndexByte(bytes.TrimRight(tail, "\n"), '\n') >= 0 {
			break
		}
	}
	body := bytes.TrimRight(tail, "\n")
	terminated := len(body) < len(tail)
	last := body[bytes.LastIndexByte(body, '\n')+1:]
	if len(last) == 0 {
		return false, nil
	}
	hasNUL := bytes.IndexByte(last, 0) >= 0
	if terminated && !hasNUL {
		return false, nil
	}
	if !terminated && json.Valid(last) {
		// The record is whole and only its newline is missing.
		if _, err := f.WriteAt([]byte{'\n'}, size); err != nil {
			return false, err
		}
		return false, f.Sync()
	}
	quarantine := fmt.Sprintf("%s.torn-%d", path, time.Now().UnixMilli())
	if err := writeFileDurable(quarantine, last); err != nil {
		return false, err
	}
	lineStart := size - int64(len(tail)) + int64(bytes.LastIndexByte(body, '\n')+1)
	if err := f.Truncate(lineStart); err != nil {
		return false, err
	}
	if err := f.Sync(); err != nil {
		return false, err
	}
	log.Printf("store: recovered %s after an interrupted write; %d torn bytes kept in %s", filepath.Base(path), len(last), filepath.Base(quarantine))
	return true, nil
}

// LoadJSONStrict is LoadJSON for state that must never be mistaken for empty. A missing file returns
// (false, nil). A file that cannot be read, decrypted or parsed is copied to <name>.corrupt-<unixms>,
// stays in place, and an error is returned, so no caller can overwrite it with a blank state.
func (s *Store) LoadJSONStrict(name string, dst any) (bool, error) {
	ok, err := s.LoadJSON(name, dst)
	if err == nil {
		return ok, nil
	}
	path := filepath.Join(s.stateDir, name)
	note := ""
	if raw, rerr := os.ReadFile(path); rerr == nil {
		if prior, _ := filepath.Glob(path + ".corrupt-*"); len(prior) == 0 {
			if werr := writeFileDurable(fmt.Sprintf("%s.corrupt-%d", path, time.Now().UnixMilli()), raw); werr == nil {
				note = "; a copy was kept next to it"
			}
		}
	}
	return false, fmt.Errorf("store: %s exists but cannot be loaded (refusing to start from an empty state%s): %w", name, note, err)
}

func (s *Store) sessionBlobDir(sessionID string) (string, error) {
	sessionID = strings.TrimSpace(sessionID)
	if !reSessionID.MatchString(sessionID) {
		return "", errors.New("store: invalid session id")
	}
	return filepath.Join(s.stateDir, "session-blobs", sessionID), nil
}

// SaveSessionBlob stores one sealed chat attachment outside the session shard and returns its content ID.
func (s *Store) SaveSessionBlob(sessionID string, data []byte) (string, error) {
	dir, err := s.sessionBlobDir(sessionID)
	if err != nil {
		return "", err
	}
	id := pqcrypto.Sum512Hex(data)[:48]
	path := filepath.Join(dir, id)
	if _, err := os.Stat(path); err == nil {
		return id, nil
	}
	s.mu.RLock()
	vault := s.vault
	s.mu.RUnlock()
	out := append([]byte("nyxraw1\n"), data...)
	if vault != nil {
		sealed, err := vault.SealBytes("session-blob:"+sessionID+":"+id, data)
		if err != nil {
			return "", err
		}
		out = append([]byte("nyxpq4\n"), sealed...)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return id, writeFileDurable(path, out)
}

func (s *Store) LoadSessionBlob(sessionID, blobID string) ([]byte, error) {
	dir, err := s.sessionBlobDir(sessionID)
	if err != nil {
		return nil, err
	}
	if !reBlobID.MatchString(blobID) {
		return nil, errors.New("store: invalid blob id")
	}
	raw, err := os.ReadFile(filepath.Join(dir, blobID))
	if err != nil {
		return nil, err
	}
	if rest, ok := bytes.CutPrefix(raw, []byte("nyxraw1\n")); ok {
		return rest, nil
	}
	rest, ok := bytes.CutPrefix(raw, []byte("nyxpq4\n"))
	if !ok {
		return nil, errors.New("store: unknown session blob format")
	}
	s.mu.RLock()
	vault := s.vault
	s.mu.RUnlock()
	if vault == nil {
		return nil, errors.New("store: encrypted state requires attached Vault v4-PQ")
	}
	return vault.UnsealBytes("session-blob:"+sessionID+":"+blobID, rest)
}

func (s *Store) DeleteSessionBlobs(sessionID string) error {
	dir, err := s.sessionBlobDir(sessionID)
	if err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

// sealEnvelope wraps plain in the at-rest envelope when a vault is attached.
func (s *Store) sealEnvelope(purpose string, plain []byte, indent bool) ([]byte, error) {
	if s.vault == nil {
		return plain, nil
	}
	sealed, err := s.vault.SealBytes(purpose, plain)
	if err != nil {
		return nil, err
	}
	env := sealedStoreEnvelope{NyxSealed: "v4-pq", Blob: base64.StdEncoding.EncodeToString(sealed)}
	if indent {
		return json.MarshalIndent(env, "", "  ")
	}
	return json.Marshal(env)
}

// QuarantineSessionShard sets a damaged chat file aside so that nothing overwrites it.
func (s *Store) QuarantineSessionShard(id string) error {
	if !reSessionID.MatchString(id) {
		return errors.New("store: invalid session shard id")
	}
	path := filepath.Join(s.sessionsDir, id+".json")
	return os.Rename(path, fmt.Sprintf("%s.corrupt-%d", path, time.Now().UnixMilli()))
}

// HasMarker and SetMarker keep one-way facts, such as a finished migration, as empty files in the state directory.
func (s *Store) HasMarker(name string) bool {
	_, err := os.Stat(filepath.Join(s.stateDir, name))
	return err == nil
}

func (s *Store) SetMarker(name string) error {
	return writeFileDurable(filepath.Join(s.stateDir, name), nil)
}
