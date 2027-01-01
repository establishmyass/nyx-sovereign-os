package mail

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type dialFunc func(host string, port int, implicitTLS bool, timeout time.Duration) (net.Conn, error)

func defaultDial(host string, port int, implicitTLS bool, timeout time.Duration) (net.Conn, error) {
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	dialer := &net.Dialer{Timeout: timeout}
	if implicitTLS {
		cfg := pqcrypto.ClientTLSConfig()
		cfg.ServerName = host
		cfg.MinVersion = tls.VersionTLS12 // preserve compatibility with legacy mail servers while preferring TLS 1.3 + X25519MLKEM768
		return tls.DialWithDialer(dialer, "tcp", addr, cfg)
	}
	return dialer.Dial("tcp", addr)
}

type fetchedRaw struct {
	UID        string
	Raw        string
	ReceivedAt int64 // unix ms, 0 if the server did not say
}

type fetchedInbox struct {
	UIDValidity string
	Messages    []fetchedRaw
}

var (
	imapUIDRe      = regexp.MustCompile(`(?i)\bUID (\d+)`)
	imapSeqRe      = regexp.MustCompile(`(?i)^\* (\d+) FETCH `)
	imapDateRe     = regexp.MustCompile(`(?i)\bINTERNALDATE "([^"]+)"`)
	imapValidityRe = regexp.MustCompile(`(?i)\[UIDVALIDITY (\d+)\]`)
)

