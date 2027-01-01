// Zero-dependency HTTP & resilient SSE client (WebView 86+ safe, uses AbortController timers)
import { t } from './i18n.js';

export function isAbortError(err) {
  return Boolean(err && err.name === 'AbortError');
}

// Error with the HTTP status and the parsed body, so callers can react to specific answers.
function httpError(status, data) {
  const raw = data && typeof data.raw === 'string' ? data.raw.trim() : '';
  const plain = raw && raw.length < 400 && raw[0] !== '<' ? raw : '';
  const err = new Error((data && data.error) || plain || `HTTP ${status}`);
  err.status = status;
  err.code = (data && data.code) || '';
  err.data = data || {};
  return err;
}

export function showToast(message, isError = false) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = isError ? 'toast err' : 'toast';
  el.textContent = String(message || '');
  root.appendChild(el);
  setTimeout(() => {
    if (el.parentNode) el.parentNode.removeChild(el);
  }, 4200);
}

export async function apiFetch(path, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let onExtAbort = null;
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      onExtAbort = () => controller.abort();
      options.signal.addEventListener('abort', onExtAbort, { once: true });
    }
  }
  const method = (options.method || 'GET').toUpperCase();
  const headers = Object.assign({}, options.headers || {});
  if (method !== 'GET' && method !== 'HEAD') {
    headers['X-Nyx-CSRF'] = '1';
  }
  let body = options.body;

  if (body && typeof body === 'object' && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && !(body instanceof Uint8Array) && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }

  const notifyUnauth = (status) => {
    if (status === 401 && typeof path === 'string' && !path.startsWith('/api/v1/auth/') && !path.startsWith('/api/v1/share/') && !path.startsWith('/s/')) {
      window.dispatchEvent(new CustomEvent('nyx:unauthorized'));
    }
  };

  try {
    const resp = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body,
      signal: controller.signal
    });
    if (options.raw) {
      if (!resp.ok) {
        notifyUnauth(resp.status);
        throw httpError(resp.status, parseBody(await resp.text()));
      }
      return resp;
    }
    const json = parseBody(await resp.text());
    if (!resp.ok) {
      notifyUnauth(resp.status);
      throw httpError(resp.status, json);
    }
    return json;
  } catch (err) {
    if (timedOut && isAbortError(err)) {
      const late = new Error(t('err.timeout'));
      late.name = 'TimeoutError';
      throw late;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (options.signal && onExtAbort) {
      options.signal.removeEventListener('abort', onExtAbort);
    }
  }
}

function parseBody(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

// The server pings every 20 s. A stream that stays silent this long is dead even if the socket
// has not noticed yet (sleeping phone, switched network).
const SILENCE_MS = 65000;

export class NyxEventStream {
  constructor(onEvent, onState) {
    this.onEvent = onEvent;
    this.onState = onState;
    this.es = null;
    this.closed = false;
    this.retryTimer = null;
    this.backoff = 1000;
    this.lastEventId = '';
    this.bootId = '';
    this.readyCount = 0;
    this.silenceTimer = null;

    this._onOnline = () => { if (!this.closed) this.connect(); };
    this._onOffline = () => { this._drop('offline'); };
    window.addEventListener('online', this._onOnline);
    window.addEventListener('offline', this._onOffline);
  }

  connect() {
    if (this.closed) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this._drop('offline');
      return;
    }
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    clearTimeout(this.retryTimer);
    this.onState('reconnecting');

    const query = [];
    if (this.lastEventId) query.push(`since=${encodeURIComponent(this.lastEventId)}`);
    if (this.bootId) query.push(`boot=${encodeURIComponent(this.bootId)}`);
    const url = query.length > 0 ? `/api/v1/events?${query.join('&')}` : '/api/v1/events';
    const es = new EventSource(url, { withCredentials: true });
    this.es = es;

    const bind = (type) => {
      es.addEventListener(type, (ev) => {
        if (this.es !== es) return;
        this._heard();
        if (ev.lastEventId) this.lastEventId = ev.lastEventId;
        try {
          const data = JSON.parse(ev.data || '{}');
          this.onEvent(type, data);
        } catch {
          // ignore malformed event
        }
      });
    };

    es.addEventListener('ready', (ev) => {
      if (this.es !== es) return;
      this._heard();
      this.backoff = 1000;
      let info = {};
      try {
        info = JSON.parse(ev.data || '{}') || {};
      } catch {
        // an older server may send a bare ready event
      }
      const sentSince = this.lastEventId !== '';
      const otherBoot = Boolean(this.bootId && info.bootId && info.bootId !== this.bootId);
      const gap = Boolean(info.gap) || otherBoot;
      if (info.bootId) this.bootId = info.bootId;
      // Without a replay the stream continues from the server's newest event. With one, the
      // replayed frames move lastEventId forward themselves.
      if ((gap || !sentSince) && info.seq !== undefined) this.lastEventId = String(info.seq);
      const reconnected = this.readyCount > 0;
      this.readyCount += 1;
      this.onState('online');
      this.onEvent('ready', {
        activeRuns: Array.isArray(info.activeRuns) ? info.activeRuns : null,
        gap,
        otherBoot,
        reconnected,
        resync: reconnected || gap
      });
    });
    es.addEventListener('ping', () => {
      if (this.es === es) this._heard();
    });
    this._heard();
    bind('run');
    bind('approval');
    bind('approval-resolved');
    bind('sentinel-approval');
    bind('workspace-grant');
    bind('browser-state');
    bind('browser-frame');
    bind('skydive-device');
    bind('skydive-frame');
    bind('skydive-annotation');
    bind('skydive-halted');
    bind('skydive-action');
    bind('pulse-update');
    bind('cairn-project');
    bind('cairn-activity');
    bind('coding-job');
    bind('coding-activity');
    bind('plan-updated');
    bind('plan-signin');

    es.onerror = () => {
      if (this.es !== es) return;
      this._drop('reconnecting');
      if (!this.closed && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        const wait = Math.min(this.backoff, 15000);
        this.backoff = Math.min(this.backoff * 2, 15000);
        this.retryTimer = setTimeout(() => this.connect(), wait);
      }
    };
  }

  _heard() {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      if (!this.closed) this.connect();
    }, SILENCE_MS);
  }

  _drop(state) {
    clearTimeout(this.silenceTimer);
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.onState(state);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this._drop('offline');
    window.removeEventListener('online', this._onOnline);
    window.removeEventListener('offline', this._onOffline);
  }
}
