package browser

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

var errNotRunning = errors.New("browser: not running")

func cleanReason(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 300 {
		s = string(r[:300]) + "…"
	}
	return s
}

// taint marks an AI session as having seen untrusted page content. Owner calls pass "".
func (m *Manager) taint(sessionID string) {
	if m.sentinel != nil && sessionID != "" {
		m.sentinel.NoteUntrusted(sessionID)
	}
}

func (m *Manager) Navigate(ctx context.Context, sessionID, rawURL string) (State, error) {
	st, _, err := m.NavigateWithOptions(ctx, sessionID, rawURL, NavigateOptions{})
	return st, err
}

func (m *Manager) NavigateWithOptions(ctx context.Context, sessionID, rawURL string, opts NavigateOptions) (State, string, error) {
	if m.takenOver() {
		return m.Status(), "", errTakeOver
	}
	u, err := m.ValidateURL(ctx, rawURL)
	if err != nil {
		return m.Status(), "", err
	}
	var md string
	st, err := m.aiOp(ctx, func(ctx context.Context) (err error) {
		md, err = m.navigateOp(ctx, sessionID, u, opts)
		return err
	})
	if err != nil || st.TakeOverRequired {
		md = ""
	}
	return st, md, err
}

func (m *Manager) OwnerNavigateWithOptions(ctx context.Context, rawURL string, opts NavigateOptions) (State, string, error) {
	u, err := m.ValidateURL(ctx, rawURL)
	if err != nil {
		return m.OwnerStatus(), "", err
	}
	var md string
	st, err := m.ownerOp(ctx, func(ctx context.Context) (err error) {
		md, err = m.navigateOp(ctx, "", u, opts)
		return err
	})
	return st, md, err
}

func (m *Manager) navigateOp(ctx context.Context, taintSession string, u *url.URL, opts NavigateOptions) (string, error) {
	if strings.TrimSpace(opts.ProfileID) != "" {
		if err := m.switchProfileOp(ctx, opts.ProfileID); err != nil {
			return "", err
		}
	}
	if err := m.ensureRunningOp(ctx); err != nil {
		return "", err
	}
	m.taint(taintSession)
	if err := m.gotoOp(ctx, u.String()); err != nil {
		return "", err
	}
	if strings.TrimSpace(opts.WaitFor) != "" {
		if err := m.waitForOp(ctx, opts.WaitFor, "", 8000); err != nil && ctx.Err() != nil {
			return "", err
		}
	}
	if m.store != nil {
		_, _ = m.store.AppendAudit("browser", "browser.navigate", u.Hostname(), "allowed", sanitizeNetworkURL(u.String()))
	}
	if err := m.snapshotOp(ctx); err != nil {
		return "", err
	}
	if !opts.ExtractMarkdown {
		return "", nil
	}
	scrub, err := m.scrubberOp(ctx)
	if err != nil {
		return "", err
	}
	md, _ := m.evalStringOp(ctx, extractMarkdownJS(""))
	return scrub.text(md), nil
}

