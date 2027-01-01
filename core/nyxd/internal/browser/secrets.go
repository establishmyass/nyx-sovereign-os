package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const redacted = "[REDACTED]"

// sensitiveJS defines helpers shared by the scripts that read or fill a page:
//
//	nyxRoots()     every reachable document and shadow root (open, fakeShadowRoot, same-origin iframes)
//	nyxSens(el)    whether the field holds a secret. A field once seen as type=password, or filled by
//	               blind-fill, stays marked, so toggling it to type=text does not unmask it.
//	nyxSecrets()   values of the filled secret fields. They go to Go memory for redaction only.
const sensitiveJS = `
  const nyxRoots = () => {
    const out = [];
    const walk = (root, depth) => {
      if (!root || depth > 5) return;
      out.push(root);
      let all = [];
      try { all = root.querySelectorAll('*'); } catch { return; }
      for (const el of all) {
        try {
          const sr = el.fakeShadowRoot || el.shadowRoot;
          if (sr) walk(sr, depth + 1);
          if (el.tagName === 'IFRAME' && el.contentDocument) walk(el.contentDocument, depth + 1);
        } catch {}
      }
    };
    walk(document, 0);
    return out;
  };
  const nyxHint = (el) => [el.getAttribute('name'), el.id, el.getAttribute('data-elements-stable-field-name')].join(' ');
  const nyxAC = (el) => (el.getAttribute('autocomplete') || '').toLowerCase();
  const nyxSens = (el) => {
    const tag = (el.tagName || '').toUpperCase();
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !el.isContentEditable) return false;
    if (tag === 'INPUT' && String(el.type).toLowerCase() === 'password') {
      el.setAttribute('data-nyx-sensitive', '1');
      return true;
    }
    if (el.getAttribute('data-nyx-blind-filled') === '1' || el.getAttribute('data-nyx-sensitive') === '1') return true;
    if (/(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password)(\s|$)/.test(nyxAC(el))) return true;
    return /card[\s_.-]?(number|num|no)\b|cardnumber|cc[\s_.-]?(number|num)|\b(cvc|cvv|csc)|security[\s_.-]?code/i.test(nyxHint(el));
  };
  const nyxSecrets = () => {
    const out = [];
    for (const root of nyxRoots()) {
      let all = [];
      try { all = root.querySelectorAll('input, textarea, [contenteditable="true"]'); } catch { continue; }
      for (const el of all) {
        if (!nyxSens(el) || /cc-(exp|name|given|family|additional|type)/.test(nyxAC(el))) continue;
        const v = String('value' in el ? el.value : el.innerText || '');
        if (v) out.push(v);
      }
    }
    return out.slice(0, 64);
  };
`

const sensitiveValuesJS = `(() => {` + sensitiveJS + `return nyxSecrets(); })()`

// maskForShotJS hides the values of secret fields, and page text that repeats one of secrets, before a
// screenshot that the model will see. unmaskShotJS restores everything except blind-filled fields.
func maskForShotJS(secrets []string) string {
	raw, _ := json.Marshal(secrets)
	if secrets == nil {
		raw = []byte("[]")
	}
	return `(() => {` + sensitiveJS + `
  const secrets = ` + string(raw) + `;
  const digits = (s) => s.replace(/[\s.-]/g, '');
  const hide = (el) => {
    if (el.hasAttribute('data-nyx-shot')) return;
    el.setAttribute('data-nyx-shot', el.style.getPropertyValue('-webkit-text-security') || '-');
    el.style.setProperty('-webkit-text-security', 'disc', 'important');
  };
  for (const root of nyxRoots()) {
    for (const el of root.querySelectorAll('input, textarea, select, [contenteditable="true"]')) if (nyxSens(el)) hide(el);
    if (!secrets.length) continue;
    const walker = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const txt = n.nodeValue || '';
      if (n.parentElement && secrets.some((s) => txt.includes(s) || (/^\d{8,}$/.test(s) && digits(txt).includes(s)))) hide(n.parentElement);
    }
  }
  return true;
})()`
}

const unmaskShotJS = `(() => {` + sensitiveJS + `
  for (const root of nyxRoots()) {
    for (const el of root.querySelectorAll('[data-nyx-shot]')) {
      const prev = el.getAttribute('data-nyx-shot');
      el.removeAttribute('data-nyx-shot');
      if (el.getAttribute('data-nyx-blind-filled') === '1') continue;
      if (prev === '-') el.style.removeProperty('-webkit-text-security');
      else el.style.setProperty('-webkit-text-security', prev);
    }
  }
  return true;
})()`

