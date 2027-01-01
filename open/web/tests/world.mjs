// One isolated browser tab for a test: fresh copies of the real modules, a stub DOM, a scripted
// server and a fake event stream. Set NYX_WEB_JS to run the same tests against another checkout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDom, StubEvent } from './dom-stub.mjs';

const JS_DIR = process.env.NYX_WEB_JS || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../js');
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;

export const sleep = (ms) => new Promise((resolve) => { realSetTimeout(resolve, ms); });

export async function waitFor(check, what, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const val = check();
    if (val) return val;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(3);
  }
}

// A response the test releases by hand.
export function gate() {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return { opened, open };
}

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.closed = false;
    this.handlers = {};
    FakeEventSource.all.push(this);
  }
  addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  close() { this.closed = true; }
  emit(type, data, id = '') {
    for (const fn of this.handlers[type] || []) fn({ data: JSON.stringify(data), lastEventId: String(id) });
  }
}

function abortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

export class World {
  static async open(setup = () => {}, domOptions = {}) {
    const w = new World();
    w.calls = [];
    w.routes = new Map();
    w.models = {
      providers: [{ id: 'acme', configured: true, models: ['small', 'large'] }],
      plans: [],
      config: { routes: { planner: 'acme/small', executor: 'acme/small', cairn_worker: 'acme/small' }, dailyLimitUsd: 5, reasoningEffort: '' },
      resolvedRoute: 'acme/small',
      ledger: {}
    };
    w.sessions = { main: { id: 'main', messages: [], activePlan: null, activeRunIds: [] } };
    w.approvals = [];
    w.plans = [];
    w._defaults();
    setup(w);

    const { window, document } = createDom(domOptions);
    w.window = window;
    w.document = document;
    FakeEventSource.all = [];
    const globals = {
      window,
      document,
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      EventSource: FakeEventSource,
      navigator: { onLine: true, language: 'en-US' },
      Image: class { set src(v) { this._src = v; } },
      requestAnimationFrame: (fn) => globalThis.setTimeout(fn, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      createImageBitmap: async () => ({ width: 10, height: 10, close() {} }),
      fetch: (url, init) => w._fetch(String(url), init || {}),
      // Toast and animation timers must not keep the test process alive.
      setTimeout: (...a) => realSetTimeout(...a).unref(),
      setInterval: (...a) => realSetInterval(...a).unref()
    };
    for (const [k, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    }

    w.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-web-'));
    fs.cpSync(JS_DIR, w.dir, { recursive: true });
    fs.writeFileSync(path.join(w.dir, 'package.json'), '{"type":"module"}');
    await w.module('main.js');
    await waitFor(() => w.$('.grok-textarea'), 'the chat to open');
    await sleep(10);
    return w;
  }

  module(name) { return import(pathToFileURL(path.join(this.dir, name)).href); }

  close() {
    for (const es of FakeEventSource.all) es.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  // ── Server ───────────────────────────────────────────────────────────────
  on(route, handler) { this.routes.set(route, handler); }

  _defaults() {
    const json = (route, body) => this.on(route, () => body);
    this.on('GET /api/v1/bootstrap', () => ({
      auth: { enrolled: true, authenticated: true },
      sessions: [{ id: 'main', title: 'Main', messageCount: 1 }, { id: 'other', title: 'Other', messageCount: 1 }],
      activeSession: this.sessions.main,
      router: { config: this.models.config, resolvedRoute: this.models.resolvedRoute, ledger: {} },
      providers: this.models.providers,
      plans: this.plans,
      approvals: this.approvals
    }));
    this.on('GET /api/v1/sessions', (req) => {
      if (req.query.get('list')) return { sessions: Object.values(this.sessions).map((s) => ({ id: s.id, title: s.id, messageCount: 1 })) };
      const id = req.query.get('id');
      return this.sessions[id] || { id, messages: [], activePlan: null, activeRunIds: [] };
    });
    this.on('GET /api/v1/sentinel/approvals', () => ({ approvals: this.approvals }));
    json('GET /api/v1/sentinel/workspace', { policy: { mode: 'ask' } });
    this.on('GET /api/v1/models', () => this.models);
    this.on('GET /api/v1/plans', () => ({ plans: this.plans }));
    json('GET /api/v1/egress/outbound-policy', { policy: { enabled: false } });
    json('GET /api/v1/vault/keys', { keys: [] });
    json('GET /api/v1/preferences', {});
    json('GET /api/v1/pulse', { schedules: [], goals: [] });
    json('GET /api/v1/memory', { items: [] });
    json('GET /api/v1/memory/revisions', { revisions: [] });
    json('GET /api/v1/drive/list', { path: '/', items: [] });
    json('GET /api/v1/drive/shares', { shares: [] });
    json('GET /api/v1/drive/webdav-tokens', { tokens: [] });
    json('GET /api/v1/mail/accounts', { accounts: [{ id: 'acc', email: 'me@nyx.test' }] });
    json('GET /api/v1/mail/messages', { messages: [] });
    json('GET /api/v1/mail/drafts', { drafts: [] });
    json('GET /api/v1/coding/jobs', { jobs: [] });
    json('GET /api/v1/cairn/projects', { projects: [] });
    json('GET /api/v1/workspace/dirs', { dirs: [] });
    json('GET /api/v1/browser/status', { available: true, running: false, elements: [], tabs: [] });
    json('GET /api/v1/browser/profiles', { profiles: [] });
    json('GET /api/v1/safe/items', { items: [] });
    json('GET /api/v1/health', {});
    json('GET /api/v1/security/audit', { entries: [] });
    json('GET /api/v1/auth/devices', { devices: [] });
    json('GET /api/v1/downloads', { artifacts: [] });
    this.on('POST /api/v1/models/config', (req) => {
      // A partial update: a field that is not sent keeps its value.
      const c = this.models.config;
      if (req.body.routes) c.routes = { ...c.routes, ...req.body.routes };
      if (req.body.dailyLimitUsd !== undefined) c.dailyLimitUsd = req.body.dailyLimitUsd;
      if (req.body.reasoningEffort !== undefined) c.reasoningEffort = req.body.reasoningEffort;
      this.models = { ...this.models, config: { ...c }, resolvedRoute: c.routes.executor };
      return { ok: true, ...this.models };
    });
  }

  async _fetch(url, init) {
    const u = new URL(url, 'https://nyx.test');
    const method = init.method || 'GET';
    let body = init.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { /* not JSON */ }
    }
    const req = { method, path: u.pathname, query: u.searchParams, body, headers: init.headers || {} };
    this.calls.push(req);
    const parts = u.pathname.split('/');
    const handler = this.routes.get(`${method} ${u.pathname}`) || this.routes.get(`${method} ${parts.slice(0, -1).join('/')}/*`);
    if (init.signal && init.signal.aborted) throw abortError();
    const aborted = new Promise((_, reject) => {
      if (init.signal) init.signal.addEventListener('abort', () => reject(abortError()));
    });
    aborted.catch(() => {});
    const work = (async () => {
      await sleep(0);
      if (!handler) return { status: 404, error: `no route ${method} ${u.pathname}` };
      // Serialize now, so later changes to the fake server cannot leak into this answer.
      return JSON.parse(JSON.stringify(await handler(req)));
    })();
    const out = await Promise.race([work, aborted]);
    const status = typeof out.status === 'number' ? out.status : 200;
    return new Response(JSON.stringify(out), { status });
  }

  sent(method, pathname) { return this.calls.filter((c) => c.method === method && c.path === pathname); }

  // ── Event stream ─────────────────────────────────────────────────────────
  get stream() { return FakeEventSource.all[FakeEventSource.all.length - 1]; }
  get streams() { return FakeEventSource.all; }
  ready(data = {}) { this.stream.emit('ready', { ok: true, bootId: 'b1', seq: 1, oldestSeq: 1, gap: false, activeRuns: [], ...data }); }
  run(type, data = {}) { this.stream.emit('run', { runId: 'r1', sessionId: 'main', type, ...data }, 2); }

  // ── Owner ────────────────────────────────────────────────────────────────
  $(sel) { return this.document.querySelector(sel); }
  $$(sel) { return this.document.querySelectorAll(sel); }
  get screen() { return this.$('#view-body').textContent; }
  get toasts() { return this.$$('.toast').map((x) => x.textContent); }

  button(label, scope = this.document) {
    return scope.querySelectorAll('button').find((b) => b.textContent.trim() === label || b.title === label);
  }

  click(label, scope) {
    const b = this.button(label, scope);
    if (!b) throw new Error(`no button "${label}" on screen`);
    if (b.disabled) throw new Error(`button "${label}" is disabled`);
    b.click();
    return b;
  }

  type(el, text) {
    el.focus();
    el.value = text;
    el.dispatchEvent(new StubEvent('input', { bubbles: true }));
  }

  // The form field with this label.
  field(label) {
    const wrap = this.$$('.field').find((f) => f.querySelector('label') && f.querySelector('label').textContent === label);
    if (!wrap) throw new Error(`no field "${label}" on screen`);
    return wrap.querySelector('input, textarea, select');
  }

  async go(space, tab = '') {
    this.click(space, this.$('.sidebar'));
    if (tab) this.click(tab, this.$('.topbar-center'));
    await sleep(15);
  }

  async openChat(title) {
    this.$$('.thread-btn').find((b) => b.textContent === title).click();
    await sleep(15);
  }

  async send(text) {
    this.type(this.$('.grok-textarea'), text);
    this.click('Send');
    await sleep(10);
  }

  async dropFiles(el, files) {
    el.dispatchEvent(new StubEvent('drop', { bubbles: true, dataTransfer: { files } }));
    await sleep(25);
  }
}
