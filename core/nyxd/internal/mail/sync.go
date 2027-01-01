package mail

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"net"
	"sort"
	"strconv"
	"time"
)

const (
	syncInterval   = 5 * time.Minute
	syncMaxBackoff = 2 * time.Hour
	syncFirstDelay = 20 * time.Second
	syncRetryFloor = time.Minute // SyncIfStale does not hit a server that failed more recently than this

	maxMessagesPerAccount = 300
	maxBodyBytesPerAcct   = 12 << 20

	// parserVersion is stored with each message. Raising it makes the next sync fetch and decode recent mail again.
	parserVersion = 1
)

// syncPlan is the in-memory schedule of one account. A restart simply syncs again.
type syncPlan struct {
	next        time.Time
	lastAttempt time.Time
	failures    int
}

// Start begins background IMAP sync of all accounts. Safe to call more than once.
func (s *Service) Start() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bgStop != nil {
		return
	}
	var ctx context.Context
	ctx, s.bgStop = context.WithCancel(context.Background())
	s.bgDone = make(chan struct{})
	go func(done chan struct{}) {
		defer close(done)
		wait := time.NewTimer(syncFirstDelay)
		defer wait.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-wait.C:
			}
			s.syncDue(ctx)
			wait.Reset(30 * time.Second)
		}
	}(s.bgDone)
}

// Stop ends background sync and waits for it. A connection in progress is closed, so this is quick.
func (s *Service) Stop() {
	s.mu.Lock()
	stop, done := s.bgStop, s.bgDone
	s.bgStop = nil
	s.mu.Unlock()
	if stop != nil {
		stop()
		<-done
	}
}

// syncDue syncs every account whose turn has come. It yields to a sync that is already running.
func (s *Service) syncDue(ctx context.Context) {
	for _, acc := range s.ListAccounts() {
		s.mu.RLock()
		due := !s.now().Before(s.plans[acc.ID].next)
		s.mu.RUnlock()
		if !due || ctx.Err() != nil {
			continue
		}
		select {
		case s.syncSem <- struct{}{}:
			_, _ = s.syncAccount(ctx, acc.ID, 0)
			<-s.syncSem
		default:
			return
		}
	}
}

// SyncInbox pulls recent emails over TLS IMAP and updates the local encrypted cache. It returns the number of new messages.
func (s *Service) SyncInbox(accountID string, limit int) (int, error) {
	return s.SyncInboxContext(context.Background(), accountID, limit)
}

// SyncInboxContext syncs one account, or all if accountID is empty. One failing account does not stop the others.
func (s *Service) SyncInboxContext(ctx context.Context, accountID string, limit int) (int, error) {
	return s.syncWhere(ctx, limit, func(a Account) bool { return accountID == "" || a.ID == accountID }, true)
}

// SyncIfStale syncs the accounts whose last successful sync is older than maxAge, so a reader can rely on fresh mail.
// It waits for a sync already in progress instead of starting a second one. An account that failed less than a minute ago
// is not contacted again; its last error is returned. Without accounts it does nothing.
func (s *Service) SyncIfStale(ctx context.Context, maxAge time.Duration) (int, error) {
	stale := func(a Account) bool { return s.now().Sub(time.UnixMilli(a.LastSyncAt)) > maxAge }
	any := false
	for _, a := range s.ListAccounts() {
		any = any || stale(a)
	}
	if !any {
		return 0, nil
	}
	return s.syncWhere(ctx, 0, stale, false)
}

func (s *Service) syncWhere(ctx context.Context, limit int, want func(Account) bool, force bool) (int, error) {
	select {
	case s.syncSem <- struct{}{}:
		defer func() { <-s.syncSem }()
	case <-ctx.Done():
		return 0, ctx.Err()
	}
	// Evaluated after waiting: the sync we waited for may have done the work.
	total, matched := 0, false
	var errs []error
	for _, acc := range s.ListAccounts() {
		if !want(acc) {
			continue
		}
		matched = true
		s.mu.RLock()
		plan := s.plans[acc.ID]
		s.mu.RUnlock()
		if !force && plan.failures > 0 && s.now().Sub(plan.lastAttempt) < syncRetryFloor {
			errs = append(errs, fmt.Errorf("mail: %s: %s", acc.Email, acc.LastSyncError))
			continue
		}
		n, err := s.syncAccount(ctx, acc.ID, limit)
		total += n
		if err != nil {
			errs = append(errs, fmt.Errorf("mail: %s: %w", acc.Email, err))
		}
	}
	if !matched && force {
		return 0, errors.New("mail: no configured mail account")
	}
	return total, errors.Join(errs...)
}