// gotoOp navigates the active tab and waits until the page has loaded (at most 6 s).
func (m *Manager) gotoOp(ctx context.Context, target string) error {
	var res struct {
		ErrorText string `json:"errorText"`
	}
	if err := m.cdp.Call(ctx, "Page.navigate", map[string]any{"url": target}, &res); err != nil {
		return err
	}
	if msg := strings.TrimSpace(res.ErrorText); msg != "" {
		return fmt.Errorf("browser navigation failed: %s", msg)
	}
	if m.dialTargetFn != nil {
		return nil
	}
	// A short head start so readyState is not read from the previous page.
	if err := sleepCtx(ctx, 300*time.Millisecond); err != nil {
		return err
	}
	for deadline := time.Now().Add(6 * time.Second); time.Now().Before(deadline); {
		if state, err := m.evalStringOp(ctx, `document.readyState`); err == nil && state == "complete" {
			return nil
		}
		if err := sleepCtx(ctx, 200*time.Millisecond); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) Snapshot(ctx context.Context, sessionID string) (State, error) {
	return m.aiOp(ctx, func(ctx context.Context) error {
		if m.cdp == nil {
			return errNotRunning
		}
		m.taint(sessionID)
		return m.snapshotOp(ctx)
	})
}

func (m *Manager) OwnerSnapshot(ctx context.Context) (State, error) {
	return m.ownerOp(ctx, m.snapshotOp)
}

func (m *Manager) snapshotOp(ctx context.Context) error {
	if m.cdp == nil {
		return errNotRunning
	}
	var raw json.RawMessage
	var err error
	for attempt := 0; attempt < 2; attempt++ {
		raw, err = m.evalRawOp(ctx, domSnapshotJS)
		if err == nil || (!strings.Contains(err.Error(), "Execution context was destroyed") && !strings.Contains(err.Error(), "Cannot find context")) {
			break
		}
		if serr := sleepCtx(ctx, 250*time.Millisecond); serr != nil {
			return serr
		}
	}
	if err != nil {
		return err
	}
	var snap struct {
		URL           string    `json:"url"`
		Title         string    `json:"title"`
		TextExcerpt   string    `json:"textExcerpt"`
		Elements      []Element `json:"elements"`
		HasChallenge  bool      `json:"hasChallenge"`
		ChallengeHint string    `json:"challengeHint"`
		Secrets       []string  `json:"secrets"`
	}
	if err := json.Unmarshal(raw, &snap); err != nil {
		return err
	}
	scrub := m.knownScrubber(snap.Secrets)
	scrub.elements(snap.Elements)
	m.mu.Lock()
	m.state.URL = scrub.text(snap.URL)
	m.state.Title = scrub.text(snap.Title)
	m.state.TextExcerpt = scrub.text(snap.TextExcerpt)
	m.state.Elements = snap.Elements
	// HARD SAFETY RULE: never try to get past a CAPTCHA or anti-bot gate. Suspend for the owner.
	newGate := snap.HasChallenge && !m.state.TakeOverRequired
	if newGate {
		m.state.TakeOverRequired = true
		m.state.TakeOverReason = "Human verification gate detected (" + cleanReason(snap.ChallengeHint) + ") — Owner Take-Over required"
	}
	at, reason := m.state.URL, m.state.TakeOverReason
	m.mu.Unlock()
	m.touch()
	m.refreshTabsOp(ctx)
	if newGate && m.store != nil {
		_, _ = m.store.AppendAudit("browser", "browser.takeover_auto", sanitizeNetworkURL(at), "paused", reason)
	}
	m.emitState()
	return nil
}

func (m *Manager) Screenshot(ctx context.Context) ([]byte, error) {
	return m.ScreenshotWithOptions(ctx, false)
}

// ScreenshotWithOptions captures a JPEG for the model. Secret fields are blanked first. annotated=true
// draws temporary Set-of-Marks [#ref] overlays on interactive elements.
func (m *Manager) ScreenshotWithOptions(ctx context.Context, annotated bool) (img []byte, err error) {
	_, err = m.aiOp(ctx, func(ctx context.Context) error {
		img, err = m.screenshotOp(ctx, annotated, true)
		return err
	})
	if err != nil {
		return nil, err
	}
	return img, nil
}

func (m *Manager) OwnerScreenshot(ctx context.Context, annotated bool) (img []byte, err error) {
	_, err = m.ownerOp(ctx, func(ctx context.Context) error {
		img, err = m.screenshotOp(ctx, annotated, false)
		return err
	})
	if err != nil {
		return nil, err
	}
	return img, nil
}

func (m *Manager) screenshotOp(ctx context.Context, annotated, mask bool) ([]byte, error) {
	if m.cdp == nil {
		return nil, errNotRunning
	}
	// Cleanup must also run after the operation was cancelled.
	cleanup := func(js string) {
		cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
		_ = m.cdp.Call(cctx, "Runtime.evaluate", map[string]any{"expression": js, "returnByValue": true}, nil)
	}
	if mask {
		doc, err := m.currentDocOp(ctx)
		if err != nil {
			return nil, err
		}
		var secrets []string
		m.mu.Lock()
		for _, d := range m.filledDocs {
			if d == doc { // only the page that already has the values may be told what to hide
				secrets = append(secrets, m.filledSecrets...)
				break
			}
		}
		m.mu.Unlock()
		defer cleanup(unmaskShotJS)
		if _, err := m.evalRawOp(ctx, maskForShotJS(secrets)); err != nil {
			return nil, fmt.Errorf("browser: could not hide secret fields for the screenshot: %w", err)
		}
	}
	if annotated {
		defer cleanup(removeSoMOverlayJS)
		if err := m.cdp.Call(ctx, "Runtime.evaluate", map[string]any{"expression": injectSoMOverlayJS, "returnByValue": true}, nil); err != nil {
			return nil, err
		}
	}
	var res struct {
		Data string `json:"data"`
	}
	if err := m.cdp.Call(ctx, "Page.captureScreenshot", map[string]any{"format": "jpeg", "quality": 80}, &res); err != nil {
		return nil, err
	}
	m.touch()
	return base64.StdEncoding.DecodeString(res.Data)
}

// SetScreencast starts or stops CDP live JPEG frame pushing (~12 fps) over SSE "browser-frame" to the
// owner's clients. It does not take the operation lock, so it works while the AI is busy.
func (m *Manager) SetScreencast(ctx context.Context, enabled bool) (bool, error) {
	m.mu.Lock()
	c, active := m.cdp, m.screencastActive
	m.mu.Unlock()
	if !enabled {
		m.screencastClients.Store(0)
		if c != nil && active {
			_ = c.Call(ctx, "Page.stopScreencast", nil, nil)
		}
		m.setScreencastActive(c, false)
		return false, nil
	}
	if m.screencastClients.Load() <= 0 {
		m.screencastClients.Store(1)
	}
	if c == nil {
		return false, nil
	}
	if !active {
		if err := c.Call(ctx, "Page.startScreencast", screencastParams, nil); err != nil {
			return false, err
		}
		m.setScreencastActive(c, true)
	}
	m.touch()
	return true, nil
}

var screencastParams = map[string]any{
	"format": "jpeg", "quality": 72, "maxWidth": 1280, "maxHeight": 800, "everyNthFrame": 1,
}

func (m *Manager) setScreencastActive(c *cdpClient, on bool) {
	m.mu.Lock()
	if m.cdp == c {
		m.screencastActive = on
	}
	m.mu.Unlock()
}

func (m *Manager) ScreencastActive() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.screencastActive && m.cdp != nil
}

