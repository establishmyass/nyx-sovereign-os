// Grok + Muse + Hermes Conversational Canvas for Nyx v8.0
import { apiFetch, showToast } from './api.js';
import { signApprovalProof } from './auth.js';
import { clientStore } from './client-store.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { copyText, renderMarkdown } from './markdown.js';
import { pulseOrbDone } from './orb.js';
import { consumeIncomingDraft, notifyNativeShell } from './shell-bridge.js';
import { createSigil } from './sigil.js';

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
  const mediaType = usePng ? 'image/png' : 'image/jpeg';
  const dataUrl = canvas.toDataURL(mediaType, 0.85);
  const b64 = dataUrl.split(',')[1] || '';
  return {
    mediaType,
    data: b64,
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
    this.attachments = [];
    this.stagedImages = []; // { id, name, mediaType, data, previewUrl }
    this.uploadingAttachment = false;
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
        streamDraft: null,
        lastError: '',
        lastFailedInput: ''
      });
    }
    return this.runsBySession.get(key);
  }

  clearSessionRun(id) {
    if (id) this.runsBySession.delete(id);
  }

  setSession(id) {
    const next = id || 'main';
    if (next !== this.sessionId) {
      this.sessionId = next;
      this.openPopover = null;
    }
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
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    document.removeEventListener('click', this._onDocClick);
    document.addEventListener('click', this._onDocClick);
    const shared = consumeIncomingDraft();
    if (shared) this.pendingDraftText = shared;
    // 0ms immediate paint from clientStore bootstrap/cache before silent background revalidation!
    this._hydrateFromStore();
    this.render();
    await this.reload();
    if (this.isMounted()) this.render();
  }

  _hydrateFromStore() {
    const cachedSess = clientStore.get(`session:${this.sessionId}`);
    if (cachedSess) this.session = cachedSess;
    else this.session = { id: this.sessionId, messages: [], activePlan: null };
    const cachedApps = clientStore.get('approvals');
    if (cachedApps) this.approvals = cachedApps.approvals || [];
    const cachedWs = clientStore.get(`workspace:${this.sessionId}`) || clientStore.get('workspace:main');
    if (cachedWs) this.workspace = cachedWs;
    const cachedMods = clientStore.get('models');
    if (cachedMods) {
      this.modelsData = cachedMods;
      if (cachedMods.config) this.effort = normalizeEffort(cachedMods.config.reasoningEffort);
    }
    const cachedPlans = clientStore.get('plans');
    if (cachedPlans) this.plans = cachedPlans.plans || [];
    this.syncSigil();
  }

  async reload(force = false) {
    try {
      const sid = this.sessionId;
      const [sess, appResp, wsResp, modResp, plansResp] = await Promise.all([
        clientStore.swr(`session:${sid}`, (signal) => apiFetch(`/api/v1/sessions?id=${encodeURIComponent(sid)}`, { signal }), { maxAgeMs: 4000, force }),
        clientStore.swr('approvals', (signal) => apiFetch('/api/v1/sentinel/approvals', { signal }), { maxAgeMs: 6000, force }),
        clientStore.swr(`workspace:${sid}`, (signal) => apiFetch(`/api/v1/sentinel/workspace?sessionId=${encodeURIComponent(sid)}`, { signal }), { maxAgeMs: 12000, force }),
        clientStore.swr('models', (signal) => apiFetch('/api/v1/models', { signal }), { maxAgeMs: 15000, force }),
        clientStore.swr('plans', (signal) => apiFetch('/api/v1/plans', { signal }), { maxAgeMs: 15000, force })
      ]);
      if (sid !== this.sessionId) return;
      this.session = sess || { id: sid, messages: [], activePlan: null };
      this.approvals = (appResp && appResp.approvals) || [];
      this.workspace = wsResp || null;
      this.modelsData = modResp || null;
      this.plans = (plansResp && plansResp.plans) || [];
      if (this.modelsData && this.modelsData.config) {
        this.effort = normalizeEffort(this.modelsData.config.reasoningEffort);
      }
      this.syncSigil();
    } catch (err) {
      showToast(err.message, true);
    }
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
    let anyActive = Boolean(curRun && curRun.runId);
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
    if (type === 'approval' || type === 'approval-resolved' || type === 'sentinel-approval') {
      if (type === 'approval' || type === 'sentinel-approval') {
        notifyNativeShell('Nyx', data && data.toolName ? `Approval needed: ${data.toolName}` : 'Action needs your approval');
      }
      if (this.isMounted()) {
        this.reload(true).then(() => this.render());
      }
      return;
    }
    if (type === 'workspace-grant') {
      clientStore.invalidate(`workspace:${this.sessionId}`);
      if (this.isMounted()) {
        apiFetch(`/api/v1/sentinel/workspace?sessionId=${encodeURIComponent(this.sessionId)}`).then((ws) => {
          this.workspace = ws;
          clientStore.set(`workspace:${this.sessionId}`, ws);
          this.render();
        }).catch(() => {});
      }
      return;
    }
    if (type === 'plan-updated') {
      if (this.isMounted()) {
        this.reload(true).then(() => this.render());
      }
      return;
    }
    if (type !== 'run' || !data) return;

    const sid = data.sessionId || this.sessionId;
    const st = this.sessionRun(sid);
    if (!st.streamDraft) {
      st.streamDraft = {
        role: 'assistant',
        content: '',
        thinking: '',
        tools: [],
        routeUsed: data.routeUsed || ''
      };
    }
    if (data.runId) st.runId = data.runId;
    if (data.routeUsed) st.streamDraft.routeUsed = data.routeUsed;
    this.syncSigil();

    const visible = this.isMounted() && sid === this.sessionId;

    switch (data.type) {
      case 'thinking-delta':
        st.streamDraft.thinking += data.delta || '';
        if (visible) this.ensureAndScheduleStreamUpdate();
        break;
      case 'text-delta':
        st.streamDraft.content += data.delta || '';
        if (visible) this.ensureAndScheduleStreamUpdate();
        break;
      case 'tool-start':
        st.streamDraft.tools.push({ name: data.tool, done: false });
        if (visible) this.ensureAndScheduleStreamUpdate();
        break;
      case 'tool-end': {
        const last = st.streamDraft.tools.slice().reverse().find((x) => x.name === data.tool && !x.done);
        if (last) {
          last.done = true;
          last.ok = data.ok;
        }
        if (visible) this.ensureAndScheduleStreamUpdate();
        break;
      }
      case 'plan-updated':
        if (data.plan && visible) {
          this.session.activePlan = data.plan;
          this.render();
        }
        break;
      case 'done':
        st.runId = null;
        st.streamDraft = null;
        st.lastError = '';
        st.lastFailedInput = '';
        this.syncSigil();
        pulseOrbDone(true);
        notifyNativeShell('Nyx', 'Reply ready');
        if (visible) {
          this.reload(true).then(() => this.render());
        }
        break;
      case 'error':
        st.runId = null;
        st.lastError = data.error || 'Run failed';
        // Preserve any partial streamed content if present; otherwise clear live bubble
        if (!st.streamDraft.content && !st.streamDraft.thinking) {
          st.streamDraft = null;
        }
        this.syncSigil();
        pulseOrbDone(false);
        showToast(st.lastError, true);
        if (visible) {
          this.reload(true).then(() => this.render());
        }
        break;
      default:
        break;
    }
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
    const draft = st.streamDraft;
    const liveRow = this.root.querySelector('[data-live-turn="1"]');
    if (!draft || !liveRow) return;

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
    const prevVal = this._ta ? this._ta.value : '';
    const hadFocus = this._ta && document.activeElement === this._ta;
    const st = this.sessionRun(this.sessionId);

    const workspace = document.createElement('div');
    workspace.className = 'chat-workspace';

    const visibleMsgs = (this.session.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant');
    const isEmpty = visibleMsgs.length === 0 && !st.streamDraft && !st.lastError;

    const stage = document.createElement('div');
    stage.className = `chat-stage${isEmpty ? ' is-empty' : ''}`;

    const composerEl = this.renderGrokComposer(prevVal, st);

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
        inner.appendChild(this.renderTurn(st.streamDraft, Boolean(st.runId)));
      }
      if (st.lastError) {
        inner.appendChild(this.renderErrorBanner(st));
      }
      scroll.appendChild(inner);
      stage.appendChild(scroll);

      if (!this.hasConfiguredAI()) {
        stage.appendChild(this.renderSetupNudge());
      }
      if (this.approvals.length > 0) {
        stage.appendChild(this.renderInlineApprovals());
      }
      stage.appendChild(composerEl);

      requestAnimationFrame(() => {
        scroll.scrollTop = scroll.scrollHeight;
      });
    }

    workspace.appendChild(stage);
    if (this.drawerOpen) {
      workspace.appendChild(this.renderContextDrawer());
    }

    this.root.replaceChildren(workspace);
    if (hadFocus && this._ta) {
      this._ta.focus();
      this._ta.selectionStart = this._ta.selectionEnd = this._ta.value.length;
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
    if (st.lastFailedInput) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-sm btn-primary';
      retryBtn.textContent = t('cmd.retry');
      retryBtn.addEventListener('click', () => {
        const retryText = st.lastFailedInput;
        st.lastError = '';
        st.streamDraft = null;
        this.sendPromptText(retryText);
      });
      acts.appendChild(retryBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'btn btn-sm btn-ghost';
    dismissBtn.textContent = t('action.close');
    dismissBtn.addEventListener('click', () => {
      st.lastError = '';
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
          this.autoResizeTextarea(this._ta);
          this._ta.focus();
        }
      });
      wrap.appendChild(btn);
    }
    return wrap;
  }

  renderTurn(m, live) {
    if (m.role === 'user') {
      const u = document.createElement('div');
      u.className = 'turn-user';
      if (Array.isArray(m.images) && m.images.length > 0) {
        const imgsWrap = document.createElement('div');
        imgsWrap.className = 'turn-images';
        for (const im of m.images) {
          if (!im || !im.data) continue;
          const img = document.createElement('img');
          img.className = 'turn-img-thumb';
          img.src = `data:${im.mediaType || 'image/jpeg'};base64,${im.data}`;
          img.alt = 'Attached image';
          imgsWrap.appendChild(img);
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
      strong.textContent = `${t('cmd.approvalsTitle')}: ${app.toolName || app.tool || 'action'}`;
      const detail = document.createElement('div');
      detail.className = 'muted';
      detail.textContent = app.detail || app.reason || app.summary || '';
      info.append(strong, detail);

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

      acts.append(okBtn, noBtn);
      box.append(info, acts);
      wrap.appendChild(box);
    }
    return wrap;
  }

  async decideApproval(app, decision) {
    try {
      let proof = null;
      if (decision === 'approved' && app.needsDevice) {
        proof = await signApprovalProof(app.code, app.argsSha3 || app.argsSha3_512 || '');
      }
      await apiFetch('/api/v1/sentinel/approvals/decide', {
        method: 'POST',
        body: { code: app.code, decision, proof }
      });
      await this.reload();
      this.render();
      this.app.refreshBadges();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  autoResizeTextarea(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(210, Math.max(28, ta.scrollHeight))}px`;
  }

  async uploadChatAttachments(fileList) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    const nonImages = [];
    const imageFiles = [];
    for (const f of files) {
      if (f && typeof f.type === 'string' && /^image\/(png|jpeg|webp|gif)$/i.test(f.type)) {
        imageFiles.push(f);
      } else if (f) {
        nonImages.push(f);
      }
    }

    // Decode & stage multimodal images immediately for vision send (max 4 per turn)
    for (const imgFile of imageFiles) {
      if (this.stagedImages.length >= 4) {
        showToast(t('cmd.maxImages'), true);
        break;
      }
      try {
        const block = await fileToScaledImageBlock(imgFile);
        this.stagedImages.push({ id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, ...block });
      } catch (err) {
        showToast(`${imgFile.name}: ${err.message}`, true);
      }
    }
    if (imageFiles.length > 0 && nonImages.length === 0) {
      this.render();
      return;
    }

    if (nonImages.length === 0) return;
    this.uploadingAttachment = true;
    this.render();
    try {
      try {
        await apiFetch('/api/v1/drive/mkdir', {
          method: 'POST',
          body: { path: '/Nyx-Shared', aiAccess: 'read-write' }
        });
      } catch {
        // already exists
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
          if (!this.attachments.some((a) => a.path === target)) {
            this.attachments.push({ name: cleanName, path: target });
          }
        } catch (err) {
          showToast(`${cleanName}: ${err.message}`, true);
        }
      }
    } finally {
      this.uploadingAttachment = false;
      this.render();
    }
  }

  async sendPromptText(rawText) {
    const st = this.sessionRun(this.sessionId);
    if (st.runId) return;
    let text = String(rawText || '').trim();
    const imagesToSend = this.stagedImages.map((im) => ({ mediaType: im.mediaType, data: im.data }));
    if (this.attachments.length > 0) {
      const prefix = this.attachments.map((a) => `[Attached file in Sovereign Drive: ${a.path}]`).join('\n');
      text = text ? `${prefix}\n\n${text}` : `${prefix}\n\nPlease inspect the attached file(s).`;
      this.attachments = [];
    }
    if (!text && imagesToSend.length === 0) return;
    if (!text && imagesToSend.length > 0) {
      text = t('cmd.inspectImagesPrompt');
    }
    this.stagedImages = [];

    this.openPopover = null;
    st.lastError = '';
    st.lastFailedInput = text;
    this.session.messages = (this.session.messages || []).concat([{
      role: 'user',
      content: text,
      images: imagesToSend,
      createdAt: Date.now()
    }]);
    st.streamDraft = { role: 'assistant', content: '', thinking: '', tools: [], routeUsed: '' };
    this.render();
    try {
      const res = await apiFetch('/api/v1/chat', {
        method: 'POST',
        body: {
          sessionId: this.sessionId,
          message: text,
          mode: this.mode,
          effort: this.effort || '',
          images: imagesToSend
        }
      });
      st.runId = res.runId;
      this.syncSigil();
      this.app.refreshSessions().then(() => this.app.renderThreadListOnly());
      this.render();
    } catch (err) {
      st.streamDraft = null;
      st.lastError = err.message || 'Send failed';
      showToast(st.lastError, true);
      this.render();
    }
  }

  renderGrokComposer(prevVal, st) {
    const shell = document.createElement('div');
    shell.className = 'composer-shell';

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

    if (this.stagedImages.length > 0 || this.attachments.length > 0 || this.uploadingAttachment) {
      const chipBar = document.createElement('div');
      chipBar.className = 'attach-chips';
      for (const im of this.stagedImages) {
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
          this.stagedImages = this.stagedImages.filter((x) => x.id !== im.id);
          this.render();
        });
        card.append(thumb, rm);
        chipBar.appendChild(card);
      }
      for (const att of this.attachments) {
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
          this.attachments = this.attachments.filter((x) => x.path !== att.path);
          this.render();
        });
        chip.append(icon('paperclip', 12), nm, rm);
        chipBar.appendChild(chip);
      }
      if (this.uploadingAttachment) {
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
      ta.value = this.pendingDraftText;
      this.pendingDraftText = '';
    } else if (prevVal) {
      ta.value = prevVal;
    }
    this._ta = ta;
    ta.addEventListener('input', () => this.autoResizeTextarea(ta));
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
      if (st.runId) return;
      const text = ta.value.trim();
      if (!text && this.attachments.length === 0 && this.stagedImages.length === 0) return;
      ta.value = '';
      this.autoResizeTextarea(ta);
      await this.sendPromptText(text);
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
      stopBtn.addEventListener('click', async () => {
        if (!st.runId) return;
        await apiFetch(`/api/v1/runs/${encodeURIComponent(st.runId)}/stop`, { method: 'POST' });
      });
      right.appendChild(stopBtn);
    } else {
      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'send-circle';
      sendBtn.title = t('cmd.send');
      sendBtn.appendChild(icon('send', 16));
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
      this.effort = normalizeEffort(val);
      this.openPopover = null;
      this.render();
      try {
        const cfg = (this.modelsData && this.modelsData.config) || {};
        const routes = Object.assign({}, cfg.routes || {});
        await apiFetch('/api/v1/models/config', {
          method: 'POST',
          body: {
            routes,
            dailyLimitUsd: Number(cfg.dailyLimitUsd || 0),
            reasoningEffort: this.effort
          }
        });
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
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
      await this.reload();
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
        const cfg = (this.modelsData && this.modelsData.config) || {};
        const old = cfg.routes || {};
        const oldExec = old.executor || '';
        const nextRoutes = {
          planner: (old.planner && oldExec && old.planner !== oldExec) ? old.planner : route,
          executor: route,
          cairn_worker: (old.cairn_worker && oldExec && old.cairn_worker !== oldExec) ? old.cairn_worker : route
        };
        await apiFetch('/api/v1/models/config', {
          method: 'POST',
          body: {
            routes: nextRoutes,
            dailyLimitUsd: Number(cfg.dailyLimitUsd || 0),
            reasoningEffort: this.effort
          }
        });
        this.openPopover = null;
        await this.reload();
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
        await apiFetch('/api/v1/models/discover', { method: 'POST', body: {} });
        await this.reload();
        showToast(t('set.syncModelsOk'));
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

    const plan = this.session.activePlan;
    if (!plan || !plan.steps || plan.steps.length === 0) {
      const p = document.createElement('div');
      p.className = 'muted';
      p.textContent = t('cmd.noPlan');
      planCard.appendChild(p);
    } else {
      if (plan.goal) {
        const g = document.createElement('div');
        g.style.fontWeight = '550';
        g.style.marginBottom = '8px';
        g.textContent = plan.goal;
        planCard.appendChild(g);
      }
      for (const s of plan.steps) {
        const row = document.createElement('div');
        row.className = 'plan-step';
        const badge = document.createElement('span');
        badge.className = `step-badge ${s.status || 'pending'}`;
        badge.textContent = s.status || 'pending';
        const txt = document.createElement('span');
        txt.textContent = s.title;
        row.append(badge, txt);
        planCard.appendChild(row);
      }
    }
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
