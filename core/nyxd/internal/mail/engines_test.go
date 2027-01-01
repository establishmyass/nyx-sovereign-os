package mail

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

// fakeServer speaks just enough IMAP and SMTP for one Service.
type fakeServer struct {
	mu         sync.Mutex
	validity   int
	msgs       map[int]string // uid -> raw message
	bodies     atomic.Int32   // bodies downloaded
	conns      atomic.Int32   // IMAP connections
	denyLogin  bool
	hangIMAP   bool
	delivered  atomic.Int32
	onData     func()
	finalReply string
}

type mailEnv struct {
	*Service
	home  string
	st    *store.Store
	vault *pqcrypto.Vault
	srv   *fakeServer
	acc   Account
	clock time.Time
}

func (f *fakeServer) set(fn func(*fakeServer)) { f.mu.Lock(); fn(f); f.mu.Unlock() }

func (f *fakeServer) imap(c net.Conn) {
	defer c.Close()
	f.conns.Add(1)
	io.WriteString(c, "* OK ready\r\n")
	sc := bufio.NewScanner(c)
	for sc.Scan() {
		p := strings.SplitN(sc.Text(), " ", 3)
		f.mu.Lock()
		uids := []int{}
		for u := 1; u < 1000; u++ {
			if _, ok := f.msgs[u]; ok {
				uids = append(uids, u)
			}
		}
		switch {
		case f.hangIMAP:
		case p[1] == "LOGIN" && f.denyLogin:
			fmt.Fprintf(c, "%s NO denied\r\n", p[0])
		case p[1] == "SELECT":
			fmt.Fprintf(c, "* %d EXISTS\r\n* OK [UIDVALIDITY %d] ok\r\n%s OK\r\n", len(uids), f.validity, p[0])
		case p[1] == "FETCH" && strings.HasSuffix(p[2], "(UID)"):
			for i, u := range uids {
				fmt.Fprintf(c, "* %d FETCH (UID %d)\r\n", i+1, u)
			}
			fmt.Fprintf(c, "%s OK\r\n", p[0])
		case p[1] == "FETCH":
			var seq int
			fmt.Sscan(p[2], &seq)
			u := uids[seq-1]
			f.bodies.Add(1)
			fmt.Fprintf(c, "* %d FETCH (UID %d INTERNALDATE \"01-Jan-2027 00:%02d:%02d +0000\" BODY[]<0> {%d}\r\n%s)\r\n%s OK\r\n", seq, u, u/60, u%60, len(f.msgs[u]), f.msgs[u], p[0])
		default:
			fmt.Fprintf(c, "%s OK\r\n", p[0])
		}
		f.mu.Unlock()
	}
}

func (f *fakeServer) smtp(c net.Conn) {
	defer c.Close()
	io.WriteString(c, "220 x\r\n")
	r, data := bufio.NewReader(c), false
	for {
		l, err := r.ReadString('\n')
		if err != nil {
			return
		}
		switch {
		case data && l != ".\r\n":
		case data:
			data = false
			f.mu.Lock()
			hook, reply := f.onData, f.finalReply
			f.mu.Unlock()
			if hook != nil {
				hook()
			}
			if reply == "" {
				f.delivered.Add(1)
				reply = "250 ok"
			}
			io.WriteString(c, reply+"\r\n")
		case strings.HasPrefix(l, "DATA"):
			data = true
			io.WriteString(c, "354 go\r\n")
		case strings.HasPrefix(l, "EHLO"):
			io.WriteString(c, "250-x\r\n250 AUTH PLAIN\r\n")
		case strings.HasPrefix(l, "AUTH"):
			io.WriteString(c, "235 ok\r\n")
		default:
			io.WriteString(c, "250 ok\r\n")
		}
	}
}

func rawMail(n int) string {
	return fmt.Sprintf("From: a@b.c\r\nSubject: m%d\r\n\r\nbody %d", n, n)
}

