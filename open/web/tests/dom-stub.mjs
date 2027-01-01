// The smallest DOM that runs the real web console modules under plain Node. It implements what
// those modules use and nothing else: a tree, simple selectors, events and form values.

class ClassList {
  constructor(el) { this.el = el; }
  get list() { return this.el._attrs.class ? this.el._attrs.class.split(/\s+/).filter(Boolean) : []; }
  write(list) { this.el._attrs.class = list.join(' '); }
  contains(c) { return this.list.includes(c); }
  add(...cs) { this.write([...new Set([...this.list, ...cs])]); }
  remove(...cs) { this.write(this.list.filter((c) => !cs.includes(c))); }
  toggle(c, on = !this.contains(c)) {
    if (on) this.add(c);
    else this.remove(c);
    return on;
  }
}

export class StubEvent {
  constructor(type, init = {}) {
    this.bubbles = true;
    Object.assign(this, init);
    this.type = type;
    this.defaultPrevented = false;
    this._stop = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this._stop = true; }
}

class StubTarget {
  constructor() { this._listeners = []; }
  addEventListener(type, fn, opts) {
    this._listeners.push({ type, fn, capture: opts === true || Boolean(opts && opts.capture) });
  }
  removeEventListener(type, fn) {
    this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn);
  }
  _fire(ev, capture) {
    for (const l of this._listeners.slice()) {
      if (l.type === ev.type && (capture === undefined || l.capture === capture)) l.fn.call(this, ev);
    }
  }
  dispatchEvent(ev) {
    ev.target = this;
    const path = [];
    for (let n = this.parentNode; n; n = n.parentNode) path.push(n);
    for (const n of path.slice().reverse()) n._fire(ev, true);
    this._fire(ev);
    if (ev.bubbles) for (const n of path) if (!ev._stop) n._fire(ev, false);
    return !ev.defaultPrevented;
  }
}

