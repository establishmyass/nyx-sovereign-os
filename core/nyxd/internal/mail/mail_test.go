package mail

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

func startMockIMAP(t *testing.T) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	rawEmail := "From: Alice <alice@example.com>\r\n" +
		"To: Owner <owner@nyx.test>\r\n" +
		"Subject: =?UTF-8?B?5a6J5YWo5a6h6K6h5oql5ZGK?=\r\n" + // "安全审计报告"
		"Date: Thu, 31 Dec 2026 12:00:00 +0000\r\n" +
		"Message-ID: <msg-001@example.com>\r\n" +
		"Content-Type: text/plain; charset=UTF-8\r\n\r\n" +
		"Please review the Q4 security report."

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.WriteString(conn, "* OK Mock IMAP Ready\r\n")
				sc := bufio.NewScanner(conn)
				for sc.Scan() {
					line := sc.Text()
					parts := strings.SplitN(line, " ", 3)
					if len(parts) < 2 {
						continue
					}
					tag, cmd := parts[0], strings.ToUpper(parts[1])
					switch cmd {
					case "LOGIN":
						_, _ = io.WriteString(conn, tag+" OK Logged in\r\n")
					case "SELECT":
						_, _ = io.WriteString(conn, "* 1 EXISTS\r\n"+tag+" OK Selected\r\n")
					case "SEARCH":
						_, _ = io.WriteString(conn, "* SEARCH 1\r\n"+tag+" OK Search done\r\n")
					case "FETCH":
						_, _ = fmt.Fprintf(conn, "* 1 FETCH (UID 42 BODY[]<0> {%d}\r\n%s)\r\n%s OK Fetch done\r\n", len(rawEmail), rawEmail, tag)
					case "LOGOUT":
						_, _ = io.WriteString(conn, "* BYE\r\n"+tag+" OK Bye\r\n")
						return
					default:
						_, _ = io.WriteString(conn, tag+" OK\r\n")
					}
				}
			}(c)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() { _ = ln.Close() }
}

func startMockSMTP(t *testing.T, dropAfterData *bool, mu *sync.Mutex, received *string) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.WriteString(conn, "220 mock.smtp ESMTP\r\n")
				r := bufio.NewReader(conn)
				inData := false
				var body strings.Builder
				for {
					line, err := r.ReadString('\n')
					if err != nil {
						return
					}
					if inData {
						if line == ".\r\n" {
							mu.Lock()
							*received = body.String()
							drop := *dropAfterData
							mu.Unlock()
							if drop {
								// Simulate P5 network drop right after '.' before 250 OK!
								return
							}
							_, _ = io.WriteString(conn, "250 2.0.0 OK queued\r\n")
							inData = false
							continue
						}
						body.WriteString(line)
						continue
					}
					up := strings.ToUpper(strings.TrimSpace(line))
					switch {
					case strings.HasPrefix(up, "EHLO"):
						_, _ = io.WriteString(conn, "250-mock.smtp\r\n250 AUTH PLAIN\r\n")
					case strings.HasPrefix(up, "AUTH"):
						_, _ = io.WriteString(conn, "235 2.7.0 Auth OK\r\n")
					case strings.HasPrefix(up, "MAIL "), strings.HasPrefix(up, "RCPT "):
						_, _ = io.WriteString(conn, "250 OK\r\n")
					case up == "DATA":
						inData = true
						_, _ = io.WriteString(conn, "354 End data with <CR><LF>.<CR><LF>\r\n")
					case up == "QUIT":
						_, _ = io.WriteString(conn, "221 Bye\r\n")
						return
					default:
						_, _ = io.WriteString(conn, "250 OK\r\n")
					}
				}
			}(c)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() { _ = ln.Close() }
}

func TestSovereignMailSyncUntrustedReadSendAndP5UncertainGuard(t *testing.T) {
	home := t.TempDir()
	vault, _ := pqcrypto.OpenVault(home)
	st, _ := store.Open(home, nil)
	gate := sentinel.New(st, nil, "", home)

	imapPort, stopIMAP := startMockIMAP(t)
	defer stopIMAP()
	var mu sync.Mutex
	dropAfterData := false
	var received string
	smtpPort, stopSMTP := startMockSMTP(t, &dropAfterData, &mu, &received)
	defer stopSMTP()

	svc, err := New(st, vault, gate)
	if err != nil {
		t.Fatal(err)
	}
	// Loopback plain TCP hook for deterministic offline unit tests (no classical test certs needed)
	svc.dial = func(host string, port int, _ bool, timeout time.Duration) (net.Conn, error) {
		return net.DialTimeout("tcp", fmt.Sprintf("%s:%d", host, port), timeout)
	}
	svc.skipStartTLS = true

	acc, err := svc.SaveAccount(AccountRequest{
		Label: "Work Mail", Email: "owner@nyx.test", Password: "app-password-secret",
		IMAPHost: "127.0.0.1", IMAPPort: imapPort,
		SMTPHost: "127.0.0.1", SMTPPort: smtpPort,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Sync inbox & verify UTF-8 Chinese MIME decoding
	n, err := svc.SyncInbox(acc.ID, 10)
	if err != nil || n != 1 {
		t.Fatalf("SyncInbox failed: n=%d err=%v", n, err)
	}
	msgs := svc.ListMessages(acc.ID, 10)
	if len(msgs) != 1 || msgs[0].Subject != "安全审计报告" {
		t.Fatalf("unexpected decoded inbox message: %+v", msgs)
	}

	// 2. AI read marks UNTRUSTED_EXTERNAL_MAIL_CONTENT
	aiView, err := svc.ReadForAI("sess1", msgs[0].ID)
	if err != nil || !strings.Contains(aiView, "[UNTRUSTED_EXTERNAL_MAIL_CONTENT") || !strings.Contains(aiView, "Q4 security report") {
		t.Fatalf("unexpected ReadForAI: %v %q", err, aiView)
	}

	// 3. Draft & Send succeeds cleanly
	d1, err := svc.CreateDraft(acc.ID, "alice@example.com", "Re: 安全审计报告", "Reviewed and approved.", msgs[0].MessageID, "owner")
	if err != nil {
		t.Fatal(err)
	}
	sent, err := svc.SendDraft(context.Background(), "sess1", d1.ID, false)
	if err != nil || sent.Status != DraftSent {
		t.Fatalf("SendDraft failed: status=%s err=%v", sent.Status, err)
	}
	mu.Lock()
	gotBody := received
	mu.Unlock()
	if !strings.Contains(gotBody, "Reviewed and approved.") {
		t.Fatalf("SMTP server did not receive body: %q", gotBody)
	}

	// 4. P5 Guard: drop connection after SMTP DATA '.' -> marks DraftUncertain & refuses automatic resend!
	mu.Lock()
	dropAfterData = true
	mu.Unlock()
	d2, _ := svc.CreateDraft(acc.ID, "bob@example.com", "Wire Transfer Note", "Check invoice.", "", "owner")
	unc, err := svc.SendDraft(context.Background(), "sess1", d2.ID, false)
	if err == nil || unc.Status != DraftUncertain {
		t.Fatalf("expected DraftUncertain on mid-DATA drop, got status=%s err=%v", unc.Status, err)
	}
	if _, err := svc.SendDraft(context.Background(), "sess1", d2.ID, false); err == nil || !strings.Contains(err.Error(), "UNCERTAIN") {
		t.Fatalf("expected P5 refusal to auto-resend uncertain draft, got err=%v", err)
	}
}