// fetchIMAPInbox connects over implicit TLS IMAP (993) or mandatory STARTTLS (143), selects INBOX,
// and fetches the newest `limit` messages in O(1) using `* <N> EXISTS` sequence ranges, without the bodies of messages
// for which known returns true. If the connection breaks midway, the messages received so far are returned with the error.
func fetchIMAPInbox(ctx context.Context, dial dialFunc, host string, port int, user, pass string, limit int, skipStartTLS bool, known func(uidValidity, uid string) bool) (box fetchedInbox, err error) {
	if limit <= 0 || limit > 50 {
		limit = 25
	}
	implicitTLS := port != 143
	conn, err := dialCtx(ctx, dial, host, port, implicitTLS, 20*time.Second)
	if err != nil {
		return box, fmt.Errorf("imap connect: %w", err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(45 * time.Second))
	rawConn := conn
	defer context.AfterFunc(ctx, func() { _ = rawConn.Close() })()

	br := bufio.NewReaderSize(conn, 64*1024)
	if _, err := br.ReadString('\n'); err != nil {
		return box, fmt.Errorf("imap greeting: %w", err)
	}

	tagNum := 0
	sendCmd := func(cmd string) ([]string, error) {
		tagNum++
		tag := fmt.Sprintf("A%03d", tagNum)
		if _, err := io.WriteString(conn, tag+" "+cmd+"\r\n"); err != nil {
			return nil, err
		}
		var lines []string
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				return nil, err
			}
			trimmed := strings.TrimRight(line, "\r\n")
			if strings.HasPrefix(trimmed, tag+" ") {
				if !strings.HasPrefix(trimmed, tag+" OK") {
					return lines, fmt.Errorf("%w: %s", errIMAPRefused, trimmed)
				}
				return lines, nil
			}
			lines = append(lines, trimmed)
		}
	}

	if !implicitTLS && !skipStartTLS {
		if _, err := sendCmd("STARTTLS"); err != nil {
			return box, errors.New("imap server does not support mandatory STARTTLS (refusing cleartext)")
		}
		tconn := tls.Client(conn, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
		if err := tconn.Handshake(); err != nil {
			return box, fmt.Errorf("imap starttls: %w", err)
		}
		conn = tconn
		br = bufio.NewReaderSize(conn, 64*1024)
	}

	if _, err := sendCmd(fmt.Sprintf("LOGIN %s %s", imapQuote(user), imapQuote(pass))); err != nil {
		return box, errors.New("imap authentication failed")
	}
	selLines, err := sendCmd("SELECT INBOX")
	if err != nil {
		return box, err
	}

	// Parse `* <N> EXISTS` for O(1) newest-first fetching instead of scanning entire mailboxes with SEARCH ALL.
	exists := 0
	for _, l := range selLines {
		if m := imapValidityRe.FindStringSubmatch(l); m != nil {
			box.UIDValidity = m[1]
		}
		fields := strings.Fields(strings.ToUpper(l))
		if len(fields) >= 3 && fields[0] == "*" && fields[2] == "EXISTS" {
			if n, err := strconv.Atoi(fields[1]); err == nil && n > 0 {
				exists = n
			}
		}
	}
	var seqs []int
	if exists > 0 {
		start := exists - limit + 1
		if start < 1 {
			start = 1
		}
		for s := start; s <= exists; s++ {
			seqs = append(seqs, s)
		}
	} else {
		// Fallback only if server omitted EXISTS untagged response.
		if searchLines, err := sendCmd("SEARCH ALL"); err == nil {
			for _, l := range searchLines {
				if strings.HasPrefix(strings.ToUpper(l), "* SEARCH") {
					for _, f := range strings.Fields(l)[2:] {
						if n, err := strconv.Atoi(f); err == nil && n > 0 {
							seqs = append(seqs, n)
						}
					}
				}
			}
			if len(seqs) > limit {
				seqs = seqs[len(seqs)-limit:]
			}
		}
	}

	// Ask for the UIDs first so regular polling does not download the same bodies again.
	skip := make(map[int]bool)
	if len(seqs) > 0 && known != nil {
		lines, err := sendCmd(fmt.Sprintf("FETCH %d:%d (UID)", seqs[0], seqs[len(seqs)-1]))
		if err != nil && !errors.Is(err, errIMAPRefused) {
			return box, err
		}
		for _, l := range lines {
			seq, uid := imapSeqRe.FindStringSubmatch(l), imapUIDRe.FindStringSubmatch(l)
			if seq != nil && uid != nil && known(box.UIDValidity, uid[1]) {
				n, _ := strconv.Atoi(seq[1])
				skip[n] = true
			}
		}
	}

	// Fetch newest first
	for i := len(seqs) - 1; i >= 0; i-- {
		seq := seqs[i]
		if skip[seq] {
			continue
		}
		tagNum++
		tag := fmt.Sprintf("A%03d", tagNum)
		if _, err := fmt.Fprintf(conn, "%s FETCH %d (UID INTERNALDATE BODY.PEEK[]<0.131072>)\r\n", tag, seq); err != nil {
			return box, fmt.Errorf("imap fetch: %w", err)
		}
		item := fetchedRaw{UID: strconv.Itoa(seq)}
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				return box, fmt.Errorf("imap fetch: %w", err)
			}
			trimmed := strings.TrimRight(line, "\r\n")
			if strings.HasPrefix(trimmed, tag+" ") {
				break
			}
			if m := imapUIDRe.FindStringSubmatch(trimmed); m != nil {
				item.UID = m[1]
			}
			if m := imapDateRe.FindStringSubmatch(trimmed); m != nil {
				if when, err := time.Parse("_2-Jan-2006 15:04:05 -0700", m[1]); err == nil {
					item.ReceivedAt = when.UnixMilli()
				}
			}
			// IMAP literal {N}
			if lbrace := strings.LastIndex(trimmed, "{"); lbrace >= 0 && strings.HasSuffix(trimmed, "}") {
				litLen, err := strconv.Atoi(trimmed[lbrace+1 : len(trimmed)-1])
				if err != nil || litLen < 0 || litLen > 512*1024 {
					return box, errors.New("imap fetch: unexpected literal size")
				}
				buf := make([]byte, litLen)
				if _, err := io.ReadFull(br, buf); err != nil {
					return box, fmt.Errorf("imap fetch: %w", err)
				}
				item.Raw = string(buf)
			}
		}
		if item.Raw != "" {
			box.Messages = append(box.Messages, item)
		}
	}
	_, _ = io.WriteString(conn, "A999 LOGOUT\r\n")
	return box, nil
}

var errIMAPRefused = errors.New("imap command failed")

func imapQuote(s string) string {
	s = strings.ReplaceAll(s, "\\", "\\\\")
	s = strings.ReplaceAll(s, "\"", "\\\"")
	return `"` + s + `"`
}

func newMessageID() string {
	var rnd [12]byte
	_, _ = rand.Read(rnd[:])
	return fmt.Sprintf("<nyx-%s@localhost>", hex.EncodeToString(rnd[:]))
}

type loginAuth struct {
	username, password string
}

func (a *loginAuth) Start(_ *smtp.ServerInfo) (string, []byte, error) {
	return "LOGIN", []byte{}, nil
}

func (a *loginAuth) Next(fromServer []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	prompt := strings.ToLower(strings.TrimSpace(string(fromServer)))
	switch {
	case strings.Contains(prompt, "user"):
		return []byte(a.username), nil
	case strings.Contains(prompt, "pass"):
		return []byte(a.password), nil
	default:
		return nil, fmt.Errorf("unexpected SMTP LOGIN challenge: %q", prompt)
	}
}

