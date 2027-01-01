// Grok + Muse + Hermes Conversational Canvas for Nyx v8.0
import { apiFetch, isAbortError, showToast } from './api.js';
import { signApprovalProof } from './auth.js';
import { clientStore } from './client-store.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { copyText, renderMarkdown } from './markdown.js';
import { routesForSwitch, saveModelConfig } from './model-config.js';
import { pulseOrbDone } from './orb.js';
import { consumeIncomingDraft, notifyNativeShell } from './shell-bridge.js';
import { reportDiscovery } from './plan-discovery.js';
import { createSigil } from './sigil.js';
import { runAction } from './view-life.js';

const MAX_IMAGES = 4;
const DRAFT_STASH_KEY = 'nyx.drafts';
const ALL_EFFORTS = ['', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];

function stageTabForTool(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('browser_')) return 'browser';
  if (n.startsWith('cairn_')) return 'cairn';
  if (n.startsWith('coding_') || n === 'apply_patch' || n.startsWith('sandbox_')) return 'patch';
  if (n.startsWith('skydive_')) return 'screen';
  return '';
}

async function fileToScaledImageBlock(file) {
  const bmp = await createImageBitmap(file);
  const maxDim = 1568;
  let w = bmp.width;
  let h = bmp.height;
  if (w > maxDim || h > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  if (typeof bmp.close === 'function') bmp.close();
  const usePng = file.type === 'image/png' && w * h <= 512 * 512;
  const mimeType = usePng ? 'image/png' : 'image/jpeg';
  const dataUrl = canvas.toDataURL(mimeType, 0.85);
  const b64 = dataUrl.split(',')[1] || '';
  return {
    mimeType,
    dataB64: b64,
    previewUrl: dataUrl,
    name: file.name || `image.${usePng ? 'png' : 'jpg'}`
  };
}

function greetingKey() {
  const h = new Date().getHours();
  if (h < 12) return 'cmd.greetMorning';
  if (h < 18) return 'cmd.greetAfternoon';
  return 'cmd.greetEvening';
}

function shortRouteLabel(route, plans) {
  if (!route) return t('cmd.modelDefault');
  const parts = String(route).split('/');
  const prov = parts[0] || '';
  const mod = parts.slice(1).join('/');
  const planMatch = (plans || []).find((p) => p.routeProvider === prov);
  if (planMatch) {
    return !mod || mod === 'default' ? planMatch.label : `${planMatch.label} · ${mod}`;
  }
  return mod || route;
}

function effortI18nKey(eff) {
  switch (String(eff || '').toLowerCase()) {
    case 'none': return 'cmd.effortNone';
    case 'low': return 'cmd.effortLow';
    case 'medium': return 'cmd.effortMedium';
    case 'high': return 'cmd.effortHigh';
    case 'xhigh': return 'cmd.effortXHigh';
    case 'max': return 'cmd.effortMax';
    default: return 'cmd.effortAuto';
  }
}

function normalizeEffort(eff) {
  const v = String(eff || '').trim().toLowerCase();
  if (v === 'off' || v === 'disabled' || v === 'minimal') return 'none';
  return ALL_EFFORTS.includes(v) ? v : '';
}

function differs(a, b) {
  return a !== b && JSON.stringify(a) !== JSON.stringify(b);
}

function emptySession(id) {
  return { id, messages: [], activePlan: null };
}

function visibleMessages(sess) {
  return ((sess && sess.messages) || []).filter((m) => m.role === 'user' || m.role === 'assistant');
}

function countUserMessages(sess) {
  return visibleMessages(sess).filter((m) => m.role === 'user').length;
}

// The assistant messages that answer the newest user message.
function latestReply(sess) {
  const msgs = visibleMessages(sess);
  let i = msgs.length;
  while (i > 0 && msgs[i - 1].role === 'assistant') i -= 1;
  return msgs.slice(i);
}

function newDraft(runId = null, routeUsed = '') {
  return { role: 'assistant', content: '', thinking: '', tools: [], routeUsed, runId };
}

// A run streams one continuous draft while the server saves it step by step. This returns the part
// of the draft that is not in the saved messages yet, so nothing is shown twice.
function unsavedPart(draft, sess) {
  let content = draft.content;
  let thinking = draft.thinking;
  let savedTools = 0;
  for (const m of latestReply(sess)) {
    if (m.content && content.startsWith(m.content)) content = content.slice(m.content.length);
    if (m.thinking && thinking.startsWith(m.thinking)) thinking = thinking.slice(m.thinking.length);
    savedTools += (m.toolCalls || []).length;
  }
  return { ...draft, content, thinking, tools: draft.tools.slice(savedTools) };
}

function planStepStatus(step) {
  const known = ['pending', 'in_progress', 'done', 'failed', 'skipped'];
  return known.includes(step.status) ? step.status : 'pending';
}

export class CommanderView {
  constructor(app) {
    this.app = app;
    this.sessionId = 'main';
    this.session = { id: 'main', messages: [], activePlan: null };
    this.approvals = [];
    this.workspace = null;
    this.modelsData = null;
    this.plans = [];
    this.mode = 'fast';
    this.effort = '';
    this.runsBySession = new Map();
    this.finishedRuns = new Set(); // run ids that ended, so late answers cannot revive them
    this.composers = new Map(); // session id -> unsent text, images and attachments
    this.restoreDrafts();
    this.dragActive = false;
    this.pendingDraftText = '';
    this.drawerOpen = false;
    this.openPopover = null; // 'plus' | 'model' | 'effort' | 'autonomy' | null
    this.syncingModels = false;
    this.modelFilter = '';
    this.root = null;
    this._streamRaf = 0;
    this._ta = null;
    this._attachInput = null;
    this._subs = [];
    this._renderQueued = false;
    this._composing = false;
    this._renderAfterCompose = false;
    this._renderedSession = '';
    this._pendingEffort = null;
    this._deciding = new Set();
    clientStore.subscribe('approvals', (resp) => {
      const next = (resp && resp.approvals) || [];
      const changed = differs(this.approvals, next);
      this.approvals = next;
      this.syncSigil();
      if (changed) this.scheduleRender();
    });
    this._onDocClick = (ev) => {
      if (this.openPopover && ev.target && ev.target.closest && !ev.target.closest('.composer-shell')) {
        this.openPopover = null;
        this.render();
      }
    };
  }

  isMounted() {
    return Boolean(this.root && this.root.isConnected);
  }

  sessionRun(id = this.sessionId) {
    const key = id || 'main';
    if (!this.runsBySession.has(key)) {
      this.runsBySession.set(key, {
        runId: null,
        sending: false,
        endedWhileSending: false,
        unsettled: false,
        streamDraft: null,
        pendingUser: null, // sent, but not yet in the saved session
        lastTurn: null, // what Retry sends again
        lastError: ''
      });
    }
    return this.runsBySession.get(key);
  }

  // Forgets everything held for a deleted chat.
  clearSessionRun(id) {
    if (!id) return;
    const st = this.runsBySession.get(id);
    if (st && st.runId) this._markFinished(st.runId);
    this.runsBySession.delete(id);
    this.composers.delete(id);
  }

  resetAll() {
    this.runsBySession.clear();
    this.composers.clear();
    this.pendingDraftText = '';
    try {
      sessionStorage.removeItem(DRAFT_STASH_KEY);
    } catch {
      // storage unavailable
    }
  }

  composer(id = this.sessionId) {
    const key = id || 'main';
    if (!this.composers.has(key)) {
      this.composers.set(key, { text: '', images: [], attachments: [], uploading: 0 });
    }
    return this.composers.get(key);
  }

  // Keeps unsent drafts across a reload of this tab. Returns false when images did not fit.
  stashDrafts() {
    const rows = [];
    for (const [id, c] of this.composers) {
      if (c.text.trim() || c.images.length > 0 || c.attachments.length > 0) {
        rows.push([id, { text: c.text, images: c.images, attachments: c.attachments }]);
      }
    }
    try {
      if (rows.length === 0) {
        sessionStorage.removeItem(DRAFT_STASH_KEY);
        return true;
      }
      sessionStorage.setItem(DRAFT_STASH_KEY, JSON.stringify(rows));
      return true;
    } catch {
      const hadImages = rows.some(([, c]) => c.images.length > 0);
      try {
        sessionStorage.setItem(DRAFT_STASH_KEY, JSON.stringify(rows.map(([id, c]) => [id, { ...c, images: [] }])));
        return !hadImages;
      } catch {
        return rows.length === 0;
      }
    }
  }

  restoreDrafts() {
    try {
      const raw = sessionStorage.getItem(DRAFT_STASH_KEY);
      if (!raw) return;
      sessionStorage.removeItem(DRAFT_STASH_KEY);
      for (const [id, c] of JSON.parse(raw)) {
        this.composers.set(id, {
          text: String(c.text || ''),
          images: Array.isArray(c.images) ? c.images : [],
          attachments: Array.isArray(c.attachments) ? c.attachments : [],
          uploading: 0
        });
      }
    } catch {
      // nothing usable was stashed
    }
  }

  setSession(id) {
    const next = id || 'main';
    if (next !== this.sessionId) {
      this.sessionId = next;
      this.openPopover = null;
      if (this.root) this._watch();
    }
  }

  // Follows the store while mounted, so a background refresh repaints what it changed.
  _watch() {
    this._unwatch();
    const sid = this.sessionId;
    const on = (key, apply) => {
      this._subs.push(clientStore.subscribe(key, (val) => {
        if (apply(val)) this.scheduleRender();
      }));
    };
    on(`session:${sid}`, (val) => {
      const st = this.sessionRun(sid);
      const before = `${st.runId}|${Boolean(st.pendingUser)}`;
      const changed = differs(this.session, val);
      this.session = val || emptySession(sid);
      this._reconcileUser(st, this.session);
      this.adoptRuns(this.session);
      return changed || before !== `${st.runId}|${Boolean(st.pendingUser)}`;
    });
    on(`workspace:${sid}`, (val) => {
      const changed = differs(this.workspace, val);
      this.workspace = val || null;
      return changed;
    });
    on('models', (val) => {
      const changed = differs(this.modelsData, val);
      this._applyModels(val);
      return changed;
    });
    on('plans', (val) => {
      const next = (val && val.plans) || [];
      const changed = differs(this.plans, next);
      this.plans = next;
      return changed;
    });
  }

  _unwatch() {
    for (const off of this._subs) off();
    this._subs = [];
  }

  _applyModels(data) {
    this.modelsData = data || null;
    if (data && data.config && this._pendingEffort === null) {
      this.effort = normalizeEffort(data.config.reasoningEffort);
    }
  }

  scheduleRender() {
    if (this._renderQueued) return;
    this._renderQueued = true;
    Promise.resolve().then(() => {
      this._renderQueued = false;
      if (this.isMounted()) this.render();
    });
  }

  _isVisible(sid) {
    return this.isMounted() && sid === this.sessionId;
  }

  toggleDrawer() {
    this.drawerOpen = !this.drawerOpen;
    this.render();
  }

  unmount() {
    document.removeEventListener('click', this._onDocClick);
    if (this._streamRaf) {
      cancelAnimationFrame(this._streamRaf);
      this._streamRaf = 0;
    }
    this._unwatch();
    this._composing = false;
    this._ta = null;
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    document.removeEventListener('click', this._onDocClick);
    document.addEventListener('click', this._onDocClick);
    const shared = consumeIncomingDraft();
    if (shared) this.pendingDraftText = shared;
    this._watch();
    // 0ms immediate paint from clientStore bootstrap/cache before silent background revalidation!
    this._hydrateFromStore();
    this.render();
    const sid = this.sessionId;
    if (this.sessionRun(sid).unsettled) await this._settle(sid);
    await this.reload();
    if (this._isVisible(sid)) this.render();
  }

  _hydrateFromStore() {
    this.session = clientStore.get(`session:${this.sessionId}`) || emptySession(this.sessionId);
    const cachedApps = clientStore.get('approvals');
    if (cachedApps) this.approvals = cachedApps.approvals || [];
    this.workspace = clientStore.get(`workspace:${this.sessionId}`) || clientStore.get('workspace:main') || null;
    const cachedMods = clientStore.get('models');
    if (cachedMods) this._applyModels(cachedMods);
    const cachedPlans = clientStore.get('plans');
    if (cachedPlans) this.plans = cachedPlans.plans || [];
    this.syncSigil();
  }

  // Revalidates everything this view shows. With `force` it resolves once fresh data is on hand.
  async reload(force = false) {
    const sid = this.sessionId;
    const reads = [
      [`session:${sid}`, `/api/v1/sessions?id=${encodeURIComponent(sid)}`, 4000],
      ['approvals', '/api/v1/sentinel/approvals', 6000],
      [`workspace:${sid}`, `/api/v1/sentinel/workspace?sessionId=${encodeURIComponent(sid)}`, 12000],
      ['models', '/api/v1/models', 15000],
      ['plans', '/api/v1/plans', 15000]
    ];
    // Each read stands alone: one failing endpoint must not hide the others.
    let firstError = null;
    await Promise.all(reads.map(([key, url, maxAgeMs]) => (
      clientStore.swr(key, (signal) => apiFetch(url, { signal }), { maxAgeMs, force }).catch((err) => {
        if (!firstError && !isAbortError(err)) firstError = err;
      })
    )));
    if (firstError) showToast(firstError.message, true);
    if (sid === this.sessionId) this._hydrateFromStore();
  }

  // Reads the saved session from the server and drops a run the server no longer knows.
  async fetchSession(sid, { notListed = false } = {}) {
    const st = this.sessionRun(sid);
    const runBefore = st.runId;
    const fresh = await clientStore.swr(
      `session:${sid}`,
      (signal) => apiFetch(`/api/v1/sessions?id=${encodeURIComponent(sid)}`, { signal }),
      { force: true }
    );
    if (this.runsBySession.get(sid) !== st) return fresh;
    this._reconcileUser(st, fresh);
    if (runBefore && st.runId === runBefore) {
      const ids = fresh && fresh.activeRunIds;
      const gone = Array.isArray(ids) ? !ids.includes(runBefore) : notListed;
      if (gone) {
        this._markFinished(runBefore);
        st.runId = null;
        this._dropSavedDraft(st, fresh);
        st.pendingUser = null;
        this.syncSigil();
        if (this._isVisible(sid)) this.render();
      }
    }
    return fresh;
  }

  _markFinished(runId) {
    if (!runId) return;
    this.finishedRuns.add(runId);
    if (this.finishedRuns.size > 400) {
      this.finishedRuns.delete(this.finishedRuns.values().next().value);
    }
  }

  _reconcileUser(st, sess) {
    const mine = st.pendingUser;
    if (!mine || !sess) return;
    const users = visibleMessages(sess).filter((m) => m.role === 'user');
    const last = users[users.length - 1];
    const saved = mine.base === null ? Boolean(last && last.content === mine.content) : users.length > mine.base;
    if (saved) st.pendingUser = null;
  }

  // Picks up a run started elsewhere (another device, or this page before a reload).
  adoptRuns(sess) {
    if (!sess || !sess.id || !Array.isArray(sess.activeRunIds)) return;
    const live = sess.activeRunIds.filter((id) => !this.finishedRuns.has(id));
    if (live.length > 0) this._adoptRun(sess.id, live[live.length - 1]);
  }

  _adoptRun(sid, runId) {
    const st = this.sessionRun(sid);
    if (st.runId) return;
    st.runId = runId;
    st.unsettled = false;
    if (!st.streamDraft || (st.streamDraft.runId && st.streamDraft.runId !== runId)) {
      st.streamDraft = newDraft(runId);
    }
    st.streamDraft.runId = runId;
    this.syncSigil();
  }

  // Removes the streamed draft once the saved session shows the same reply.
  _dropSavedDraft(st, sess) {
    const draft = st.streamDraft;
    if (!draft) return;
    const reply = latestReply(sess);
    const last = reply[reply.length - 1];
    const rest = unsavedPart(draft, sess);
    const empty = !rest.content && !rest.thinking;
    const saved = Boolean(last) && (!st.lastError || last.interrupted);
    if (empty || saved) st.streamDraft = null;
  }

  // Swaps the finished draft for the saved reply. Until the server has answered, the draft stays.
  async _settle(sid) {
    const st = this.sessionRun(sid);
    if (sid !== this.sessionId && !clientStore.has(`session:${sid}`)) {
      // Nothing on screen or cached for this chat: opening it reads it from the server.
      st.streamDraft = null;
      st.pendingUser = null;
      return;
    }
    st.unsettled = true;
    const draft = st.streamDraft;
    let fresh;
    try {
      fresh = await this.fetchSession(sid);
    } catch (err) {
      if (this._isVisible(sid) && !isAbortError(err)) showToast(err.message, true);
      return;
    }
    if (!fresh || this.runsBySession.get(sid) !== st || st.runId || st.sending) return;
    st.unsettled = false;
    if (st.streamDraft === draft) this._dropSavedDraft(st, fresh);
    if (!st.lastError) st.pendingUser = null;
    if (this._isVisible(sid)) this.render();
  }

  // The event stream is (back) online. Whatever happened while it was away is read from the server.
  onReady(info) {
    const listed = info.activeRuns ? new Set(info.activeRuns.map((r) => r.runId)) : null;
    for (const r of info.activeRuns || []) {
      if (r.runId && r.sessionId && !this.finishedRuns.has(r.runId)) this._adoptRun(r.sessionId, r.runId);
    }
    for (const [sid, st] of Array.from(this.runsBySession)) {
      if (st.unsettled) {
        this._settle(sid);
      } else if (st.runId) {
        const missing = Boolean(listed && !listed.has(st.runId));
        if (info.gap && st.streamDraft && st.streamDraft.content) st.streamDraft.content += '\n\n[…]\n\n';
        // The list may be older than a run that was just started, so the session has the last word.
        if (missing || (info.resync && sid !== this.sessionId)) {
          this.fetchSession(sid, { notListed: missing }).catch(() => {});
        }
      }
    }
    const own = this.sessionRun(this.sessionId);
    const ownMissing = Boolean(own.runId && listed && !listed.has(own.runId));
    if (info.resync && !ownMissing && !own.unsettled) {
      if (this.isMounted()) this.fetchSession(this.sessionId).catch(() => {});
      else clientStore.invalidate(`session:${this.sessionId}`);
    }
    this.scheduleRender();
  }

  hasConfiguredAI() {
    if (this.plans.some((p) => p.signedIn)) return true;
    const provs = (this.modelsData && this.modelsData.providers) || [];
    if (provs.some((p) => !p.local && p.configured)) return true;
    const activeRoute = (this.modelsData && this.modelsData.config && this.modelsData.config.routes && this.modelsData.config.routes.executor) || '';
    return activeRoute.startsWith('local/');
  }

  activeRoute() {
    if (this.modelsData && this.modelsData.resolvedRoute) return this.modelsData.resolvedRoute;
    return (this.modelsData && this.modelsData.config && this.modelsData.config.routes && this.modelsData.config.routes.executor) || '';
  }

  supportedEffortsForActiveRoute() {
    const route = this.activeRoute();
    const parts = String(route || '').split('/');
    const prov = parts[0] || '';
    const mod = parts.slice(1).join('/');
    const pl = this.plans.find((p) => p.routeProvider === prov);
    if (pl) {
      const details = Array.isArray(pl.modelDetails) ? pl.modelDetails : [];
      const match = details.find((d) => d.id === mod) || (mod === 'default' ? details[0] : null);
      const raw = (match && Array.isArray(match.supportedEfforts) && match.supportedEfforts.length > 0)
        ? match.supportedEfforts
        : ((Array.isArray(pl.supportedEfforts) && pl.supportedEfforts.length > 0)
          ? pl.supportedEfforts
          : ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
      const list = [''];
      for (const e of raw) {
        const n = normalizeEffort(e);
        if (n && !list.includes(n)) list.push(n);
      }
      return { efforts: list, defaultEffort: (match && normalizeEffort(match.defaultEffort)) || '' };
    }
    return { efforts: ALL_EFFORTS.slice(), defaultEffort: '' };
  }

  syncSigil() {
    const curRun = this.sessionRun(this.sessionId);
    let anyActive = Boolean(curRun && (curRun.runId || curRun.sending));
    if (!anyActive) {
      for (const st of this.runsBySession.values()) {
        if (st.runId) { anyActive = true; break; }
      }
    }
    if (this.approvals.length > 0) this.app.setGlobalSigilState('alert');
    else if (anyActive) this.app.setGlobalSigilState('thinking');
    else this.app.setGlobalSigilState('idle');
  }

  onSSE(type, data) {
    if (type === 'approval' || type === 'sentinel-approval') {
      // The app refreshes the shared approvals list; this view repaints through its subscription.
      const tool = data && (data.toolName || data.tool);
      notifyNativeShell('Nyx', tool ? `${t('notify.approvalFor')}: ${tool}` : t('notify.approval'));
      return;
    }
    if (type === 'workspace-grant') {
      clientStore.invalidate(`workspace:${this.sessionId}`);
      if (this.isMounted()) this._refreshWorkspace().catch(() => {});
      return;
    }
    if (type === 'plan-updated') {
      if (this.isMounted()) this._refreshModels().catch(() => {});
      return;
    }
    if (type !== 'run' || !data) return;
    if (data.runId && this.finishedRuns.has(data.runId)) return;

    const sid = data.sessionId || this.sessionId;
    const st = this.sessionRun(sid);
    const visible = this._isVisible(sid);

    if (data.type === 'done' || data.type === 'error') {
      this._onRunEnded(sid, st, data);
      return;
    }

    if (!st.streamDraft || (data.runId && st.streamDraft.runId && st.streamDraft.runId !== data.runId)) {
      st.streamDraft = newDraft(data.runId || null, data.routeUsed || '');
    }
    if (data.runId) {
      st.runId = data.runId;
      st.streamDraft.runId = data.runId;
      st.unsettled = false;
    }
    if (data.routeUsed) st.streamDraft.routeUsed = data.routeUsed;
    this.syncSigil();

    switch (data.type) {
      case 'thinking-delta':
        st.streamDraft.thinking += data.delta || '';
        break;
      case 'text-delta':
        st.streamDraft.content += data.delta || '';
        break;
      case 'tool-start':
        st.streamDraft.tools.push({ name: data.tool, done: false });
        break;
      case 'tool-end': {
        const last = st.streamDraft.tools.slice().reverse().find((x) => x.name === data.tool && !x.done);
        if (last) {
          last.done = true;
          last.ok = data.ok === true;
        }
        break;
      }
      case 'plan-updated':
        this._applyPlan(sid, data.plan);
        if (visible) this.scheduleRender();
        return;
      case 'notice':
        // For example: the provider does not support the chosen thinking effort.
        showToast(data.delta || '', true);
        return;
      default:
        return;
    }
    if (visible) this.ensureAndScheduleStreamUpdate();
  }

  _onRunEnded(sid, st, data) {
    this._markFinished(data.runId);
    // A late end of an older run must not stop the newer one.
    if (data.runId && st.runId && st.runId !== data.runId) return;
    const stopped = data.type === 'error' && data.error === 'stopped';
    st.runId = null;
    if (st.sending) st.endedWhileSending = true;
    if (data.type === 'done') {
      st.lastError = '';
      st.lastTurn = null;
      pulseOrbDone(true);
      notifyNativeShell('Nyx', t('notify.replyReady'));
    } else {
      st.lastError = stopped ? t('cmd.stopped') : (data.error || t('err.runFailed'));
      if (!stopped) {
        pulseOrbDone(false);
        showToast(st.lastError, true);
      }
    }
    this.syncSigil();
    if (this._isVisible(sid)) this.render();
    this._settle(sid);
  }

  // Plan events are complete snapshots. An older revision that arrives late is ignored.
  _applyPlan(sid, plan) {
    if (!plan) return;
    const key = `session:${sid}`;
    const sess = clientStore.get(key) || (sid === this.sessionId ? this.session : null);
    if (!sess) return;
    const cur = sess.activePlan;
    if (cur && cur.goal === plan.goal && Number(cur.revision || 0) > Number(plan.revision || 0)) return;
    const next = { ...sess, activePlan: plan };
    if (sid === this.sessionId) this.session = next;
    const fresh = clientStore.ageMs(key) < 4000;
    clientStore.set(key, next);
    if (!fresh) clientStore.invalidate(key);
  }

  _refreshModels() {
    return Promise.all([
      clientStore.swr('models', (signal) => apiFetch('/api/v1/models', { signal }), { force: true }),
      clientStore.swr('plans', (signal) => apiFetch('/api/v1/plans', { signal }), { force: true })
    ]);
  }

  _refreshWorkspace() {
    const sid = this.sessionId;
    return clientStore.swr(
      `workspace:${sid}`,
      (signal) => apiFetch(`/api/v1/sentinel/workspace?sessionId=${encodeURIComponent(sid)}`, { signal }),
      { force: true }
    );
  }

  ensureAndScheduleStreamUpdate() {
    if (!this.isMounted()) return;
    const liveRow = this.root.querySelector('[data-live-turn="1"]');
    if (!liveRow) {
      this.render();
      return;
    }
    if (this._streamRaf) return;
    this._streamRaf = requestAnimationFrame(() => {
      this._streamRaf = 0;
      this.updateStreamTurnDOM();
    });
  }

  updateStreamTurnDOM() {
    if (!this.isMounted()) return;
    const st = this.sessionRun(this.sessionId);
    const liveRow = this.root.querySelector('[data-live-turn="1"]');
    if (!st.streamDraft || !liveRow) return;
    const draft = unsavedPart(st.streamDraft, this.session);

    const scroll = this.root.querySelector('.chat-scroll');
    const wasNearBottom = !scroll || (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight) < 110;

    const contentEl = liveRow.querySelector('.turn-nyx-content');
    if (!contentEl) return;

    const toolList = draft.tools || [];
    if (draft.thinking || toolList.length > 0) {
      let det = contentEl.querySelector('.trace-pill');
      if (!det) {
        det = this.buildTracePill(draft, true);
        contentEl.insertBefore(det, contentEl.firstChild);
      } else {
        const sumLabel = det.querySelector('[data-trace-label="1"]');
        if (sumLabel) {
          sumLabel.textContent = toolList.length > 0
            ? `${t('cmd.traceWorking')} · ${toolList.length} ${t('cmd.traceSteps')}`
            : t('cmd.traceWorking');
        }
        const body = det.querySelector('.trace-body');
        if (body) {
          let toolsWrap = body.querySelector('[data-trace-tools="1"]');
          if (toolList.length > 0) {
            if (!toolsWrap) {
              toolsWrap = document.createElement('div');
              toolsWrap.className = 'row';
              toolsWrap.dataset.traceTools = '1';
              body.insertBefore(toolsWrap, body.firstChild);
            }
            toolsWrap.replaceChildren();
            for (const tl of toolList) {
              toolsWrap.appendChild(this._makeToolPill(tl));
            }
          }
          if (draft.thinking) {
            let th = body.querySelector('.trace-thinking');
            if (!th) {
              th = document.createElement('div');
              th.className = 'trace-thinking';
              body.appendChild(th);
            }
            th.textContent = draft.thinking;
          }
        }
      }
    }

    const proseHost = contentEl.querySelector('[data-live-prose="1"]');
    if (proseHost) {
      proseHost.replaceChildren(renderMarkdown(draft.content || '…'));
    }

    if (scroll && wasNearBottom) {
      scroll.scrollTop = scroll.scrollHeight;
    }
  }

  _makeToolPill(tl) {
    const stageTab = stageTabForTool(tl.name);
    const pill = document.createElement(stageTab ? 'button' : 'span');
    if (stageTab) {
      pill.type = 'button';
      pill.className = 'tool-pill clickable';
      pill.title = t('stage.open');
      pill.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.app.openStage(stageTab);
      });
    } else {
      pill.className = 'tool-pill';
    }
    pill.textContent = `${tl.done ? (tl.ok === false ? '!' : '✓') : '…'} ${tl.name}`;
    return pill;
  }

  buildTracePill(m, live) {
    const toolList = m.tools || (m.toolCalls || []).map((tc) => ({ name: tc.name, done: true, ok: true }));
    const det = document.createElement('details');
    det.className = `trace-pill${live ? ' live' : ''}`;
    if (live && !m.content) det.open = true;

    const sum = document.createElement('summary');
    sum.appendChild(icon('sparkles', 13));
    const lbl = document.createElement('span');
    lbl.dataset.traceLabel = '1';
    let label = live ? t('cmd.traceWorking') : t('cmd.traceDone');
    if (toolList.length > 0) {
      label = `${live ? t('cmd.traceWorking') : t('cmd.thinking')} · ${toolList.length} ${t('cmd.traceSteps')}`;
    }
    lbl.textContent = label;
    sum.appendChild(lbl);

    const body = document.createElement('div');
    body.className = 'trace-body';
    if (toolList.length > 0) {
      const pills = document.createElement('div');
      pills.className = 'row';
      pills.dataset.traceTools = '1';
      for (const tl of toolList) {
        pills.appendChild(this._makeToolPill(tl));
      }
      body.appendChild(pills);
    }
    if (m.thinking) {
      const th = document.createElement('div');
      th.className = 'trace-thinking';
      th.textContent = m.thinking;
      body.appendChild(th);
    }
    det.append(sum, body);
    return det;
  }

  render() {
    if (!this.root) return;
    if (this._composing) {
      // Rebuilding the composer now would cancel the owner's input method mid-word.
      this._renderAfterCompose = true;
      return;
    }
    const sameSession = this._renderedSession === this.sessionId;
    this._renderedSession = this.sessionId;
    const hadFocus = Boolean(this._ta) && document.activeElement === this._ta;
    const caret = hadFocus && sameSession ? [this._ta.selectionStart, this._ta.selectionEnd] : null;
    const oldScroll = sameSession ? this.root.querySelector('.chat-scroll') : null;
    // The position of a render from this same frame is not applied yet. Reading it back would say "at the top"
    // and pin the chat there, so its intention is carried over instead.
    let keepScroll = null;
    if (oldScroll && oldScroll._pendingScroll !== undefined) keepScroll = oldScroll._pendingScroll;
    else if (oldScroll && (oldScroll.scrollHeight - oldScroll.scrollTop - oldScroll.clientHeight) >= 110) keepScroll = oldScroll.scrollTop;
    const st = this.sessionRun(this.sessionId);

    const workspace = document.createElement('div');
    workspace.className = 'chat-workspace';

    const visibleMsgs = visibleMessages(this.session);
    if (st.pendingUser) visibleMsgs.push(st.pendingUser);
    const isEmpty = visibleMsgs.length === 0 && !st.streamDraft && !st.lastError;

    const stage = document.createElement('div');
    stage.className = `chat-stage${isEmpty ? ' is-empty' : ''}`;

    const composerEl = this.renderGrokComposer(st);

    if (isEmpty) {
      const hero = document.createElement('div');
      hero.className = 'empty-hero';
      hero.appendChild(createSigil(92, this.approvals.length > 0 ? 'attention' : 'idle'));

      const h1 = document.createElement('h1');
      h1.textContent = t(greetingKey());
      const sub = document.createElement('p');
      sub.textContent = t('cmd.welcomeSub');
      hero.append(h1, sub);
      stage.appendChild(hero);

      if (!this.hasConfiguredAI()) {
        stage.appendChild(this.renderSetupNudge());
      }
      if (this.approvals.length > 0) stage.appendChild(this.renderInlineApprovals());
      stage.appendChild(composerEl);
      stage.appendChild(this.renderStarterPills());
    } else {
      const scroll = document.createElement('div');
      scroll.className = 'chat-scroll';
      const inner = document.createElement('div');
      inner.className = 'chat-column-inner';
      for (const m of visibleMsgs) {
        inner.appendChild(this.renderTurn(m, false));
      }
      if (st.streamDraft) {
        const live = Boolean(st.runId || st.sending);
        const rest = unsavedPart(st.streamDraft, this.session);
        if (live || rest.content || rest.thinking) inner.appendChild(this.renderTurn(rest, live));
      }
      if (st.lastError) {
        inner.appendChild(this.renderErrorBanner(st));
      }
      scroll.appendChild(inner);
      stage.appendChild(scroll);

      if (!this.hasConfiguredAI()) {
        stage.appendChild(this.renderSetupNudge());
      }
      const planStrip = this.renderPlanStrip(st);
      if (planStrip) stage.appendChild(planStrip);
      if (this.approvals.length > 0) {
        stage.appendChild(this.renderInlineApprovals());
      }
      stage.appendChild(composerEl);

      scroll._pendingScroll = keepScroll;
      requestAnimationFrame(() => {
        delete scroll._pendingScroll;
        scroll.scrollTop = keepScroll === null ? scroll.scrollHeight : keepScroll;
      });
    }

    workspace.appendChild(stage);
    if (this.drawerOpen) {
      workspace.appendChild(this.renderContextDrawer());
    }

    this.root.replaceChildren(workspace);
    if (hadFocus && this._ta) {
      this._ta.focus();
      const end = this._ta.value.length;
      this._ta.selectionStart = caret ? caret[0] : end;
      this._ta.selectionEnd = caret ? caret[1] : end;
    }
  }

  renderErrorBanner(st) {
    const box = document.createElement('div');
    box.className = 'turn-error-banner';
    const msg = document.createElement('div');
    msg.className = 'turn-error-text';
    msg.textContent = st.lastError;
    const acts = document.createElement('div');
    acts.className = 'row';
    if (st.lastTurn) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-sm btn-primary';
      retryBtn.textContent = t('cmd.retry');
      retryBtn.addEventListener('click', () => this.sendTurn(this.sessionId, st.lastTurn));
      acts.appendChild(retryBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'btn btn-sm btn-ghost';
    dismissBtn.textContent = t('action.close');
    dismissBtn.addEventListener('click', () => {
      // A message that never reached the server goes back to the composer instead of vanishing.
      if (st.pendingUser && st.lastTurn) this._returnToComposer(this.sessionId, st.lastTurn);
      st.lastError = '';
      st.lastTurn = null;
      st.pendingUser = null;
      st.streamDraft = null;
      this.render();
    });
    acts.appendChild(dismissBtn);
    box.append(msg, acts);
    return box;
  }

  renderSetupNudge() {
    const nudge = document.createElement('div');
    nudge.className = 'setup-nudge';
    const txt = document.createElement('span');
    txt.textContent = t('cmd.setupNudge');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm btn-primary';
    btn.textContent = t('cmd.connectAi');
    btn.addEventListener('click', () => this.app.openSpace('settings', 'ai'));
    nudge.append(txt, btn);
    return nudge;
  }

  renderStarterPills() {
    const wrap = document.createElement('div');
    wrap.className = 'starter-pills';
    const starters = [
      t('cmd.chipMail'),
      t('cmd.chipDrive'),
      t('cmd.chipWeb'),
      t('cmd.chipCairn')
    ];
    for (const label of starters) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'prompt-chip';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        if (this._ta) {
          this._ta.value = label;
          this.composer().text = label;
          this.autoResizeTextarea(this._ta);
          this._ta.focus();
        }
      });
      wrap.appendChild(btn);
    }
    return wrap;
  }

  _renderTurnImage(im) {
    const data = im.dataB64 || im.data;
    const placeholder = () => {
      const chip = document.createElement('span');
      chip.className = 'attach-chip';
      chip.append(icon('paperclip', 12), document.createTextNode(im.name || t('cmd.imageAttached')));
      return chip;
    };
    if (!data && !im.blobId) return placeholder();
    const img = document.createElement('img');
    img.className = 'turn-img-thumb';
    img.alt = im.name || t('cmd.imageAttached');
    if (data) {
      img.src = `data:${im.mimeType || im.mediaType || 'image/jpeg'};base64,${data}`;
    } else {
      img.loading = 'lazy';
      img.addEventListener('error', () => img.replaceWith(placeholder()));
      img.src = `/api/v1/sessions/image?sessionId=${encodeURIComponent(this.sessionId)}&blobId=${encodeURIComponent(im.blobId)}`;
    }
    return img;
  }

  renderTurn(m, live) {
    if (m.role === 'user') {
      const u = document.createElement('div');
      u.className = 'turn-user';
      if (Array.isArray(m.images) && m.images.length > 0) {
        const imgsWrap = document.createElement('div');
        imgsWrap.className = 'turn-images';
        for (const im of m.images) {
          if (im) imgsWrap.appendChild(this._renderTurnImage(im));
        }
        u.appendChild(imgsWrap);
      }
      if (m.content) {
        const txt = document.createElement('div');
        txt.textContent = m.content;
        u.appendChild(txt);
      }
      return u;
    }

    const row = document.createElement('div');
    row.className = 'turn-nyx';
    if (live) row.dataset.liveTurn = '1';

    const avatar = document.createElement('div');
    avatar.className = 'turn-nyx-avatar';
    avatar.appendChild(createSigil(26, live ? 'thinking' : 'idle'));

    const content = document.createElement('div');
    content.className = 'turn-nyx-content';

    const toolList = m.tools || (m.toolCalls || []).map((tc) => ({ name: tc.name, done: true, ok: true }));
    if (m.thinking || toolList.length > 0) {
      content.appendChild(this.buildTracePill(m, live));
    }

    const proseHost = document.createElement('div');
    proseHost.dataset.liveProse = live ? '1' : '0';
    proseHost.appendChild(renderMarkdown(m.content || (live ? '…' : '')));
    content.appendChild(proseHost);

    if (!live) {
      const meta = document.createElement('div');
      meta.className = 'turn-meta';
      if (m.interrupted) {
        const mark = document.createElement('span');
        mark.className = 'turn-interrupted';
        mark.textContent = t('cmd.interrupted');
        content.appendChild(mark);
      }
      const parts = [];
      if (m.routeUsed) parts.push(shortRouteLabel(m.routeUsed, this.plans));
      if (m.costUsd) parts.push(`$${Number(m.costUsd).toFixed(4)}`);
      if (parts.length > 0) {
        const info = document.createElement('span');
        info.textContent = parts.join(' · ');
        meta.appendChild(info);
      }
      if (m.content) {
        const cpBtn = document.createElement('button');
        cpBtn.type = 'button';
        cpBtn.className = 'turn-copy-btn';
        cpBtn.title = t('action.copy');
        cpBtn.append(icon('copy', 12), document.createTextNode(t('action.copy')));
        cpBtn.addEventListener('click', () => copyText(m.content || ''));
        meta.appendChild(cpBtn);
      }
      content.appendChild(meta);
    }

    row.append(avatar, content);
    return row;
  }

  renderInlineApprovals() {
    const wrap = document.createElement('div');
    for (const app of this.approvals) {
      const box = document.createElement('div');
      box.className = 'inline-approval';

      const info = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = `${t('cmd.approvalsTitle')}: ${app.toolName || app.tool || t('cmd.approvalAction')}`;
      const detail = document.createElement('div');
      detail.className = 'muted approval-detail';
      detail.textContent = app.detail || app.summary || '';
      const why = document.createElement('div');
      why.className = 'muted';
      why.textContent = app.reason || '';
      info.append(strong, why, detail);

      const acts = document.createElement('div');
      acts.className = 'row';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'btn btn-sm btn-primary';
      okBtn.textContent = t('cmd.approve');
      okBtn.addEventListener('click', () => this.decideApproval(app, 'approved'));

      const noBtn = document.createElement('button');
      noBtn.type = 'button';
      noBtn.className = 'btn btn-sm btn-danger';
      noBtn.textContent = t('cmd.deny');
      noBtn.addEventListener('click', () => this.decideApproval(app, 'denied'));
      okBtn.disabled = this._deciding.has(app.code);
      noBtn.disabled = okBtn.disabled;

      acts.append(okBtn, noBtn);
      box.append(info, acts);
      wrap.appendChild(box);
    }
    return wrap;
  }

  async decideApproval(app, decision) {
    if (this._deciding.has(app.code)) return;
    this._deciding.add(app.code);
    this.render();
    try {
      let proof = null;
      if (decision === 'approved' && app.needsDevice) {
        proof = await signApprovalProof(app.code, app.argsSha3 || app.argsSha3_512 || '');
      }
      await apiFetch('/api/v1/sentinel/approvals/decide', {
        method: 'POST',
        body: { code: app.code, decision, proof }
      });
      const left = this.approvals.filter((x) => x.code !== app.code);
      clientStore.commit('approvals', { ...(clientStore.get('approvals') || {}), approvals: left });
    } catch (err) {
      showToast(err.message, true);
    } finally {
      this._deciding.delete(app.code);
      this.app.refreshBadges();
      this.render();
    }
  }

  autoResizeTextarea(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(210, Math.max(28, ta.scrollHeight))}px`;
  }

  async uploadChatAttachments(fileList) {
    if (!fileList || fileList.length === 0) return;
    // The files belong to the chat they were dropped on, even if the owner opens another one.
    const sid = this.sessionId;
    const comp = this.composer(sid);
    const repaint = () => {
      if (this._isVisible(sid)) this.render();
    };
    const nonImages = [];
    const imageFiles = [];
    for (const f of Array.from(fileList)) {
      if (f && typeof f.type === 'string' && /^image\/(png|jpeg|webp|gif)$/i.test(f.type)) {
        imageFiles.push(f);
      } else if (f) {
        nonImages.push(f);
      }
    }

    comp.uploading += 1;
    repaint();
    try {
      for (const imgFile of imageFiles) {
        if (comp.images.length >= MAX_IMAGES) {
          showToast(t('cmd.maxImages'), true);
          break;
        }
        try {
          const block = await fileToScaledImageBlock(imgFile);
          comp.images.push({ id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, ...block });
        } catch (err) {
          showToast(`${imgFile.name}: ${err.message}`, true);
        }
      }
      if (nonImages.length > 0) {
        try {
          await apiFetch('/api/v1/drive/mkdir', {
            method: 'POST',
            body: { path: '/Nyx-Shared', aiAccess: 'read-write' }
          });
        } catch {
          // already exists
        }
      }
      for (const file of nonImages) {
        const cleanName = String(file.name || 'file').replace(/[/\\]+/g, '_');
        const target = `/Nyx-Shared/${cleanName}`;
        try {
          await apiFetch(`/api/v1/drive/upload?path=${encodeURIComponent(target)}`, {
            method: 'POST',
            timeoutMs: 300000,
            headers: {
              'Content-Type': file.type || 'application/octet-stream'
            },
            body: file
          });
          if (!comp.attachments.some((a) => a.path === target)) {
            comp.attachments.push({ name: cleanName, path: target });
          }
        } catch (err) {
          showToast(`${cleanName}: ${err.message}`, true);
        }
      }
    } finally {
      comp.uploading -= 1;
      repaint();
    }
  }

  // Sends the text together with everything staged in this chat's composer.
  async sendPromptText(rawText) {
    const sid = this.sessionId;
    const st = this.sessionRun(sid);
    if (st.runId || st.sending) return;
    const comp = this.composer(sid);
    if (comp.uploading > 0) {
      showToast(t('cmd.waitUpload'), true);
      return;
    }
    const typed = String(rawText || '').trim();
    const images = comp.images.slice();
    const attachments = comp.attachments.slice();
    let text = typed;
    if (attachments.length > 0) {
      const prefix = attachments.map((a) => `[Attached file in Sovereign Drive: ${a.path}]`).join('\n');
      text = `${prefix}\n\n${typed || t('cmd.inspectFilesPrompt')}`;
    }
    if (!text && images.length === 0) return;
    if (!text) text = t('cmd.inspectImagesPrompt');
    comp.text = '';
    comp.images = [];
    comp.attachments = [];
    await this.sendTurn(sid, { text, images, typed, attachments });
  }

  _returnToComposer(sid, turn) {
    const comp = this.composer(sid);
    comp.text = [turn.typed, comp.text].filter(Boolean).join('\n\n');
    comp.images = turn.images.concat(comp.images).slice(0, MAX_IMAGES);
    comp.attachments = turn.attachments.concat(comp.attachments.filter((a) => !turn.attachments.some((b) => b.path === a.path)));
  }

  // The turn is kept until the run succeeds or the owner dismisses the error, so Retry sends the
  // same text and images again.
  async sendTurn(sid, turn) {
    const st = this.sessionRun(sid);
    if (!turn || st.runId || st.sending) return;
    const known = clientStore.get(`session:${sid}`);
    const images = turn.images.map((im) => ({ mimeType: im.mimeType, dataB64: im.dataB64, name: im.name || '' }));
    st.sending = true;
    st.endedWhileSending = false;
    st.unsettled = false;
    st.lastError = '';
    st.lastTurn = turn;
    st.streamDraft = newDraft();
    st.pendingUser = {
      role: 'user',
      content: turn.text,
      images,
      createdAt: Date.now(),
      base: known ? countUserMessages(known) : null // null: this chat's history is not loaded yet
    };
    this.openPopover = null;
    this.syncSigil();
    if (this._isVisible(sid)) this.render();
    try {
      const res = await apiFetch('/api/v1/chat', {
        method: 'POST',
        timeoutMs: 120000,
        body: { sessionId: sid, message: turn.text, mode: this.mode, effort: this.effort || '', images }
      });
      st.sending = false;
      // A short turn can end before this answer arrives. Only a run that is still going locks the chat.
      if (res.runId && !this.finishedRuns.has(res.runId) && !st.runId) {
        st.runId = res.runId;
        if (st.streamDraft) st.streamDraft.runId = res.runId;
      }
      this.app.refreshSessions().then(() => this.app.renderThreadListOnly());
    } catch (err) {
      st.sending = false;
      if (!st.runId && !st.endedWhileSending) await this._onSendFailed(sid, st, turn, err);
    }
    if (st.unsettled) this._settle(sid);
    this.syncSigil();
    if (this._isVisible(sid)) this.render();
  }

  async _onSendFailed(sid, st, turn, err) {
    st.streamDraft = null;
    if (err.status === 409) {
      // Another run owns this chat. Give the message back and follow that run.
      st.pendingUser = null;
      st.lastTurn = null;
      this._returnToComposer(sid, turn);
      const active = err.data && err.data.activeRunId;
      if (active && !this.finishedRuns.has(active)) this._adoptRun(sid, active);
      showToast(t('cmd.chatBusy'), true);
      this.fetchSession(sid).catch(() => {});
      return;
    }
    st.lastError = err.message || t('err.sendFailed');
    showToast(st.lastError, true);
    if (err.status) return;
    // No answer at all: the server may have accepted the message, so ask before offering a retry.
    try {
      const fresh = await this.fetchSession(sid);
      if (fresh && !st.pendingUser) {
        st.lastError = '';
        st.lastTurn = null;
        this.adoptRuns(fresh);
      }
    } catch {
      // still offline; the error and Retry stay
    }
  }

  async stopRun() {
    const sid = this.sessionId;
    const st = this.sessionRun(sid);
    const runId = st.runId;
    if (!runId) return;
    const res = await apiFetch(`/api/v1/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST' });
    if (res.stopped === false && st.runId === runId) {
      // The server has no such run any more, so its end event was missed.
      this._markFinished(runId);
      st.runId = null;
      this.syncSigil();
      if (this._isVisible(sid)) this.render();
      await this._settle(sid);
    }
  }

  renderGrokComposer(st) {
    const comp = this.composer(this.sessionId);
    const shell = document.createElement('div');
    shell.className = 'composer-shell';
    shell.dataset.ownState = '1';

    const capsule = document.createElement('div');
    capsule.className = `grok-composer${this.dragActive ? ' drag-active' : ''}`;
    capsule.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      if (!this.dragActive) {
        this.dragActive = true;
        capsule.classList.add('drag-active');
      }
    });
    capsule.addEventListener('dragleave', () => {
      this.dragActive = false;
      capsule.classList.remove('drag-active');
    });
    capsule.addEventListener('drop', (ev) => {
      ev.preventDefault();
      this.dragActive = false;
      capsule.classList.remove('drag-active');
      if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length > 0) {
        this.uploadChatAttachments(ev.dataTransfer.files);
      }
    });

    const fileIn = document.createElement('input');
    fileIn.type = 'file';
    fileIn.multiple = true;
    fileIn.hidden = true;
    fileIn.addEventListener('change', () => {
      this.uploadChatAttachments(fileIn.files);
      fileIn.value = '';
    });
    this._attachInput = fileIn;
    capsule.appendChild(fileIn);

    if (comp.images.length > 0 || comp.attachments.length > 0 || comp.uploading > 0) {
      const chipBar = document.createElement('div');
      chipBar.className = 'attach-chips';
      for (const im of comp.images) {
        const card = document.createElement('div');
        card.className = 'staged-img-card';
        const thumb = document.createElement('img');
        thumb.src = im.previewUrl;
        thumb.alt = im.name;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'staged-img-rm';
        rm.title = t('action.delete');
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          comp.images = comp.images.filter((x) => x.id !== im.id);
          this.render();
        });
        card.append(thumb, rm);
        chipBar.appendChild(card);
      }
      for (const att of comp.attachments) {
        const chip = document.createElement('span');
        chip.className = 'attach-chip';
        const nm = document.createElement('span');
        nm.textContent = att.name;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'attach-chip-rm';
        rm.title = t('action.delete');
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          comp.attachments = comp.attachments.filter((x) => x.path !== att.path);
          this.render();
        });
        chip.append(icon('paperclip', 12), nm, rm);
        chipBar.appendChild(chip);
      }
      if (comp.uploading > 0) {
        const up = document.createElement('span');
        up.className = 'attach-chip';
        up.textContent = t('cmd.uploadingFile');
        chipBar.appendChild(up);
      }
      capsule.appendChild(chipBar);
    }

    const ta = document.createElement('textarea');
    ta.className = 'grok-textarea';
    ta.rows = 1;
    ta.placeholder = t('cmd.placeholder');
    if (this.pendingDraftText) {
      comp.text = [comp.text.trim(), this.pendingDraftText].filter(Boolean).join('\n\n');
      this.pendingDraftText = '';
    }
    ta.value = comp.text;
    this._ta = ta;
    ta.addEventListener('input', () => {
      comp.text = ta.value;
      this.autoResizeTextarea(ta);
    });
    ta.addEventListener('compositionstart', () => { this._composing = true; });
    ta.addEventListener('compositionend', () => {
      this._composing = false;
      comp.text = ta.value;
      if (this._renderAfterCompose) {
        this._renderAfterCompose = false;
        // The final input event follows this one.
        setTimeout(() => {
          if (this.isMounted()) this.render();
        }, 0);
      }
    });
    ta.addEventListener('paste', (ev) => {
      const items = ev.clipboardData && ev.clipboardData.items;
      if (!items) return;
      const pastedFiles = [];
      for (const it of Array.from(items)) {
        if (it.kind === 'file') {
          const f = it.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
      if (pastedFiles.length > 0) {
        ev.preventDefault();
        this.uploadChatAttachments(pastedFiles);
      }
    });

    const submitMsg = async () => {
      comp.text = ta.value;
      await this.sendPromptText(comp.text);
    };

    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        submitMsg();
      }
    });

    const bar = document.createElement('div');
    bar.className = 'composer-bar';

    const left = document.createElement('div');
    left.className = 'composer-left';

    // + Quick Action Popover
    const plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.className = `pill-ctrl icon-only${this.openPopover === 'plus' ? ' active' : ''}`;
    plusBtn.title = t('action.add');
    plusBtn.appendChild(icon('plus', 16));
    plusBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.openPopover = this.openPopover === 'plus' ? null : 'plus';
      this.render();
    });

    // Fast / Plan Mode Pill
    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = `pill-ctrl${this.mode === 'plan' ? ' active' : ''}`;
    modeBtn.append(
      icon(this.mode === 'plan' ? 'sparkles' : 'bolt', 14),
      document.createTextNode(t(this.mode === 'plan' ? 'cmd.modePlan' : 'cmd.modeFast'))
    );
    modeBtn.addEventListener('click', () => {
      this.mode = this.mode === 'plan' ? 'fast' : 'plan';
      this.render();
    });

    // Model / Code Plan Switcher Pill
    const modelBtn = document.createElement('button');
    modelBtn.type = 'button';
    modelBtn.className = `pill-ctrl model-pill${this.openPopover === 'model' ? ' active' : ''}`;
    const modelLbl = document.createElement('span');
    modelLbl.className = 'pill-label-trunc';
    modelLbl.textContent = shortRouteLabel(this.activeRoute(), this.plans);
    modelBtn.append(modelLbl, icon('chevronDown', 13));
    modelBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.openPopover = this.openPopover === 'model' ? null : 'model';
      this.render();
    });

    // Thinking / Reasoning Effort Pill
    const effInfo = this.supportedEffortsForActiveRoute();
    const effortBtn = document.createElement('button');
    effortBtn.type = 'button';
    effortBtn.className = `pill-ctrl effort-pill${this.effort || this.openPopover === 'effort' ? ' active' : ''}`;
    effortBtn.title = t('cmd.effortTitle');
    const effText = this.effort
      ? t(effortI18nKey(this.effort))
      : (effInfo.defaultEffort ? `${t('cmd.effortAuto')} (${t(effortI18nKey(effInfo.defaultEffort))})` : t('cmd.effortAuto'));
    effortBtn.append(icon('brain', 14), document.createTextNode(effText), icon('chevronDown', 12));
    effortBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.openPopover = this.openPopover === 'effort' ? null : 'effort';
      this.render();
    });

    left.append(plusBtn, modeBtn, modelBtn, effortBtn);

    if (this.openPopover === 'plus') {
      left.appendChild(this.renderPlusPopover());
    } else if (this.openPopover === 'model') {
      left.appendChild(this.renderModelPopover());
    } else if (this.openPopover === 'effort') {
      left.appendChild(this.renderEffortPopover(effInfo));
    }

    const right = document.createElement('div');
    right.className = 'composer-right';

    // Autonomy Mode Pill (Ask First / Timed 1h-24h / 24/7 Unattended Autonomous)
    const pol = (this.workspace && this.workspace.policy) || { mode: 'ask' };
    const isAuto = pol.mode === 'autonomous' || pol.mode === 'window';
    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    autoBtn.className = `pill-ctrl${isAuto || this.openPopover === 'autonomy' ? ' active' : ''}`;
    autoBtn.title = t('cmd.workspaceTitle');
    const autoLabel = pol.mode === 'autonomous'
      ? t('cmd.auto247Short')
      : (pol.mode === 'window' ? t('cmd.workspaceActive') : t('cmd.autoAsk'));
    autoBtn.append(
      icon(isAuto ? 'unlock' : 'lock', 14),
      document.createTextNode(autoLabel),
      icon('chevronDown', 12)
    );
    autoBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.openPopover = this.openPopover === 'autonomy' ? null : 'autonomy';
      this.render();
    });
    right.appendChild(autoBtn);
    if (this.openPopover === 'autonomy') {
      right.appendChild(this.renderAutonomyPopover(pol));
    }

    // Circular Send / Stop Button
    if (st.runId) {
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'send-circle stop';
      stopBtn.title = t('cmd.stop');
      stopBtn.appendChild(icon('stop', 14));
      stopBtn.addEventListener('click', () => runAction(stopBtn, () => this.stopRun()));
      right.appendChild(stopBtn);
    } else {
      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'send-circle';
      sendBtn.title = t('cmd.send');
      sendBtn.appendChild(icon('send', 16));
      sendBtn.disabled = st.sending;
      sendBtn.addEventListener('click', submitMsg);
      right.appendChild(sendBtn);
    }

    bar.append(left, right);
    capsule.append(ta, bar);
    shell.appendChild(capsule);
    requestAnimationFrame(() => this.autoResizeTextarea(ta));
    return shell;
  }

  renderEffortPopover(effInfo) {
    const menu = document.createElement('div');
    menu.className = 'popover-menu';
    menu.style.minWidth = '230px';

    const hdr = document.createElement('div');
    hdr.className = 'popover-label';
    hdr.textContent = t('cmd.effortTitle');
    menu.appendChild(hdr);

    const applyEffort = async (val) => {
      const wanted = normalizeEffort(val);
      this.effort = wanted;
      this._pendingEffort = wanted;
      this.openPopover = null;
      this.render();
      try {
        await saveModelConfig({ reasoningEffort: wanted });
      } catch (err) {
        showToast(err.message, true);
      } finally {
        // A newer choice may already be on its way.
        if (this._pendingEffort === wanted) {
          this._pendingEffort = null;
          this._applyModels(clientStore.get('models'));
        }
        this.render();
      }
    };

    for (const eff of effInfo.efforts) {
      const b = document.createElement('button');
      b.type = 'button';
      const selected = this.effort === eff;
      b.className = `popover-item${selected ? ' selected' : ''}`;
      let label = t(effortI18nKey(eff));
      if (eff === '' && effInfo.defaultEffort) {
        label = `${label} · ${t(effortI18nKey(effInfo.defaultEffort))}`;
      }
      b.textContent = label;
      if (selected) b.appendChild(icon('check', 14));
      b.addEventListener('click', () => applyEffort(eff));
      menu.appendChild(b);
    }

    const sep = document.createElement('div');
    sep.className = 'popover-sep';
    const hint = document.createElement('div');
    hint.className = 'popover-label';
    hint.style.whiteSpace = 'normal';
    hint.style.lineHeight = '1.4';
    hint.textContent = t('cmd.effortHint');
    menu.append(sep, hint);
    return menu;
  }

  renderPlusPopover() {
    const menu = document.createElement('div');
    menu.className = 'popover-menu';
    const actions = [
      {
        ico: 'paperclip',
        label: t('cmd.plusAttach'),
        run: () => {
          if (this._attachInput) this._attachInput.click();
        }
      },
      { ico: 'folder', label: t('cmd.plusUpload'), run: () => this.app.openSpace('space', 'files') },
      { ico: 'globe', label: t('cmd.plusBrowser'), run: () => this.app.openStage('browser') },
      { ico: 'screen', label: t('cmd.plusScreen'), run: () => this.app.openStage('screen') },
      { ico: 'lab', label: t('cmd.plusCairn'), run: () => this.app.openStage('cairn') }
    ];
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'popover-item';
      const inner = document.createElement('span');
      inner.className = 'row';
      inner.append(icon(a.ico, 15), document.createTextNode(a.label));
      b.appendChild(inner);
      b.addEventListener('click', () => {
        this.openPopover = null;
        a.run();
      });
      menu.appendChild(b);
    }
    return menu;
  }

  async setAutonomyMode(mode, hours = 0) {
    try {
      const target = this.workspace && this.workspace.target;
      if (mode === 'ask') {
        await apiFetch('/api/v1/sentinel/workspace/revoke', {
          method: 'POST',
          body: { sessionId: this.sessionId }
        });
      } else {
        const body = {
          sessionId: this.sessionId,
          workspaceId: target ? target.workspaceId : '',
          mode,
          hours
        };
        if (mode === 'autonomous') {
          const challenge = (this.workspace && this.workspace.autonomousChallengeSha3) || '';
          body.proof = await signApprovalProof('AUTONOMOUS', challenge);
        }
        await apiFetch('/api/v1/sentinel/workspace/grant', {
          method: 'POST',
          body
        });
      }
      this.openPopover = null;
      await this._refreshWorkspace();
      this.render();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  renderAutonomyPopover(pol) {
    const menu = document.createElement('div');
    menu.className = 'popover-menu';
    menu.style.left = 'auto';
    menu.style.right = '0';
    menu.style.minWidth = '248px';

    const hdr = document.createElement('div');
    hdr.className = 'popover-label';
    hdr.textContent = t('cmd.workspaceTitle');
    menu.appendChild(hdr);

    const choices = [
      { mode: 'ask', hours: 0, label: t('cmd.autoAsk'), active: pol.mode === 'ask' },
      { mode: 'window', hours: 1, label: t('cmd.auto1h'), active: false },
      { mode: 'window', hours: 8, label: t('cmd.auto8h'), active: false },
      { mode: 'window', hours: 24, label: t('cmd.auto24h'), active: false },
      { mode: 'autonomous', hours: 0, label: t('cmd.auto247'), active: pol.mode === 'autonomous' }
    ];
    for (const c of choices) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `popover-item${c.active ? ' selected' : ''}`;
      b.textContent = c.label;
      if (c.active) b.appendChild(icon('check', 14));
      b.addEventListener('click', () => this.setAutonomyMode(c.mode, c.hours));
      menu.appendChild(b);
    }
    const sep = document.createElement('div');
    sep.className = 'popover-sep';
    const hint = document.createElement('div');
    hint.className = 'popover-label';
    hint.style.whiteSpace = 'normal';
    hint.style.lineHeight = '1.4';
    hint.textContent = t('cmd.autoHint');
    menu.append(sep, hint);
    return menu;
  }

  renderModelPopover() {
    const menu = document.createElement('div');
    menu.className = 'popover-menu model-popover';
    menu.style.minWidth = '306px';
    menu.style.maxHeight = '400px';
    menu.style.overflowY = 'auto';

    const active = this.activeRoute();
    const switchRoute = async (route) => {
      try {
        const { routes } = routesForSwitch(this.modelsData && this.modelsData.config, route);
        await saveModelConfig({ routes });
        this.openPopover = null;
        this._applyModels(clientStore.get('models'));
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    };

    const listHost = document.createElement('div');

    const populateModelList = (rawQuery) => {
      listHost.replaceChildren();
      const q = String(rawQuery || '').trim().toLowerCase();
      const signedPlans = this.plans.filter((p) => p.signedIn);

      if (signedPlans.length > 0) {
        const lbl = document.createElement('div');
        lbl.className = 'popover-label';
        lbl.textContent = t('cmd.plansGroup');
        listHost.appendChild(lbl);
        for (const pl of signedPlans) {
          const mods = (pl.models && pl.models.length > 0) ? pl.models : ['default'];
          for (const mid of mods) {
            const route = `${pl.routeProvider}/${mid}`;
            const disp = mid === 'default' ? `${pl.label} · ${t('cmd.modelAutoLatest')}` : `${pl.label} · ${mid}`;
            if (q && !disp.toLowerCase().includes(q) && !route.toLowerCase().includes(q)) continue;
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `popover-item${active === route ? ' selected' : ''}`;
            b.textContent = disp;
            if (active === route) b.appendChild(icon('check', 14));
            b.addEventListener('click', () => switchRoute(route));
            listHost.appendChild(b);
          }
        }
      }

      const rawProvs = ((this.modelsData && this.modelsData.providers) || []).filter((p) => {
        if (!p.configured) return false;
        if (p.local) {
          return (Array.isArray(p.models) && p.models.length > 0) || active.startsWith('local/');
        }
        return true;
      });
      // Deduplicate openai vs openai-responses when both share OPENAI_API_KEY (prefer openai-responses)
      const hasResponses = rawProvs.some((p) => p.id === 'openai-responses' && p.configured);
      const responsesModelSet = new Set();
      if (hasResponses) {
        const rp = rawProvs.find((p) => p.id === 'openai-responses');
        for (const m of (rp && rp.models) || []) {
          responsesModelSet.add(typeof m === 'string' ? m : m.id);
        }
      }

      if (rawProvs.length > 0) {
        if (signedPlans.length > 0) {
          const sep = document.createElement('div');
          sep.className = 'popover-sep';
          listHost.appendChild(sep);
        }
        const lbl = document.createElement('div');
        lbl.className = 'popover-label';
        lbl.textContent = t('cmd.apisGroup');
        listHost.appendChild(lbl);
        let anyApiModels = false;
        for (const pr of rawProvs) {
          if (pr.discoverError) {
            const errNote = document.createElement('div');
            errNote.className = 'popover-err';
            errNote.textContent = `${pr.id}: ${pr.discoverError}`;
            listHost.appendChild(errNote);
          }
          const liveList = Array.isArray(pr.models) ? pr.models : [];
          const entries = liveList.length > 0
            ? liveList
            : (pr.defaultModel ? [{ id: pr.defaultModel, label: pr.defaultModel }] : []);
          for (const m of entries) {
            const mid = typeof m === 'string' ? m : m.id;
            if (!mid) continue;
            const route = `${pr.id}/${mid}`;
            if (pr.id === 'openai' && hasResponses && responsesModelSet.has(mid) && active !== route) {
              continue;
            }
            const disp = `${pr.id} / ${mid}`;
            if (q && !disp.toLowerCase().includes(q) && !String(pr.label || '').toLowerCase().includes(q)) continue;
            anyApiModels = true;
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `popover-item${active === route ? ' selected' : ''}`;
            b.textContent = disp;
            if (active === route) b.appendChild(icon('check', 14));
            b.addEventListener('click', () => switchRoute(route));
            listHost.appendChild(b);
          }
        }
        if (!anyApiModels) {
          const emptyHint = document.createElement('div');
          emptyHint.className = 'popover-label';
          emptyHint.textContent = t('cmd.noModelsYet');
          listHost.appendChild(emptyHint);
        }
      }
    };

    // Live in-place filter + Sync Models bar (zero focus/IME loss!)
    const topBar = document.createElement('div');
    topBar.className = 'row';
    topBar.style.padding = '4px 4px 6px';
    topBar.style.flexWrap = 'nowrap';
    const filterIn = document.createElement('input');
    filterIn.className = 'input';
    filterIn.style.padding = '5px 9px';
    filterIn.style.fontSize = '0.78rem';
    filterIn.placeholder = t('cmd.modelFilter');
    filterIn.value = this.modelFilter;
    filterIn.addEventListener('click', (ev) => ev.stopPropagation());
    filterIn.addEventListener('input', () => {
      this.modelFilter = filterIn.value;
      populateModelList(this.modelFilter);
    });
    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.className = 'btn btn-sm';
    syncBtn.disabled = this.syncingModels;
    syncBtn.textContent = this.syncingModels ? t('cmd.syncingModels') : t('cmd.syncModels');
    syncBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      this.syncingModels = true;
      syncBtn.disabled = true;
      syncBtn.textContent = t('cmd.syncingModels');
      try {
        const res = await apiFetch('/api/v1/models/discover', { method: 'POST', timeoutMs: 360000, body: {} });
        await this._refreshModels();
        reportDiscovery(res.plans);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        this.syncingModels = false;
        if (this.isMounted()) this.render();
      }
    });
    topBar.append(filterIn, syncBtn);
    menu.append(topBar, listHost);

    populateModelList(this.modelFilter);

    const signedPlans = this.plans.filter((p) => p.signedIn);
    if (signedPlans.length > 0) {
      const addForm = document.createElement('form');
      addForm.className = 'row';
      addForm.style.padding = '6px 4px 2px';
      addForm.style.flexWrap = 'nowrap';
      addForm.addEventListener('click', (ev) => ev.stopPropagation());
      const vendSel = document.createElement('select');
      vendSel.className = 'select';
      vendSel.style.width = 'auto';
      vendSel.style.padding = '4px 6px';
      vendSel.style.fontSize = '0.75rem';
      for (const pl of signedPlans) {
        const opt = document.createElement('option');
        opt.value = pl.id;
        opt.textContent = pl.id;
        vendSel.appendChild(opt);
      }
      const addIn = document.createElement('input');
      addIn.className = 'input';
      addIn.style.padding = '4px 8px';
      addIn.style.fontSize = '0.75rem';
      addIn.style.flex = '1';
      addIn.style.minWidth = '0';
      addIn.placeholder = t('cmd.modelAddPlaceholder');
      const addBtn = document.createElement('button');
      addBtn.type = 'submit';
      addBtn.className = 'btn btn-sm btn-ghost';
      addBtn.textContent = '+';
      addBtn.title = t('cmd.modelAddBtn');
      addForm.append(signedPlans.length > 1 ? vendSel : document.createDocumentFragment(), addIn, addBtn);
      addForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const mod = addIn.value.trim();
        if (!mod) return;
        const vid = signedPlans.length > 1 ? vendSel.value : signedPlans[0].id;
        try {
          await apiFetch(`/api/v1/plans/${encodeURIComponent(vid)}/models`, {
            method: 'POST',
            body: { action: 'add', model: mod }
          });
          addIn.value = '';
          const targetPlan = signedPlans.find((p) => p.id === vid) || signedPlans[0];
          await switchRoute(`${targetPlan.routeProvider}/${mod}`);
        } catch (err) {
          showToast(err.message, true);
        }
      });
      menu.appendChild(addForm);
    }

    const sep = document.createElement('div');
    sep.className = 'popover-sep';
    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'popover-item';
    manage.textContent = t('cmd.manageModels');
    manage.addEventListener('click', () => {
      this.openPopover = null;
      this.app.openSpace('settings', 'ai');
    });
    menu.append(sep, manage);
    return menu;
  }

  renderPlanStep(step) {
    const status = planStepStatus(step);
    const row = document.createElement('div');
    row.className = 'plan-step';
    const badge = document.createElement('span');
    badge.className = `step-badge ${status}`;
    badge.textContent = t(`plan.status.${status}`);
    const txt = document.createElement('div');
    const title = document.createElement('div');
    title.textContent = step.title;
    txt.appendChild(title);
    if (step.note) {
      const note = document.createElement('div');
      note.className = 'muted';
      note.textContent = step.note;
      txt.appendChild(note);
    }
    row.append(badge, txt);
    return row;
  }

  renderPlan(plan) {
    const wrap = document.createElement('div');
    if (!plan || !plan.steps || plan.steps.length === 0) {
      wrap.className = 'muted';
      wrap.textContent = t('cmd.noPlan');
      return wrap;
    }
    if (plan.goal) {
      const g = document.createElement('div');
      g.style.fontWeight = '550';
      g.style.marginBottom = '8px';
      g.textContent = plan.goal;
      wrap.appendChild(g);
    }
    if (Number(plan.revision || 0) > 1) {
      const rev = document.createElement('div');
      rev.className = 'muted';
      rev.textContent = `${t('plan.revised')} · ${Number(plan.revision)}`;
      wrap.appendChild(rev);
    }
    for (const s of plan.steps) wrap.appendChild(this.renderPlanStep(s));

    const ver = plan.verification;
    if (ver || plan.verificationCmd) {
      const row = document.createElement('div');
      row.className = 'plan-step';
      const badge = document.createElement('span');
      const state = ver ? ver.status : 'pending';
      badge.className = `step-badge ${{ running: 'in_progress', passed: 'done', failed: 'failed' }[state] || 'pending'}`;
      badge.textContent = t({ running: 'plan.verifyRunning', passed: 'plan.verifyPassed', failed: 'plan.verifyFailed' }[state] || 'plan.verifyPending');
      const cmd = document.createElement('code');
      cmd.className = 'mono';
      cmd.style.wordBreak = 'break-word';
      cmd.textContent = plan.verificationCmd || '';
      row.append(badge, cmd);
      wrap.appendChild(row);
      if (ver && ver.output) {
        const det = document.createElement('details');
        det.open = state === 'failed';
        const sum = document.createElement('summary');
        sum.className = 'muted';
        sum.textContent = t('plan.verifyOutput');
        const out = document.createElement('pre');
        out.className = 'code-box';
        out.style.maxHeight = '180px';
        out.textContent = ver.output;
        det.append(sum, out);
        wrap.appendChild(det);
      }
    }
    const triggers = Array.isArray(plan.replanIf) ? plan.replanIf : (plan.replanIf ? [plan.replanIf] : []);
    if (triggers.length > 0) {
      const re = document.createElement('div');
      re.className = 'muted';
      re.style.marginTop = '8px';
      re.textContent = `${t('plan.replanIf')}: ${triggers.join(' · ')}`;
      wrap.appendChild(re);
    }
    return wrap;
  }

  // Progress of the running plan, right above the composer.
  renderPlanStrip(st) {
    const plan = this.session.activePlan;
    if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return null;
    const verifyFailed = Boolean(plan.verification && plan.verification.status === 'failed');
    const verified = Boolean(plan.verification && plan.verification.status === 'passed');
    const done = plan.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
    const current = plan.steps.find((s) => s.status === 'in_progress') || plan.steps.find((s) => s.status === 'failed');
    const det = document.createElement('details');
    det.className = 'plan-strip';
    const sum = document.createElement('summary');
    let now = current ? current.title : '';
    if (plan.verification && plan.verification.status === 'running') now = t('plan.verifyRunning');
    if (verifyFailed) now = t('plan.verifyFailed');
    if (verified) now = t('plan.verifyPassed');
    sum.textContent = [`${t('cmd.planTitle')} ${done}/${plan.steps.length}`, now].filter(Boolean).join(' · ');
    det.append(sum, this.renderPlan(plan));
    return det;
  }

  renderContextDrawer() {
    const drawer = document.createElement('aside');
    drawer.className = 'context-drawer';

    const hdr = document.createElement('div');
    hdr.className = 'row';
    hdr.style.justifyContent = 'space-between';
    const h = document.createElement('strong');
    h.textContent = t('cmd.contextDrawer');
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'icon-btn';
    cls.appendChild(icon('close', 15));
    cls.addEventListener('click', () => {
      this.drawerOpen = false;
      this.render();
    });
    hdr.append(h, cls);
    drawer.appendChild(hdr);

    // Plan section
    const planCard = document.createElement('div');
    planCard.className = 'card';
    planCard.style.padding = '14px';
    const ph = document.createElement('div');
    ph.className = 'look-label';
    ph.style.marginBottom = '8px';
    ph.textContent = t('cmd.planTitle');
    planCard.appendChild(ph);

    planCard.appendChild(this.renderPlan(this.session.activePlan));
    drawer.appendChild(planCard);

    // Workspace Access section
    const wsCard = document.createElement('div');
    wsCard.className = 'card';
    wsCard.style.padding = '14px';
    const wh = document.createElement('div');
    wh.className = 'look-label';
    wh.style.marginBottom = '8px';
    wh.textContent = t('cmd.workspaceTitle');
    wsCard.appendChild(wh);

    const pol = (this.workspace && this.workspace.policy) || { mode: 'ask' };
    const status = document.createElement('div');
    status.className = 'muted';
    status.style.marginBottom = '10px';
    status.textContent = pol.mode === 'autonomous'
      ? t('cmd.auto247')
      : (pol.mode === 'window' ? t('cmd.workspaceActive') : t('cmd.workspaceLocked'));
    wsCard.appendChild(status);

    const row = document.createElement('div');
    row.className = 'row';
    const modeChoices = [
      { mode: 'ask', hours: 0, label: t('cmd.autoAsk') },
      { mode: 'window', hours: 1, label: t('cmd.auto1h') },
      { mode: 'window', hours: 8, label: t('cmd.auto8h') },
      { mode: 'autonomous', hours: 0, label: t('cmd.auto247Short') }
    ];
    for (const mc of modeChoices) {
      const b = document.createElement('button');
      b.type = 'button';
      const isCur = pol.mode === mc.mode && mc.mode !== 'window';
      b.className = `btn btn-sm${isCur ? ' btn-primary' : ''}`;
      b.textContent = mc.label;
      b.addEventListener('click', () => this.setAutonomyMode(mc.mode, mc.hours));
      row.appendChild(b);
    }
    const hint = document.createElement('div');
    hint.className = 'muted';
    hint.style.marginTop = '8px';
    hint.style.fontSize = '0.76rem';
    hint.textContent = t('cmd.autoHint');
    wsCard.append(row, hint);
    drawer.appendChild(wsCard);

    return drawer;
  }
}