// Extract produces AI-native structured page views: semantic markdown, links, tables,
// interactive refs, passive network XHR telemetry, or a live C++ fingerprint self-audit.
func (m *Manager) Extract(ctx context.Context, sessionID, mode, selector string) (out ExtractResult, err error) {
	_, err = m.aiOp(ctx, func(ctx context.Context) error {
		out, err = m.extractOp(ctx, sessionID, mode, selector)
		return err
	})
	if errors.Is(err, errTakeOver) {
		out = ExtractResult{}
	}
	return out, err
}

func (m *Manager) OwnerExtract(ctx context.Context, mode, selector string) (out ExtractResult, err error) {
	_, err = m.ownerOp(ctx, func(ctx context.Context) error {
		out, err = m.extractOp(ctx, "", mode, selector)
		return err
	})
	return out, err
}

func (m *Manager) extractOp(ctx context.Context, taintSession, mode, selector string) (ExtractResult, error) {
	if mode = strings.ToLower(strings.TrimSpace(mode)); mode == "" {
		mode = "markdown"
	}
	if mode == "fingerprint" {
		if err := m.ensureRunningOp(ctx); err != nil {
			return ExtractResult{}, err
		}
	}
	if m.cdp == nil {
		return ExtractResult{}, errNotRunning
	}
	if mode != "fingerprint" {
		m.taint(taintSession)
	}
	if err := m.guardSelector(selector); err != nil {
		return ExtractResult{}, err
	}
	m.mu.Lock()
	out := ExtractResult{Mode: mode, URL: m.state.URL, Title: m.state.Title}
	m.mu.Unlock()
	scrub, err := m.scrubberOp(ctx)
	if err != nil {
		return out, err
	}
	switch mode {
	case "markdown":
		md, err := m.evalStringOp(ctx, extractMarkdownJS(selector))
		if err != nil {
			return out, err
		}
		out.Markdown = scrub.text(md)
	case "links":
		raw, err := m.evalRawOp(ctx, extractLinksJS(selector))
		if err != nil {
			return out, err
		}
		_ = json.Unmarshal(raw, &out.Links)
		scrub.value(out.Links)
	case "tables":
		raw, err := m.evalRawOp(ctx, extractTablesJS(selector))
		if err != nil {
			return out, err
		}
		_ = json.Unmarshal(raw, &out.Tables)
		scrub.value(out.Tables)
	case "interactive":
		if err := m.snapshotOp(ctx); err != nil {
			return out, err
		}
		m.mu.Lock()
		out.URL, out.Title = m.state.URL, m.state.Title
		out.Elements = append([]Element(nil), m.state.Elements...)
		m.mu.Unlock()
	case "network":
		m.mu.Lock()
		out.Network = append([]NetworkEntry(nil), m.networkLog...)
		m.mu.Unlock()
		for i := range out.Network {
			out.Network[i].URL = scrub.text(out.Network[i].URL)
		}
	case "axtree":
		if out.AXTree, err = m.axTreeOp(ctx, scrub); err != nil {
			return out, err
		}
	case "fingerprint":
		raw, err := m.evalRawOp(ctx, auditFingerprintJS)
		if err != nil {
			return out, err
		}
		fp := make(map[string]any)
		_ = json.Unmarshal(raw, &fp)
		m.mu.Lock()
		prof := m.activeProfileLocked()
		fp["kernelKind"] = m.kernelKind
		fp["kernelVersion"] = m.kernelVersion
		fp["displayMode"] = m.displayMode
		fp["sandboxMode"] = m.sandboxMode
		m.mu.Unlock()
		fp["profileId"] = prof.ID
		fp["profileName"] = prof.Name
		fp["seed"] = prof.Seed
		fp["configuredPlatform"] = prof.Platform
		fp["configuredBrand"] = prof.Brand
		out.Fingerprint = fp
	default:
		return out, fmt.Errorf("browser: unsupported extract mode %q (use markdown, links, tables, interactive, axtree, network, or fingerprint)", mode)
	}
	m.touch()
	return out, nil
}