func sanitizeMailHeader(s string) string {
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\x00", "")
	return strings.TrimSpace(s)
}

func extractAddrSpecs(raw string) ([]string, error) {
	clean := sanitizeMailHeader(raw)
	if list, err := mail.ParseAddressList(clean); err == nil && len(list) > 0 {
		out := make([]string, 0, len(list))
		for _, a := range list {
			if addr := strings.TrimSpace(a.Address); addr != "" {
				out = append(out, addr)
			}
		}
		if len(out) > 0 {
			return out, nil
		}
	}
	if single, err := mail.ParseAddress(clean); err == nil && strings.TrimSpace(single.Address) != "" {
		return []string{strings.TrimSpace(single.Address)}, nil
	}
	var out []string
	for _, part := range strings.Split(clean, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("mail: no valid recipient address")
	}
	return out, nil
}

// sendSMTP delivers an email over implicit TLS (465) or mandatory STARTTLS (587).
// Returns uncertain=true (Design Principle P5!) if the connection drops AFTER message data transmission started.
func sendSMTP(dial dialFunc, host string, port int, user, pass, from string, d Draft, skipStartTLS bool) (uncertain bool, err error) {
	to, subject, body, inReplyTo := d.To, d.Subject, d.Body, d.InReplyTo
	implicitTLS := port == 465
	conn, err := dial(host, port, implicitTLS, 20*time.Second)
	if err != nil {
		return false, fmt.Errorf("smtp connect: %w", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(35 * time.Second))

	c, err := smtp.NewClient(conn, host)
	if err != nil {
		return false, fmt.Errorf("smtp handshake: %w", err)
	}
	defer c.Close()

	// Redact VPS hostname from SMTP EHLO / Received headers.
	_ = c.Hello("localhost")

	if !implicitTLS && !skipStartTLS {
		ok, _ := c.Extension("STARTTLS")
		if !ok {
			return false, errors.New("smtp server does not support mandatory STARTTLS (refusing cleartext)")
		}
		if err := c.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}); err != nil {
			return false, fmt.Errorf("smtp starttls: %w", err)
		}
	}

	if user != "" && pass != "" {
		if err := c.Auth(smtp.PlainAuth("", user, pass, host)); err != nil {
			// Fallback to AUTH LOGIN for servers like Office365 that disable AUTH PLAIN.
			if ok, mechs := c.Extension("AUTH"); ok && strings.Contains(strings.ToUpper(mechs), "LOGIN") {
				if err2 := c.Auth(&loginAuth{username: user, password: pass}); err2 != nil {
					return false, fmt.Errorf("smtp auth: %w", err2)
				}
			} else {
				return false, fmt.Errorf("smtp auth: %w", err)
			}
		}
	}

	fromClean := sanitizeMailHeader(from)
	fromSpec := fromClean
	if parsedFrom, err := mail.ParseAddress(fromClean); err == nil && parsedFrom.Address != "" {
		fromSpec = parsedFrom.Address
	}
	rcpts, err := extractAddrSpecs(to)
	if err != nil {
		return false, err
	}

	if err := c.Mail(fromSpec); err != nil {
		return false, err
	}
	for _, rcpt := range rcpts {
		if err := c.Rcpt(rcpt); err != nil {
			return false, err
		}
	}

	wc, err := c.Data()
	if err != nil {
		return false, err
	}
	var qpBuf bytes.Buffer
	qpw := quotedprintable.NewWriter(&qpBuf)
	_, _ = qpw.Write([]byte(strings.ReplaceAll(body, "\r\n", "\n")))
	_ = qpw.Close()

	var msg bytes.Buffer
	msg.WriteString("From: " + fromClean + "\r\n")
	msg.WriteString("To: " + sanitizeMailHeader(to) + "\r\n")
	msg.WriteString("Subject: " + mime.QEncoding.Encode("UTF-8", sanitizeMailHeader(subject)) + "\r\n")
	msg.WriteString("Date: " + time.Now().UTC().Format(time.RFC1123Z) + "\r\n")
	msg.WriteString("Message-ID: " + d.MessageID + "\r\n")
	if replyClean := sanitizeMailHeader(inReplyTo); replyClean != "" {
		msg.WriteString("In-Reply-To: " + replyClean + "\r\n")
		msg.WriteString("References: " + replyClean + "\r\n")
	}
	msg.WriteString("MIME-Version: 1.0\r\n")
	msg.WriteString("Content-Type: text/plain; charset=UTF-8\r\n")
	msg.WriteString("Content-Transfer-Encoding: quoted-printable\r\n\r\n")
	msg.Write(qpBuf.Bytes())

	if _, err := wc.Write(msg.Bytes()); err != nil {
		return true, fmt.Errorf("smtp data write interrupted (delivery uncertain): %w", err)
	}
	if err := wc.Close(); err != nil {
		// A 4xx/5xx reply is the server saying it did not take the message.
		var reply *textproto.Error
		if errors.As(err, &reply) && reply.Code >= 400 && reply.Code < 600 {
			return false, fmt.Errorf("smtp server rejected the message: %w", err)
		}
		// P5: final '.' acknowledgment lost or errored — delivery outcome is uncertain!
		return true, fmt.Errorf("smtp final ack failed (delivery uncertain): %w", err)
	}
	_ = c.Quit()
	return false, nil
}

