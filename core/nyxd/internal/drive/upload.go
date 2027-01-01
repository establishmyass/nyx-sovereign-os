package drive

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
)

// Provenance says who wrote a file's current content. Empty on files from older versions, which counts as external.
const (
	ProvenanceOwner    = "owner"
	ProvenanceNyx      = "nyx"
	ProvenanceExternal = "external"
)

var (
	ErrNotFolder    = errors.New("drive: path conflicts with an existing file or folder")
	ErrSizeMismatch = errors.New("drive: upload incomplete")
	errPersist      = errors.New("drive: could not save the index")
)

// IsPersistError reports whether err means the change could not be written to disk (and was rolled back).
func IsPersistError(err error) bool { return errors.Is(err, errPersist) }

// readChunk fills buf. Only a real io.EOF from the source ends the file: an aborted HTTP body
// (io.ErrUnexpectedEOF), a size limit, or any other error is returned as is.
func readChunk(r io.Reader, buf []byte) (n int, done bool, err error) {
	idle := 0
	for n < len(buf) {
		m, err := r.Read(buf[n:])
		n += m
		if err == io.EOF {
			return n, true, nil
		}
		if err != nil {
			return n, false, err
		}
		if m > 0 {
			idle = 0
		} else if idle++; idle >= 100 {
			return n, false, io.ErrNoProgress
		}
	}
	return n, false, nil
}

// expectedUploadSize returns the announced body size, or -1 if the client streams without one.
func expectedUploadSize(r *http.Request) int64 {
	if r.ContentLength >= 0 {
		return r.ContentLength
	}
	// macOS Finder sends chunked bodies and announces the size here.
	if n, err := strconv.ParseInt(strings.TrimSpace(r.Header.Get("X-Expected-Entity-Length")), 10, 64); err == nil && n >= 0 {
		return n
	}
	return -1
}

// ReceiveUpload stores a request body as a file with external provenance. The previous version stays in place
// unless the complete body arrived within maxBytes. On error, status is the HTTP status to answer with.
func (d *Drive) ReceiveUpload(w http.ResponseWriter, r *http.Request, rawPath string, maxBytes int64) (e Entry, status int, err error) {
	defer r.Body.Close()
	if r.Header.Get("Content-Range") != "" {
		return Entry{}, http.StatusBadRequest, errors.New("drive: partial uploads are not supported")
	}
	size := expectedUploadSize(r)
	if size > maxBytes {
		return Entry{}, http.StatusRequestEntityTooLarge, fmt.Errorf("drive: file exceeds the %d MiB upload limit", maxBytes>>20)
	}
	e, err = d.put(rawPath, http.MaxBytesReader(w, r.Body, maxBytes), r.Header.Get("Content-Type"), ProvenanceExternal, size)
	if err == nil {
		return e, http.StatusOK, nil
	}
	var tooBig *http.MaxBytesError
	var pathErr *os.PathError
	switch {
	case errors.As(err, &tooBig):
		return Entry{}, http.StatusRequestEntityTooLarge, fmt.Errorf("drive: file exceeds the %d MiB upload limit", maxBytes>>20)
	case errors.Is(err, ErrNotFolder):
		return Entry{}, http.StatusConflict, err
	case errors.Is(err, errPersist), errors.As(err, &pathErr):
		return Entry{}, http.StatusInternalServerError, err
	}
	return Entry{}, http.StatusBadRequest, err
}

// ServeBlob writes a decrypted file as the response body. Headers must already be set. If nothing was sent yet,
// a failure is answered with 500; later failures cut the body short of its Content-Length, which clients detect.
func (d *Drive) ServeBlob(w http.ResponseWriter, e Entry) error {
	cw := &countingWriter{w: w}
	err := d.decryptBlob(e, cw)
	if err != nil && cw.n == 0 {
		h := w.Header()
		for _, k := range []string{"Content-Length", "Content-Disposition", "ETag", "Last-Modified", "X-Nyx-SHA3-512", "X-Nyx-MLDSA87-Sig"} {
			h.Del(k)
		}
		http.Error(w, "drive: file could not be read", http.StatusInternalServerError)
	}
	return err
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// ProvenanceOf returns who wrote the file at path; unknown paths and files from older versions are external.
func (d *Drive) ProvenanceOf(rawPath string) string {
	p, err := CleanPath(rawPath)
	if err != nil {
		return ProvenanceExternal
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	if e, ok := d.state.Entries[p]; ok && !e.IsDir {
		return normalizeProvenance(e.Provenance)
	}
	return ProvenanceExternal
}

func normalizeProvenance(p string) string {
	if p == ProvenanceOwner || p == ProvenanceNyx {
		return p
	}
	return ProvenanceExternal
}