func (m *Manager) axTreeOp(ctx context.Context, scrub *scrubber) ([]any, error) {
	type axValue struct {
		Value any `json:"value"`
	}
	var res struct {
		Nodes []struct {
			Ignored bool     `json:"ignored"`
			Role    *axValue `json:"role"`
			Name    *axValue `json:"name"`
			Value   *axValue `json:"value"`
		} `json:"nodes"`
	}
	if err := m.cdp.Call(ctx, "Accessibility.getFullAXTree", map[string]any{"depth": 6}, &res); err != nil {
		return nil, err
	}
	text := func(v *axValue, limit int) string {
		if v == nil || v.Value == nil {
			return ""
		}
		s := scrub.text(strings.TrimSpace(fmt.Sprint(v.Value))) // scrub before cutting
		if r := []rune(s); len(r) > limit {
			s = string(r[:limit])
		}
		return s
	}
	out := make([]any, 0, min(len(res.Nodes), 250))
	for _, n := range res.Nodes {
		if n.Ignored || len(out) >= 250 {
			continue
		}
		role, name, val := text(n.Role, 60), text(n.Name, 140), text(n.Value, 100)
		if role == "" || role == "none" || role == "generic" && name == "" && val == "" {
			continue
		}
		entry := map[string]any{"role": role}
		if name != "" {
			entry["name"] = name
		}
		if val != "" {
			entry["value"] = val
		}
		out = append(out, entry)
	}
	return out, nil
}

