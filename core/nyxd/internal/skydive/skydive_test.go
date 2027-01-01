package skydive

import (
	"context"
	"strings"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

func TestSkydivePairingAcousticDefenseAndEscEmergencyStop(t *testing.T) {
	dir := t.TempDir()
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	gate := sentinel.New(st, nil, "", dir)
	hub, err := New(st, gate)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Issue 6-digit pair code & claim once
	pc, err := hub.IssuePairCode("ThinkPad X1")
	if err != nil || len(pc.Code) != 6 {
		t.Fatalf("unexpected pair code: %+v err=%v", pc, err)
	}
	if _, _, err := hub.ClaimPairCode("000000", "Wrong", "linux"); err == nil {
		t.Fatal("wrong pair code should be rejected")
	}
	dev, tok, err := hub.ClaimPairCode(pc.Code, "ThinkPad X1", "linux")
	if err != nil || !strings.HasPrefix(tok, "skydive_") {
		t.Fatalf("claim failed: dev=%+v err=%v", dev, err)
	}
	// Single-use: second claim must fail
	if _, _, err := hub.ClaimPairCode(pc.Code, "Replay", "linux"); err == nil {
		t.Fatal("replayed pair code should be rejected")
	}
	if authed, ok := hub.AuthAgent("Bearer " + tok); !ok || authed.ID != dev.ID {
		t.Fatalf("AuthAgent failed: ok=%v dev=%+v", ok, authed)
	}

	// 2. Default state is Observe & Annotate only: Annotations succeed, Actions rejected!
	if _, err := hub.Annotate(dev.ID, "nyx.skydive", Annotation{Kind: "ring", X: 320, Y: 180, Label: "Click Save"}, 5000); err != nil {
		t.Fatalf("Annotate failed: %v", err)
	}
	if _, err := hub.QueueAction(dev.ID, "nyx.skydive", DesktopAction{Kind: "click", X: 320, Y: 180}, false); err == nil {
		t.Fatal("action must be rejected while desktop is disarmed")
	}

	// The agent on the computer reports that its owner started it with control allowed.
	if _, err := hub.Heartbeat(dev.ID, Heartbeat{Control: fullControl()}); err != nil {
		t.Fatal(err)
	}

	// 3. Arm control -> Acoustic Cascade voice action STILL blocked (P4), direct action allowed!
	if _, err := hub.SetArmed(dev.ID, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := hub.QueueAction(dev.ID, "nyx.skydive", DesktopAction{Kind: "click", X: 320, Y: 180}, true); err == nil {
		t.Fatal("voice-triggered desktop action MUST be blocked (P4 Acoustic Cascade defense)")
	}
	if _, err := hub.QueueAction(dev.ID, "nyx.skydive", DesktopAction{Kind: "click", X: 320, Y: 180}, false); err != nil {
		t.Fatalf("armed action failed: %v", err)
	}

	// 4. ObserveForAI marks session tainted against Visual Prompt Injection!
	obs, err := hub.ObserveForAI("main", dev.ID)
	if err != nil || obs["trustTag"] != "[UNTRUSTED_DESKTOP_SCREEN]" {
		t.Fatalf("unexpected observe output: %+v err=%v", obs, err)
	}
	if !gate.IsTainted("main") {
		t.Fatal("expected session main marked untrusted after observing screen")
	}

	// 5. Hardware Esc×2 Emergency Stop immediately purges pending actions, disarms & suspends!
	halted, err := hub.EmergencyStop(dev.ID, "esc-double-tap")
	if err != nil || halted.Armed || !halted.Suspended {
		t.Fatalf("emergency stop failed: %+v err=%v", halted, err)
	}
	hb, err := hub.PushFrame(dev.ID, LiveFrame{Data: []byte("fakejpg"), Width: 1920, Height: 1080, WindowTitle: "Terminal"})
	if err != nil || len(hb.Actions) != 0 || !hb.Suspended || hb.Armed {
		t.Fatalf("heartbeat after emergency stop should return 0 actions & suspended=true: %+v err=%v", hb, err)
	}
	if _, err := hub.QueueAction(dev.ID, "nyx.skydive", DesktopAction{Kind: "key", Key: "Return"}, false); err == nil {
		t.Fatal("actions must remain blocked while suspended")
	}
	if n, err := st.VerifyAuditChain(); err != nil || n < 5 {
		t.Fatalf("audit chain verification failed: n=%d err=%v", n, err)
	}
}

func fullControl() *ControlReport {
	return &ControlReport{Available: true, Backend: "xtest", KillSwitch: "x11-xi2", Kinds: []string{"click", "double_click", "move", "type", "key", "scroll"}}
}

func armedHub(t *testing.T, control *ControlReport) (*Hub, string, *time.Time) {
	t.Helper()
	hub, err := New(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	clock := time.Now()
	hub.now = func() time.Time { return clock }
	pc, err := hub.IssuePairCode("x")
	if err != nil {
		t.Fatal(err)
	}
	dev, _, err := hub.ClaimPairCode(pc.Code, "x", "linux")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := hub.Heartbeat(dev.ID, Heartbeat{Frame: LiveFrame{Data: []byte("j"), Width: 800, Height: 600}, Control: control}); err != nil {
		t.Fatal(err)
	}
	if _, err := hub.SetArmed(dev.ID, true, false); err != nil {
		t.Fatal(err)
	}
	return hub, dev.ID, &clock
}

// Arming on the server is not enough: the computer itself must have control enabled, and the model is
// told the truth instead of "queued".
func TestActionsNeedControlCapability(t *testing.T) {
	click := DesktopAction{Kind: "click", X: 1, Y: 1}
	for name, tc := range map[string]struct {
		control *ControlReport
		want    string
	}{
		"legacy agent":   {nil, "update nyx-skydive"},
		"view only":      {&ControlReport{Reason: "started without --allow-control"}, "started without --allow-control"},
		"no kill switch": {&ControlReport{Available: true, Backend: "xtest", Kinds: []string{"click"}}, "kill switch"},
		"keyboard only":  {&ControlReport{Available: true, Backend: "wtype", KillSwitch: "evdev", Kinds: []string{"type"}}, "cannot perform"},
	} {
		hub, id, _ := armedHub(t, tc.control)
		if _, err := hub.QueueAction(id, "nyx", click, false); err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "nothing was executed") {
			t.Errorf("%s: %v", name, err)
		}
		if hb, err := hub.PushFrame(id, LiveFrame{Data: []byte("j")}); err != nil || !hb.OK || !hb.Armed || len(hb.Actions) != 0 {
			t.Errorf("%s: an agent without the new fields must keep working: %+v %v", name, hb, err)
		}
	}
}

func TestActionLifecycle(t *testing.T) {
	hub, id, clock := armedHub(t, fullControl())
	beat := func(acks ...ActionAck) HeartbeatResponse {
		t.Helper()
		hb, err := hub.Heartbeat(id, Heartbeat{Control: fullControl(), Acks: acks})
		if err != nil {
			t.Fatal(err)
		}
		return hb
	}
	queue := func(a DesktopAction) DesktopAction {
		t.Helper()
		out, err := hub.QueueAction(id, "nyx", a, false)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	status := func(a DesktopAction) ActionResult {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()
		r, _ := hub.WaitAction(ctx, id, a.ID)
		return r
	}

	ok, bad := queue(DesktopAction{Kind: "scroll", X: 5, Y: 5, DeltaY: 99}), queue(DesktopAction{Kind: "key", Key: "ctrl+s"})
	if status(ok).Status != "queued" {
		t.Fatalf("%+v", status(ok))
	}
	*clock = clock.Add(2 * time.Second)
	got := beat().Actions
	if len(got) != 2 || got[0].TTLMs != 3000 || got[0].DeltaY != maxScrollSteps {
		t.Fatalf("delivery: %+v", got)
	}
	if len(beat().Actions) != 0 {
		t.Fatal("actions must be delivered once")
	}
	beat(ActionAck{ID: ok.ID, OK: true}, ActionAck{ID: bad.ID, Error: "no such key"}, ActionAck{ID: "act_unknown", OK: true})
	if status(ok).Status != "done" || status(bad).Status != "failed" || status(bad).Error != "no such key" {
		t.Fatalf("acks: %+v %+v", status(ok), status(bad))
	}

	late := queue(DesktopAction{Kind: "click", X: 1, Y: 1})
	*clock = clock.Add(actionTTL)
	if n := len(beat().Actions); n != 0 || status(late).Status != "expired" {
		t.Fatalf("a stale action must not be delivered: %d %+v", n, status(late))
	}

	lost := queue(DesktopAction{Kind: "click", X: 1, Y: 1})
	beat()
	*clock = clock.Add(actionTTL + ackTimeout + time.Second)
	beat()
	if status(lost).Status != "unconfirmed" {
		t.Fatalf("%+v", status(lost))
	}

	for i := 0; i < maxQueuedActions; i++ {
		queue(DesktopAction{Kind: "move", X: i, Y: 1})
	}
	last := hub.results[id][len(hub.results[id])-1]
	if _, err := hub.QueueAction(id, "nyx", DesktopAction{Kind: "move"}, false); err == nil {
		t.Fatal("the queue must be bounded")
	}
	if _, err := hub.EmergencyStop(id, "test"); err != nil {
		t.Fatal(err)
	}
	if r := status(DesktopAction{ID: last.ID}); r.Status != "dropped" {
		t.Fatalf("%+v", r)
	}
	if _, _, ok := hub.LatestFrame(id); ok {
		t.Fatal("the last frame must be gone after an emergency stop")
	}
	if _, err := hub.PushFrame(id, LiveFrame{Data: []byte("secret screen")}); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := hub.LatestFrame(id); ok {
		t.Fatal("frames sent while suspended must not be kept")
	}
	if len(hub.waiters) != 0 {
		t.Fatalf("%d waiters leaked", len(hub.waiters))
	}
}

func TestActionValidation(t *testing.T) {
	hub, id, clock := armedHub(t, fullControl())
	for name, a := range map[string]DesktopAction{
		"outside screen": {Kind: "click", X: 800, Y: 10},
		"negative":       {Kind: "move", X: -1},
		"empty text":     {Kind: "type"},
		"long text":      {Kind: "type", Text: strings.Repeat("x", maxActionText+1)},
		"shell in key":   {Kind: "key", Key: "a; rm -rf ~"},
		"flag as key":    {Kind: "key", Key: "--help"},
		"empty scroll":   {Kind: "scroll"},
		"unknown":        {Kind: "exec"},
	} {
		if _, err := hub.QueueAction(id, "nyx", a, false); err == nil {
			t.Errorf("%s must be rejected", name)
		}
	}
	for _, k := range []string{"Return", "ctrl+shift+Tab", "ctrl++", "F5", "a"} {
		if _, err := hub.QueueAction(id, "nyx", DesktopAction{Kind: "key", Key: k}, false); err != nil {
			t.Errorf("key %q: %v", k, err)
		}
	}
	*clock = clock.Add(offlineAfter + time.Second)
	if _, err := hub.QueueAction(id, "nyx", DesktopAction{Kind: "click"}, false); err == nil || !strings.Contains(err.Error(), "offline") {
		t.Errorf("offline computer: %v", err)
	}
}
