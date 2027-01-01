package skydive

import (
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/sentinel"
	"nyx.sovereign/core/nyxd/internal/store"
)

const (
	devicesStateFile = "skydive_devices.json"
	maxFrameBytes    = 2_500_000
)

type PairCode struct {
	Code      string `json:"code"`
	Label     string `json:"label"`
	ExpiresAt int64  `json:"expiresAt"`
}

type PairedDesktop struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Platform    string `json:"platform"` // "linux" | "browser-share" | "macos" | "windows"
	TokenSHA3   string `json:"tokenSha3_512,omitempty"`
	Armed       bool   `json:"armed"`     // false = Observe & Annotate Only (safe default)
	Suspended   bool   `json:"suspended"` // true after Esc×2 or owner emergency stop
	WindowTitle string `json:"windowTitle,omitempty"`
	Width       int    `json:"width,omitempty"`
	Height      int    `json:"height,omitempty"`
	HasFrame    bool   `json:"hasFrame,omitempty"`
	CreatedAt   int64  `json:"createdAt"`
	LastSeenAt  int64  `json:"lastSeenAt"`

	// Reported by the running agent with every heartbeat; forgotten on restart.
	AgentVersion string         `json:"agentVersion,omitempty"`
	Control      *ControlReport `json:"control,omitempty"`
}

type LiveFrame struct {
	Data        []byte `json:"-"`
	MimeType    string `json:"mimeType"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	WindowTitle string `json:"windowTitle,omitempty"`
	CursorX     int    `json:"cursorX,omitempty"`
	CursorY     int    `json:"cursorY,omitempty"`
	UpdatedAt   int64  `json:"updatedAt"`
}

type Annotation struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"` // "ring" | "box" | "point"
	X         int    `json:"x"`
	Y         int    `json:"y"`
	Width     int    `json:"width,omitempty"`
	Height    int    `json:"height,omitempty"`
	Label     string `json:"label"`
	ExpiresAt int64  `json:"expiresAt"`
}