// Act executes one AI-initiated browser interaction using trusted hardware-level CDP events.
// It is refused, or interrupted, whenever Owner Take-Over is active.
func (m *Manager) Act(ctx context.Context, sessionID string, req ActionRequest) (State, error) {
	return m.aiOp(ctx, func(ctx context.Context) error {
		if _, err := m.execActionOp(ctx, sessionID, req, true); err != nil {
			return err
		}
		return m.snapshotOp(ctx)
	})
}

func (m *Manager) OwnerAct(ctx context.Context, req ActionRequest) (State, error) {
	return m.ownerOp(ctx, func(ctx context.Context) error {
		if _, err := m.execActionOp(ctx, "", req, false); err != nil {
			return err
		}
		return m.snapshotOp(ctx)
	})
}

// BatchAct runs up to 20 sequential AI browser actions in one tool turn, halting immediately on error,
// on Owner Take-Over, or if a page step triggers a human-verification challenge (TAKEOVER_REQUIRED).
func (m *Manager) BatchAct(ctx context.Context, sessionID string, steps []ActionRequest) (BatchResult, error) {
	var res BatchResult
	st, err := m.aiOp(ctx, func(ctx context.Context) (err error) {
		res, err = m.batchOp(ctx, sessionID, steps, true)
		return err
	})
	return finishBatch(res, st, steps, err)
}

func (m *Manager) OwnerBatchAct(ctx context.Context, steps []ActionRequest) (BatchResult, error) {
	var res BatchResult
	st, err := m.ownerOp(ctx, func(ctx context.Context) (err error) {
		res, err = m.batchOp(ctx, "", steps, false)
		return err
	})
	return finishBatch(res, st, steps, err)
}

func finishBatch(res BatchResult, st State, steps []ActionRequest, err error) (BatchResult, error) {
	res.Total = min(len(steps), maxBatchSteps)
	res.State = st
	if errors.Is(err, errTakeOver) {
		res.EvalOut = ""
		res.StoppedOn = err.Error()
	}
	return res, err
}

const maxBatchSteps = 20

func (m *Manager) batchOp(ctx context.Context, taintSession string, steps []ActionRequest, ai bool) (BatchResult, error) {
	var res BatchResult
	if len(steps) == 0 {
		return res, errors.New("browser: batch steps cannot be empty")
	}
	steps = steps[:min(len(steps), maxBatchSteps)]
	for i, step := range steps {
		m.mu.Lock()
		prevURL := m.state.URL
		m.mu.Unlock()
		outStr, err := m.execActionOp(ctx, taintSession, step, ai)
		if err != nil {
			res.StoppedOn = fmt.Sprintf("step %d (%s): %v", i+1, step.Kind, err)
			return res, err
		}
		if outStr != "" {
			res.EvalOut = outStr
		}
		res.Completed = i + 1
		// Only re-index the DOM mid-batch when navigation likely occurred; otherwise data-nyx-ref
		// numbers would shift in the middle of a form.
		needsSnap := i == len(steps)-1 || step.Kind == "navigate" || (step.Kind == "press_key" && strings.EqualFold(step.Key, "Enter"))
		if !needsSnap && step.Kind == "click_ref" {
			if cur, uerr := m.evalStringOp(ctx, `window.location.href`); uerr == nil && cur != "" && cur != prevURL {
				needsSnap = true
			}
		}
		if !needsSnap {
			continue
		}
		if err := m.snapshotOp(ctx); err != nil {
			res.StoppedOn = err.Error()
			return res, err
		}
		if ai && m.takenOver() {
			return res, errTakeOver
		}
	}
	return res, nil
}