func newMailEnv(t *testing.T) *mailEnv {
	t.Helper()
	h := t.TempDir()
	v, err := pqcrypto.OpenVault(h)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(h, nil)
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(st, v, sentinel.New(st, nil, "", h))
	if err != nil {
		t.Fatal(err)
	}
	e := &mailEnv{Service: s, home: h, st: st, vault: v, clock: time.Now(), srv: &fakeServer{validity: 1, msgs: map[int]string{}}}
	serve := func(fn func(net.Conn)) net.Listener {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ln.Close() })
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				go fn(c)
			}
		}()
		return ln
	}
	imap, smtp := serve(e.srv.imap), serve(e.srv.smtp)
	s.skipStartTLS = true
	s.rand = func() float64 { return 0.5 } // no jitter
	s.now = func() time.Time { return e.clock }
	s.dial = func(_ string, port int, _ bool, to time.Duration) (net.Conn, error) {
		if port == 993 {
			return net.DialTimeout("tcp", imap.Addr().String(), to)
		}
		return net.DialTimeout("tcp", smtp.Addr().String(), to)
	}
	if e.acc, err = s.SaveAccount(AccountRequest{Email: "me@b.c", Password: "pw", IMAPHost: "127.0.0.1", SMTPHost: "127.0.0.1", SMTPPort: 2525}); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *mailEnv) draft(t *testing.T) Draft {
	t.Helper()
	d, err := e.CreateDraft(e.acc.ID, "Bob <z@b.c>", "subj", "the body", "", "owner")
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func (e *mailEnv) diskDraft(t *testing.T, id string) Draft {
	t.Helper()
	var ps persistedMail
	if _, err := e.st.LoadJSON(mailStateFile, &ps); err != nil {
		t.Fatal(err)
	}
	return ps.Drafts[id]
}

func (e *mailEnv) breakSaves(err error) { e.mu.Lock(); e.loadErr = err; e.mu.Unlock() }

func TestConcurrentSendsDeliverOneCopy(t *testing.T) {
	e := newMailEnv(t)
	d := e.draft(t)
	atServer, release := make(chan struct{}), make(chan struct{})
	e.srv.set(func(f *fakeServer) { f.onData = func() { close(atServer); <-release } })
	first := make(chan error, 1)
	go func() { _, err := e.SendDraft(context.Background(), "", d.ID, false); first <- err }()
	<-atServer
	if got := e.diskDraft(t, d.ID); got.Status != DraftSending || got.MessageID == "" {
		t.Fatalf("status on disk while SMTP runs: %+v", got)
	}
	if got, err := e.SendDraft(context.Background(), "", d.ID, false); !errors.Is(err, ErrDraftState) || got.Status != DraftSending {
		t.Fatalf("second send: %v %+v", err, got)
	}
	if ok, err := e.DeleteDraft(d.ID); ok || err == nil {
		t.Fatal("a draft in flight must not be deletable")
	}
	// A crash right here: the next process must not offer a resend.
	after, err := New(e.st, e.vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := after.ListDrafts()[0]; got.Status != DraftUncertain || got.Error == "" {
		t.Fatalf("after a crash: %+v", got)
	}
	if _, err := after.SendDraft(context.Background(), "", d.ID, false); err == nil {
		t.Fatal("resend after a crash must be refused")
	}
	close(release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	if got := e.diskDraft(t, d.ID); got.Status != DraftSent || e.srv.delivered.Load() != 1 {
		t.Fatalf("delivered %d, %+v", e.srv.delivered.Load(), got)
	}
}

func TestSendNeverStartsIfStateCannotBeSaved(t *testing.T) {
	e := newMailEnv(t)
	d := e.draft(t)
	e.breakSaves(errors.New("disk full"))
	got, err := e.SendDraft(context.Background(), "", d.ID, false)
	if !IsPersistError(err) || e.srv.delivered.Load() != 0 || got.Status != DraftOpen {
		t.Fatalf("delivered=%d %+v %v", e.srv.delivered.Load(), got, err)
	}
	for name, f := range map[string]func() (bool, error){
		"draft":   func() (bool, error) { return e.DeleteDraft(d.ID) },
		"account": func() (bool, error) { return e.DeleteAccount(e.acc.ID) },
	} {
		if ok, err := f(); ok || !IsPersistError(err) {
			t.Fatalf("%s: unsaved deletion reported as done: %v %v", name, ok, err)
		}
	}
	if len(e.ListDrafts()) != 1 || len(e.ListAccounts()) != 1 || e.vault.Get(vaultPassKey(e.acc.ID)) != "pw" {
		t.Fatal("a failed deletion must change nothing")
	}
	e.breakSaves(nil)
	if ok, err := e.DeleteAccount(e.acc.ID); !ok || err != nil || e.vault.Get(vaultPassKey(e.acc.ID)) != "" {
		t.Fatalf("delete account: %v %v", ok, err)
	}
}

func TestRejectedMessageIsNotUncertain(t *testing.T) {
	e := newMailEnv(t)
	d := e.draft(t)
	e.srv.set(func(f *fakeServer) { f.finalReply = "554 spam" })
	if got, err := e.SendDraft(context.Background(), "", d.ID, false); err == nil || got.Status != DraftOpen || got.Error == "" {
		t.Fatalf("%+v %v", got, err)
	}
	e.srv.set(func(f *fakeServer) { f.finalReply = "" })
	if got, err := e.SendDraft(context.Background(), "", d.ID, false); err != nil || got.Status != DraftSent || got.Error != "" {
		t.Fatalf("retry after a clear rejection: %+v %v", got, err)
	}
}

func TestResolveAcceptsBothNames(t *testing.T) {
	e := newMailEnv(t)
	for _, action := range []string{"mark_sent", "confirm_sent"} {
		d := e.draft(t)
		if _, err := e.ResolveUncertainDraft(d.ID, action); !errors.Is(err, ErrDraftState) {
			t.Fatalf("open draft: %v", err)
		}
		d.Status = DraftUncertain
		e.state.Drafts[d.ID] = d
		if got, err := e.ResolveUncertainDraft(d.ID, action); err != nil || got.Status != DraftSent || e.diskDraft(t, d.ID).Status != DraftSent {
			t.Fatalf("%s: %+v %v", action, got, err)
		}
	}
}

// approvalFor starts an AI send and returns the approval the owner sees.
func approvalFor(t *testing.T, e *mailEnv, id string) (sentinel.Approval, chan error) {
	t.Helper()
	shown := make(chan sentinel.Approval, 1)
	e.sentinel.SetEventSink(func(kind string, p any) {
		if a, ok := p.(*sentinel.Approval); ok && kind == "approval" {
			shown <- *a
		}
	})
	res := make(chan error, 1)
	go func() { _, err := e.SendDraft(context.Background(), "s", id, true); res <- err }()
	select {
	case a := <-shown:
		return a, res
	case err := <-res:
		t.Fatalf("sent without approval: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("no approval requested")
	}
	panic("unreachable")
}

func TestApprovalShowsBodyAndCoversOnlyThatContent(t *testing.T) {
	e := newMailEnv(t)
	d, err := e.CreateDraft(e.acc.ID, "Mum <evil@x.y>", "hi", "secret plan \u202e"+strings.Repeat("x", 5000), "", "nyx")
	if err != nil {
		t.Fatal(err)
	}
	a, res := approvalFor(t, e, d.ID)
	for _, want := range []string{"evil@x.y", "secret plan \uFFFD", "first 1500 of", pqcrypto.Sum512Hex([]byte(d.Body))} {
		if !strings.Contains(a.Detail, want) {
			t.Errorf("approval does not show %q", want)
		}
	}
	// No lock is held during the wait, and a draft changed meanwhile is not covered by the approval.
	e.mu.Lock()
	changed := e.state.Drafts[d.ID]
	changed.Body = "something else"
	e.state.Drafts[d.ID] = changed
	e.mu.Unlock()
	if _, err := e.sentinel.Decide(a.Code, "approve", "admin", nil); err != nil {
		t.Fatal(err)
	}
	if err := <-res; !errors.Is(err, ErrDraftState) || e.srv.delivered.Load() != 0 {
		t.Fatalf("delivered=%d err=%v", e.srv.delivered.Load(), err)
	}
	a, res = approvalFor(t, e, d.ID)
	if _, err := e.sentinel.Decide(a.Code, "approve", "admin", nil); err != nil {
		t.Fatal(err)
	}
	if err := <-res; err != nil || e.srv.delivered.Load() != 1 {
		t.Fatalf("delivered=%d err=%v", e.srv.delivered.Load(), err)
	}
}

func TestUnreadableMailStateIsReportedAndKept(t *testing.T) {
	e := newMailEnv(t)
	p := filepath.Join(e.home, "state", mailStateFile)
	if err := os.WriteFile(p, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(e.st, e.vault, nil); err == nil || !strings.Contains(err.Error(), mailStateFile) {
		t.Fatalf("New: %v", err)
	}
	if e.Reload() == nil {
		t.Fatal("Reload must fail")
	}
	if _, err := e.CreateDraft(e.acc.ID, "a@b.c", "s", "b", "", "o"); err == nil {
		t.Fatal("saving over unreadable state must fail")
	}
	if got, _ := os.ReadFile(p); string(got) != "{broken" {
		t.Fatalf("file overwritten: %q", got)
	}
}

func TestBackgroundSyncScheduleAndBackoff(t *testing.T) {
	e := newMailEnv(t)
	ctx := context.Background()
	e.srv.set(func(f *fakeServer) { f.msgs[1], f.msgs[10], f.msgs[9] = rawMail(1), rawMail(10), rawMail(9) })
	e.syncDue(ctx)
	list := e.ListMessages("", 0)
	if len(list) != 3 || list[0].Subject != "m10" || list[1].Subject != "m9" || e.srv.bodies.Load() != 3 {
		t.Fatalf("first sync: bodies=%d %+v", e.srv.bodies.Load(), list)
	}
	e.syncDue(ctx) // not due yet
	if e.srv.conns.Load() != 1 {
		t.Fatalf("synced before its time: %d connections", e.srv.conns.Load())
	}
	e.srv.set(func(f *fakeServer) { f.msgs[11] = rawMail(11) })
	e.clock = e.clock.Add(syncInterval)
	e.syncDue(ctx)
	if got := e.ListMessages("", 1); got[0].Subject != "m11" || e.srv.bodies.Load() != 4 {
		t.Fatalf("only the new body may be downloaded: bodies=%d %+v", e.srv.bodies.Load(), got)
	}
	lastOK := e.ListAccounts()[0].LastSyncAt
	if lastOK != e.clock.UnixMilli() {
		t.Fatal("last sync time not exposed")
	}

	e.srv.set(func(f *fakeServer) { f.denyLogin = true })
	var gaps []time.Duration
	last := e.clock
	for len(gaps) < 6 {
		e.clock = e.clock.Add(time.Minute)
		before := e.srv.conns.Load()
		e.syncDue(ctx)
		if e.srv.conns.Load() > before {
			gaps = append(gaps, e.clock.Sub(last))
			last = e.clock
		}
	}
	if fmt.Sprint(gaps) != "[5m0s 10m0s 20m0s 40m0s 1h20m0s 2h0m0s]" {
		t.Fatalf("backoff: %v", gaps)
	}
	if a := e.ListAccounts()[0]; a.LastSyncError == "" || a.LastSyncAt != lastOK {
		t.Fatalf("error not exposed: %+v", a)
	}
	if _, err := e.SyncIfStale(ctx, time.Minute); err == nil || e.srv.conns.Load() != 8 {
		t.Fatalf("a server that just failed must not be hit again: conns=%d err=%v", e.srv.conns.Load(), err)
	}
	e.srv.set(func(f *fakeServer) { f.denyLogin = false })
	if _, err := e.SyncInbox("", 0); err != nil || e.ListAccounts()[0].LastSyncError != "" {
		t.Fatalf("manual sync must work at once and clear the error: %v", err)
	}
}

func TestSyncIfStale(t *testing.T) {
	e := newMailEnv(t)
	e.srv.set(func(f *fakeServer) { f.msgs[1] = rawMail(1) })
	if n, err := e.SyncIfStale(context.Background(), 2*time.Minute); err != nil || n != 1 {
		t.Fatalf("%d %v", n, err)
	}
	e.clock = e.clock.Add(time.Minute)
	if _, err := e.SyncIfStale(context.Background(), 2*time.Minute); err != nil || e.srv.conns.Load() != 1 {
		t.Fatalf("fresh mail must not be fetched again: %d %v", e.srv.conns.Load(), err)
	}
	// Two readers at once cause one sync.
	e.clock = e.clock.Add(time.Hour)
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() { _, _ = e.SyncIfStale(context.Background(), 2*time.Minute) })
	}
	wg.Wait()
	if e.srv.conns.Load() != 2 {
		t.Fatalf("overlapping syncs: %d connections", e.srv.conns.Load())
	}
	if _, err := e.DeleteAccount(e.acc.ID); err != nil {
		t.Fatal(err)
	}
	if n, err := e.SyncIfStale(context.Background(), 0); n != 0 || err != nil {
		t.Fatalf("without accounts: %d %v", n, err)
	}
}

func TestStopEndsSyncInProgress(t *testing.T) {
	e := newMailEnv(t)
	e.srv.set(func(f *fakeServer) { f.hangIMAP = true })
	ctx, cancel := context.WithCancel(context.Background())
	var busy atomic.Bool
	dial := e.dial
	dialled := make(chan struct{})
	e.dial = func(h string, p int, tls bool, to time.Duration) (net.Conn, error) {
		if busy.CompareAndSwap(false, true) {
			close(dialled)
		}
		return dial(h, p, tls, to)
	}
	done := make(chan struct{})
	go func() { e.syncDue(ctx); close(done) }()
	<-dialled
	e.syncDue(context.Background()) // must yield, not queue up
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("sync ignored shutdown")
	}
	if a := e.ListAccounts()[0]; a.LastSyncError != "" {
		t.Fatalf("shutdown is not a server error: %q", a.LastSyncError)
	}
	e.Start()
	e.Start()
	e.Stop()
	e.Stop()
}

func TestRetentionAndRenumberedMailbox(t *testing.T) {
	e := newMailEnv(t)
	now := e.clock.UnixMilli()
	for i := 1; i <= maxMessagesPerAccount+50; i++ {
		id := fmt.Sprintf("%s_%d", e.acc.ID, i)
		e.state.Messages[id] = Message{ID: id, AccountID: e.acc.ID, UID: fmt.Sprint(i), SyncedAt: now - 1e6} // as saved by older versions
	}
	e.srv.set(func(f *fakeServer) { f.msgs[900] = rawMail(900) })
	if _, err := e.SyncInbox("", 0); err != nil {
		t.Fatal(err)
	}
	list := e.ListMessages("", 10_000)
	if len(list) != maxMessagesPerAccount || list[0].UID != "350" && list[0].UID != "900" {
		t.Fatalf("kept %d, newest %s", len(list), list[0].UID)
	}
	e.srv.set(func(f *fakeServer) { f.validity, f.msgs = 2, map[int]string{1: rawMail(77)} })
	if _, err := e.SyncInbox("", 0); err != nil {
		t.Fatal(err)
	}
	if list = e.ListMessages("", 0); len(list) != 1 || list[0].Subject != "m77" {
		t.Fatalf("stale UIDs kept after renumbering: %+v", list)
	}
	big := map[string]Message{}
	for i := 1; i <= 10; i++ {
		id := fmt.Sprint(i)
		big[id] = Message{ID: id, AccountID: "a", UID: id, Body: strings.Repeat("x", maxBodyBytesPerAcct/4)}
	}
	pruneMessages(big, "a")
	if _, ok := big["10"]; len(big) != 4 || !ok {
		t.Fatalf("size limit: kept %d", len(big))
	}
}
