package drive

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

func (d *Drive) allowWebDAVAuth(ip string) bool {
	d.davMu.Lock()
	defer d.davMu.Unlock()
	now := time.Now()
	cutoff := now.Add(-5 * time.Minute)
	if len(d.davFails) > 64 {
		for k, v := range d.davFails {
			nk := v[:0]
			for _, ts := range v {
				if ts.After(cutoff) {
					nk = append(nk, ts)
				}
			}
			if len(nk) == 0 {
				delete(d.davFails, k)
			} else {
				d.davFails[k] = nk
			}
		}
	}
	hist := d.davFails[ip]
	kept := hist[:0]
	for _, ts := range hist {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		delete(d.davFails, ip)
	} else {
		d.davFails[ip] = kept
	}
	return len(kept) < 20
}

func (d *Drive) recordWebDAVFail(ip string) {
	d.davMu.Lock()
	d.davFails[ip] = append(d.davFails[ip], time.Now())
	d.davMu.Unlock()
}

// ServeWebDAV exposes the Post-Quantum encrypted Drive over standard RFC 4918 WebDAV (/webdav/...).
// Works natively with macOS Finder, Windows Explorer, Linux Nautilus/Dolphin, rclone, and mobile WebDAV apps.
func (d *Drive) ServeWebDAV(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("DAV", "1, 2")
	w.Header().Set("MS-Author-Via", "DAV")

	remoteIP, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		remoteIP = r.RemoteAddr
	}
	d.mu.RLock()
	trustProxy := d.trustProxy
	d.mu.RUnlock()
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			remoteIP = strings.TrimSpace(parts[len(parts)-1])
		}
	}
	if !d.allowWebDAVAuth(remoteIP) {
		http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
		return
	}

	user, pass, ok := r.BasicAuth()
	if !ok || !pqcrypto.EqualConstantTime(user, "nyx") || !d.verifyWebDAVToken(pass) {
		d.recordWebDAVFail(remoteIP)
		w.Header().Set("WWW-Authenticate", `Basic realm="Nyx Sovereign Drive WebDAV", charset="UTF-8"`)
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	rel := strings.TrimPrefix(r.URL.Path, "/webdav")
	if rel == "" {
		rel = "/"
	}
	vfsPath, err := CleanPath(rel)
	if err != nil {
		http.Error(w, "Bad Path", http.StatusBadRequest)
		return
	}

	switch r.Method {
	case http.MethodOptions:
		w.Header().Set("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, MOVE, COPY, LOCK, UNLOCK")
		w.WriteHeader(http.StatusOK)

	case "PROPFIND":
		d.handlePropfind(w, r, vfsPath)

	case http.MethodGet, http.MethodHead:
		e, exists := d.Stat(vfsPath)
		if !exists {
			http.NotFound(w, r)
			return
		}
		if e.IsDir {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			return
		}
		w.Header().Set("Content-Type", e.MimeType)
		w.Header().Set("Content-Length", fmt.Sprintf("%d", e.SizeBytes))
		w.Header().Set("ETag", `"`+e.SHA3_512[:24]+`"`)
		w.Header().Set("Last-Modified", time.UnixMilli(e.UpdatedAt).UTC().Format(http.TimeFormat))
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		if _, err := d.ReadStream(vfsPath, w); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}

	case http.MethodPut:
		defer r.Body.Close()
		_, existed := d.Stat(vfsPath)
		if _, err := d.Put(vfsPath, io.LimitReader(r.Body, 512*1024*1024), r.Header.Get("Content-Type")); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if existed {
			w.WriteHeader(http.StatusNoContent)
		} else {
			w.WriteHeader(http.StatusCreated)
		}

	case "MKCOL":
		if _, exists := d.Stat(vfsPath); exists {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		if _, err := d.Mkdir(vfsPath, ""); err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusCreated)

	case http.MethodDelete:
		if err := d.Delete(vfsPath); err != nil {
			if os.IsNotExist(err) {
				http.NotFound(w, r)
				return
			}
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case "MOVE":
		dst, err := destinationPath(r.Header.Get("Destination"))
		if err != nil {
			http.Error(w, "Bad Destination", http.StatusBadRequest)
			return
		}
		if strings.EqualFold(strings.TrimSpace(r.Header.Get("Overwrite")), "F") {
			if _, exists := d.Stat(dst); exists {
				http.Error(w, "Precondition Failed", http.StatusPreconditionFailed)
				return
			}
		}
		if err := d.Move(vfsPath, dst); err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusCreated)

	case "COPY":
		dst, err := destinationPath(r.Header.Get("Destination"))
		if err != nil {
			http.Error(w, "Bad Destination", http.StatusBadRequest)
			return
		}
		if strings.EqualFold(strings.TrimSpace(r.Header.Get("Overwrite")), "F") {
			if _, exists := d.Stat(dst); exists {
				http.Error(w, "Precondition Failed", http.StatusPreconditionFailed)
				return
			}
		}
		srcEntry, err := d.PrepareRead(vfsPath)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		// Stream decrypted blob directly into Put via io.Pipe (zero full-file RAM buffering!).
		pr, pw := io.Pipe()
		go func() {
			pw.CloseWithError(d.StreamBlob(srcEntry, pw))
		}()
		if _, err := d.Put(dst, pr, srcEntry.MimeType); err != nil {
			_ = pr.Close()
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusCreated)

	case "LOCK":
		// Lightweight RFC 4918 lock token response so macOS Finder & Windows Explorer mount read-write!
		tok, _ := pqcrypto.RandomHex(16)
		lockToken := "opaquelocktoken:" + tok
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.Header().Set("Lock-Token", "<"+lockToken+">")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-600</D:timeout><D:locktoken><D:href>%s</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`, lockToken)

	case "UNLOCK":
		w.WriteHeader(http.StatusNoContent)

	default:
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
	}
}

func destinationPath(destHeader string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(destHeader))
	if err != nil {
		return "", err
	}
	rel := strings.TrimPrefix(u.Path, "/webdav")
	return CleanPath(rel)
}

func (d *Drive) handlePropfind(w http.ResponseWriter, r *http.Request, vfsPath string) {
	e, exists := d.Stat(vfsPath)
	if !exists {
		http.NotFound(w, r)
		return
	}
	depth := strings.TrimSpace(r.Header.Get("Depth"))
	items := []Entry{e}
	if e.IsDir && depth != "0" {
		if children, _, err := d.List(vfsPath); err == nil {
			items = append(items, children...)
		}
	}

	var sb strings.Builder
	sb.WriteString(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">`)
	for _, it := range items {
		href := "/webdav" + escapeDAVPath(it.Path)
		if it.IsDir && !strings.HasSuffix(href, "/") {
			href += "/"
		}
		var nameBuf bytes.Buffer
		_ = xml.EscapeText(&nameBuf, []byte(it.Name))
		mod := time.UnixMilli(it.UpdatedAt).UTC().Format(http.TimeFormat)

		sb.WriteString("<D:response><D:href>")
		sb.WriteString(href)
		sb.WriteString("</D:href><D:propstat><D:prop>")
		sb.WriteString("<D:displayname>" + nameBuf.String() + "</D:displayname>")
		sb.WriteString("<D:getlastmodified>" + mod + "</D:getlastmodified>")
		if it.IsDir {
			sb.WriteString("<D:resourcetype><D:collection/></D:resourcetype>")
		} else {
			var mimeBuf bytes.Buffer
			_ = xml.EscapeText(&mimeBuf, []byte(it.MimeType))
			sb.WriteString("<D:resourcetype/>")
			sb.WriteString(fmt.Sprintf("<D:getcontentlength>%d</D:getcontentlength>", it.SizeBytes))
			sb.WriteString("<D:getcontenttype>" + mimeBuf.String() + "</D:getcontenttype>")
			if len(it.SHA3_512) >= 24 {
				sb.WriteString(`<D:getetag>"` + it.SHA3_512[:24] + `"</D:getetag>`)
			}
		}
		sb.WriteString("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>")
	}
	sb.WriteString("</D:multistatus>")

	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.WriteHeader(http.StatusMultiStatus)
	_, _ = io.WriteString(w, sb.String())
}

func escapeDAVPath(p string) string {
	if p == "/" {
		return "/"
	}
	parts := strings.Split(strings.TrimPrefix(path.Clean(p), "/"), "/")
	for i, seg := range parts {
		parts[i] = url.PathEscape(seg)
	}
	return "/" + strings.Join(parts, "/")
}