func (m *Manager) execActionOp(ctx context.Context, taintSession string, req ActionRequest, ai bool) (string, error) {
	if ai && m.takenOver() {
		return "", errTakeOver
	}
	if req.Kind == "navigate" && strings.TrimSpace(req.URL) != "" {
		u, err := m.ValidateURL(ctx, req.URL)
		if err != nil {
			return "", err
		}
		if err := m.ensureRunningOp(ctx); err != nil {
			return "", err
		}
		m.taint(taintSession)
		return "", m.gotoOp(ctx, u.String())
	}
	if m.cdp == nil {
		return "", errNotRunning
	}
	m.taint(taintSession)

	switch req.Kind {
	case "click_ref", "hover_ref":
		x, y, ok, err := m.locateRefOp(ctx, req.Ref, false, false)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", errors.New("browser: element ref not found")
		}
		// Real hardware-level CDP mouse sequence (event.isTrusted === true!)
		if err := m.mouseOp(ctx, "mouseMoved", x-1, y-1); err != nil {
			return "", err
		}
		if err := m.mouseOp(ctx, "mouseMoved", x, y); err != nil {
			return "", err
		}
		if req.Kind == "click_ref" {
			if err := m.clickOp(ctx, x, y); err != nil {
				return "", err
			}
		}
	case "type_ref":
		x, y, ok, err := m.locateRefOp(ctx, req.Ref, true, req.Clear)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", errors.New("browser: input ref not found")
		}
		if x > 0 && y > 0 {
			if err := m.clickOp(ctx, x, y); err != nil {
				return "", err
			}
		}
		if err := m.cdp.Call(ctx, "Input.insertText", map[string]any{"text": req.Text}, nil); err != nil {
			return "", err
		}
		if req.Submit {
			if err := m.dispatchKeyOp(ctx, "Enter"); err != nil {
				return "", err
			}
		}
	case "select_ref":
		val := req.Value
		if val == "" {
			val = req.Text
		}
		if err := m.evalExpectTrueOp(ctx, selectRefJS(req.Ref, val), "select option not found"); err != nil {
			return "", err
		}
	case "press_key":
		if err := m.dispatchKeyOp(ctx, req.Key); err != nil {
			return "", err
		}
	case "scroll":
		dy, dx := req.DeltaY, req.DeltaX
		if dy == 0 && dx == 0 {
			dy = 480
		}
		var err error
		if req.Ref > 0 {
			_, _, _, err = m.locateRefOp(ctx, req.Ref, false, false)
		} else {
			err = m.cdp.Call(ctx, "Runtime.evaluate", map[string]any{"expression": fmt.Sprintf("window.scrollBy(%d, %d)", dx, dy)}, nil)
		}
		if err != nil {
			return "", err
		}
	case "wait_for":
		if err := m.guardSelector(req.Selector); err != nil {
			return "", err
		}
		return "", m.waitForOp(ctx, req.Selector, req.Text, req.TimeoutMs)
	case "eval_js":
		return m.evalJSOp(ctx, req, ai)
	default:
		return "", fmt.Errorf("browser: unsupported action kind %q", req.Kind)
	}
	if m.dialTargetFn == nil {
		return "", sleepCtx(ctx, 300*time.Millisecond)
	}
	return "", nil
}

func (m *Manager) evalJSOp(ctx context.Context, req ActionRequest, ai bool) (string, error) {
	expr := strings.TrimSpace(req.Expression)
	if expr == "" {
		return "", errors.New("browser: expression is required for eval_js")
	}
	if want := strings.TrimSpace(req.ExpectedOrigin); want != "" {
		if got := originOf(liveURL(ctx, m.cdp)); !strings.EqualFold(got, want) {
			return "", fmt.Errorf("browser: eval_js was approved for %s but the page is now %s; ask again", want, got)
		}
	}
	if err := m.guardEvalOp(ctx, ai); err != nil {
		return "", err
	}
	scrub, err := m.scrubberOp(ctx)
	if err != nil {
		return "", err
	}
	raw, err := m.evalRawOp(ctx, expr)
	if err != nil {
		return "", errors.New(scrub.text(err.Error()))
	}
	if len(raw) == 0 {
		return "", nil // undefined
	}
	s := scrub.json(raw)
	if len(s) > 16000 {
		s = strings.ToValidUTF8(s[:16000], "") + "...[truncated]"
	}
	return s, nil
}

func (m *Manager) mouseOp(ctx context.Context, kind string, x, y float64) error {
	params := map[string]any{"type": kind, "x": x, "y": y}
	if kind != "mouseMoved" {
		params["button"] = "left"
		params["clickCount"] = 1
	}
	return m.cdp.Call(ctx, "Input.dispatchMouseEvent", params, nil)
}

