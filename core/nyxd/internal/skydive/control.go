package skydive

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

const (
	actionTTL        = 5 * time.Second  // an action not picked up by then is never executed
	ackTimeout       = 15 * time.Second // a delivered action without an answer by then is "unconfirmed"
	offlineAfter     = 15 * time.Second
	maxQueuedActions = 16
	maxActionText    = 1000
	maxScrollSteps   = 20
	keptResults      = 32
)

// ControlReport is what a desktop agent says about its ability to execute input. The owner has to
// enable it on the computer itself; arming in the web console alone is not enough. Agents that do not
// send it (older releases, browser screen share) are view-only.
type ControlReport struct {
	Available  bool     `json:"available"`
	Backend    string   `json:"backend,omitempty"`    // e.g. "xtest", "wtype+ydotool"
	KillSwitch string   `json:"killSwitch,omitempty"` // how the agent listens for Esc x2 globally
	Kinds      []string `json:"kinds,omitempty"`      // action kinds it can execute
	Reason     string   `json:"reason,omitempty"`     // why control is unavailable
}

// ActionAck is the agent's answer for one delivered action.
type ActionAck struct {
	ID    string `json:"id"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// ActionResult is the latest known state of an action. Text and key are never part of it.
type ActionResult struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	Status     string `json:"status"` // queued | delivered | done | failed | expired | dropped | unconfirmed
	Error      string `json:"error,omitempty"`
	QueuedAt   int64  `json:"queuedAt"`
	FinishedAt int64  `json:"finishedAt,omitempty"`
}

func (r ActionResult) finished() bool { return r.Status != "queued" && r.Status != "delivered" }

// Heartbeat is one report of a desktop agent or browser share.
type Heartbeat struct {
	Frame        LiveFrame
	AgentVersion string
	Control      *ControlReport
	Acks         []ActionAck
}

var (
	actionKinds = map[string]bool{"click": true, "double_click": true, "move": true, "type": true, "key": true, "scroll": true}
	reKey       = regexp.MustCompile(`^([A-Za-z0-9_]{1,24}\+){0,4}([A-Za-z0-9_]{1,24}|[!-~])$`)
)

func cleanText(s string, limit int) string {
	s = strings.Join(strings.Fields(strings.ToValidUTF8(s, "")), " ")
	if r := []rune(s); len(r) > limit {
		s = string(r[:limit])
	}
	return s
}

// applyControlLocked stores the agent's capability report and tells whether it changed.
func (d *PairedDesktop) applyControl(version string, c *ControlReport) bool {
	next := ControlReport{Reason: "the connected agent does not support control; update nyx-skydive on that computer"}
	if d.Platform == "browser-share" {
		next.Reason = "a browser screen share is view-only"
	} else if c != nil {
		next = ControlReport{
			Available: c.Available, Backend: cleanText(c.Backend, 60),
			KillSwitch: cleanText(c.KillSwitch, 60), Reason: cleanText(c.Reason, 300),
		}
		for _, k := range c.Kinds {
			if actionKinds[k] && len(next.Kinds) < len(actionKinds) {
				next.Kinds = append(next.Kinds, k)
			}
		}
		if next.Available && (next.KillSwitch == "" || len(next.Kinds) == 0) {
			next.Available, next.Reason = false, "the agent reported control without a working Esc x2 kill switch"
		}
	}
	changed := d.Control == nil || d.Control.Available != next.Available || d.Control.Backend != next.Backend || d.Control.Reason != next.Reason
	d.Control = &next
	d.AgentVersion = cleanText(version, 40)
	return changed
}

func (d *PairedDesktop) can(kind string) bool {
	if d.Control == nil || !d.Control.Available {
		return false
	}
	for _, k := range d.Control.Kinds {
		if k == kind {
			return true
		}
	}
	return false
}

// checkAction explains, in words the model can pass on, why an action cannot run. Nothing is queued then.
func (d *PairedDesktop) checkAction(act *DesktopAction, now int64) error {
	if d.Control == nil || !d.Control.Available {
		reason := "the computer has not reported control support"
		if d.Control != nil && d.Control.Reason != "" {
			reason = d.Control.Reason
		}
		return fmt.Errorf("skydive: this computer cannot be controlled, nothing was executed: %s. The owner can enable it there with: nyx-skydive run --allow-control", reason)
	}
	if !d.can(act.Kind) {
		return fmt.Errorf("skydive: the input backend on this computer (%s) cannot perform %q, nothing was executed", d.Control.Backend, act.Kind)
	}
	if now-d.LastSeenAt > offlineAfter.Milliseconds() {
		return fmt.Errorf("skydive: the computer is offline (last seen %d s ago), nothing was executed", (now-d.LastSeenAt)/1000)
	}
	switch act.Kind {
	case "click", "double_click", "move", "scroll":
		if act.X < 0 || act.Y < 0 || (d.Width > 0 && act.X >= d.Width) || (d.Height > 0 && act.Y >= d.Height) {
			return fmt.Errorf("skydive: position (%d,%d) is outside the %dx%d screen", act.X, act.Y, d.Width, d.Height)
		}
		if act.Kind == "scroll" {
			if act.DeltaX == 0 && act.DeltaY == 0 {
				return errors.New("skydive: scroll needs deltaY or deltaX in wheel steps (positive scrolls down or right)")
			}
			act.DeltaX = max(-maxScrollSteps, min(maxScrollSteps, act.DeltaX))
			act.DeltaY = max(-maxScrollSteps, min(maxScrollSteps, act.DeltaY))
		}
	case "type":
		if act.Text == "" || !utf8.ValidString(act.Text) || utf8.RuneCountInString(act.Text) > maxActionText {
			return fmt.Errorf("skydive: type needs 1 to %d characters of text", maxActionText)
		}
	case "key":
		act.Key = strings.TrimSpace(act.Key)
		if !reKey.MatchString(act.Key) {
			return errors.New(`skydive: key must be a key name or combination such as "Return" or "ctrl+s"`)
		}
	}
	return nil
}

func (h *Hub) setResultLocked(deviceID, id, status, errText string) {
	list := h.results[deviceID]
	for i := range list {
		r := &list[i]
		if r.ID != id || r.finished() {
			continue
		}
		r.Status, r.Error = status, errText
		if r.finished() {
			r.FinishedAt = h.now().UnixMilli()
			if ch := h.waiters[id]; ch != nil {
				close(ch)
				delete(h.waiters, id)
			}
			go h.emit("skydive-action", map[string]any{"deviceId": deviceID, "result": *r})
		}
		return
	}
}

// sweepLocked drops actions that are too old to execute and gives up on answers that never came.
func (h *Hub) sweepLocked(deviceID string) {
	now := h.now().UnixMilli()
	keep := h.actions[deviceID][:0]
	for _, a := range h.actions[deviceID] {
		if now >= a.ExpiresAt {
			h.setResultLocked(deviceID, a.ID, "expired", "the computer did not pick it up in time; it was not executed")
			continue
		}
		keep = append(keep, a)
	}
	h.actions[deviceID] = keep
	for _, r := range append([]ActionResult(nil), h.results[deviceID]...) {
		if r.Status == "delivered" && now-r.QueuedAt > (actionTTL+ackTimeout).Milliseconds() {
			h.setResultLocked(deviceID, r.ID, "unconfirmed", "the computer never confirmed it; look at the screen before repeating")
		}
	}
}

// dropActionsLocked discards everything still queued, e.g. on emergency stop or when control is disarmed.
func (h *Hub) dropActionsLocked(deviceID, why string) {
	for _, a := range h.actions[deviceID] {
		h.setResultLocked(deviceID, a.ID, "dropped", why)
	}
	delete(h.actions, deviceID)
}

// QueueAction enqueues a pointer/keyboard action with strict Acoustic Cascade (P4) and Physical Supremacy (P7) defenses!
// It fails right away if the computer cannot execute it. Success only means "queued"; see WaitAction.
func (h *Hub) QueueAction(deviceID, actor string, act DesktopAction, viaVoice bool) (DesktopAction, error) {
	// P4 Acoustic Cascade Defense: spoken voice NEVER authorizes or triggers desktop actions!
	if viaVoice {
		if h.store != nil {
			_, _ = h.store.AppendAudit(actor, "skydive.voice_blocked", deviceID, "denied", "acoustic cascade defense")
		}
		return DesktopAction{}, errors.New("skydive blocked (P4): spoken voice input cannot authorize or execute desktop actions")
	}
	if !actionKinds[act.Kind] {
		return DesktopAction{}, fmt.Errorf("skydive: unsupported action kind %q", act.Kind)
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.devices[deviceID]
	if !ok {
		return DesktopAction{}, errors.New("skydive: device not found")
	}
	if d.Suspended {
		return DesktopAction{}, errors.New("skydive blocked (P7): desktop suspended by owner Take-Over / Esc×2")
	}
	if !d.Armed {
		return DesktopAction{}, errors.New("skydive blocked (P4): desktop is in Observe & Annotate mode; owner must arm control first")
	}
	h.sweepLocked(deviceID)
	now := h.now().UnixMilli()
	if err := d.checkAction(&act, now); err != nil {
		return DesktopAction{}, err
	}
	if len(h.actions[deviceID]) >= maxQueuedActions {
		return DesktopAction{}, fmt.Errorf("skydive: %d actions are already waiting; let them finish first", maxQueuedActions)
	}
	idHex, err := pqcrypto.RandomHex(5)
	if err != nil {
		return DesktopAction{}, err
	}
	act.ID = "act_" + idHex
	if actor == "" {
		actor = "nyx.skydive"
	}
	act.Actor = actor
	act.CreatedAt = now
	act.ExpiresAt = now + actionTTL.Milliseconds()
	act.TTLMs = actionTTL.Milliseconds()
	act.Status = "queued"
	h.actions[deviceID] = append(h.actions[deviceID], act)
	results := append(h.results[deviceID], ActionResult{ID: act.ID, Kind: act.Kind, Status: "queued", QueuedAt: now})
	for len(results) > keptResults {
		if ch := h.waiters[results[0].ID]; ch != nil {
			close(ch)
			delete(h.waiters, results[0].ID)
		}
		results = results[1:]
	}
	h.results[deviceID] = results
	h.waiters[act.ID] = make(chan struct{})
	if h.store != nil {
		_, _ = h.store.AppendAudit(actor, "skydive."+act.Kind, deviceID, "allowed", fmt.Sprintf("(%d,%d) key=%s", act.X, act.Y, act.Key))
	}
	return act, nil
}

// WaitAction waits until the computer has confirmed, refused or missed an action and returns its final
// state. On timeout or cancellation it returns the state so far.
func (h *Hub) WaitAction(ctx context.Context, deviceID, actionID string) (ActionResult, error) {
	h.mu.RLock()
	ch := h.waiters[actionID]
	h.mu.RUnlock()
	deadline := time.NewTimer(actionTTL + ackTimeout + time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(500 * time.Millisecond) // expires actions even if the computer went away
	defer tick.Stop()
	for waiting := ch != nil; waiting; {
		select {
		case <-ch:
			waiting = false
		case <-tick.C:
			h.mu.Lock()
			h.sweepLocked(deviceID)
			h.mu.Unlock()
		case <-deadline.C:
			waiting = false
		case <-ctx.Done():
			waiting = false
		}
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, r := range h.results[deviceID] {
		if r.ID == actionID {
			return r, ctx.Err()
		}
	}
	return ActionResult{}, errors.New("skydive: unknown action")
}