// syncAccount does one sync and records the outcome. The caller holds syncSem.
func (s *Service) syncAccount(ctx context.Context, id string, limit int) (int, error) {
	s.mu.RLock()
	acc, ok := s.state.Accounts[id]
	dial, skipTLS := s.dial, s.skipStartTLS
	seen := make(map[string]bool)
	for _, m := range s.state.Messages {
		if m.AccountID == id && m.ParserV == parserVersion {
			seen[m.UID] = true
		}
	}
	s.mu.RUnlock()
	if !ok {
		return 0, errors.New("account not found")
	}

	var box fetchedInbox
	var err error
	if pass := s.vault.Get(vaultPassKey(id)); pass == "" {
		err = errors.New("missing password in vault")
	} else {
		box, err = fetchIMAPInbox(ctx, dial, acc.IMAPHost, acc.IMAPPort, acc.Username, pass, limit, skipTLS, func(validity, uid string) bool {
			return seen[uid] && validity == acc.UIDValidity
		})
	}
	if err != nil && ctx.Err() != nil {
		return 0, ctx.Err() // shutdown, not a server problem
	}

	parsed := make([]Message, 0, len(box.Messages))
	for _, item := range box.Messages {
		from, to, subj, dateStr, msgID, body := parseRFC5322(item.Raw)
		snip := body
		if runes := []rune(snip); len(runes) > 160 {
			snip = string(runes[:160]) + "…"
		}
		parsed = append(parsed, Message{
			ID: id + "_" + item.UID, AccountID: id, UID: item.UID, From: from, To: to, Subject: subj, Date: dateStr,
			MessageID: msgID, Snippet: snip, Body: body, ReceivedAt: item.ReceivedAt, ParserV: parserVersion,
		})
	}

	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	acc, ok = s.state.Accounts[id]
	if !ok {
		return 0, errors.New("account was removed during sync")
	}
	plan := s.plans[id]
	plan.lastAttempt = now
	if err != nil {
		plan.failures++
		plan.next = now.Add(s.jitter(min(syncInterval<<min(plan.failures, 10), syncMaxBackoff)))
	} else {
		plan.failures = 0
		plan.next = now.Add(s.jitter(syncInterval))
	}
	s.plans[id] = plan

	prevMessages, prevAcc := s.state.Messages, acc
	messages := maps.Clone(prevMessages)
	errText := ""
	if err != nil {
		errText = err.Error()
	} else {
		acc.LastSyncAt = now.UnixMilli()
	}
	dirty := len(parsed) > 0 || acc.LastSyncError != errText || prevAcc.LastSyncAt == 0
	acc.LastSyncError = errText
	if box.UIDValidity != "" && box.UIDValidity != acc.UIDValidity {
		if acc.UIDValidity != "" { // the server renumbered the mailbox: cached UIDs mean nothing now
			maps.DeleteFunc(messages, func(_ string, m Message) bool { return m.AccountID == id })
		}
		acc.UIDValidity = box.UIDValidity
		dirty = true
	}
	added := 0
	for _, m := range parsed {
		m.SyncedAt = now.UnixMilli()
		if old, ok := messages[m.ID]; ok {
			m.SyncedAt = old.SyncedAt
		} else {
			added++
		}
		messages[m.ID] = m
	}
	pruneMessages(messages, id)
	s.state.Messages, s.state.Accounts[id] = messages, acc
	if dirty {
		if serr := s.saveLocked(); serr != nil {
			s.state.Messages, s.state.Accounts[id] = prevMessages, prevAcc
			return 0, serr
		}
	}
	return added, err
}

// jitter spreads d by ±20 % so accounts do not poll in lockstep.
func (s *Service) jitter(d time.Duration) time.Duration {
	return d + time.Duration((s.rand()-0.5)*0.4*float64(d))
}

// pruneMessages keeps the newest messages of an account within the count and size limits.
func pruneMessages(messages map[string]Message, accountID string) {
	var own []Message
	for _, m := range messages {
		if m.AccountID == accountID {
			own = append(own, m)
		}
	}
	sortNewestFirst(own)
	size := 0
	for i, m := range own {
		size += len(m.Body)
		if i >= maxMessagesPerAccount || (i > 0 && size > maxBodyBytesPerAcct) {
			delete(messages, m.ID)
		}
	}
}

func sortNewestFirst(list []Message) {
	when := func(m Message) int64 {
		if m.ReceivedAt > 0 {
			return m.ReceivedAt
		}
		return m.SyncedAt
	}
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if when(a) != when(b) {
			return when(a) > when(b)
		}
		ua, _ := strconv.ParseUint(a.UID, 10, 64)
		ub, _ := strconv.ParseUint(b.UID, 10, 64)
		if ua != ub {
			return ua > ub
		}
		return a.ID > b.ID
	})
}

func defaultRand() float64 { return rand.Float64() }

// dialCtx runs dial but gives up when ctx ends; a connection that arrives later is closed.
func dialCtx(ctx context.Context, dial dialFunc, host string, port int, implicitTLS bool, timeout time.Duration) (net.Conn, error) {
	type result struct {
		conn net.Conn
		err  error
	}
	ch := make(chan result, 1)
	go func() {
		c, err := dial(host, port, implicitTLS, timeout)
		ch <- result{c, err}
	}()
	select {
	case r := <-ch:
		return r.conn, r.err
	case <-ctx.Done():
		go func() {
			if r := <-ch; r.conn != nil {
				_ = r.conn.Close()
			}
		}()
		return nil, ctx.Err()
	}
}