// releaseCtx lets the second half of a press/release pair go out even if the operation was cancelled in
// between, so the owner never takes over a browser with a button or key stuck down.
func releaseCtx(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 500*time.Millisecond)
}

func (m *Manager) clickOp(ctx context.Context, x, y float64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	pressErr := m.mouseOp(ctx, "mousePressed", x, y)
	rctx, cancel := releaseCtx(ctx)
	defer cancel()
	if err := m.mouseOp(rctx, "mouseReleased", x, y); pressErr == nil {
		pressErr = err
	}
	return pressErr
}

func (m *Manager) locateRefOp(ctx context.Context, ref int, focus, clear bool) (x, y float64, ok bool, err error) {
	if ref <= 0 {
		return 0, 0, false, errors.New("browser: invalid element ref")
	}
	raw, err := m.evalRawOp(ctx, locateRefJS(ref, focus, clear))
	if err != nil {
		return 0, 0, false, err
	}
	// Backwards-compatible handling if mock CDP returns boolean true
	if strings.TrimSpace(string(raw)) == "true" {
		return 100, 100, true, nil
	}
	var loc struct {
		Found bool    `json:"found"`
		X     float64 `json:"x"`
		Y     float64 `json:"y"`
	}
	if json.Unmarshal(raw, &loc) != nil || !loc.Found {
		return 0, 0, false, nil
	}
	return loc.X, loc.Y, true, nil
}

func (m *Manager) waitForOp(ctx context.Context, selector, text string, timeoutMs int) error {
	if timeoutMs <= 0 {
		timeoutMs = 5000
	}
	timeoutMs = min(timeoutMs, 15000)
	if strings.TrimSpace(selector) == "" && strings.TrimSpace(text) == "" {
		return sleepCtx(ctx, time.Duration(min(timeoutMs, 10000))*time.Millisecond)
	}
	expr := waitForJS(selector, text)
	for deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond); time.Now().Before(deadline); {
		if m.evalExpectTrueOp(ctx, expr, "not ready") == nil {
			return nil
		}
		if err := sleepCtx(ctx, 200*time.Millisecond); err != nil {
			return err
		}
	}
	return fmt.Errorf("browser: wait_for timed out after %dms (selector=%q text=%q)", timeoutMs, selector, text)
}

