package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"nyx.sovereign/core/nyxd/internal/safe"
	"nyx.sovereign/core/nyxd/internal/sentinel"
)

// Blind-fill types secrets from the Personal Safe into the page over CDP. The values stay in Go
// memory: they are not part of results, errors, audit entries or logs.

// BlindFill fills all fields of a Safe item on behalf of the AI.
func (m *Manager) BlindFill(ctx context.Context, safeItemID string) (BlindFillResult, error) {
	return m.BlindFillStep(ctx, safeItemID, "auto")
}

// BlindFillStep supports single-page logins ("auto") and multi-step sign-in flows ("username",
// "password", "totp"). A card item is handed to BlindFillCard, which asks the owner first.
func (m *Manager) BlindFillStep(ctx context.Context, safeItemID, step string) (BlindFillResult, error) {
	return m.BlindFillFor(ctx, "main", safeItemID, step)
}

// BlindFillFor is BlindFillStep with the AI session that asked, so card approvals show up there.
func (m *Manager) BlindFillFor(ctx context.Context, sessionID, safeItemID, step string) (BlindFillResult, error) {
	it, err := m.safeItem(safeItemID)
	if err != nil {
		return BlindFillResult{}, err
	}
	if it.Kind == safe.KindCard {
		return m.BlindFillCard(ctx, sessionID, safeItemID, false)
	}
	var res BlindFillResult
	_, err = m.aiOp(ctx, func(ctx context.Context) (err error) {
		res, err = m.fillLoginOp(ctx, it, step)
		return err
	})
	return res, err
}

// OwnerBlindFill is the web console's path. expectedHost, if set, is the host the owner saw when
// confirming; the fill is refused if the page has moved on.
func (m *Manager) OwnerBlindFill(ctx context.Context, safeItemID, step, expectedHost string) (BlindFillResult, error) {
	it, err := m.safeItem(safeItemID)
	if err != nil {
		return BlindFillResult{}, err
	}
	var res BlindFillResult
	_, err = m.ownerOp(ctx, func(ctx context.Context) (err error) {
		if it.Kind == safe.KindCard {
			res, err = m.fillCardOp(ctx, it, expectedHost)
			return err
		}
		res, err = m.fillLoginOp(ctx, it, step)
		return err
	})
	return res, err
}

// BlindFillCard fills a payment card. ownerInitiated means the owner pressed the button in the web
// console: the card then goes into the current HTTPS page. The AI path needs the page's host on the
// card's allowed-sites list and, every time, an approval that names the host.
func (m *Manager) BlindFillCard(ctx context.Context, sessionID, itemID string, ownerInitiated bool) (BlindFillResult, error) {
	if ownerInitiated {
		return m.OwnerBlindFill(ctx, itemID, "", "")
	}
	it, err := m.safeItem(itemID)
	if err != nil {
		return BlindFillResult{}, err
	}
	if it.Kind != safe.KindCard {
		return BlindFillResult{}, errors.New("browser: this Safe item is not a card")
	}
	if m.sentinel == nil {
		return BlindFillResult{}, errors.New("card fill blocked: no approval gate available")
	}
	var host string
	if _, err := m.aiOp(ctx, func(ctx context.Context) (err error) {
		host, err = m.fillHostOp(ctx)
		return err
	}); err != nil {
		return BlindFillResult{}, err
	}
	if !siteAllowed(host, it.AllowedSites) {
		m.auditFill("browser.card_fill_blocked", host, "denied", "host not on the allowed-sites list of "+itemID)
		return BlindFillResult{}, fmt.Errorf("card fill blocked: %s is not on this card's allowed-sites list; ask the owner to add it in the Safe or to fill the card from Browser Stage", host)
	}
	// No lock is held while waiting for the owner.
	args, _ := json.Marshal(map[string]string{"safeItemId": itemID, "host": host})
	detail := fmt.Sprintf("Card %q (%s •••• %s) → https://%s", it.Label, it.Brand, it.Last4, host)
	if err := m.sentinel.Evaluate(ctx, sessionID, "browser_blind_fill", "Fill payment card into "+host, detail, args, []sentinel.Touch{sentinel.TouchExternalSend}); err != nil {
		return BlindFillResult{}, err
	}
	var res BlindFillResult
	_, err = m.aiOp(ctx, func(ctx context.Context) (err error) {
		res, err = m.fillCardOp(ctx, it, host)
		return err
	})
	return res, err
}