type DesktopAction struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"` // "click" | "double_click" | "move" | "type" | "key" | "scroll"
	X         int    `json:"x,omitempty"`
	Y         int    `json:"y,omitempty"`
	Text      string `json:"text,omitempty"`
	Key       string `json:"key,omitempty"`
	DeltaX    int    `json:"deltaX,omitempty"` // scroll: wheel steps, positive is right
	DeltaY    int    `json:"deltaY,omitempty"` // scroll: wheel steps, positive is down
	Actor     string `json:"actor"`
	CreatedAt int64  `json:"createdAt"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	TTLMs     int64  `json:"ttlMs,omitempty"` // time left when sent, independent of the computer's clock
	Status    string `json:"status,omitempty"`
}

type HeartbeatResponse struct {
	OK          bool            `json:"ok"`
	Armed       bool            `json:"armed"`
	Suspended   bool            `json:"suspended"`
	Actions     []DesktopAction `json:"actions"`
	Annotations []Annotation    `json:"annotations"`
}

type Hub struct {
	mu          sync.RWMutex
	store       *store.Store
	sentinel    *sentinel.Gate
	devices     map[string]*PairedDesktop
	pairCodes   map[string]PairCode
	pairFails   int
	frames      map[string]LiveFrame
	actions     map[string][]DesktopAction
	annotations map[string][]Annotation
	results     map[string][]ActionResult
	waiters     map[string]chan struct{} // closed when the action has a final result
	onEvent     func(kind string, payload any)
	now         func() time.Time
}

func New(st *store.Store, gate *sentinel.Gate) (*Hub, error) {
	h := &Hub{
		store:       st,
		sentinel:    gate,
		devices:     make(map[string]*PairedDesktop),
		pairCodes:   make(map[string]PairCode),
		frames:      make(map[string]LiveFrame),
		actions:     make(map[string][]DesktopAction),
		annotations: make(map[string][]Annotation),
		results:     make(map[string][]ActionResult),
		waiters:     make(map[string]chan struct{}),
		now:         time.Now,
	}
	if err := h.Reload(); err != nil {
		return nil, err
	}
	return h, nil
}

func (h *Hub) SetEventSink(fn func(kind string, payload any)) {
	h.mu.Lock()
	h.onEvent = fn
	h.mu.Unlock()
}

func (h *Hub) emit(kind string, payload any) {
	h.mu.RLock()
	fn := h.onEvent
	h.mu.RUnlock()
	if fn != nil {
		fn(kind, payload)
	}
}

func (h *Hub) Reload() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.devices = make(map[string]*PairedDesktop)
	h.frames = make(map[string]LiveFrame)
	h.actions = make(map[string][]DesktopAction)
	h.annotations = make(map[string][]Annotation)
	h.results = make(map[string][]ActionResult)
	for id, ch := range h.waiters {
		close(ch)
		delete(h.waiters, id)
	}
	if h.store == nil {
		return nil
	}
	var list []PairedDesktop
	if _, err := h.store.LoadJSON(devicesStateFile, &list); err != nil {
		return err
	}
	for i := range list {
		d := list[i]
		// Always boot disarmed after restart/restore so physical owner authority stays explicit (P4/P7).
		d.Armed = false
		d.Control, d.AgentVersion = nil, ""
		h.devices[d.ID] = &d
	}
	return nil
}

func (h *Hub) saveLocked() error {
	if h.store == nil {
		return nil
	}
	list := make([]PairedDesktop, 0, len(h.devices))
	for _, d := range h.devices {
		cp := *d
		cp.Control, cp.AgentVersion = nil, ""
		list = append(list, cp)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt < list[j].CreatedAt })
	return h.store.SaveJSON(devicesStateFile, list)
}

func randomSixDigit() (string, error) {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	n := 100000 + (binary.BigEndian.Uint32(b[:]) % 900000)
	return fmt.Sprintf("%06d", n), nil
}

// IssuePairCode mints a 6-digit single-use pairing code valid for 5 minutes.
func (h *Hub) IssuePairCode(label string) (PairCode, error) {
	code, err := randomSixDigit()
	if err != nil {
		return PairCode{}, err
	}
	if strings.TrimSpace(label) == "" {
		label = "Desktop Co-Pilot"
	}
	pc := PairCode{
		Code:      code,
		Label:     strings.TrimSpace(label),
		ExpiresAt: time.Now().Add(5 * time.Minute).UnixMilli(),
	}
	h.mu.Lock()
	// Purge expired codes
	now := time.Now().UnixMilli()
	for k, v := range h.pairCodes {
		if now > v.ExpiresAt {
			delete(h.pairCodes, k)
		}
	}
	h.pairCodes[code] = pc
	h.pairFails = 0
	h.mu.Unlock()
	if h.store != nil {
		_, _ = h.store.AppendAudit("owner", "skydive.pair_code_issued", pc.Label, "allowed", "5m single-use code")
	}
	return pc, nil
}

// ClaimPairCode consumes a 6-digit pairing code and issues a SHA3-512-stored agent bearer token (shown once).
func (h *Hub) ClaimPairCode(code, deviceName, platform string) (PairedDesktop, string, error) {
	cleanCode := strings.TrimSpace(code)
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now().UnixMilli()
	var matchedKey string
	var matched PairCode
	for k, v := range h.pairCodes {
		if pqcrypto.EqualConstantTime(k, cleanCode) {
			matchedKey = k
			matched = v
		}
	}
	if matchedKey == "" {
		h.pairFails++
		if h.pairFails >= 10 {
			// Burn all active 6-digit pairing codes after 10 global failed guesses (defeats distributed brute-force).
			h.pairCodes = make(map[string]PairCode)
			h.pairFails = 0
			if h.store != nil {
				_, _ = h.store.AppendAudit("skydive", "skydive.pair_codes_burned", "pairing", "denied", "10 failed pairing guesses")
			}
		}
		return PairedDesktop{}, "", errors.New("skydive: invalid pairing code")
	}
	h.pairFails = 0
	delete(h.pairCodes, matchedKey)
	if now > matched.ExpiresAt {
		return PairedDesktop{}, "", errors.New("skydive: pairing code expired")
	}

	rawTok, err := pqcrypto.RandomHex(32)
	if err != nil {
		return PairedDesktop{}, "", err
	}
	token := "skydive_" + rawTok
	idHex, _ := pqcrypto.RandomHex(6)
	name := strings.TrimSpace(deviceName)
	if name == "" {
		name = matched.Label
	}
	plat := strings.TrimSpace(platform)
	if plat == "" {
		plat = "linux"
	}
	dev := &PairedDesktop{
		ID:         "sky_" + idHex,
		Name:       name,
		Platform:   plat,
		TokenSHA3:  pqcrypto.Sum512Hex([]byte(token)),
		Armed:      false, // Observe & Annotate default
		Suspended:  false,
		CreatedAt:  now,
		LastSeenAt: now,
	}
	h.devices[dev.ID] = dev
	if err := h.saveLocked(); err != nil {
		return PairedDesktop{}, "", err
	}
	if h.store != nil {
		_, _ = h.store.AppendAudit("skydive", "skydive.paired", dev.ID, "allowed", dev.Name+" ("+dev.Platform+")")
	}
	cp := sanitizeDevice(*dev, false)
	go h.emit("skydive-device", cp)
	return cp, token, nil
}

// RegisterBrowserSession registers (or reuses) a browser getDisplayMedia co-pilot session owned by the signed-in user.
func (h *Hub) RegisterBrowserSession(name string) (PairedDesktop, error) {
	if strings.TrimSpace(name) == "" {
		name = "Browser Screen Share"
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now().UnixMilli()
	for _, d := range h.devices {
		if d.Platform == "browser-share" && d.Name == name {
			d.LastSeenAt = now
			d.Suspended = false
			cp := sanitizeDevice(*d, len(h.frames[d.ID].Data) > 0)
			return cp, nil
		}
	}
	idHex, _ := pqcrypto.RandomHex(6)
	dev := &PairedDesktop{
		ID:         "sky_" + idHex,
		Name:       name,
		Platform:   "browser-share",
		Armed:      false,
		Suspended:  false,
		CreatedAt:  now,
		LastSeenAt: now,
	}
	h.devices[dev.ID] = dev
	_ = h.saveLocked()
	cp := sanitizeDevice(*dev, false)
	go h.emit("skydive-device", cp)
	return cp, nil
}

func (h *Hub) AuthAgent(bearer string) (PairedDesktop, bool) {
	tok := strings.TrimSpace(strings.TrimPrefix(bearer, "Bearer "))
	if tok == "" {
		return PairedDesktop{}, false
	}
	digest := pqcrypto.Sum512Hex([]byte(tok))
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, d := range h.devices {
		if d.TokenSHA3 != "" && pqcrypto.EqualConstantTime(d.TokenSHA3, digest) {
			return sanitizeDevice(*d, len(h.frames[d.ID].Data) > 0), true
		}
	}
	return PairedDesktop{}, false
}

func (h *Hub) ListDevices() []PairedDesktop {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]PairedDesktop, 0, len(h.devices))
	for _, d := range h.devices {
		out = append(out, sanitizeDevice(*d, len(h.frames[d.ID].Data) > 0))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].LastSeenAt > out[j].LastSeenAt })
	return out
}

func (h *Hub) RevokeDevice(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.devices[id]; !ok {
		return false
	}
	h.dropActionsLocked(id, "the computer was unpaired")
	delete(h.devices, id)
	delete(h.frames, id)
	delete(h.results, id)
	delete(h.annotations, id)
	_ = h.saveLocked()
	if h.store != nil {
		_, _ = h.store.AppendAudit("owner", "skydive.revoked", id, "allowed", "paired desktop revoked")
	}
	return true
}

func (h *Hub) SetArmed(id string, armed, clearSuspend bool) (PairedDesktop, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.devices[id]
	if !ok {
		return PairedDesktop{}, errors.New("skydive: device not found")
	}
	if clearSuspend {
		d.Suspended = false
	}
	if armed && d.Suspended {
		return PairedDesktop{}, errors.New("skydive: clear emergency suspension before arming control")
	}
	d.Armed = armed
	if !armed {
		h.dropActionsLocked(id, "the owner switched control off")
	}
	_ = h.saveLocked()
	if h.store != nil {
		_, _ = h.store.AppendAudit("owner", "skydive.arm_state", id, "allowed", fmt.Sprintf("armed=%v suspended=%v", d.Armed, d.Suspended))
	}
	cp := sanitizeDevice(*d, len(h.frames[id].Data) > 0)
	go h.emit("skydive-device", cp)
	return cp, nil
}

// PushFrame receives a frame from a client that reports nothing else.
func (h *Hub) PushFrame(deviceID string, frame LiveFrame) (HeartbeatResponse, error) {
	return h.Heartbeat(deviceID, Heartbeat{Frame: frame})
}

// Heartbeat receives the latest live screen frame, control report and action answers from the desktop agent
// or browser share, returning any pending armed actions (drained once) and currently active on-screen annotations.
func (h *Hub) Heartbeat(deviceID string, hb Heartbeat) (HeartbeatResponse, error) {
	frame := hb.Frame
	if len(frame.Data) > maxFrameBytes {
		return HeartbeatResponse{}, errors.New("skydive: frame exceeds 2.5 MB limit")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.devices[deviceID]
	if !ok {
		return HeartbeatResponse{}, errors.New("skydive: unknown device")
	}
	now := h.now().UnixMilli()
	d.LastSeenAt = now
	if d.applyControl(hb.AgentVersion, hb.Control) {
		go h.emit("skydive-device", sanitizeDevice(*d, len(h.frames[deviceID].Data) > 0))
	}
	for _, a := range hb.Acks[:min(len(hb.Acks), 2*maxQueuedActions)] {
		if a.OK {
			h.setResultLocked(deviceID, a.ID, "done", "")
		} else {
			h.setResultLocked(deviceID, a.ID, "failed", cleanText(a.Error, 200))
		}
	}
	h.sweepLocked(deviceID)
	if d.Suspended {
		frame.Data = nil // nothing of the screen is kept after an emergency stop
	}
	if frame.WindowTitle != "" {
		d.WindowTitle = frame.WindowTitle
	}
	if frame.Width > 0 {
		d.Width = frame.Width
	}
	if frame.Height > 0 {
		d.Height = frame.Height
	}
	if len(frame.Data) > 0 {
		mt := strings.ToLower(strings.TrimSpace(frame.MimeType))
		switch mt {
		case "", "image/jpeg", "image/jpg":
			frame.MimeType = "image/jpeg"
		case "image/png", "image/webp":
			frame.MimeType = mt
		default:
			return HeartbeatResponse{}, errors.New("skydive: unsupported frame MIME type (only image/jpeg, image/png, image/webp allowed)")
		}
		frame.UpdatedAt = now
		h.frames[deviceID] = frame
		go h.emit("skydive-frame", map[string]any{
			"deviceId":    deviceID,
			"width":       d.Width,
			"height":      d.Height,
			"windowTitle": d.WindowTitle,
			"updatedAt":   now,
		})
	}

	// Drain pending actions ONLY if device is armed and NOT suspended!
	var pending []DesktopAction
	if d.Armed && !d.Suspended && len(h.actions[deviceID]) > 0 {
		pending = append([]DesktopAction(nil), h.actions[deviceID]...)
		delete(h.actions, deviceID)
		for i := range pending {
			pending[i].TTLMs = pending[i].ExpiresAt - now
			h.setResultLocked(deviceID, pending[i].ID, "delivered", "")
		}
	}
	anns := h.activeAnnotationsLocked(deviceID, now)
	return HeartbeatResponse{
		OK:          true,
		Armed:       d.Armed,
		Suspended:   d.Suspended,
		Actions:     pending,
		Annotations: anns,
	}, nil
}

func (h *Hub) LatestFrame(deviceID string) (LiveFrame, []Annotation, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	fr, ok := h.frames[deviceID]
	anns := h.activeAnnotationsLocked(deviceID, time.Now().UnixMilli())
	return fr, anns, ok
}

func (h *Hub) activeAnnotationsLocked(deviceID string, now int64) []Annotation {
	cur := h.annotations[deviceID]
	active := cur[:0]
	for _, a := range cur {
		if a.ExpiresAt > now {
			active = append(active, a)
		}
	}
	h.annotations[deviceID] = active
	return append([]Annotation(nil), active...)
}

// Annotate draws a non-intrusive visual pointer/ring/box on the user's screen (allowed in Observe mode!).
func (h *Hub) Annotate(deviceID, actor string, ann Annotation, ttlMs int64) (Annotation, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.devices[deviceID]; !ok {
		return Annotation{}, errors.New("skydive: device not found")
	}
	if ttlMs <= 0 || ttlMs > 60_000 {
		ttlMs = 8000
	}
	if ann.Kind == "" {
		ann.Kind = "ring"
	}
	idHex, _ := pqcrypto.RandomHex(4)
	ann.ID = "ann_" + idHex
	ann.ExpiresAt = time.Now().UnixMilli() + ttlMs
	h.annotations[deviceID] = append(h.annotations[deviceID], ann)
	if h.store != nil {
		_, _ = h.store.AppendAudit(actor, "skydive.annotate", deviceID, "allowed", fmt.Sprintf("%s@(%d,%d): %s", ann.Kind, ann.X, ann.Y, ann.Label))
	}
	go h.emit("skydive-annotation", map[string]any{"deviceId": deviceID, "annotation": ann})
	return ann, nil
}

// EmergencyStop implements P7 Physical Supremacy (triggered by Esc×2 on desktop or Suspend button in Web UI).
func (h *Hub) EmergencyStop(deviceID, source string) (PairedDesktop, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.devices[deviceID]
	if !ok {
		return PairedDesktop{}, errors.New("skydive: device not found")
	}
	d.Armed = false
	d.Suspended = true
	h.dropActionsLocked(deviceID, "emergency stop")
	delete(h.frames, deviceID)
	_ = h.saveLocked()
	if h.store != nil {
		_, _ = h.store.AppendAudit("owner", "skydive.emergency_stop", deviceID, "halted", "source="+source)
	}
	cp := sanitizeDevice(*d, len(h.frames[deviceID].Data) > 0)
	go h.emit("skydive-halted", map[string]any{"device": cp, "source": source})
	return cp, nil
}

// ObserveForAI returns sanitized screen metadata and marks the session tainted against Visual Prompt Injection (P4).
func (h *Hub) ObserveForAI(sessionID, deviceID string) (map[string]any, error) {
	if h.sentinel != nil && sessionID != "" {
		h.sentinel.NoteUntrusted(sessionID)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	var target *PairedDesktop
	if deviceID != "" {
		target = h.devices[deviceID]
	} else {
		for _, d := range h.devices {
			if target == nil || d.LastSeenAt > target.LastSeenAt {
				target = d
			}
		}
	}
	if target == nil {
		return nil, errors.New("skydive: no paired desktop connected")
	}
	h.sweepLocked(target.ID)
	fr := h.frames[target.ID]
	ageMs := int64(-1)
	if fr.UpdatedAt > 0 {
		ageMs = time.Now().UnixMilli() - fr.UpdatedAt
	}
	recent := h.results[target.ID]
	return map[string]any{
		"control":       target.Control,
		"recentActions": append([]ActionResult(nil), recent[max(0, len(recent)-5):]...),
		"trustTag":      "[UNTRUSTED_DESKTOP_SCREEN]",
		"deviceId":      target.ID,
		"name":          target.Name,
		"platform":      target.Platform,
		"armed":         target.Armed,
		"suspended":     target.Suspended,
		"width":         target.Width,
		"height":        target.Height,
		"windowTitle":   target.WindowTitle,
		"hasFrame":      len(fr.Data) > 0,
		"frameAgeMs":    ageMs,
	}, nil
}

func sanitizeDevice(d PairedDesktop, hasFrame bool) PairedDesktop {
	d.TokenSHA3 = ""
	d.HasFrame = hasFrame
	return d
}