// ScopedRecon executes read-only AI browser reconnaissance strictly confined to a Cairn project's
// owner-approved TargetScope allowlist (fail-closed if target host is outside allowedTargets!).
func (m *Manager) ScopedRecon(ctx context.Context, allowedTargets []string, rawURL, mode string) (string, error) {
	u, err := m.ValidateURL(ctx, rawURL)
	if err != nil {
		return "", err
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	allowed := false
	for _, pat := range allowedTargets {
		pat = strings.ToLower(strings.TrimSpace(pat))
		if suf, wild := strings.CutPrefix(pat, "*."); wild {
			allowed = allowed || suf != "" && (host == suf || strings.HasSuffix(host, "."+suf))
		} else {
			allowed = allowed || pat != "" && host == pat
		}
	}
	if !allowed {
		return "", fmt.Errorf("browser: target %q is outside Cairn authorized TargetScope", host)
	}
	if mode == "" {
		mode = "markdown"
	}
	st, _, err := m.NavigateWithOptions(ctx, "cairn", u.String(), NavigateOptions{})
	if err != nil {
		return "", err
	}
	if st.TakeOverRequired {
		return "TAKEOVER_REQUIRED: " + st.TakeOverReason, nil
	}
	ext, err := m.Extract(ctx, "cairn", mode, "")
	if err != nil {
		return "", err
	}
	netExt, _ := m.Extract(ctx, "cairn", "network", "")
	payload, _ := json.Marshal(map[string]any{
		"url":      st.URL,
		"title":    st.Title,
		"extract":  ext,
		"elements": len(st.Elements),
		"network":  netExt.Network,
	})
	return "[UNTRUSTED_CAIRN_BROWSER_RECON]\n" + string(payload), nil
}

// OwnerInput forwards direct human owner clicks, scrolls, and typing onto the live browser viewport
// (works during Take-Over!).
func (m *Manager) OwnerInput(ctx context.Context, req InputRequest) (State, error) {
	return m.ownerOp(ctx, func(ctx context.Context) error {
		if m.cdp == nil {
			return errNotRunning
		}
		var err error
		switch req.Kind {
		case "click":
			err = m.clickOp(ctx, req.X, req.Y)
		case "move":
			err = m.mouseOp(ctx, "mouseMoved", req.X, req.Y)
		case "wheel", "scroll":
			err = m.cdp.Call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseWheel", "x": req.X, "y": req.Y, "deltaX": 0, "deltaY": req.DeltaY}, nil)
		case "text":
			err = m.cdp.Call(ctx, "Input.insertText", map[string]any{"text": req.Text}, nil)
		case "key":
			err = m.dispatchKeyOp(ctx, req.Key)
		default:
			err = fmt.Errorf("browser: unsupported owner input %q", req.Kind)
		}
		if err != nil {
			return err
		}
		if req.Kind == "text" || req.Kind == "key" {
			// What the owner types into a password or card field deserves the same protection from
			// eval_js as what blind-fill types.
			if raw, err := m.evalRawOp(ctx, sensitiveValuesJS); err == nil {
				var held []string
				if json.Unmarshal(raw, &held) == nil && len(held) > 0 {
					_ = m.markFilledOp(ctx)
				}
			}
		}
		return m.snapshotOp(ctx)
	})
}

var virtualKeyCodes = map[string]int{
	"Backspace": 8, "Tab": 9, "Enter": 13, "Escape": 27, "Space": 32, " ": 32,
	"PageUp": 33, "PageDown": 34, "End": 35, "Home": 36,
	"ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40, "Delete": 46,
}

func (m *Manager) dispatchKeyOp(ctx context.Context, key string) error {
	if key == "" {
		return errors.New("browser: key is empty")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	event := func(ctx context.Context, kind string) error {
		params := map[string]any{"type": kind, "key": key}
		if vk := virtualKeyCodes[key]; vk > 0 {
			params["windowsVirtualKeyCode"] = vk
			params["nativeVirtualKeyCode"] = vk
		}
		if key == "Enter" && kind == "keyDown" {
			params["text"] = "\r"
		}
		return m.cdp.Call(ctx, "Input.dispatchKeyEvent", params, nil)
	}
	downErr := event(ctx, "keyDown")
	rctx, cancel := releaseCtx(ctx)
	defer cancel()
	if err := event(rctx, "keyUp"); downErr == nil {
		downErr = err
	}
	return downErr
}

func (m *Manager) evalRawOp(ctx context.Context, js string) (json.RawMessage, error) {
	return evalIn(ctx, m.cdp, 0, js)
}

// evalIn evaluates js in a target's main world, or in the given execution context if it is not 0.
func evalIn(ctx context.Context, c *cdpClient, contextID int, js string) (json.RawMessage, error) {
	if c == nil {
		return nil, errNotRunning
	}
	params := map[string]any{"expression": js, "returnByValue": true}
	if contextID != 0 {
		params["contextId"] = contextID
	}
	var res struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	}
	if err := c.Call(ctx, "Runtime.evaluate", params, &res); err != nil {
		return nil, err
	}
	if res.ExceptionDetails != nil {
		return nil, errors.New("browser js exception: " + res.ExceptionDetails.Text)
	}
	return res.Result.Value, nil
}

func (m *Manager) evalStringOp(ctx context.Context, js string) (string, error) {
	raw, err := m.evalRawOp(ctx, js)
	if err != nil {
		return "", err
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, nil
	}
	return string(raw), nil
}

func (m *Manager) evalExpectTrueOp(ctx context.Context, js, failMsg string) error {
	raw, err := m.evalRawOp(ctx, js)
	if err != nil {
		return err
	}
	var ok bool
	if json.Unmarshal(raw, &ok) != nil || !ok {
		return errors.New("browser: " + failMsg)
	}
	return nil
}