func (m *Manager) safeItem(id string) (safe.ItemView, error) {
	if m.safe == nil {
		return safe.ItemView{}, errors.New("browser: personal safe unavailable")
	}
	it, ok := m.safe.Item(strings.TrimSpace(id))
	if !ok || (it.Kind != safe.KindLogin && it.Kind != safe.KindCard) {
		return safe.ItemView{}, errors.New("browser: login or card not found in Personal Safe")
	}
	return it, nil
}

func (m *Manager) auditFill(action, target, result, detail string) {
	if m.store != nil {
		_, _ = m.store.AppendAudit("browser", action, target, result, detail)
	}
}

func siteAllowed(host string, sites []string) bool {
	for _, s := range sites {
		if hostMatchesSite(host, s) {
			return true
		}
	}
	return false
}

// fillHostOp returns the host of the current page if secrets may be typed into it at all.
func (m *Manager) fillHostOp(ctx context.Context) (string, error) {
	if m.cdp == nil {
		return "", errors.New("browser: navigate to the target page first")
	}
	live := liveURL(ctx, m.cdp)
	if live == "" {
		// Ask the page if the browser did not answer; never trust the cached address.
		live, _ = m.evalStringOp(ctx, `window.location.href`)
	}
	u, err := url.Parse(live)
	if err != nil || u.Hostname() == "" {
		return "", errors.New("browser: navigate to the target page first")
	}
	if !m.fillableURL(u) {
		return "", errors.New("blind-fill blocked: refusing to fill secrets on a non-HTTPS page")
	}
	doc, err := m.currentDocOp(ctx)
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	evaled := append([]docMark(nil), m.evaledDocs...)
	m.mu.Unlock()
	if m.reachesOp(ctx, evaled, doc) {
		return "", errFillAfterEval
	}
	return strings.ToLower(u.Hostname()), nil
}

func (m *Manager) fillableURL(u *url.URL) bool {
	if strings.EqualFold(u.Scheme, "https") {
		return true
	}
	h := strings.ToLower(u.Hostname())
	return m.allowTestLoopback && (h == "127.0.0.1" || h == "localhost")
}

// markFilledOp records the current document as holding secrets. It is called before typing, so a
// failure half way still leaves the page protected.
func (m *Manager) markFilledOp(ctx context.Context) error {
	doc, err := m.currentDocOp(ctx)
	if err != nil {
		return err
	}
	m.mu.Lock()
	m.filledDocs = addMark(m.filledDocs, doc)
	m.mu.Unlock()
	return nil
}

// fillFrame is a place to look for fields: the page itself, a frame in the same process (through an
// isolated world), or a cross-site frame with its own DevTools target.
type fillFrame struct {
	cdp       *cdpClient
	contextID int
	host      string // the script refuses to run anywhere else
}

// fillHelpersJS prepares one field for typing. "finish" remembers the field, marks it as secret (so it
// stays masked whatever the page does with its type), hides its text, focuses and empties it.
const fillHelpersJS = sensitiveJS + `
  const isVis = (el) => {
    if (!el || el.disabled || el.readOnly) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const all = (sel) => nyxRoots().reduce((out, root) => out.concat(Array.from(root.querySelectorAll(sel))), []);
  const setValue = (el, v) => {
    const win = el.ownerDocument.defaultView || window;
    const cls = el.tagName === 'SELECT' ? win.HTMLSelectElement : el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement : win.HTMLInputElement;
    const d = Object.getOwnPropertyDescriptor(cls.prototype, 'value');
    if (d && d.set) d.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const mark = (el) => {
    el.setAttribute('data-nyx-blind-filled', '1');
    el.style.setProperty('-webkit-text-security', 'disc', 'important');
  };
  const finish = (el, secret) => {
    for (const old of all('[data-nyx-fill-target]')) old.removeAttribute('data-nyx-fill-target');
    if (secret) mark(el);
    el.setAttribute('data-nyx-fill-target', '1');
    el.focus();
    setValue(el, '');
    const scope = el.getRootNode();
    return !scope.activeElement || scope.activeElement === el;
  };
`

