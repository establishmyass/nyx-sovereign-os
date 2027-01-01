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

  invalidate(key) {
    this._ts.set(key, 0);
  }

  clear() {
    for (const ctrl of this._inflight.values()) {
      try { ctrl.abort(); } catch {}
    }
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

  // Returns cached data immediately if present, and revalidates in background when stale or forced.
  // Cancels any previous in-flight request for the same key.
  async swr(key, fetcher, opts = {}) {
    const maxAgeMs = opts.maxAgeMs ?? 15000;
    const force = Boolean(opts.force);
    const hasCached = this.has(key);
    const stale = force || !hasCached || this.ageMs(key) >= maxAgeMs;

    const runFetch = async () => {
      const prev = this._inflight.get(key);
      if (prev) {
        try { prev.abort(); } catch {}
      }
      const ctrl = new AbortController();
      this._inflight.set(key, ctrl);
      try {
        const fresh = await fetcher(ctrl.signal);
        if (this._inflight.get(key) === ctrl) {
          this._inflight.delete(key);
          this.set(key, fresh);
          if (typeof opts.onFresh === 'function') opts.onFresh(fresh);
        }
        return fresh;
      } catch (err) {
        if (this._inflight.get(key) === ctrl) {
          this._inflight.delete(key);
        }
        if (err && err.name === 'AbortError') return this.get(key);
        throw err;
      }
    };

    if (hasCached && !opts.waitFresh) {
      if (stale) {
        runFetch().catch(() => {});
      }
      return this.get(key);
    }
    return runFetch();
  }
}

export const clientStore = new ClientStore();
