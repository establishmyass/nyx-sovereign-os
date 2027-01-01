// Normalized 0ms Reactive Client Store with Stale-While-Revalidate (SWR) & AbortController cancellation

class ClientStore {
  constructor() {
    this._data = new Map();
    this._ts = new Map();
    this._subs = new Map();
    this._inflight = new Map();
  }

  get(key, fallback = undefined) {
    return this._data.has(key) ? this._data.get(key) : fallback;
  }

  has(key) {
    return this._data.has(key);
  }

  ageMs(key) {
    const t = this._ts.get(key);
    return t ? (Date.now() - t) : Infinity;
  }

  set(key, value) {
    this._data.set(key, value);
    this._ts.set(key, Date.now());
    const set = this._subs.get(key);
    if (set) {
      for (const fn of set) {
        try {
          fn(value, key);
        } catch {
          // isolate subscriber errors
        }
      }
    }
    return value;
  }

  // Stores a value the server just confirmed. A read that started earlier could still carry the
  // old value, so it is cancelled.
  commit(key, value) {
    this._abort(key);
    return this.set(key, value);
  }

  invalidate(key) {
    this._ts.set(key, 0);
  }

  invalidateAll() {
    for (const key of this._ts.keys()) this._ts.set(key, 0);
  }

  delete(key) {
    this._abort(key);
    this._data.delete(key);
    this._ts.delete(key);
  }

  _abort(key) {
    const prev = this._inflight.get(key);
    if (!prev) return;
    this._inflight.delete(key);
    prev.ctrl.abort();
  }

  clear() {
    for (const { ctrl } of this._inflight.values()) ctrl.abort();
    this._inflight.clear();
    this._data.clear();
    this._ts.clear();
  }

  subscribe(key, fn) {
    if (!this._subs.has(key)) this._subs.set(key, new Set());
    this._subs.get(key).add(fn);
    return () => {
      const set = this._subs.get(key);
      if (set) set.delete(fn);
    };
  }

  hydrateBootstrap(boot) {
    if (!boot || typeof boot !== 'object') return;
    if (boot.auth) this.set('auth', boot.auth);
    if (boot.preferences) this.set('preferences', boot.preferences);
    if (Array.isArray(boot.sessions)) this.set('sessions', boot.sessions);
    if (boot.activeSession && boot.activeSession.id) {
      this.set(`session:${boot.activeSession.id}`, boot.activeSession);
    }
    if (boot.router || boot.providers || boot.plans) {
      const r = boot.router || {};
      this.set('models', {
        providers: boot.providers || [],
        plans: boot.plans || [],
        config: r.config || {},
        resolvedRoute: r.resolvedRoute || '',
        ledger: r.ledger || {}
      });
    }
    if (Array.isArray(boot.plans)) this.set('plans', { plans: boot.plans });
    if (boot.sentinelPolicy) {
      this.set('sentinelPolicy', boot.sentinelPolicy);
      const existingWs = this.get('workspace:main') || {};
      this.set('workspace:main', { ...existingWs, policy: boot.sentinelPolicy });
    }
    if (boot.outboundPolicy) {
      this.set('outbound', { policy: boot.outboundPolicy });
    }
    if (Array.isArray(boot.approvals)) {
      this.set('approvals', { approvals: boot.approvals });
    }
    if (boot.browser) {
      this.set('browser', boot.browser);
    }
  }

  // Returns cached data at once and revalidates in the background when it is stale. Subscribers of
  // the key are told when the fresh value lands. With `force` (or `waitFresh`) the caller gets the
  // fresh network value, or the error, and never the old cache.
  async swr(key, fetcher, opts = {}) {
    const maxAgeMs = opts.maxAgeMs ?? 15000;
    const waitFresh = Boolean(opts.force || opts.waitFresh);
    const hasCached = this.has(key);
    const stale = waitFresh || !hasCached || this.ageMs(key) >= maxAgeMs;

    if (hasCached && !waitFresh) {
      if (stale) this._fetch(key, fetcher, opts).catch(() => {});
      return this.get(key);
    }
    return this._fetch(key, fetcher, opts);
  }

  _fetch(key, fetcher, opts) {
    this._abort(key);
    const entry = { ctrl: new AbortController(), promise: null };
    this._inflight.set(key, entry);
    entry.promise = (async () => {
      let fresh;
      try {
        fresh = await fetcher(entry.ctrl.signal);
      } catch (err) {
        if (this._inflight.get(key) === entry) {
          this._inflight.delete(key);
          throw err;
        }
        return this._superseded(key);
      }
      if (this._inflight.get(key) !== entry) return this._superseded(key);
      this._inflight.delete(key);
      this.set(key, fresh);
      if (typeof opts.onFresh === 'function') opts.onFresh(fresh);
      return fresh;
    })();
    return entry.promise;
  }

  // A cancelled read resolves with whatever replaced it.
  _superseded(key) {
    const next = this._inflight.get(key);
    return next ? next.promise : this.get(key);
  }
}

export const clientStore = new ClientStore();