// fillCheckJS runs after typing: it notifies frameworks and confirms that the intended field has text.
const fillCheckJS = `(() => {` + sensitiveJS + `
  for (const root of nyxRoots()) {
    const el = root.querySelector('[data-nyx-fill-target]');
    if (!el) continue;
    el.removeAttribute('data-nyx-fill-target');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return String(el.value || '').length > 0;
  }
  return false;
})()`

func hostGuardJS(host string) string {
	raw, _ := json.Marshal(host)
	return `if (location.hostname.toLowerCase() !== ` + string(raw) + `) return false;`
}

// typeInto focuses a field with findJS (which must return true) and types value with trusted input.
func (f fillFrame) typeInto(ctx context.Context, findJS, value string) (bool, error) {
	raw, err := evalIn(ctx, f.cdp, f.contextID, findJS)
	if err != nil {
		return false, err
	}
	if strings.TrimSpace(string(raw)) != "true" {
		return false, nil
	}
	if err := f.cdp.Call(ctx, "Input.insertText", map[string]any{"text": value}, nil); err != nil {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		return false, errors.New("browser: typing into the field failed")
	}
	raw, err = evalIn(ctx, f.cdp, f.contextID, fillCheckJS)
	return err == nil && strings.TrimSpace(string(raw)) == "true", err
}

func (m *Manager) fillLoginOp(ctx context.Context, it safe.ItemView, step string) (BlindFillResult, error) {
	if step = strings.ToLower(strings.TrimSpace(step)); step == "" {
		step = "auto"
	}
	host, err := m.fillHostOp(ctx)
	if err != nil {
		return BlindFillResult{}, err
	}
	if !hostMatchesSite(host, it.Site) {
		m.auditFill("browser.blind_fill_blocked", host, "denied", "host mismatch for safe item "+it.ID)
		return BlindFillResult{}, fmt.Errorf("blind-fill blocked: current host %q does not match safe item site %q", host, it.Site)
	}
	user, pass, _, err := m.safe.ResolveLoginSecret(it.ID)
	if err != nil {
		return BlindFillResult{}, err
	}
	if err := m.markFilledOp(ctx); err != nil {
		return BlindFillResult{}, err
	}

	frame := fillFrame{cdp: m.cdp, host: host}
	filled := make([]string, 0, 3)
	fill := func(name, findBody, value string, secret bool) error {
		if value == "" {
			return nil
		}
		if secret {
			m.rememberSecret(value)
		}
		js := `(() => {` + fillHelpersJS + hostGuardJS(host) + findBody + fmt.Sprintf(`return hit ? finish(hit, %t) : false; })()`, secret)
		ok, err := frame.typeInto(ctx, js, value)
		if ok {
			filled = append(filled, name)
		}
		return err
	}

	if step == "auto" || step == "username" {
		if err := fill("username", `
			const pw = all('input[type="password"]').find(isVis);
			let hit = null;
			for (const s of ['input[autocomplete~="username"]', 'input[type="email"]', 'input[name*="email" i]', 'input[name*="user" i]', 'input[name*="login" i]', 'input[type="text"]']) {
				hit = (pw && pw.form ? Array.from(pw.form.querySelectorAll(s)) : all(s)).find(isVis);
				if (hit) break;
			}
		`, user, false); err != nil {
			return BlindFillResult{}, err
		}
	}
	if step == "auto" || step == "password" {
		if err := fill("password", `const hit = all('input[type="password"]').find(isVis);`, pass, true); err != nil {
			return BlindFillResult{}, err
		}
	}
	if (step == "auto" || step == "totp") && it.HasTOTP {
		code, rem, err := m.safe.GenerateOwnerTOTP(it.ID, time.Now())
		if err != nil && step == "totp" {
			return BlindFillResult{}, err
		}
		if err == nil && rem < 4 {
			// Wait for the next code instead of typing one that expires before the form is sent.
			if err := sleepCtx(ctx, time.Duration(rem)*time.Second+200*time.Millisecond); err != nil {
				return BlindFillResult{}, err
			}
			if code, _, err = m.safe.GenerateOwnerTOTP(it.ID, time.Now()); err != nil {
				return BlindFillResult{}, err
			}
		}
		if err := fill("totp", `
			let hit = null;
			for (const s of ['input[autocomplete~="one-time-code"]', 'input[name*="otp" i]', 'input[name*="totp" i]', 'input[name*="code" i]', 'input[inputmode="numeric"]']) {
				hit = all(s).find(isVis);
				if (hit) break;
			}
		`, code, true); err != nil {
			return BlindFillResult{}, err
		}
	}
	m.auditFill("browser.blind_fill", host, "allowed", fmt.Sprintf("item=%s step=%s fields=%s", it.ID, step, strings.Join(filled, ",")))
	return BlindFillResult{OK: len(filled) > 0, Site: host, Filled: filled}, nil
}