class StubNode extends StubTarget {
  constructor(doc) {
    super();
    this.ownerDocument = doc;
    this.childNodes = [];
    this.parentNode = null;
  }
  get children() { return this.childNodes.filter((n) => n instanceof StubElement); }
  get firstChild() { return this.childNodes[0] || null; }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === this.ownerDocument.documentElement;
  }
  _adopt(node) {
    if (node instanceof StubFragment) return node.childNodes.slice().map((n) => this._adopt(n)[0]);
    const n = node instanceof StubNode ? node : this.ownerDocument.createTextNode(node);
    n.remove();
    n.parentNode = this;
    return [n];
  }
  appendChild(node) {
    this.childNodes.push(...this._adopt(node));
    return node;
  }
  append(...nodes) { for (const n of nodes) this.childNodes.push(...this._adopt(n)); }
  insertBefore(node, ref) {
    const added = this._adopt(node);
    const i = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(i, 0, ...added);
    return node;
  }
  removeChild(node) {
    node.remove();
    return node;
  }
  replaceChildren(...nodes) {
    for (const n of this.childNodes.slice()) n.remove();
    this.append(...nodes);
  }
  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    parent.insertBefore(node, this);
    this.remove();
  }
  remove() {
    if (!this.parentNode) return;
    const sib = this.parentNode.childNodes;
    sib.splice(sib.indexOf(this), 1);
    const doc = this.ownerDocument;
    if (doc.activeElement && this.contains(doc.activeElement)) doc.activeElement = doc.body;
    this.parentNode = null;
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.replaceChildren(...(v === '' ? [] : [String(v)])); }
  _walk(out = []) {
    for (const c of this.children) {
      out.push(c);
      c._walk(out);
    }
    return out;
  }
  querySelectorAll(sel) { return this._walk().filter((el) => el.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

class StubText extends StubNode {
  constructor(doc, text) {
    super(doc);
    this.data = String(text);
  }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

class StubFragment extends StubNode {}

const kebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function matchesOne(el, compound) {
  const parts = compound.match(/^[a-zA-Z][\w-]*|[#.][\w-]+|\[[^\]]+\]/g) || [];
  if (parts.join('') !== compound) throw new Error(`stub DOM: unsupported selector ${compound}`);
  return parts.every((p) => {
    if (p[0] === '#') return el._attrs.id === p.slice(1);
    if (p[0] === '.') return el.classList.contains(p.slice(1));
    if (p[0] === '[') {
      const m = p.match(/^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/);
      const val = el.getAttribute(m[1]);
      return m[2] === undefined ? val !== null : val === m[2];
    }
    return el.tagName === p.toUpperCase();
  });
}

class StubElement extends StubNode {
  constructor(doc, tag) {
    super(doc);
    this.tagName = tag.toUpperCase();
    this._attrs = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = new ClassList(this);
    this.scrollTop = 0;
    this.scrollHeight = globalThis.__stubScrollHeight || 0;
    this.clientHeight = 0;
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.checked = false;
    this.selected = false;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.type = { INPUT: 'text', SELECT: 'select-one', TEXTAREA: 'textarea', BUTTON: 'submit' }[this.tagName];
    this._value = this.tagName === 'OPTION' ? undefined : '';
    this.dataset = new Proxy({}, {
      get: (_, k) => (typeof k === 'string' ? this._attrs[`data-${kebab(k)}`] : undefined),
      set: (_, k, v) => { this._attrs[`data-${kebab(k)}`] = String(v); return true; },
      deleteProperty: (_, k) => { delete this._attrs[`data-${kebab(k)}`]; return true; }
    });
  }
  get id() { return this._attrs.id || ''; }
  set id(v) { this._attrs.id = String(v); }
  get className() { return this._attrs.class || ''; }
  set className(v) { this._attrs.class = String(v); }
  get value() {
    if (this.tagName !== 'SELECT') return this._value === undefined ? this.textContent : this._value;
    const opts = this.querySelectorAll('option');
    const cur = opts.find((o) => o.selected) || opts[0];
    return cur ? cur.value : '';
  }
  set value(v) {
    if (this.tagName !== 'SELECT') this._value = String(v);
    else for (const o of this.querySelectorAll('option')) o.selected = o.value === String(v);
  }
  set innerHTML(v) { this.replaceChildren(); this._html = v; }
  get innerHTML() { return this._html || ''; }
  setAttribute(k, v) { this._attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; }
  removeAttribute(k) { delete this._attrs[k]; }
  matches(sel) {
    return sel.split(',').some((one) => {
      const chain = one.trim().split(/\s+/);
      if (!matchesOne(this, chain.pop())) return false;
      let n = this.parentNode;
      while (chain.length > 0) {
        while (n && !(n instanceof StubElement && matchesOne(n, chain[chain.length - 1]))) n = n.parentNode;
        if (!n) return false;
        chain.pop();
        n = n.parentNode;
      }
      return true;
    });
  }
  closest(sel) {
    for (let n = this; n instanceof StubElement; n = n.parentNode) if (n.matches(sel)) return n;
    return null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  focus() { if (this.isConnected) this.ownerDocument.activeElement = this; }
  blur() { this.ownerDocument.activeElement = this.ownerDocument.body; }
  select() {}
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  click() {
    if (this.disabled) return;
    const ev = new StubEvent('click', { bubbles: true });
    this.dispatchEvent(ev);
    if (this.tagName === 'A' && this.href) this.ownerDocument.navigations.push(this.href);
    if (this.type === 'submit' && !ev.defaultPrevented) {
      const form = this.closest('form');
      if (form) form.dispatchEvent(new StubEvent('submit', { bubbles: true }));
    }
  }
  getContext() { return { drawImage() {} }; }
  toDataURL(type) { return `data:${type};base64,QUJD`; }
}

class StubDocument extends StubTarget {
  constructor() {
    super();
    this.hidden = false;
    this.navigations = [];
    this.documentElement = new StubElement(this, 'html');
    this.documentElement.parentNode = null;
    this.body = this.createElement('body');
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tag) { return new StubElement(this, tag); }
  createElementNS(_, tag) { return new StubElement(this, tag); }
  createTextNode(text) { return new StubText(this, text); }
  createDocumentFragment() { return new StubFragment(this); }
  getElementById(id) { return this.querySelectorAll('[id]').find((el) => el.id === id) || null; }
  querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  querySelector(sel) { return this.documentElement.querySelector(sel); }
}

export function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); }
  };
}

export function createDom({ sessionStorage = memoryStorage() } = {}) {
  const document = new StubDocument();
  const app = document.createElement('div');
  app.id = 'app';
  const toasts = document.createElement('div');
  toasts.id = 'toast-root';
  document.body.append(app, toasts);
  const window = new StubTarget();
  Object.assign(window, {
    document,
    innerWidth: 1280,
    isSecureContext: true,
    sessionStorage,
    localStorage: memoryStorage(),
    location: { pathname: '/', search: '', origin: 'https://nyx.test', reloads: 0, reload() { this.reloads += 1; } },
    history: { replaceState() {}, pushState() {} },
    matchMedia: () => ({ matches: false })
  });
  return { window, document };
}
