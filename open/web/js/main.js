// Nyx Sovereign OS v8.0 — Persistent 0ms Spatial App Shell (Grok-Bot inspired)
import { apiFetch, NyxEventStream, showToast } from './api.js';
import { hydratePreferencesFromServer, openAppearanceModal } from './appearance.js';
import { clearDeviceApprovalKeys, renderAuthScreen } from './auth.js';
import { BrowserView } from './browser.js';
import { CairnBoardView } from './cairn-board.js';
import { clientStore } from './client-store.js';
import { CodingPanelView } from './coding-panel.js';
import { CommanderView } from './commander.js';
import { renderPublicDownloadPage } from './downloads.js';
import { DriveView } from './drive.js';
import { t, toggleLang } from './i18n.js';
import { icon } from './icons.js';
import { MailView } from './mail.js';
import { CommandPalette } from './palette.js';
import { PulseView } from './pulse.js';
import { SafeView } from './safe.js';
import { SettingsView } from './settings.js';
import { renderPublicSharePage } from './share.js';
import { getShellInfo, openNativeShellSettings } from './shell-bridge.js';
import { createSigil, setSigilState } from './sigil.js';
import { SkydiveView } from './skydive.js';
import { StagePanel } from './stage-panel.js';
import { createViewSlot, guardForms } from './view-root.js';
import { watchForUpdates } from './web-update.js';

const SPACE_TABS = {
  tasks: [
    { id: 'goals', key: 'nav.tabGoals' },
    { id: 'schedules', key: 'nav.tabSchedules' },
    { id: 'memory', key: 'nav.tabMemory' }
  ],
  space: [
    { id: 'files', key: 'nav.tabFiles' },
    { id: 'mail', key: 'nav.tabMail' },
    { id: 'safe', key: 'nav.tabSafe' }
  ],
  stage: [
    { id: 'browser', key: 'nav.tabBrowser' },
    { id: 'screen', key: 'nav.tabScreen' }
  ],
  lab: [
    { id: 'cairn', key: 'nav.tabCairn' },
    { id: 'coding', key: 'nav.tabCoding' }
  ],
  settings: [
    { id: 'ai', key: 'nav.tabSetAi' },
    { id: 'network', key: 'nav.tabSetNet' },
    { id: 'appearance', key: 'nav.tabSetLook' },
    { id: 'security', key: 'nav.tabSetSec' }
  ]
};

const NAV_ITEMS = [
  { id: 'chat', icon: 'chat', key: 'nav.chat' },
  { id: 'tasks', icon: 'tasks', key: 'nav.tasks' },
  { id: 'space', icon: 'space', key: 'nav.space' },
  { id: 'stage', icon: 'globe', key: 'nav.stage' },
  { id: 'lab', icon: 'lab', key: 'nav.lab' }
];

const TITLE_KEYS = {
  chat: 'cmd.title',
  tasks: 'nav.tasks',
  space: 'nav.space',
  stage: 'nav.stage',
  lab: 'nav.lab',
  settings: 'nav.settings'
};

