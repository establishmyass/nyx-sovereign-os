package browser

import (
	"context"
	"errors"
	"time"
)

// Locking model
//
//   - m.op (a one-slot semaphore) serialises everything that drives the browser: launching, CDP
//     sequences, waiting. It may be held for seconds.
//   - m.mu guards the fields of Manager and is only held for field access, never across a CDP call,
//     a sleep or disk/network I/O.
//   - m.cdp, m.cmd, m.xvfb, m.debugPort, m.activeTabID and m.runDir are written while holding both,
//     so either lock is enough to read them.
//
// Every public method is either an AI entrypoint (enters through beginAI, refused and cancelled
// while the owner has taken over) or an owner entrypoint (named Owner*, enters through beginOwner).

var (
	errTakeOver = errors.New("TAKEOVER_REQUIRED: browser is paused for Owner Take-Over; AI interaction is suspended until the owner hands control back in Browser Stage")
	errStopped  = errors.New("browser: stopped by the owner")
)

func (m *Manager) lockOp(ctx context.Context) error {
	select {
	case m.op <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) unlockOp() { <-m.op }

func (m *Manager) takenOver() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state.TakeOverRequired
}

// beginAI admits one AI operation. The returned context is cancelled as soon as the owner takes over.
func (m *Manager) beginAI(ctx context.Context) (context.Context, func(), error) {
	if m.takenOver() {
		return nil, nil, errTakeOver
	}
	return m.begin(ctx, true)
}

// beginOwner admits an operation the owner asked for directly; take-over never blocks it.
func (m *Manager) beginOwner(ctx context.Context) (context.Context, func(), error) {
	return m.begin(ctx, false)
}

func (m *Manager) begin(ctx context.Context, ai bool) (context.Context, func(), error) {
	if err := m.lockOp(ctx); err != nil {
		return nil, nil, err
	}
	opCtx, cancel := context.WithCancelCause(ctx)
	m.mu.Lock()
	if ai && m.state.TakeOverRequired {
		m.mu.Unlock()
		cancel(nil)
		m.unlockOp()
		return nil, nil, errTakeOver
	}
	m.opCancel, m.opIsAI = cancel, ai
	m.mu.Unlock()
	return opCtx, func() {
		m.mu.Lock()
		m.opCancel, m.opIsAI = nil, false
		m.mu.Unlock()
		cancel(nil)
		m.unlockOp()
	}, nil
}

// opErr replaces a bare "context canceled" by the reason the operation was interrupted.
func opErr(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if cause := context.Cause(ctx); errors.Is(cause, errTakeOver) || errors.Is(cause, errStopped) {
		return cause
	}
	return err
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// SetTakeOver switches Owner Take-Over. Activating it interrupts a running AI operation at once: it
// does not wait for the operation lock. Only the owner may pass active=false.
func (m *Manager) SetTakeOver(active bool, reason string) State {
	m.mu.Lock()
	m.state.TakeOverRequired = active
	m.state.TakeOverReason = ""
	if active {
		if reason = cleanReason(reason); reason == "" {
			reason = "Owner manually took over browser control"
		}
		m.state.TakeOverReason = reason
		if m.opCancel != nil && m.opIsAI {
			m.opCancel(errTakeOver)
		}
	}
	url := m.state.URL
	m.mu.Unlock()
	if m.store != nil {
		act := "browser.takeover_on"
		if !active {
			act = "browser.takeover_off"
		}
		_, _ = m.store.AppendAudit("owner", act, url, "allowed", reason)
	}
	m.emitState()
	return m.OwnerStatus()
}

// OwnerStatus is the full state for the owner's own clients.
func (m *Manager) OwnerStatus() State {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statusLocked()
}

// Status is the state as the AI may see it: while the owner has taken over, the page content, the
// address and the tabs are withheld.
func (m *Manager) Status() State {
	m.mu.Lock()
	defer m.mu.Unlock()
	return aiView(m.statusLocked())
}

func aiView(st State) State {
	if st.ActiveProfile != nil {
		p := *st.ActiveProfile
		p.CustomProxy = ""
		st.ActiveProfile = &p
	}
	if st.TakeOverRequired {
		st.URL, st.Title, st.TextExcerpt, st.ActiveTabID = "", "", "", ""
		st.Elements, st.Tabs = nil, nil
	}
	return st
}

func (m *Manager) statusLocked() State {
	cp := m.state
	cp.Available = m.binaryPath != "" || m.dialTargetFn != nil
	cp.BinaryPath = m.binaryPath
	cp.KernelKind = m.kernelKind
	cp.KernelVersion = m.kernelVersion
	cp.DisplayMode = m.displayMode
	prof := m.activeProfileLocked()
	cp.ActiveProfile = &prof
	cp.Elements = append([]Element(nil), m.state.Elements...)
	cp.Tabs = append([]TabInfo(nil), m.state.Tabs...)
	return cp
}

func (m *Manager) emitState() {
	m.mu.Lock()
	fn := m.onEvent
	cp := m.statusLocked()
	m.mu.Unlock()
	if fn != nil {
		go fn("browser-state", cp)
	}
}

// Stop ends the browser on behalf of the owner (or on shutdown). It interrupts whatever is running
// and also ends a take-over, because there is no page left to take over.
func (m *Manager) Stop() { m.stop(true) }

// OnNetworkPolicyChanged stops a running browser so the next launch picks up the new proxy, timezone
// and locale. An active take-over stays active.
func (m *Manager) OnNetworkPolicyChanged() {
	m.mu.Lock()
	running := m.cdp != nil || m.opCancel != nil
	m.mu.Unlock()
	if running {
		m.stop(false)
	}
}

func (m *Manager) stop(endTakeOver bool) {
	m.mu.Lock()
	if m.opCancel != nil {
		m.opCancel(errStopped)
	}
	m.mu.Unlock()
	_ = m.lockOp(context.Background())
	m.stopOp()
	if endTakeOver {
		m.mu.Lock()
		m.state.TakeOverRequired = false
		m.state.TakeOverReason = ""
		m.mu.Unlock()
	}
	m.unlockOp()
	m.emitState()
}

// stopIfIdle is the reaper's variant: it never interrupts an operation or a take-over.
func (m *Manager) stopIfIdle() {
	select {
	case m.op <- struct{}{}:
	default:
		return
	}
	defer m.unlockOp()
	m.mu.Lock()
	stale := m.cdp != nil && !m.lastActivity.IsZero() && time.Since(m.lastActivity) > idleTTL && !m.state.TakeOverRequired
	m.mu.Unlock()
	if stale {
		m.stopOp()
		m.emitState()
	}
}

// aiOp and ownerOp run fn as one operation and return the matching view of the state.
func (m *Manager) aiOp(ctx context.Context, fn func(ctx context.Context) error) (State, error) {
	opCtx, done, err := m.beginAI(ctx)
	if err != nil {
		return m.Status(), err
	}
	err = opErr(opCtx, fn(opCtx))
	done()
	return m.Status(), err
}

func (m *Manager) ownerOp(ctx context.Context, fn func(ctx context.Context) error) (State, error) {
	opCtx, done, err := m.beginOwner(ctx)
	if err != nil {
		return m.OwnerStatus(), err
	}
	err = opErr(opCtx, fn(opCtx))
	done()
	return m.OwnerStatus(), err
}
