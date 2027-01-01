// Zero-dependency HTTP & resilient SSE client (WebView 86+ safe, uses AbortController timers)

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
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
        const errText = await resp.text();
        throw new Error(extractErr(errText, resp.status));
      }
      return resp;
    }
    const text = await resp.text();
    let json = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
    }
    if (!resp.ok) {
      notifyUnauth(resp.status);
      throw new Error(json.error || `HTTP ${resp.status}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
    if (options.signal && onExtAbort) {
      options.signal.removeEventListener('abort', onExtAbort);
    }
  }
}

function extractErr(text, status) {
  try {
    const obj = JSON.parse(text);
    if (obj && obj.error) return obj.error;
  } catch {
    // ignore
  }
  return text || `HTTP ${status}`;
}

export class NyxEventStream {
  constructor(onEvent, onState) {
    this.onEvent = onEvent;
    this.onState = onState;
    this.es = null;
    this.closed = false;
    this.retryTimer = null;
    this.backoff = 1000;
    this.lastEventId = '';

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

    const url = this.lastEventId
      ? `/api/v1/events?since=${encodeURIComponent(this.lastEventId)}`
      : '/api/v1/events';
    const es = new EventSource(url, { withCredentials: true });
    this.es = es;

    const bind = (type) => {
      es.addEventListener(type, (ev) => {
        if (ev.lastEventId) this.lastEventId = ev.lastEventId;
        try {
          const data = JSON.parse(ev.data || '{}');
          this.onEvent(type, data);
        } catch {
          // ignore malformed event
        }
      });
    };

    es.addEventListener('ready', () => {
      this.backoff = 1000;
      this.onState('online');
    });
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
    bind('pulse-update');
    bind('cairn-project');
    bind('cairn-activity');
    bind('coding-job');
    bind('coding-activity');
    bind('plan-updated');
    bind('plan-signin');

    es.onerror = () => {
      this._drop('reconnecting');
      if (!this.closed && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        const wait = Math.min(this.backoff, 15000);
        this.backoff = Math.min(this.backoff * 2, 15000);
        this.retryTimer = setTimeout(() => this.connect(), wait);
      }
    };
  }

  _drop(state) {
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
