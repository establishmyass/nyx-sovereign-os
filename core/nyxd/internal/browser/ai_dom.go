package browser

import (
	"encoding/json"
	"fmt"
	"strings"
)

type BBox struct {
	X int `json:"x"`
	Y int `json:"y"`
	W int `json:"w"`
	H int `json:"h"`
}

type Element struct {
	Ref         int    `json:"ref"`
	Tag         string `json:"tag"`
	Role        string `json:"role,omitempty"`
	Type        string `json:"type,omitempty"`
	Name        string `json:"name,omitempty"`
	Label       string `json:"label"`
	Value       string `json:"value,omitempty"`
	Href        string `json:"href,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
	Checked     bool   `json:"checked,omitempty"`
	Disabled    bool   `json:"disabled,omitempty"`
	BBox        *BBox  `json:"bbox,omitempty"`
}

type NetworkEntry struct {
	URL       string `json:"url"`
	Method    string `json:"method,omitempty"`
	Type      string `json:"type,omitempty"`
	Status    int    `json:"status"`
	Timestamp int64  `json:"timestamp"`
}

type TabInfo struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	URL    string `json:"url"`
	Active bool   `json:"active"`
}

type ExtractResult struct {
	Mode        string         `json:"mode"`
	URL         string         `json:"url"`
	Title       string         `json:"title"`
	Markdown    string         `json:"markdown,omitempty"`
	Links       []any          `json:"links,omitempty"`
	Tables      []any          `json:"tables,omitempty"`
	Elements    []Element      `json:"elements,omitempty"`
	AXTree      []any          `json:"axTree,omitempty"`
	Network     []NetworkEntry `json:"network,omitempty"`
	Fingerprint map[string]any `json:"fingerprint,omitempty"`
}

// domSnapshotJS pierces both standard open shadowRoot AND adryfish/fingerprint-chromium's C++
// fakeShadowRoot (Closed Shadow DOM!) plus same-origin iframes, indexing up to 120 interactive elements
// with viewport bounding boxes while strictly suspending on human-verification gates.
const domSnapshotJS = `(() => {` + sensitiveJS + `
  const challengeSelectors = [
    'iframe[src*="recaptcha"]',
    'iframe[src*="hcaptcha"]',
    'iframe[src*="turnstile"]',
    '.g-recaptcha',
    '.h-captcha',
    '.cf-turnstile',
    '#challenge-running',
    '#cf-challenge-running'
  ];
  let hasChallenge = false;
  let challengeHint = '';
  for (const sel of challengeSelectors) {
    if (document.querySelector(sel)) {
      hasChallenge = true;
      challengeHint = sel;
      break;
    }
  }
  const title = document.title || '';
  const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\s+/g, ' ').trim();
  if (!hasChallenge && (/just a moment/i.test(title) || /verify you are human|captcha|are you a robot/i.test(bodyText.slice(0, 600)))) {
    hasChallenge = true;
    challengeHint = 'human-verification-text';
  }

  const interactiveSelector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="combobox"], [contenteditable="true"]';
  const elements = [];
  let ref = 0;

  // The accessible name of a control. It never falls back to the current value of a field: that is how
  // a filled password would reach the model. Only push buttons are captioned by their value.
  function labelOf(el, tag, type, sensitive) {
    const attr = (n) => el.getAttribute(n) || '';
    const textOf = (n) => (n && !/^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName) ? n.innerText || '' : '');
    const field = tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
    let out = attr('aria-label');
    if (!out && attr('aria-labelledby')) {
      const scope = el.getRootNode();
      out = attr('aria-labelledby').split(/\s+/).map((id) => textOf(scope.getElementById ? scope.getElementById(id) : null)).join(' ').trim();
    }
    if (!out && field && el.labels) out = Array.from(el.labels).map(textOf).join(' ').trim();
    if (!out && field && el.closest) out = textOf(el.closest('label'));
    if (!out) out = attr('title') || attr('placeholder');
    if (!out && tag === 'input' && /^(button|submit|reset)$/.test(type)) out = el.value || '';
    if (!out && !sensitive && tag !== 'input' && tag !== 'textarea' && tag !== 'select') out = el.innerText || '';
    return (out || attr('name') || el.id || '').replace(/\s+/g, ' ').trim().slice(0, 96);
  }

  function clearRefs(root, depth) {
    if (!root || depth > 5) return;
    try {
      for (const old of root.querySelectorAll('[data-nyx-ref]')) {
        old.removeAttribute('data-nyx-ref');
      }
      for (const el of root.querySelectorAll('*')) {
        const sr = el.fakeShadowRoot || el.shadowRoot;
        if (sr) clearRefs(sr, depth + 1);
        if (el.tagName === 'IFRAME' && el.contentDocument) clearRefs(el.contentDocument, depth + 1);
      }
    } catch {}
  }
  clearRefs(document, 0);

  function walkRoot(root, ox, oy, depth) {
    if (!root || depth > 5 || elements.length >= 120) return;
    let nodes = [];
    try { nodes = Array.from(root.querySelectorAll('*')); } catch { return; }
    for (const el of nodes) {
      if (elements.length >= 120) break;
      try {
        if (el.matches && el.matches(interactiveSelector)) {
          const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 1, height: 1 };
          const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
          const visible = (rect.width > 0 || rect.height > 0) && (!style || (style.visibility !== 'hidden' && style.display !== 'none'));
          if (visible) {
            ref += 1;
            el.setAttribute('data-nyx-ref', String(ref));
            const tag = (el.tagName || '').toLowerCase();
            const type = (el.getAttribute('type') || '').toLowerCase();
            const sensitive = nyxSens(el);
            const label = labelOf(el, tag, type, sensitive);
            let val = '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select') {
              val = String(el.value || '');
              val = sensitive ? (val ? '••••••••' : '') : val.slice(0, 80);
            }
            const item = {
              ref,
              tag,
              role: (el.getAttribute('role') || '').slice(0, 32),
              type,
              name: (el.getAttribute('name') || el.id || '').slice(0, 60),
              label,
              value: val,
              href: tag === 'a' ? String(el.href || '').slice(0, 220) : '',
              placeholder: (el.getAttribute('placeholder') || '').slice(0, 60),
              checked: Boolean(el.checked),
              disabled: Boolean(el.disabled),
              bbox: {
                x: Math.round(rect.left + ox),
                y: Math.round(rect.top + oy),
                w: Math.round(rect.width),
                h: Math.round(rect.height)
              }
            };
            elements.push(item);
          }
        }
        // Pierce Closed Shadow DOM (fingerprint-chromium fakeShadowRoot) and standard shadowRoot!
        const sr = el.fakeShadowRoot || el.shadowRoot;
        if (sr) walkRoot(sr, ox, oy, depth + 1);
        // Pierce same-origin iframes
        if (el.tagName === 'IFRAME' && el.contentDocument) {
          const ir = el.getBoundingClientRect();
          walkRoot(el.contentDocument, ox + ir.left, oy + ir.top, depth + 1);
        }
      } catch {
        // ignore cross-origin or detached node
      }
    }
  }
  walkRoot(document, 0, 0, 0);

  return {
    url: location.href,
    title,
    textExcerpt: bodyText.slice(0, 3200),
    elements,
    hasChallenge,
    challengeHint,
    secrets: nyxSecrets()
  };
})()`

// locateRefJS locates [data-nyx-ref="<ref>"] across document, fakeShadowRoot/shadowRoot, and same-origin iframes,
// scrolls it smoothly into center view, and returns its exact viewport coordinates for trusted CDP input!
func locateRefJS(ref int, focusInput, clearInput bool) string {
	return fmt.Sprintf(`(() => {
  function findIn(root, ox, oy, depth) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector('[data-nyx-ref="%d"]');
      if (hit) return { el: hit, ox, oy };
      for (const el of root.querySelectorAll('*')) {
        const sr = el.fakeShadowRoot || el.shadowRoot;
        if (sr) {
          const r = findIn(sr, ox, oy, depth + 1);
          if (r) return r;
        }
        if (el.tagName === 'IFRAME' && el.contentDocument) {
          const ir = el.getBoundingClientRect();
          const r = findIn(el.contentDocument, ox + ir.left, oy + ir.top, depth + 1);
          if (r) return r;
        }
      }
    } catch {}
    return null;
  }
  const found = findIn(document, 0, 0, 0);
  if (!found) return { found: false };
  const el = found.el;
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
  if (%t) {
    try { el.focus(); } catch {}
  }
  if (%t && 'value' in el) {
    el.value = '';
    try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
  }
  const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  return {
    found: true,
    x: Math.round(rect.left + found.ox + rect.width / 2),
    y: Math.round(rect.top + found.oy + rect.height / 2),
    w: Math.round(rect.width),
    h: Math.round(rect.height),
    tag: (el.tagName || '').toLowerCase()
  };
})()`, ref, focusInput, clearInput)
}

func selectRefJS(ref int, value string) string {
	valJSON, _ := json.Marshal(value)
	return fmt.Sprintf(`(() => {
  function findIn(root, depth) {
    if (!root || depth > 5) return null;
    try {
      const hit = root.querySelector('[data-nyx-ref="%d"]');
      if (hit) return hit;
      for (const el of root.querySelectorAll('*')) {
        const sr = el.fakeShadowRoot || el.shadowRoot;
        if (sr) { const r = findIn(sr, depth + 1); if (r) return r; }
        if (el.tagName === 'IFRAME' && el.contentDocument) {
          const r = findIn(el.contentDocument, depth + 1); if (r) return r;
        }
      }
    } catch {}
    return null;
  }
  const el = findIn(document, 0);
  if (!el || el.tagName !== 'SELECT') return false;
  const target = %s;
  let matched = false;
  for (let i = 0; i < el.options.length; i++) {
    const opt = el.options[i];
    if (opt.value === target || opt.text.trim() === target) {
      el.selectedIndex = i;
      matched = true;
      break;
    }
  }
  if (!matched) return false;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`, ref, string(valJSON))
}

func waitForJS(selector, text string) string {
	selJSON, _ := json.Marshal(strings.TrimSpace(selector))
	txtJSON, _ := json.Marshal(strings.TrimSpace(text))
	return fmt.Sprintf(`(() => {
  const sel = %s;
  const txt = %s;
  if (sel) {
    const el = document.querySelector(sel);
    if (!el) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
    if (r.width === 0 && r.height === 0) return false;
  }
  if (txt) {
    const body = (document.body && document.body.innerText) || '';
    if (!body.toLowerCase().includes(txt.toLowerCase())) return false;
  }
  return true;
})()`, string(selJSON), string(txtJSON))
}

func extractMarkdownJS(selector string) string {
	selJSON, _ := json.Marshal(strings.TrimSpace(selector))
	return fmt.Sprintf(`(() => {
  const sel = %s;
  const root = (sel && document.querySelector(sel)) || document.querySelector('main, article, [role="main"]') || document.body;
  if (!root) return '';
  const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE', 'IFRAME']);
  const out = [];
  function walk(node) {
    if (!node || out.join('').length > 18000) return;
    if (node.nodeType === 3) {
      const t = node.textContent.replace(/\s+/g, ' ');
      if (t.trim()) out.push(t);
      return;
    }
    if (node.nodeType !== 1) return;
    if (skip.has(node.tagName)) return;
    try {
      const st = window.getComputedStyle(node);
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return;
    } catch {}
    const tag = node.tagName;
    if (/^H[1-6]$/.test(tag)) {
      const lvl = '#'.repeat(Number(tag[1]));
      const txt = (node.innerText || '').replace(/\s+/g, ' ').trim();
      if (txt) out.push('\n\n' + lvl + ' ' + txt + '\n\n');
      return;
    }
    if (tag === 'PRE') {
      const code = (node.innerText || '').trim();
      if (code) out.push('\n\n' + String.fromCharCode(96,96,96) + '\n' + code.slice(0, 4000) + '\n' + String.fromCharCode(96,96,96) + '\n\n');
      return;
    }
    if (tag === 'TABLE') {
      const rows = Array.from(node.querySelectorAll('tr')).slice(0, 40);
      if (rows.length > 0) {
        out.push('\n\n');
        rows.forEach((tr, ri) => {
          const cells = Array.from(tr.querySelectorAll('th, td')).map(c => (c.innerText || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim().slice(0, 80));
          if (cells.length) {
            out.push('| ' + cells.join(' | ') + ' |\n');
            if (ri === 0) out.push('| ' + cells.map(() => '---').join(' | ') + ' |\n');
          }
        });
        out.push('\n');
      }
      return;
    }
    if (tag === 'A' && node.href) {
      const txt = (node.innerText || '').replace(/\s+/g, ' ').trim();
      if (txt) out.push('[' + txt + '](' + node.href + ')');
      return;
    }
    if (tag === 'LI') {
      out.push('\n- ');
      for (const ch of node.childNodes) walk(ch);
      return;
    }
    if (tag === 'BR') { out.push('\n'); return; }
    const isBlock = tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'HEADER';
    if (isBlock) out.push('\n');
    const sr = node.fakeShadowRoot || node.shadowRoot;
    if (sr) {
      for (const ch of sr.childNodes) walk(ch);
    }
    for (const ch of node.childNodes) walk(ch);
    if (isBlock) out.push('\n');
  }
  walk(root);
  return out.join('').replace(/\n{3,}/g, '\n\n').trim().slice(0, 16000);
})()`, string(selJSON))
}

func extractLinksJS(selector string) string {
	selJSON, _ := json.Marshal(strings.TrimSpace(selector))
	return fmt.Sprintf(`(() => {
  const sel = %s;
  const root = (sel && document.querySelector(sel)) || document;
  const seen = new Set();
  const out = [];
  for (const a of root.querySelectorAll('a[href]')) {
    if (out.length >= 120) break;
    const href = String(a.href || '').trim();
    if (!href || href.startsWith('javascript:') || seen.has(href)) continue;
    seen.add(href);
    out.push({
      ref: Number(a.getAttribute('data-nyx-ref') || 0),
      text: (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      href: href.slice(0, 300)
    });
  }
  return out;
})()`, string(selJSON))
}

func extractTablesJS(selector string) string {
	selJSON, _ := json.Marshal(strings.TrimSpace(selector))
	return fmt.Sprintf(`(() => {
  const sel = %s;
  const root = (sel && document.querySelector(sel)) || document;
  const tables = [];
  for (const tbl of Array.from(root.querySelectorAll('table')).slice(0, 10)) {
    const rows = Array.from(tbl.querySelectorAll('tr')).slice(0, 60).map(tr =>
      Array.from(tr.querySelectorAll('th, td')).map(c => (c.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120))
    ).filter(r => r.length > 0);
    if (rows.length > 0) tables.push(rows);
  }
  return tables;
})()`, string(selJSON))
}

const auditFingerprintJS = `(() => {
  function fnv1a(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }
  let canvasDigest = '';
  try {
    const c = document.createElement('canvas');
    c.width = 240; c.height = 60;
    const ctx = c.getContext('2d');
    ctx.textBaseline = 'top';
    ctx.font = '14px Arial';
    ctx.fillStyle = '#c9985f';
    ctx.fillRect(10, 8, 110, 32);
    ctx.fillStyle = '#18181b';
    ctx.fillText('Nyx Fingerprint Audit 123', 14, 14);
    ctx.strokeStyle = '#739a88';
    ctx.beginPath(); ctx.arc(185, 30, 18, 0, Math.PI * 2); ctx.stroke();
    canvasDigest = fnv1a(c.toDataURL());
  } catch (e) { canvasDigest = 'err:' + String(e); }

  let webglVendor = '', webglRenderer = '';
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      webglVendor = ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || '') : String(gl.getParameter(gl.VENDOR) || '');
      webglRenderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : String(gl.getParameter(gl.RENDERER) || '');
    }
  } catch {}

  let brands = [];
  try {
    if (navigator.userAgentData && Array.isArray(navigator.userAgentData.brands)) {
      brands = navigator.userAgentData.brands.map(b => b.brand + '/' + b.version);
    }
  } catch {}

  let tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch {}

  return {
    userAgent: navigator.userAgent || '',
    platform: navigator.platform || '',
    brands,
    webdriver: Boolean(navigator.webdriver),
    hardwareConcurrency: navigator.hardwareConcurrency || 0,
    deviceMemory: navigator.deviceMemory || 0,
    timezone: tz,
    languages: Array.from(navigator.languages || []),
    screen: { w: screen.width, h: screen.height, innerW: window.innerWidth, innerH: window.innerHeight, dpr: window.devicePixelRatio || 1 },
    webglVendor,
    webglRenderer,
    canvasDigest,
    fakeShadowRootSupported: typeof Element !== 'undefined' && ('fakeShadowRoot' in Element.prototype)
  };
})()`

const injectSoMOverlayJS = `(() => {
  const prev = document.getElementById('__nyx_som_overlay');
  if (prev) prev.remove();
  const host = document.createElement('div');
  host.id = '__nyx_som_overlay';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  for (const el of document.querySelectorAll('[data-nyx-ref]')) {
    const ref = el.getAttribute('data-nyx-ref');
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.top > window.innerHeight) continue;
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;border:1.5px solid #c9985f;box-sizing:border-box;border-radius:3px;';
    const tag = document.createElement('span');
    tag.textContent = '#' + ref;
    tag.style.cssText = 'position:absolute;left:-1px;top:-15px;background:#c9985f;color:#111113;font:700 10px/14px monospace;padding:0 4px;border-radius:3px;white-space:nowrap;';
    box.appendChild(tag);
    host.appendChild(box);
  }
  (document.documentElement || document.body).appendChild(host);
  return true;
})()`

const removeSoMOverlayJS = `(() => { const el = document.getElementById('__nyx_som_overlay'); if (el) el.remove(); return true; })()`