class NyxApp {
  constructor() {
    this.root = document.getElementById('app');
    this.activeSpace = 'chat';
    this.subTab = {
      tasks: 'goals',
      space: 'files',
      stage: 'browser',
      lab: 'cairn',
      settings: 'ai'
    };
    this.sidebarCollapsed = false;
    this.mobileNavOpen = false;
    this.sseState = 'reconnecting';
    this.sigilState = 'idle';
    this.sigilEl = null;
    this.stream = null;
    this.authStatus = null;
    this.pendingApprovals = 0;
    this.sessions = [];
    this.activeSessionId = 'main';
    this.outboundPolicy = null;
    this.policyError = '';
    this._mountedView = null;
    this._viewSlot = null;
    this._updateReady = false;
    this._shellBuilt = false;
    this._shellEls = {};
    this._editingSessionId = null;
    this._confirmDeleteSessionId = null;
    this._confirmDeleteTimer = null;
    this._handlingUnauth = false;

    window.addEventListener('nyx:unauthorized', () => this.handleUnauthorized());

    // A reload, a closed tab or a killed mobile shell must not lose what the owner typed.
    window.addEventListener('pagehide', () => this.views.commander.stashDrafts());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.views.commander.stashDrafts();
    });

    this.stagePanel = new StagePanel(this);
    this.views = {
      commander: new CommanderView(this),
      pulse: new PulseView(this),
      safe: new SafeView(this),
      drive: new DriveView(this),
      mail: new MailView(this),
      browser: new BrowserView(this),
      skydive: new SkydiveView(this),
      cairn: new CairnBoardView(this),
      coding: new CodingPanelView(this),
      settings: new SettingsView(this)
    };

    this.palette = new CommandPalette(() => this.paletteActions());
  }

  activeViewInstance() {
    if (this.activeSpace === 'chat') return this.views.commander;
    if (this.activeSpace === 'tasks') return this.views.pulse;
    if (this.activeSpace === 'space') {
      const sub = this.subTab.space;
      return sub === 'mail' ? this.views.mail : (sub === 'safe' ? this.views.safe : this.views.drive);
    }
    if (this.activeSpace === 'stage') {
      return this.subTab.stage === 'screen' ? this.views.skydive : this.views.browser;
    }
    if (this.activeSpace === 'lab') {
      return this.subTab.lab === 'coding' ? this.views.coding : this.views.cairn;
    }
    return this.views.settings;
  }

  paletteActions() {
    return [
      { label: t('palette.newChat'), hint: 'NEW', run: () => this.createNewChat() },
      { label: t('stage.open'), hint: 'STAGE', run: () => this.openStage('browser') },
      { label: t('nav.chat'), hint: 'CHAT', run: () => this.openSpace('chat') },
      { label: t('nav.tabGoals'), hint: 'TASKS', run: () => this.openSpace('tasks', 'goals') },
      { label: t('nav.tabSchedules'), hint: 'TASKS', run: () => this.openSpace('tasks', 'schedules') },
      { label: t('nav.tabMemory'), hint: 'MEMORY', run: () => this.openSpace('tasks', 'memory') },
      { label: t('nav.tabFiles'), hint: 'FILES', run: () => this.openSpace('space', 'files') },
      { label: t('nav.tabMail'), hint: 'MAIL', run: () => this.openSpace('space', 'mail') },
      { label: t('nav.tabSafe'), hint: 'SAFE', run: () => this.openSpace('space', 'safe') },
      { label: t('nav.tabBrowser'), hint: 'WEB', run: () => this.openSpace('stage', 'browser') },
      { label: t('nav.tabScreen'), hint: 'SCREEN', run: () => this.openSpace('stage', 'screen') },
      { label: t('nav.tabCairn'), hint: 'LAB', run: () => this.openSpace('lab', 'cairn') },
      { label: t('nav.tabCoding'), hint: 'PATCH', run: () => this.openSpace('lab', 'coding') },
      { label: t('nav.tabSetAi'), hint: 'AI', run: () => this.openSpace('settings', 'ai') },
      { label: t('nav.tabSetNet'), hint: 'PROXY', run: () => this.openSpace('settings', 'network') },
      { label: t('nav.tabSetSec'), hint: 'APPS', run: () => this.openSpace('settings', 'security') },
      { label: t('palette.appearance'), hint: 'THEME', run: () => openAppearanceModal(() => this.syncAppearanceLive()) },
      {
        label: t('palette.newCairn'),
        hint: 'LAB',
        run: async () => {
          await this.openSpace('lab', 'cairn');
          this.views.cairn.openNewModal();
        }
      },
      {
        label: t('palette.newCoding'),
        hint: 'PATCH',
        run: async () => {
          await this.openSpace('lab', 'coding');
          this.views.coding.showNewModal = true;
          this.views.coding.render();
        }
      },
      {
        label: t('palette.verifyAudit'),
        hint: 'AUDIT',
        run: async () => {
          try {
            const res = await apiFetch('/api/v1/security/audit/verify', { method: 'POST' });
            showToast(`${t('set.auditOk')} (${res.verifiedCount})`);
          } catch (err) {
            showToast(`${t('set.auditFail')}: ${err.message}`, true);
          }
        }
      },
      {
        label: t('palette.toggleLang'),
        hint: 'EN/中文',
        run: () => this.switchLanguageLive()
      }
    ];
  }

  async boot() {
    this._shellBuilt = false;
    watchForUpdates(() => {
      this._updateReady = true;
      this.updateUpdatePill();
    });

    if (window.location.pathname.startsWith('/s/')) {
      const tok = window.location.pathname.slice(3).split('/')[0];
      if (tok) {
        await renderPublicSharePage(this.root, tok);
        return;
      }
    }

    if (window.location.pathname === '/download') {
      await renderPublicDownloadPage(this.root, () => {
        if (window.history && window.history.replaceState) {
          window.history.replaceState({}, '', '/');
        }
        this.boot();
      });
      return;
    }

    // Single-RTT authenticated bootstrap (eliminates multi-call page-load waterfalls!)
    try {
      const boot = await apiFetch(`/api/v1/bootstrap?sessionId=${encodeURIComponent(this.activeSessionId)}`);
      clientStore.hydrateBootstrap(boot);
      this.authStatus = boot.auth || { enrolled: true, authenticated: true };
      if (boot.preferences) hydratePreferencesFromServer(boot.preferences);
      this.sessions = boot.sessions || [];
      this.outboundPolicy = boot.outboundPolicy || null;
      this.pendingApprovals = (boot.approvals || []).length;
      this.policyError = boot.policyError || '';
      this.views.commander.adoptRuns(boot.activeSession);
      if (boot.browser) this.stagePanel.browserState = boot.browser;

      this.startSSE();
      this.ensureShell();
      this.syncShellState();
      await this.mountActiveView();
      return;
    } catch {
      // Unauthenticated (401) or older server fallback -> inspect /api/v1/auth/status
    }

    try {
      this.authStatus = await apiFetch('/api/v1/auth/status');
    } catch (err) {
      showToast(err.message, true);
      return;
    }

    if (!this.authStatus.authenticated) {
      renderAuthScreen(
        this.root,
        this.authStatus,
        () => this.boot(),
        () => {
          if (window.history && window.history.pushState) {
            window.history.pushState({}, '', '/download');
          }
          this.boot();
        }
      );
      return;
    }

    try {
      const prefs = await apiFetch('/api/v1/preferences');
      hydratePreferencesFromServer(prefs);
    } catch {
      // keep local appearance preferences
    }
    this.startSSE();
    await Promise.all([this.refreshBadges(), this.refreshSessions(), this.refreshPrivacyShield()]);
    this.ensureShell();
    this.syncShellState();
    await this.mountActiveView();
  }

  handleUnauthorized() {
    if (this._handlingUnauth) return;
    if (this.authStatus && !this.authStatus.authenticated) return;
    this._handlingUnauth = true;
    this.unmountCurrentView();
    this.stagePanel.hide();
    this._shellBuilt = false;
    clientStore.clear();
    if (this.stream) {
      this.stream.close();
      this.stream = null;
    }
    this.authStatus = { ...(this.authStatus || { enrolled: true }), authenticated: false };
    renderAuthScreen(
      this.root,
      this.authStatus,
      () => {
        this._handlingUnauth = false;
        this.boot();
      },
      () => {
        this._handlingUnauth = false;
        if (window.history && window.history.pushState) {
          window.history.pushState({}, '', '/download');
        }
        this.boot();
      }
    );
    setTimeout(() => { this._handlingUnauth = false; }, 1200);
  }

  unmountCurrentView() {
    const view = this._mountedView;
    this._mountedView = null;
    if (view) this._leaveView(view);
    if (this._viewSlot) {
      this._viewSlot.retire();
      this._viewSlot = null;
    }
  }

  _leaveView(view) {
    if (typeof view.unmount !== 'function') return;
    try {
      view.unmount();
    } catch {
      // ignore cleanup error
    }
  }

  // Called by Appearance studio — updates CSS & living orb in-place without wiping #view-body!
  syncAppearanceLive() {
    if (this.sigilEl) {
      const fresh = createSigil(32, this.sigilState);
      this.sigilEl.replaceWith(fresh);
      this.sigilEl = fresh;
    }
  }

  switchLanguageLive() {
    toggleLang();
    this.syncShellState();
    if (this._mountedView && typeof this._mountedView.render === 'function') {
      if (this._viewSlot) this._viewSlot.expectRelabel();
      this._mountedView.render();
    }
    if (this.stagePanel.open) {
      this._shellEls.stageHost.expectRelabel();
      this.stagePanel.render();
    }
  }

  // Backwards-compatible alias for any view calling app.renderShell()
  renderShell() {
    this.ensureShell();
    this.syncShellState();
  }

  async openStage(tab = 'browser', opts = {}) {
    if (this.activeSpace !== 'chat') {
      await this.openSpace('chat');
    }
    await this.stagePanel.show(tab, opts);
    this.syncShellState();
  }

  async toggleStage(tab = null) {
    if (this.activeSpace !== 'chat') {
      await this.openSpace('chat');
      await this.stagePanel.show(tab || 'browser');
    } else {
      await this.stagePanel.toggle(tab);
    }
    this.syncShellState();
  }

  async refreshPrivacyShield() {
    try {
      const resp = await apiFetch('/api/v1/egress/outbound-policy');
      this.outboundPolicy = (resp && resp.policy) || null;
      this.policyError = (resp && resp.policyError) || '';
      clientStore.set('outbound', resp);
      this.updatePrivacyShield();
    } catch {
      // ignore transient
    }
  }

  updatePrivacyShield() {
    const el = this._shellEls.shieldBtn || document.getElementById('privacy-shield-pill');
    if (!el) return;
    const pol = this.outboundPolicy;
    el.replaceChildren();
    el.classList.remove('ok', 'warn', 'direct');
    const dot = document.createElement('span');
    const lbl = document.createElement('span');
    lbl.className = 'privacy-shield-label';
    this.updatePolicyBanner();
    if (this.policyError) {
      el.classList.add('warn');
      dot.className = 'dot off pulse';
      lbl.textContent = t('shield.policyError');
      el.title = this.policyError;
    } else if (pol && pol.enabled && pol.host) {
      el.classList.add('ok');
      dot.className = 'dot';
      const tail = pol.lastExitCountry || (pol.mode === 'all' ? t('set.outboundModeAll') : t('set.outboundModeSelective'));
      lbl.textContent = `${t('shield.proxyOn')} · ${tail}`;
      el.title = `${pol.lastExitIp || pol.host}${pol.lastExitTimezone ? ` (${pol.lastExitTimezone})` : ''}`;
    } else if (pol && !pol.enabled && pol.host) {
      el.classList.add('warn');
      dot.className = 'dot off pulse';
      lbl.textContent = t('shield.proxyOffWarn');
      el.title = t('shield.proxyOffHint');
    } else {
      el.classList.add('direct');
      dot.className = 'dot warn';
      lbl.textContent = t('shield.directIp');
      el.title = t('shield.directHint');
    }
    el.append(icon('shield', 14), dot, lbl);
  }

  // Outbound traffic is blocked until the owner saves a readable proxy policy again.
  updatePolicyBanner() {
    const bar = this._shellEls.policyBanner;
    if (!bar) return;
    bar.hidden = !this.policyError;
    if (!this.policyError) {
      bar.replaceChildren();
      return;
    }
    const txt = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = t('shield.policyErrorTitle');
    const sub = document.createElement('div');
    sub.className = 'muted';
    sub.textContent = this.policyError;
    txt.append(strong, sub);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm btn-primary';
    btn.textContent = t('shield.policyErrorFix');
    btn.addEventListener('click', () => this.openSpace('settings', 'network'));
    bar.replaceChildren(txt, btn);
  }

  // A new web build is installed. The owner picks the moment, and unsent drafts survive the reload.
  updateUpdatePill() {
    const pill = this._shellEls.updateBtn;
    if (!pill) return;
    pill.hidden = !this._updateReady;
    pill.textContent = t('update.ready');
  }

  applyUpdate() {
    if (!this.views.commander.stashDrafts()) {
      showToast(t('update.imagesPending'), true);
      return;
    }
    if (this._viewSlot && this._viewSlot.hasUnsavedFields()) {
      showToast(t('update.formPending'), true);
      return;
    }
    window.location.reload();
  }

  setGlobalSigilState(state) {
    this.sigilState = state || 'idle';
    setSigilState(this.sigilEl, this.sigilState);
  }

  async switchTab(tabId) {
    const map = {
      commander: ['chat', null],
      chat: ['chat', null],
      pulse: ['tasks', 'goals'],
      goals: ['tasks', 'goals'],
      schedules: ['tasks', 'schedules'],
      memory: ['tasks', 'memory'],
      drive: ['space', 'files'],
      files: ['space', 'files'],
      mail: ['space', 'mail'],
      safe: ['space', 'safe'],
      browser: ['stage', 'browser'],
      skydive: ['stage', 'screen'],
      screen: ['stage', 'screen'],
      cairn: ['lab', 'cairn'],
      coding: ['lab', 'coding'],
      downloads: ['settings', 'security'],
      settings: ['settings', 'ai']
    };
    const target = map[tabId] || ['chat', null];
    await this.openSpace(target[0], target[1]);
  }

  async openSpace(space, sub = null) {
    this.activeSpace = space;
    if (sub && Object.prototype.hasOwnProperty.call(this.subTab, space)) {
      this.subTab[space] = sub;
    }
    if (space !== 'chat' && this.stagePanel.open) {
      await this.stagePanel.hide();
    }
    this.mobileNavOpen = false;
    this.ensureShell();
    this.syncShellState();
    await this.mountActiveView();
  }

  async createNewChat() {
    const id = `chat_${Date.now().toString(36)}`;
    this.activeSessionId = id;
    clientStore.set(`session:${id}`, { id, messages: [], activePlan: null });
    this.views.commander.setSession(id);
    this.activeSpace = 'chat';
    this.mobileNavOpen = false;
    this.ensureShell();
    this.syncShellState();
    await this.mountActiveView();
  }

  async openChatSession(id) {
    this.activeSessionId = id || 'main';
    this.views.commander.setSession(this.activeSessionId);
    this.activeSpace = 'chat';
    this.mobileNavOpen = false;
    this.ensureShell();
    this.syncShellState();
    await this.mountActiveView();
  }

  openCommanderWithDraft(text) {
    const cmd = this.views.commander;
    cmd.pendingDraftText = [cmd.pendingDraftText, text].filter(Boolean).join('\n\n');
    this.openSpace('chat');
  }

  async openCodingJob(jobId) {
    this.activeSpace = 'lab';
    this.subTab.lab = 'coding';
    this.mobileNavOpen = false;
    if (this.stagePanel.open) await this.stagePanel.hide();
    this.ensureShell();
    this.syncShellState();
    await this.mountActiveView(jobId);
  }

  async refreshSessions() {
    try {
      const resp = await apiFetch('/api/v1/sessions?list=1');
      this.sessions = (resp && resp.sessions) || [];
      clientStore.set('sessions', this.sessions);
    } catch {
      // ignore
    }
  }

  startSSE() {
    if (this.stream) this.stream.close();
    this.stream = new NyxEventStream(
      (type, data) => {
        if (type === 'approval' || type === 'approval-resolved' || type === 'sentinel-approval') {
          this.refreshBadges();
        }
        if (type === 'ready') {
          this.onStreamReady(data);
          return;
        }
        if (type === 'workspace-grant' && data) {
          clientStore.set('sentinelPolicy', data);
        }
        if (type === 'plan-updated') {
          clientStore.invalidate('models');
          clientStore.invalidate('plans');
        }
        if (type === 'run' && data && (data.type === 'done' || data.type === 'error')) {
          this.refreshSessions().then(() => this.renderThreadListOnly());
        }
        if (type === 'browser-state' && data) {
          clientStore.set('browser', data);
        }

        // Route live SSE to Stage Panel
        this.stagePanel.onSSE(type, data);

        // Route live SSE to active view
        const active = this.activeViewInstance();
        if (active && typeof active.onSSE === 'function') {
          active.onSSE(type, data);
        }
        // Keep commander run stream synchronized even while looking at another space
        if (active !== this.views.commander && (type === 'run' || type === 'approval' || type === 'approval-resolved' || type === 'sentinel-approval')) {
          this.views.commander.onSSE(type, data);
        }
      },
      (state) => {
        this.sseState = state;
        this.updateStatusPill();
      }
    );
    this.stream.connect();
  }

  // The stream (re)connected. After a gap nothing cached can be trusted, so read it again.
  onStreamReady(info) {
    if (info.resync) {
      clientStore.invalidateAll();
      this.refreshBadges();
      this.refreshSessions().then(() => this.renderThreadListOnly());
      this.refreshPrivacyShield();
      const view = this._mountedView;
      if (view && view !== this.views.commander && typeof view.reload === 'function') {
        Promise.resolve(view.reload()).then(() => {
          if (this._mountedView === view) view.render();
        }).catch(() => {});
      }
    }
    this.views.commander.onReady(info);
  }

  async refreshBadges() {
    try {
      const resp = await clientStore.swr(
        'approvals',
        (signal) => apiFetch('/api/v1/sentinel/approvals', { signal }),
        { force: true }
      );
      if (!resp) return;
      this.pendingApprovals = (resp.approvals || []).length;
      const badge = document.getElementById('badge-chat');
      if (badge) {
        badge.textContent = this.pendingApprovals > 0 ? String(this.pendingApprovals) : '';
        badge.style.display = this.pendingApprovals > 0 ? 'inline-block' : 'none';
      }
    } catch {
      // ignore
    }
  }

  renderThreadListOnly() {
    const wrap = this._shellEls.threadsEl || document.getElementById('sidebar-threads');
    if (!wrap) return;
    wrap.replaceChildren();
    const threads = this.sessions.filter((s) => s.messageCount > 0 || s.id === this.activeSessionId);
    if (threads.length === 0) return;

    const head = document.createElement('div');
    head.className = 'thread-heading';
    head.textContent = t('nav.recentChats');
    wrap.appendChild(head);

    for (const s of threads.slice(0, 24)) {
      const row = document.createElement('div');
      row.className = `thread-row${this.activeSpace === 'chat' && this.activeSessionId === s.id ? ' active' : ''}`;

      if (this._editingSessionId === s.id) {
        const inp = document.createElement('input');
        inp.className = 'thread-edit-input';
        inp.value = s.title || '';
        inp.maxLength = 120;
        let done = false;
        const commit = async (save) => {
          if (done) return;
          done = true;
          const nextTitle = inp.value.trim();
          this._editingSessionId = null;
          if (save && nextTitle && nextTitle !== s.title) {
            try {
              await apiFetch('/api/v1/sessions', {
                method: 'PATCH',
                body: { id: s.id, title: nextTitle }
              });
              await this.refreshSessions();
            } catch (err) {
              showToast(err.message, true);
            }
          }
          this.renderThreadListOnly();
        };
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
          else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
        });
        inp.addEventListener('blur', () => commit(true));
        row.appendChild(inp);
        wrap.appendChild(row);
        requestAnimationFrame(() => { inp.focus(); inp.select(); });
        continue;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'thread-btn';
      btn.title = s.title;
      btn.textContent = s.title || t('nav.newChat');
      btn.addEventListener('click', () => this.openChatSession(s.id));

      const ren = document.createElement('button');
      ren.type = 'button';
      ren.className = 'thread-del';
      ren.title = t('action.rename');
      ren.appendChild(icon('edit', 12));
      ren.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this._confirmDeleteSessionId = null;
        this._editingSessionId = s.id;
        this.renderThreadListOnly();
      });

      if (this._confirmDeleteSessionId === s.id) {
        const conf = document.createElement('button');
        conf.type = 'button';
        conf.className = 'thread-del-confirm';
        conf.textContent = t('action.confirmDelete');
        conf.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          clearTimeout(this._confirmDeleteTimer);
          this._confirmDeleteSessionId = null;
          try {
            await apiFetch(`/api/v1/sessions?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' });
            this.views.commander.clearSessionRun(s.id);
            clientStore.delete(`session:${s.id}`);
            clientStore.delete(`workspace:${s.id}`);
            if (this.activeSessionId === s.id) {
              this.activeSessionId = 'main';
              this.views.commander.setSession('main');
            }
            await this.refreshSessions();
            this.renderThreadListOnly();
            if (this.activeSpace === 'chat') {
              await this.mountActiveView();
            }
          } catch (err) {
            showToast(err.message, true);
          }
        });
        row.append(btn, conf);
      } else {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'thread-del';
        del.title = t('action.delete');
        del.appendChild(icon('trash', 13));
        del.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this._confirmDeleteSessionId = s.id;
          clearTimeout(this._confirmDeleteTimer);
          this._confirmDeleteTimer = setTimeout(() => {
            if (this._confirmDeleteSessionId === s.id) {
              this._confirmDeleteSessionId = null;
              this.renderThreadListOnly();
            }
          }, 4000);
          this.renderThreadListOnly();
        });
        row.append(btn, ren, del);
      }
      wrap.appendChild(row);
    }
  }

  // Build the persistent App Shell DOM ONCE so navigating between threads/spaces/tabs NEVER flashes!
  ensureShell() {
    if (this._shellBuilt && this._shellEls.shell && this._shellEls.shell.isConnected) {
      return;
    }

    const shell = document.createElement('div');
    shell.className = 'shell';

    const backdrop = document.createElement('div');
    backdrop.className = 'sidebar-backdrop';
    backdrop.addEventListener('click', () => {
      this.mobileNavOpen = false;
      shell.classList.remove('mobile-nav-open');
    });

    // Slim Collapsible Sidebar
    const sidebar = document.createElement('aside');
    sidebar.className = 'sidebar';

    const sTop = document.createElement('div');
    sTop.className = 'sidebar-top';

    const brand = document.createElement('div');
    brand.className = 'brand-row';
    brand.addEventListener('click', () => openAppearanceModal(() => this.syncAppearanceLive()));
    this.sigilEl = createSigil(32, this.sigilState);
    const bName = document.createElement('span');
    bName.className = 'brand-name';
    bName.textContent = 'Nyx';
    brand.append(this.sigilEl, bName);

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'icon-btn';
    collapseBtn.appendChild(icon('sidebar', 17));
    collapseBtn.addEventListener('click', () => {
      if (window.innerWidth <= 860) {
        this.mobileNavOpen = false;
        shell.classList.remove('mobile-nav-open');
      } else {
        this.sidebarCollapsed = !this.sidebarCollapsed;
        shell.classList.toggle('sidebar-collapsed', this.sidebarCollapsed);
      }
    });
    sTop.append(brand, collapseBtn);
    sidebar.appendChild(sTop);

    const newChatBtn = document.createElement('button');
    newChatBtn.type = 'button';
    newChatBtn.className = 'new-chat-btn';
    const newChatLbl = document.createElement('span');
    newChatBtn.append(icon('plus', 16), newChatLbl);
    newChatBtn.addEventListener('click', () => this.createNewChat());
    sidebar.appendChild(newChatBtn);

    const nav = document.createElement('nav');
    nav.className = 'nav-primary';
    const navButtons = {};
    for (const item of NAV_ITEMS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nav-btn';
      const lbl = document.createElement('span');
      lbl.className = 'nav-btn-label';
      btn.append(icon(item.icon, 16), lbl);
      if (item.id === 'chat') {
        const b = document.createElement('span');
        b.id = 'badge-chat';
        b.className = 'nav-badge';
        b.style.display = 'none';
        btn.appendChild(b);
      }
      btn.addEventListener('click', () => this.openSpace(item.id));
      nav.appendChild(btn);
      navButtons[item.id] = { btn, lbl, key: item.key };
    }
    sidebar.appendChild(nav);

    const threadsEl = document.createElement('div');
    threadsEl.id = 'sidebar-threads';
    threadsEl.className = 'sidebar-threads';
    sidebar.appendChild(threadsEl);

    const dock = document.createElement('div');
    dock.className = 'sidebar-dock';

    const shellInfo = getShellInfo();
    if (shellInfo) {
      const sp = document.createElement('div');
      sp.className = 'shell-pill';
      const stxt = document.createElement('span');
      stxt.textContent = shellInfo.label;
      const sbtn = document.createElement('button');
      sbtn.type = 'button';
      sbtn.className = 'btn btn-sm';
      sbtn.style.padding = '2px 8px';
      sbtn.textContent = t('shell.switchServer');
      sbtn.addEventListener('click', () => openNativeShellSettings());
      sp.append(stxt, sbtn);
      dock.appendChild(sp);
    }

    const shieldBtn = document.createElement('button');
    shieldBtn.type = 'button';
    shieldBtn.id = 'privacy-shield-pill';
    shieldBtn.className = 'privacy-shield-pill direct';
    shieldBtn.addEventListener('click', () => this.openSpace('settings', 'network'));
    dock.appendChild(shieldBtn);

    const updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.className = 'btn btn-sm btn-primary update-pill';
    updateBtn.hidden = true;
    updateBtn.addEventListener('click', () => this.applyUpdate());
    dock.appendChild(updateBtn);

    const settingsNavBtn = document.createElement('button');
    settingsNavBtn.type = 'button';
    settingsNavBtn.className = 'nav-btn';
    const settingsLbl = document.createElement('span');
    settingsLbl.className = 'nav-btn-label';
    settingsNavBtn.append(icon('sliders', 16), settingsLbl);
    settingsNavBtn.addEventListener('click', () => this.openSpace('settings', this.subTab.settings || 'ai'));
    dock.appendChild(settingsNavBtn);

    const dockRow = document.createElement('div');
    dockRow.className = 'dock-row';

    const statusEl = document.createElement('div');
    statusEl.id = 'sse-status-pill';
    statusEl.className = 'dock-status';

    const dockBtns = document.createElement('div');
    dockBtns.className = 'dock-actions';

    const lookBtn = document.createElement('button');
    lookBtn.type = 'button';
    lookBtn.className = 'icon-btn';
    const sw = document.createElement('span');
    sw.className = 'swatch-dot';
    lookBtn.appendChild(sw);
    lookBtn.addEventListener('click', () => openAppearanceModal(() => this.syncAppearanceLive()));

    const langBtn = document.createElement('button');
    langBtn.type = 'button';
    langBtn.className = 'dock-lang-btn';
    langBtn.addEventListener('click', () => this.switchLanguageLive());

    const outBtn = document.createElement('button');
    outBtn.type = 'button';
    outBtn.className = 'icon-btn';
    outBtn.appendChild(icon('logout', 15));
    outBtn.addEventListener('click', () => this.signOut());

    dockBtns.append(lookBtn, langBtn, outBtn);
    dockRow.append(statusEl, dockBtns);
    dock.appendChild(dockRow);
    sidebar.appendChild(dock);

    // Main Canvas + Whisper-Quiet Header + Split Computer Stage
    const main = document.createElement('main');
    main.className = 'main-area';

    const topbar = document.createElement('header');
    topbar.className = 'topbar';

    const topLeft = document.createElement('div');
    topLeft.className = 'topbar-left';

    const openNavBtn = document.createElement('button');
    openNavBtn.type = 'button';
    openNavBtn.className = 'icon-btn topbar-nav-toggle';
    openNavBtn.appendChild(icon('sidebar', 17));
    openNavBtn.addEventListener('click', () => {
      if (window.innerWidth <= 860) {
        this.mobileNavOpen = !this.mobileNavOpen;
        shell.classList.toggle('mobile-nav-open', this.mobileNavOpen);
      } else {
        this.sidebarCollapsed = !this.sidebarCollapsed;
        shell.classList.toggle('sidebar-collapsed', this.sidebarCollapsed);
      }
    });

    const topTitle = document.createElement('div');
    topTitle.className = 'topbar-title';
    topLeft.append(openNavBtn, topTitle);

    const topCenter = document.createElement('div');
    topCenter.className = 'topbar-center';

    const topRight = document.createElement('div');
    topRight.className = 'topbar-right';

    topbar.append(topLeft, topCenter, topRight);

    const splitHost = document.createElement('div');
    splitHost.className = 'workspace-split';

    const body = document.createElement('section');
    body.id = 'view-body';
    body.className = 'view-body';

    const stageHost = document.createElement('aside');
    stageHost.id = 'stage-host';
    stageHost.className = 'computer-stage';
    stageHost.setAttribute('aria-hidden', 'true');
    guardForms(stageHost);
    this.stagePanel.attach(stageHost);

    splitHost.append(body, stageHost);
    const policyBanner = document.createElement('div');
    policyBanner.className = 'proxy-warn-banner policy-banner';
    policyBanner.hidden = true;

    main.append(topbar, policyBanner, splitHost);
    shell.append(backdrop, sidebar, main);
    this.root.replaceChildren(shell);

    this._shellEls = {
      shell,
      brand,
      newChatLbl,
      navButtons,
      settingsNavBtn,
      settingsLbl,
      threadsEl,
      shieldBtn,
      updateBtn,
      policyBanner,
      statusEl,
      lookBtn,
      langBtn,
      outBtn,
      topTitle,
      topCenter,
      topRight,
      viewBody: body,
      stageHost
    };
    this._shellBuilt = true;
  }

  // Updates active nav highlights, titles, segmented tabs, and i18n labels in 0ms without recreating DOM!
  syncShellState() {
    if (!this._shellBuilt) return;
    const els = this._shellEls;
    els.shell.classList.toggle('sidebar-collapsed', this.sidebarCollapsed);
    els.shell.classList.toggle('mobile-nav-open', this.mobileNavOpen);

    els.brand.title = t('look.trigger');
    els.newChatLbl.textContent = t('nav.newChat');
    for (const [id, item] of Object.entries(els.navButtons)) {
      item.lbl.textContent = t(item.key);
      item.btn.classList.toggle('active', this.activeSpace === id);
    }
    els.settingsLbl.textContent = t('nav.settings');
    els.settingsNavBtn.classList.toggle('active', this.activeSpace === 'settings');
    els.lookBtn.title = t('look.trigger');
    els.langBtn.textContent = t('action.lang');
    els.langBtn.title = t('palette.toggleLang');
    els.outBtn.title = t('action.signout');

    const badge = document.getElementById('badge-chat');
    if (badge) {
      badge.textContent = this.pendingApprovals > 0 ? String(this.pendingApprovals) : '';
      badge.style.display = this.pendingApprovals > 0 ? 'inline-block' : 'none';
    }

    els.topTitle.textContent = t(TITLE_KEYS[this.activeSpace] || 'cmd.title');
    els.viewBody.classList.toggle('chat-mode', this.activeSpace === 'chat');

    // Segmented space tabs
    els.topCenter.replaceChildren();
    const subTabs = SPACE_TABS[this.activeSpace];
    if (subTabs && subTabs.length > 0) {
      const seg = document.createElement('div');
      seg.className = 'space-tabs';
      for (const tab of subTabs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `space-tab${this.subTab[this.activeSpace] === tab.id ? ' active' : ''}`;
        b.textContent = t(tab.key);
        b.addEventListener('click', () => this.openSpace(this.activeSpace, tab.id));
        seg.appendChild(b);
      }
      els.topCenter.appendChild(seg);
    }

    // Topbar right actions
    els.topRight.replaceChildren();
    if (this.activeSpace === 'chat') {
      const stageBtn = document.createElement('button');
      stageBtn.type = 'button';
      stageBtn.className = `kbd-btn${this.stagePanel.open ? ' active' : ''}`;
      stageBtn.title = t('stage.open');
      stageBtn.append(icon('globe', 14), document.createTextNode(t('stage.toggle')));
      stageBtn.addEventListener('click', () => this.toggleStage());
      els.topRight.appendChild(stageBtn);

      const drawerBtn = document.createElement('button');
      drawerBtn.type = 'button';
      drawerBtn.className = `kbd-btn${this.views.commander.drawerOpen ? ' active' : ''}`;
      drawerBtn.title = t('cmd.contextDrawer');
      drawerBtn.append(icon('panelRight', 14), document.createTextNode(t('cmd.contextDrawer')));
      drawerBtn.addEventListener('click', () => {
        this.views.commander.toggleDrawer();
        drawerBtn.classList.toggle('active', this.views.commander.drawerOpen);
      });
      els.topRight.appendChild(drawerBtn);
    }

    const palBtn = document.createElement('button');
    palBtn.type = 'button';
    palBtn.className = 'kbd-btn';
    palBtn.append(icon('search', 14));
    const palKbd = document.createElement('span');
    palKbd.className = 'kbd';
    palKbd.textContent = '⌘K';
    palBtn.appendChild(palKbd);
    palBtn.addEventListener('click', () => this.palette.open());
    els.topRight.appendChild(palBtn);

    this.updateStatusPill();
    this.updatePrivacyShield();
    this.updateUpdatePill();
    this.renderThreadListOnly();
  }

  updateStatusPill() {
    const pill = this._shellEls.statusEl || document.getElementById('sse-status-pill');
    if (!pill) return;
    const dot = document.createElement('span');
    dot.className = this.sseState === 'online' ? 'dot' : (this.sseState === 'offline' ? 'dot off' : 'dot warn pulse');
    const txt = document.createElement('span');
    txt.textContent = t(
      this.sseState === 'online'
        ? 'status.online'
        : (this.sseState === 'offline' ? 'status.offline' : 'status.reconnecting')
    );
    pill.replaceChildren(dot, txt);
  }

  async mountActiveView(target = null) {
    const host = this._shellEls.viewBody || document.getElementById('view-body');
    if (!host) return;
    const nextView = this.activeViewInstance();
    if (this._mountedView && this._mountedView !== nextView) {
      this.unmountCurrentView();
    }
    // Views paint into their own slot. Leaving a view retires its slot, so whatever a slow mount
    // does afterwards stays off screen.
    if (!this._viewSlot || this._viewSlot.parentNode !== host) {
      if (this._viewSlot) this._viewSlot.retire();
      this._viewSlot = createViewSlot();
      host.replaceChildren(this._viewSlot);
      host.scrollTop = 0;
    }
    const slot = this._viewSlot;
    this._mountedView = nextView;
    if (nextView === this.views.commander) {
      nextView.setSession(this.activeSessionId);
      await nextView.mount(slot);
    } else if (nextView === this.views.pulse) {
      await nextView.mount(slot, this.subTab.tasks);
    } else if (nextView === this.views.settings) {
      await nextView.mount(slot, this.subTab.settings);
    } else {
      await nextView.mount(slot, target);
    }
    // A mount that finished after its view was left may have started timers or streams.
    if (this._mountedView !== nextView) this._leaveView(nextView);
  }

  async signOut() {
    this.unmountCurrentView();
    await this.stagePanel.hide();
    this._shellBuilt = false;
    clientStore.clear();
    this.views.commander.resetAll();
    if (this.stream) this.stream.close();
    try {
      await apiFetch('/api/v1/auth/signout', { method: 'POST' });
    } catch {
      // ignore
    }
    await clearDeviceApprovalKeys();
    if (navigator.serviceWorker && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'SIGNOUT' });
    }
    this.boot();
  }
}

const app = new NyxApp();
app.boot();