var (
	htmlHiddenBlockRe = regexp.MustCompile(`(?is)<(script|style|head|noscript|template)\b[^>]*>.*?</(script|style|head|noscript|template)>`)
	htmlBlockBreakRe  = regexp.MustCompile(`(?i)</?(br|p|div|li|tr|h[1-6]|blockquote)\b[^>]*>`)
	htmlTagRe         = regexp.MustCompile(`<[^>]+>`)
	blankLinesRe      = regexp.MustCompile(`\n{3,}`)
)

func parseRFC5322(raw string) (from, to, subject, dateStr, msgID, textBody string) {
	m, err := mail.ReadMessage(strings.NewReader(raw))
	if err != nil {
		return "", "", "(unparsed message)", "", "", raw
	}
	_, ctParams, _ := mime.ParseMediaType(m.Header.Get("Content-Type"))
	decodeHdr := func(h string) string { return decodeHeader(h, ctParams["charset"]) }
	from = decodeHdr(m.Header.Get("From"))
	to = decodeHdr(m.Header.Get("To"))
	subject = decodeHdr(m.Header.Get("Subject"))
	dateStr = m.Header.Get("Date")
	msgID = strings.TrimSpace(m.Header.Get("Message-ID"))

	ct := m.Header.Get("Content-Type")
	cte := strings.ToLower(strings.TrimSpace(m.Header.Get("Content-Transfer-Encoding")))
	textBody = extractBody(m.Body, ct, cte)
	return
}

func extractBody(r io.Reader, contentType, transferEnc string) string {
	mediaType, params, err := mime.ParseMediaType(contentType)
	if err == nil && strings.HasPrefix(mediaType, "multipart/") && params["boundary"] != "" {
		mr := multipart.NewReader(r, params["boundary"])
		var htmlFallback string
		for {
			part, err := mr.NextPart()
			if err != nil {
				break
			}
			pct := part.Header.Get("Content-Type")
			pce := strings.ToLower(strings.TrimSpace(part.Header.Get("Content-Transfer-Encoding")))
			pmt, _, _ := mime.ParseMediaType(pct)
			txt := extractBody(part, pct, pce)
			_ = part.Close()
			if strings.HasPrefix(pmt, "text/plain") && strings.TrimSpace(txt) != "" {
				return txt
			}
			if strings.HasPrefix(pmt, "text/html") && htmlFallback == "" {
				htmlFallback = txt
			}
			if strings.HasPrefix(pmt, "multipart/") && strings.TrimSpace(txt) != "" {
				return txt // e.g. multipart/mixed { multipart/alternative, attachments }
			}
		}
		if htmlFallback != "" {
			return htmlFallback
		}
	}
	var src io.Reader = r
	switch transferEnc {
	case "base64":
		src = base64.NewDecoder(base64.StdEncoding, r)
	case "quoted-printable":
		src = quotedprintable.NewReader(r)
	}
	raw, _ := io.ReadAll(io.LimitReader(src, 128*1024))
	isHTML := strings.HasPrefix(mediaType, "text/html")
	txt := decodeBody(raw, params["charset"], isHTML)
	if isHTML {
		return stripHTML(txt)
	}
	return strings.TrimSpace(txt)
}

func stripHTML(s string) string {
	s = htmlHiddenBlockRe.ReplaceAllString(s, " ")
	s = htmlBlockBreakRe.ReplaceAllString(s, "\n")
	s = htmlTagRe.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	for _, ln := range lines {
		clean := strings.Join(strings.Fields(ln), " ")
		out = append(out, clean)
	}
	joined := strings.TrimSpace(blankLinesRe.ReplaceAllString(strings.Join(out, "\n"), "\n\n"))
	return joined
}