// scrubber removes known secret values from text. Short or all-digit values only match as a whole token
// so that a CVC does not blank out parts of unrelated numbers.
type scrubber struct {
	plain   []string
	encoded []*regexp.Regexp // percent-encoded in whatever subset the page chose
	res     []*regexp.Regexp
}

// percentPattern matches v with any of its characters percent-encoded.
func percentPattern(v string) *regexp.Regexp {
	var b strings.Builder
	for _, r := range v {
		b.WriteString(`(?:` + regexp.QuoteMeta(string(r)) + `|(?i:`)
		for _, c := range []byte(string(r)) {
			fmt.Fprintf(&b, "%%%02x", c)
		}
		b.WriteString(`)`)
		if r == ' ' {
			b.WriteString(`|\+`)
		}
		b.WriteString(`)`)
	}
	return regexp.MustCompile(b.String())
}

func newScrubber(values ...[]string) *scrubber {
	s := &scrubber{}
	seen := make(map[string]bool)
	for _, list := range values {
		for _, v := range list {
			if seen[v] || utf8.RuneCountInString(v) < 3 {
				continue
			}
			seen[v] = true
			if digits := strings.NewReplacer(" ", "", "-", "").Replace(v); isDigits(digits) {
				sep := ""
				if len(digits) >= 8 {
					sep = `[\s.\-\x{00a0}]?`
				}
				parts := strings.Split(digits, "")
				s.res = append(s.res, regexp.MustCompile(`(^|[^0-9])`+strings.Join(parts, sep)+`($|[^0-9])`))
				continue
			}
			if utf8.RuneCountInString(v) < 6 {
				s.res = append(s.res, regexp.MustCompile(`(^|[^\pL\pN])`+regexp.QuoteMeta(v)+`($|[^\pL\pN])`))
				continue
			}
			component := strings.ReplaceAll(url.QueryEscape(v), "+", "%20") // as encodeURIComponent
			for _, form := range []string{v, component, url.QueryEscape(v), strings.TrimSuffix(strings.TrimPrefix(plainJSON(v), `"`), `"`), strings.Join(strings.Fields(v), " ")} {
				if !seen["="+form] && form != "" {
					seen["="+form] = true
					s.plain = append(s.plain, form)
				}
			}
			s.encoded = append(s.encoded, percentPattern(v))
		}
	}
	return s
}

// plainJSON encodes without the HTML escapes of json.Marshal, like the browser does.
func plainJSON(v any) string {
	var b strings.Builder
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if enc.Encode(v) != nil {
		return ""
	}
	return strings.TrimSuffix(b.String(), "\n")
}

// json scrubs a JSON document, whatever escapes it uses for its strings.
func (s *scrubber) json(raw []byte) string {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if dec.Decode(&v) != nil {
		return s.text(string(raw))
	}
	return s.text(plainJSON(s.value(v)))
}

func isDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return s != ""
}

func (s *scrubber) text(in string) string {
	if in == "" {
		return in
	}
	for _, v := range s.plain {
		in = strings.ReplaceAll(in, v, redacted)
		// The page scripts cut long strings, possibly in the middle of a secret.
		for n := len(v) - 1; n >= 6; n-- {
			if strings.HasSuffix(in, v[:n]) {
				in = in[:len(in)-n] + redacted
				break
			}
		}
	}
	if strings.ContainsAny(in, "%+") {
		for _, re := range s.encoded {
			in = re.ReplaceAllString(in, redacted)
		}
	}
	for _, re := range s.res {
		for i := 0; i < 2 && re.MatchString(in); i++ { // twice: neighbours share a separator
			in = re.ReplaceAllString(in, "${1}"+redacted+"${2}")
		}
	}
	return in
}

// value scrubs every string inside a decoded JSON value.
func (s *scrubber) value(v any) any {
	switch x := v.(type) {
	case string:
		return s.text(x)
	case []any:
		for i := range x {
			x[i] = s.value(x[i])
		}
	case map[string]any:
		for k := range x {
			x[k] = s.value(x[k])
		}
	}
	return v
}

func (s *scrubber) elements(els []Element) {
	for i := range els {
		e := &els[i]
		e.Name, e.Label, e.Value = s.text(e.Name), s.text(e.Label), s.text(e.Value)
		e.Href, e.Placeholder = s.text(e.Href), s.text(e.Placeholder)
	}
}

// scrubberOp covers what blind-fill typed since launch plus what the page's secret fields hold now.
func (m *Manager) scrubberOp(ctx context.Context) (*scrubber, error) {
	raw, err := m.evalRawOp(ctx, sensitiveValuesJS)
	if err != nil {
		return nil, err
	}
	var page []string
	_ = json.Unmarshal(raw, &page)
	return m.knownScrubber(page), nil
}