// paymentFrameSites are processors whose card fields live in cross-site iframes on the shop's page.
// A frame from any other site (for example an advertisement) never receives card data.
var paymentFrameSites = []string{
	"stripe.com", "stripe.network", "adyen.com", "braintreegateway.com", "braintree-api.com", "paypal.com",
	"checkout.com", "squarecdn.com", "squareup.com", "shopifycs.com", "authorize.net", "cybersource.com",
	"worldpay.com", "mollie.com", "recurly.com", "chargebee.com", "spreedly.com", "globalpay.com",
	"klarna.com", "nmi.com", "opayo.co.uk", "windcave.com", "payments-amazon.com",
}

func (m *Manager) frameMayReceiveCard(raw, pageHost string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || !m.fillableURL(u) {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	isTest := m.allowTestLoopback && u.Scheme == "http"
	return host, host == pageHost || hostMatchesSite(host, pageHost) || siteAllowed(host, paymentFrameSites) || isTest
}

// cardFramesOp lists the page and every embedded frame that may receive card data. The returned func
// closes the extra connections.
func (m *Manager) cardFramesOp(ctx context.Context, pageHost string) ([]fillFrame, func()) {
	frames := []fillFrame{{cdp: m.cdp, host: pageHost}}
	var opened []*cdpClient

	// Cross-origin frames of the same site share the page's process and are reached through isolated worlds.
	type frameNode struct {
		Frame struct {
			ID  string `json:"id"`
			URL string `json:"url"`
		} `json:"frame"`
		ChildFrames []json.RawMessage `json:"childFrames"`
	}
	var tree struct {
		FrameTree frameNode `json:"frameTree"`
	}
	if m.cdp.Call(ctx, "Page.getFrameTree", nil, &tree) == nil {
		pageOrigin := originOf(tree.FrameTree.Frame.URL)
		var visit func(kids []json.RawMessage, depth int)
		visit = func(kids []json.RawMessage, depth int) {
			for _, raw := range kids {
				var n frameNode
				if depth > 5 || json.Unmarshal(raw, &n) != nil {
					continue
				}
				visit(n.ChildFrames, depth+1)
				host, ok := m.frameMayReceiveCard(n.Frame.URL, pageHost)
				if !ok || originOf(n.Frame.URL) == pageOrigin { // same-origin frames are searched by the page script
					continue
				}
				var world struct {
					ID int `json:"executionContextId"`
				}
				if m.cdp.Call(ctx, "Page.createIsolatedWorld", map[string]any{"frameId": n.Frame.ID}, &world) == nil && world.ID != 0 {
					frames = append(frames, fillFrame{cdp: m.cdp, contextID: world.ID, host: host})
				}
			}
		}
		visit(tree.FrameTree.ChildFrames, 0)
	}
	// Cross-site frames run in their own process and have their own DevTools target.
	if m.debugPort != 0 {
		if targets, err := devtoolsList(ctx, m.debugPort); err == nil {
			mine := map[string]bool{m.activeTabID: true}
			for range targets { // a frame may be listed before its parent
				for _, t := range targets {
					if t.Type == "iframe" && mine[t.ParentID] {
						mine[t.ID] = true
					}
				}
			}
			for _, t := range targets {
				if t.Type != "iframe" || !mine[t.ID] || t.WSURL == "" {
					continue
				}
				host, ok := m.frameMayReceiveCard(t.URL, pageHost)
				if !ok {
					continue
				}
				if c, err := dialCDP(ctx, t.WSURL); err == nil {
					opened = append(opened, c)
					frames = append(frames, fillFrame{cdp: c, host: host})
				}
			}
		}
	}
	return frames, func() {
		for _, c := range opened {
			_ = c.Close()
		}
	}
}

// cardFieldJS finds one card field by autocomplete token first, then by name, label and placeholder.
// Expiry values are passed in because drop-downs and month pickers are set by script; for a text field
// the script returns the text to type in the format the field asks for. Number, CVC, name and ZIP are
// never part of a script.
func cardFieldJS(host, field, month, year string) string {
	mm, _ := json.Marshal(month)
	yy, _ := json.Marshal(year)
	return `(() => {` + fillHelpersJS + hostGuardJS(host) + `
  const field = '` + field + `', mm = ` + string(mm) + `, yyyy = ` + string(yy) + `;
  const AC = { number: 'cc-number', name: 'cc-name', exp: 'cc-exp', month: 'cc-exp-month', year: 'cc-exp-year', cvc: 'cc-csc', zip: 'postal-code' };
  const S = '[\\s_.-]*';
  const re = (src) => new RegExp(src.replace(/~/g, S), 'i');
  const RE = {
    number: re('card~(number|num|no)\\b|cardnumber|cc~(number|num|no)\\b|\\bpan\\b|卡号'),
    name: re('name~(on|of)~(the~)?card|card~holder|holder~name|cc~name|card~name|持卡人'),
    exp: re('exp(iry|iration|ires|~date|\\b)|mm~/~yy|valid~(thru|until)|有效期'),
    month: re('exp[a-z]*~(month|mm|mon)\\b|(card|cc)~month|^mm$'),
    year: re('exp[a-z]*~(year|yyyy|yy)\\b|(card|cc)~year|^yy(yy)?$'),
    cvc: re('\\b(cvc|cvv|csc|cvn)|(cvc|cvv)\\d?\\b|security~code|card~(verification|code)|verification~(code|value|number)|安全码'),
    zip: re('zip|postal|post~code|邮编')
  };
  const hints = (el) => {
    const parts = [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('data-elements-stable-field-name')];
    if (el.labels) for (const l of el.labels) parts.push(l.textContent);
    return parts.filter(Boolean).map((s) => s.trim());
  };
  const tokens = (el) => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
  const usable = all('input, select').filter((el) => isVis(el) && !/^(hidden|checkbox|radio|button|submit|reset|file|image|range|color|email|search)$/.test(String(el.type).toLowerCase()));
  const byAC = (name) => usable.filter((el) => tokens(el).includes(AC[name]));
  const byHint = (name) => usable.filter((el) => {
    const own = tokens(el).filter((t) => /^(cc-|postal-code|one-time-code|username|current-password|new-password|email|tel)/.test(t));
    return !own.length && hints(el).some((h) => RE[name].test(h));
  });
  const find = (name) => byAC(name)[0] || byHint(name)[0] || null;
  const split = () => { const a = find('month'), b = find('year'); return a && b && a !== b ? [a, b] : null; };

  let el = null;
  if (field === 'month' || field === 'year') {
    const pair = split();
    el = pair && pair[field === 'month' ? 0 : 1];
  } else if (field === 'exp') {
    if (split()) return false;
    el = find('exp');
  } else if (field === 'zip') {
    el = byAC('zip').find((x) => tokens(x).includes('billing')) || (find('number') ? find('zip') : null);
    if (el && tokens(el).includes('shipping')) el = null;
  } else {
    el = find(field);
  }
  if (!el) return false;
  const yy = yyyy.slice(-2);
  if (el.tagName === 'SELECT') {
    const want = field === 'month' ? [mm, String(Number(mm))] : field === 'year' ? [yyyy, yy] : field === 'exp' ? [mm + '/' + yy, mm + '/' + yyyy, mm + yy, yyyy + '-' + mm] : null;
    if (!want) return false;
    const opts = Array.from(el.options);
    const hit = opts.find((o) => want.includes(o.value.trim())) || opts.find((o) => want.includes(o.text.trim())) ||
      (field === 'month' ? opts.find((o) => new RegExp('^0?' + Number(mm) + '\\b').test(o.text.trim())) : null);
    if (!hit) return false;
    mark(el);
    setValue(el, hit.value);
    return 'done';
  }
  if (field === 'exp' && String(el.type).toLowerCase() === 'month') {
    mark(el);
    setValue(el, yyyy + '-' + mm);
    return el.value ? 'done' : false;
  }
  const max = el.maxLength > 0 ? el.maxLength : 99;
  const longYear = /y{4}|j{4}|a{4}|年{4}/i.test(hints(el).join(' '));
  let text = '';
  if (field === 'month') text = mm;
  if (field === 'year') text = max < 4 || (!longYear && /\byy\b/i.test(hints(el).join(' '))) ? yy : yyyy;
  if (field === 'exp') text = max === 4 ? mm + yy : max === 6 ? mm + yyyy : mm + '/' + (longYear && max >= 7 ? yyyy : yy);
  if (!finish(el, true)) return false;
  return text || true;
})()`
}

var cardFields = []struct{ field, name string }{
	{"name", "cc-name"}, {"number", "cc-number"}, {"month", "cc-exp-month"}, {"year", "cc-exp-year"},
	{"exp", "cc-exp"}, {"cvc", "cc-csc"}, {"zip", "postal-code"},
}

func (m *Manager) fillCardOp(ctx context.Context, it safe.ItemView, expectedHost string) (BlindFillResult, error) {
	host, err := m.fillHostOp(ctx)
	if err != nil {
		return BlindFillResult{}, err
	}
	if expectedHost != "" && !strings.EqualFold(expectedHost, host) {
		m.auditFill("browser.card_fill_blocked", host, "denied", "page changed after confirmation for "+it.ID)
		return BlindFillResult{}, fmt.Errorf("card fill blocked: it was confirmed for %s but the page is now %s", expectedHost, host)
	}
	card, err := m.safe.ResolveCardSecret(it.ID)
	if err != nil {
		return BlindFillResult{}, err
	}
	if card.Number == "" {
		return BlindFillResult{}, errors.New("browser: this card has no number saved in the Safe")
	}
	if err := m.markFilledOp(ctx); err != nil {
		return BlindFillResult{}, err
	}
	m.rememberSecret(card.Number)
	m.rememberSecret(card.CVC)

	frames, closeFrames := m.cardFramesOp(ctx, host)
	defer closeFrames()
	values := map[string]string{"name": card.Holder, "number": card.Number, "cvc": card.CVC, "zip": card.BillingZip}
	hasExpiry := card.ExpMonth != "" && card.ExpYear != ""
	filled := make([]string, 0, len(cardFields))
	for _, f := range cardFields {
		isExpiry := f.field == "month" || f.field == "year" || f.field == "exp"
		if (isExpiry && !hasExpiry) || (!isExpiry && values[f.field] == "") {
			continue
		}
		js := func(h string) string {
			if isExpiry {
				return cardFieldJS(h, f.field, card.ExpMonth, card.ExpYear)
			}
			return cardFieldJS(h, f.field, "", "")
		}
		for _, fr := range frames {
			ok, err := fr.fillCardField(ctx, js(fr.host), values[f.field])
			if ctx.Err() != nil {
				return BlindFillResult{}, ctx.Err()
			}
			if err == nil && ok {
				filled = append(filled, f.name)
				break
			}
		}
	}
	m.auditFill("browser.card_fill", host, "allowed", fmt.Sprintf("item=%s fields=%s", it.ID, strings.Join(filled, ",")))
	return BlindFillResult{OK: contains(filled, "cc-number"), Site: host, Filled: filled}, nil
}

func (f fillFrame) fillCardField(ctx context.Context, js, value string) (bool, error) {
	raw, err := evalIn(ctx, f.cdp, f.contextID, js)
	if err != nil {
		return false, err
	}
	var out any
	_ = json.Unmarshal(raw, &out)
	switch v := out.(type) {
	case string:
		if v == "done" {
			return true, nil
		}
		value = v // expiry in the field's own format
	case bool:
		if !v {
			return false, nil
		}
	default:
		return false, nil
	}
	if value == "" {
		return false, nil
	}
	return f.typeInto(ctx, "true", value)
}

func contains(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}
