package skydive

import (
	"strings"
	"testing"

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