func (m *Manager) knownScrubber(extra []string) *scrubber {
	m.mu.Lock()
	known := append([]string(nil), m.filledSecrets...)
	m.mu.Unlock()
	return newScrubber(known, extra)
}

func (m *Manager) rememberSecret(v string) {
	if v == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, have := range m.filledSecrets {
		if have == v {
			return
		}
	}
	m.filledSecrets = append(m.filledSecrets, v)
}

// docMark identifies one loaded document. The loader id changes with every cross-document navigation
// and stays the same for fragment and pushState navigations.
type docMark struct{ tab, loader, host string }

func (m *Manager) currentDocOp(ctx context.Context) (docMark, error) {
	var res struct {
		FrameTree struct {
			Frame struct {
				LoaderID string `json:"loaderId"`
				URL      string `json:"url"`
			} `json:"frame"`
		} `json:"frameTree"`
	}
	if err := m.cdp.Call(ctx, "Page.getFrameTree", nil, &res); err != nil {
		return docMark{}, err
	}
	d := docMark{tab: m.activeTabID, loader: res.FrameTree.Frame.LoaderID}
	if u, err := url.Parse(res.FrameTree.Frame.URL); err == nil {
		d.host = strings.ToLower(u.Hostname())
	}
	return d, nil
}

func addMark(list []docMark, d docMark) []docMark {
	for _, have := range list {
		if have == d {
			return list
		}
	}
	return append(list, d)
}

// reaches reports whether doc is one of marks, or shares a site with one that is open in another tab
// (same-site windows can script each other through window.open handles).
func (m *Manager) reachesOp(ctx context.Context, marks []docMark, doc docMark) bool {
	if len(marks) == 0 {
		return false
	}
	open := make(map[string]bool)
	for _, t := range m.refreshTabsOp(ctx) {
		open[t.ID] = true
	}
	for _, d := range marks {
		if d.tab == doc.tab {
			if d.loader == doc.loader {
				return true
			}
			continue
		}
		if open[d.tab] && (d.host == doc.host || hostMatchesSite(d.host, doc.host) || hostMatchesSite(doc.host, d.host)) {
			return true
		}
	}
	return false
}

var (
	errEvalAfterFill = errors.New("browser: eval_js is blocked because this page holds credentials from the Personal Safe; navigate to another page first")
	errFillAfterEval = errors.New("blind-fill blocked: eval_js ran on this page before, so its scripts are not trusted with credentials; open the page again and fill without eval_js")
	errSelectorProbe = errors.New("browser: this selector could probe filled credentials; select by tag, id, class, name or role instead")
)

// guardEvalOp admits a script only in documents that hold no secrets, and remembers that it ran.
func (m *Manager) guardEvalOp(ctx context.Context, ai bool) error {
	doc, err := m.currentDocOp(ctx)
	m.mu.Lock()
	marks := append([]docMark(nil), m.filledDocs...)
	m.mu.Unlock()
	if err != nil {
		if len(marks) > 0 {
			return errEvalAfterFill
		}
		return err
	}
	if m.reachesOp(ctx, marks, doc) {
		return errEvalAfterFill
	}
	if ai {
		m.mu.Lock()
		m.evaledDocs = addMark(m.evaledDocs, doc)
		m.mu.Unlock()
	}
	return nil
}

// guardSelector refuses selectors that could test a secret field's value attribute character by character.
func (m *Manager) guardSelector(selector string) error {
	m.mu.Lock()
	filled := len(m.filledDocs) > 0
	m.mu.Unlock()
	low := strings.ToLower(selector)
	if filled && (strings.Contains(low, "value") || strings.Contains(low, `\`)) {
		return errSelectorProbe
	}
	return nil
}

// CurrentOrigin returns the origin of the page in the active tab, for approval prompts. It asks the
// browser, because a page may have navigated since the last snapshot; "" means no page.
func (m *Manager) CurrentOrigin() string {
	m.mu.Lock()
	c, last := m.cdp, m.state.URL
	m.mu.Unlock()
	if c == nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if live := liveURL(ctx, c); live != "" {
		last = live
	}
	return originOf(last)
}

func originOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

// liveURL reads the address from the browser process rather than from page script.
func liveURL(ctx context.Context, c *cdpClient) string {
	var res struct {
		FrameTree struct {
			Frame struct {
				URL string `json:"url"`
			} `json:"frame"`
		} `json:"frameTree"`
	}
	if c.Call(ctx, "Page.getFrameTree", nil, &res) != nil {
		return ""
	}
	return res.FrameTree.Frame.URL
}
