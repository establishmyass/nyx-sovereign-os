// Tasks & Memory — Progressive Disclosure (Goals · Schedules · Memory)
import { apiFetch, isAbortError, showToast } from './api.js';
import { t } from './i18n.js';
import { loadingState, runAction, ViewLife } from './view-life.js';

const REVISION_PAGE = 20;
const KNOWN_STATUS = ['active', 'paused', 'paused_owner', 'completed', 'failed', 'error', 'pending', 'running', 'done', 'idle'];

function statusText(status) {
  return KNOWN_STATUS.includes(status) ? t(`pulse.status.${status}`) : String(status || '');
}

export class PulseView {
  constructor(app) {
    this.app = app;
    this.root = null;
    this.activeTab = 'goals';
    this.schedules = [];
    this.goals = [];
    this.memories = [];
    this.revisions = [];
    this.revisionsMore = false;
    this.revisionsLoading = false;
    this.historyDocId = '';
    this.loaded = new Set(); // tabs that have been read at least once
    this._life = new ViewLife();
    this._revToken = 0;
    this.memoryQuery = '';
    this.editingMemory = null;
    this.schedCadence = 'daily';
    this.modalKind = null; // 'goal' | 'schedule' | 'memory' | 'history' | null
  }

  unmount() {
    this._life.stop();
    this.modalKind = null;
    this.root = null;
  }

  async mount(container, tab = 'goals') {
    this.root = container;
    const next = tab || 'goals';
    if (next !== this.activeTab) this.modalKind = null;
    this.activeTab = next;
    this.render();
    await this.reload();
    this.render();
  }

  // Reads only what the open tab shows.
  async reload() {
    if (!this.root) return;
    const token = this._life.start();
    const signal = this._life.signal;
    const tab = this.activeTab;
    try {
      if (tab === 'memory') {
        const query = this.memoryQuery.trim();
        const resp = await apiFetch(query ? `/api/v1/memory?q=${encodeURIComponent(query)}` : '/api/v1/memory', { signal });
        if (!this._life.isCurrent(token)) return;
        this.memories = query
          ? ((resp && resp.hits) || []).map((h) => h.doc || h)
          : ((resp && resp.items) || []);
      } else {
        const kind = tab === 'schedules' ? 'schedules' : 'goals';
        const resp = await apiFetch(`/api/v1/pulse?kind=${kind}`, { signal });
        if (!this._life.isCurrent(token)) return;
        this[kind] = (resp && resp[kind]) || [];
      }
    } catch (err) {
      if (this._life.isCurrent(token) && !isAbortError(err)) showToast(err.message, true);
    }
    if (this._life.isCurrent(token)) this.loaded.add(tab);
  }

  async refresh() {
    await this.reload();
    this.render();
  }

  onSSE(type) {
    if (type === 'pulse-update' && this.activeTab !== 'memory') this.refresh();
  }

  act(button, fn) {
    return runAction(button, async () => {
      await fn();
      await this.refresh();
    });
  }

  openHistory(docId = '') {
    this.historyDocId = docId;
    this.modalKind = 'history';
    this.loadRevisions(true);
  }

  async loadRevisions(reset) {
    const token = ++this._revToken;
    if (reset) {
      this.revisions = [];
      this.revisionsMore = false;
    }
    this.revisionsLoading = true;
    this.render();
    try {
      const params = [`offset=${this.revisions.length}`, `limit=${REVISION_PAGE}`];
      if (this.historyDocId) params.unshift(`docId=${encodeURIComponent(this.historyDocId)}`);
      const resp = await apiFetch(`/api/v1/memory/revisions?${params.join('&')}`);
      if (token !== this._revToken) return;
      const seen = new Set(this.revisions.map((r) => r.revId));
      this.revisions = this.revisions.concat(((resp && resp.revisions) || []).filter((r) => !seen.has(r.revId)));
      this.revisionsMore = Boolean(resp && resp.hasMore);
    } catch (err) {
      if (token === this._revToken) showToast(err.message, true);
    } finally {
      if (token === this._revToken) {
        this.revisionsLoading = false;
        this.render();
      }
    }
  }

  render() {
    if (!this.root) return;
    const wrap = document.createElement('div');
    wrap.className = 'canvas-center';

    if (this.activeTab === 'schedules') {
      wrap.appendChild(this.renderSchedulesTab());
    } else if (this.activeTab === 'memory') {
      wrap.appendChild(this.renderMemoryTab());
    } else {
      wrap.appendChild(this.renderGoalsTab());
    }

    this.root.replaceChildren(wrap);
    if (this.modalKind) {
      this.root.appendChild(this.renderModal());
    }
  }

  renderGoalsTab() {
    const frag = document.createDocumentFragment();
    const head = document.createElement('div');
    head.className = 'section-head';
    const h2 = document.createElement('h2');
    h2.textContent = t('pulse.goalsTitle');
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn btn-primary btn-sm';
    addBtn.textContent = `+ ${t('pulse.newGoal')}`;
    addBtn.addEventListener('click', () => { this.modalKind = 'goal'; this.render(); });
    head.append(h2, addBtn);
    frag.appendChild(head);

    if (!this.loaded.has('goals')) {
      frag.appendChild(loadingState());
      return frag;
    }
    if (this.goals.length === 0) {
      const emp = document.createElement('div');
      emp.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('pulse.noGoals');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = `+ ${t('pulse.newGoal')}`;
      b.addEventListener('click', () => { this.modalKind = 'goal'; this.render(); });
      emp.append(p, b);
      frag.appendChild(emp);
      return frag;
    }

    const card = document.createElement('div');
    card.className = 'card';
    for (const g of this.goals) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.style.alignItems = 'flex-start';

      const info = document.createElement('div');
      info.style.flex = '1';
      const top = document.createElement('div');
      top.className = 'row';
      const nm = document.createElement('strong');
      nm.textContent = g.title;
      const st = document.createElement('span');
      st.className = `step-badge ${g.status}`;
      st.textContent = `${statusText(g.status)} · ${g.completedWaves}/${g.maxWaves}`;
      top.append(nm, st);

      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.style.marginTop = '4px';
      meta.textContent = g.lastSummary || g.objective || '';
      info.append(top, meta);

      const subParts = [];
      if (g.budgetUsd > 0 || g.spentUsd > 0) {
        subParts.push(`$${Number(g.spentUsd || 0).toFixed(3)}${g.budgetUsd > 0 ? ` / $${Number(g.budgetUsd).toFixed(2)}` : ''}`);
      }
      if (g.deliverablePath) subParts.push(g.deliverablePath);
      if (subParts.length > 0) {
        const extra = document.createElement('div');
        extra.className = 'muted mono';
        extra.style.marginTop = '4px';
        extra.textContent = subParts.join(' · ');
        info.appendChild(extra);
      }
      if (g.lastNote && g.status !== 'completed') {
        const bad = g.status === 'failed' || g.status === 'paused_owner';
        const note = document.createElement('div');
        note.className = bad ? 'sev-critical' : 'muted';
        note.style.fontSize = '0.8rem';
        note.style.marginTop = '4px';
        note.textContent = g.lastNote;
        info.appendChild(note);
      }
      const checkpoints = Array.isArray(g.checkpoints) ? g.checkpoints : [];
      if (checkpoints.length > 0) {
        const cpWrap = document.createElement('div');
        cpWrap.className = 'row';
        cpWrap.style.marginTop = '6px';
        for (const cp of checkpoints) {
          const pill = document.createElement('span');
          pill.className = `tool-pill ${cp.status || 'pending'}`;
          pill.textContent = `${cp.title} · ${statusText(cp.status || 'pending')}`;
          cpWrap.appendChild(pill);
        }
        info.appendChild(cpWrap);
        for (const cp of checkpoints) {
          if (!cp.summary || (cp.status !== 'failed' && cp.status !== 'paused_owner')) continue;
          const why = document.createElement('div');
          why.className = 'sev-critical';
          why.style.fontSize = '0.8rem';
          why.style.marginTop = '4px';
          why.textContent = `${cp.title}: ${cp.summary}`;
          info.appendChild(why);
        }
      }

      const acts = document.createElement('div');
      acts.className = 'row';
      if (g.status !== 'completed') {
        const tb = document.createElement('button');
        tb.type = 'button';
        tb.className = 'btn btn-sm';
        tb.textContent = g.status === 'active' ? t('cairn.pause') : t('cairn.resume');
        tb.addEventListener('click', () => this.act(tb, () => apiFetch(
          `/api/v1/pulse/goals/${encodeURIComponent(g.id)}/control`,
          { method: 'POST', body: { action: g.status === 'active' ? 'pause' : 'resume' } }
        )));
        acts.appendChild(tb);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn btn-sm btn-ghost';
      del.textContent = t('action.delete');
      del.addEventListener('click', () => this.act(del, () => apiFetch(
        `/api/v1/pulse/goals/${encodeURIComponent(g.id)}`,
        { method: 'DELETE' }
      )));
      acts.appendChild(del);

      row.append(info, acts);
      card.appendChild(row);
    }
    frag.appendChild(card);
    return frag;
  }

  renderSchedulesTab() {
    const frag = document.createDocumentFragment();
    const head = document.createElement('div');
    head.className = 'section-head';
    const h2 = document.createElement('h2');
    h2.textContent = t('pulse.schedTitle');
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn btn-primary btn-sm';
    addBtn.textContent = `+ ${t('pulse.newSched')}`;
    addBtn.addEventListener('click', () => { this.modalKind = 'schedule'; this.render(); });
    head.append(h2, addBtn);
    frag.appendChild(head);

    if (!this.loaded.has('schedules')) {
      frag.appendChild(loadingState());
      return frag;
    }
    if (this.schedules.length === 0) {
      const emp = document.createElement('div');
      emp.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('pulse.noScheds');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = `+ ${t('pulse.newSched')}`;
      b.addEventListener('click', () => { this.modalKind = 'schedule'; this.render(); });
      emp.append(p, b);
      frag.appendChild(emp);
      return frag;
    }

    const card = document.createElement('div');
    card.className = 'card';
    for (const s of this.schedules) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const info = document.createElement('div');
      info.style.flex = '1';
      const top = document.createElement('div');
      top.className = 'row';
      const nm = document.createElement('strong');
      nm.textContent = s.title;
      const cadence = document.createElement('span');
      cadence.className = 'status-pill mono';
      cadence.textContent = s.dailyAtHHMM ? `UTC ${s.dailyAtHHMM}` : `${s.intervalMinutes}m`;
      top.append(nm, cadence);
      const waiting = s.lastStatus === 'paused_owner';
      const failed = s.lastStatus === 'error' || s.lastStatus === 'failed';
      const state = s.enabled || waiting ? s.lastStatus : 'paused';
      if (state && state !== 'idle') {
        const badge = document.createElement('span');
        badge.className = `step-badge ${failed ? 'failed' : state}`;
        badge.textContent = statusText(state);
        top.appendChild(badge);
      }
      const sub = document.createElement('div');
      sub.className = 'muted';
      sub.style.marginTop = '4px';
      sub.textContent = s.lastSummary || s.prompt || '';
      info.append(top, sub);
      if (s.lastNote && (waiting || failed)) {
        const note = document.createElement('div');
        note.className = 'sev-critical';
        note.style.fontSize = '0.8rem';
        note.style.marginTop = '4px';
        note.textContent = s.lastNote;
        info.appendChild(note);
      }

      const acts = document.createElement('div');
      acts.className = 'row';
      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'btn btn-sm btn-teal';
      runBtn.textContent = t('pulse.runNow');
      runBtn.addEventListener('click', () => this.act(runBtn, async () => {
        await apiFetch(`/api/v1/pulse/schedules/${encodeURIComponent(s.id)}/run`, { method: 'POST' });
        showToast(t('pulse.triggered'));
      }));
      const togBtn = document.createElement('button');
      togBtn.type = 'button';
      togBtn.className = 'btn btn-sm';
      // A schedule that stopped to ask the owner is not running, even though it is still enabled.
      const running = s.enabled && !waiting;
      togBtn.textContent = running ? t('cairn.pause') : t('cairn.resume');
      togBtn.addEventListener('click', () => this.act(togBtn, () => apiFetch(
        `/api/v1/pulse/schedules/${encodeURIComponent(s.id)}/toggle`,
        { method: 'POST', body: { enabled: !running } }
      )));
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-sm btn-ghost';
      delBtn.textContent = t('action.delete');
      delBtn.addEventListener('click', () => this.act(delBtn, () => apiFetch(
        `/api/v1/pulse/schedules/${encodeURIComponent(s.id)}`,
        { method: 'DELETE' }
      )));
      acts.append(runBtn, togBtn, delBtn);
      row.append(info, acts);
      card.appendChild(row);
    }
    frag.appendChild(card);
    return frag;
  }

  renderMemoryTab() {
    const frag = document.createDocumentFragment();
    const head = document.createElement('div');
    head.className = 'section-head';
    const h2 = document.createElement('h2');
    h2.textContent = t('mem.title');
    const acts = document.createElement('div');
    acts.className = 'row';
    const histBtn = document.createElement('button');
    histBtn.type = 'button';
    histBtn.className = 'btn btn-sm';
    histBtn.textContent = t('mem.history');
    histBtn.addEventListener('click', () => this.openHistory());
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn btn-primary btn-sm';
    addBtn.textContent = `+ ${t('mem.newMem')}`;
    addBtn.addEventListener('click', () => {
      this.editingMemory = null;
      this.modalKind = 'memory';
      this.render();
    });
    acts.append(histBtn, addBtn);
    head.append(h2, acts);
    frag.appendChild(head);

    const searchForm = document.createElement('form');
    searchForm.className = 'row';
    const searchIn = document.createElement('input');
    searchIn.className = 'input';
    searchIn.style.flex = '1';
    searchIn.placeholder = t('mem.searchPlaceholder');
    searchIn.value = this.memoryQuery;
    const searchBtn = document.createElement('button');
    searchBtn.type = 'submit';
    searchBtn.className = 'btn btn-sm';
    searchBtn.textContent = t('palette.trigger');
    searchForm.append(searchIn, searchBtn);
    if (this.memoryQuery) {
      const clrBtn = document.createElement('button');
      clrBtn.type = 'button';
      clrBtn.className = 'btn btn-sm btn-ghost';
      clrBtn.textContent = t('cmd.clear');
      clrBtn.addEventListener('click', async () => {
        this.memoryQuery = '';
        await this.reload();
        this.render();
      });
      searchForm.appendChild(clrBtn);
    }
    searchForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      this.memoryQuery = searchIn.value.trim();
      await this.reload();
      this.render();
    });
    frag.appendChild(searchForm);

    if (!this.loaded.has('memory')) {
      frag.appendChild(loadingState());
      return frag;
    }
    if (this.memories.length === 0) {
      const emp = document.createElement('div');
      emp.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('mem.noMemories');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = `+ ${t('mem.newMem')}`;
      b.addEventListener('click', () => {
        this.editingMemory = null;
        this.modalKind = 'memory';
        this.render();
      });
      emp.append(p, b);
      frag.appendChild(emp);
      return frag;
    }

    const card = document.createElement('div');
    card.className = 'card';
    for (const m of this.memories) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.style.alignItems = 'flex-start';
      const info = document.createElement('div');
      info.style.flex = '1';
      info.style.cursor = 'pointer';
      const openEditor = async () => {
        try {
          const full = await apiFetch(`/api/v1/memory?id=${encodeURIComponent(m.id)}`);
          this.editingMemory = (full && full.item) || m;
        } catch {
          this.editingMemory = m;
        }
        this.modalKind = 'memory';
        this.render();
      };
      info.addEventListener('click', openEditor);
      const nm = document.createElement('strong');
      nm.textContent = m.title;
      const body = document.createElement('div');
      body.className = 'muted';
      body.style.marginTop = '4px';
      body.style.whiteSpace = 'pre-wrap';
      body.textContent = String(m.content || '').slice(0, 260);
      info.append(nm, body);
      const rowActs = document.createElement('div');
      rowActs.className = 'row';
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-sm btn-ghost';
      editBtn.textContent = t('action.edit');
      editBtn.addEventListener('click', openEditor);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn btn-sm btn-ghost';
      del.textContent = t('action.delete');
      del.addEventListener('click', () => this.act(del, () => apiFetch(
        `/api/v1/memory/${encodeURIComponent(m.id)}`,
        { method: 'DELETE' }
      )));
      const hist = document.createElement('button');
      hist.type = 'button';
      hist.className = 'btn btn-sm btn-ghost';
      hist.textContent = t('mem.history');
      hist.addEventListener('click', () => this.openHistory(m.id));
      rowActs.append(editBtn, hist, del);
      row.append(info, rowActs);
      card.appendChild(row);
    }
    frag.appendChild(card);
    return frag;
  }

  renderModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.modalKind = null; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const titleKey = {
      goal: 'pulse.newGoal',
      schedule: 'pulse.newSched',
      memory: this.editingMemory ? 'mem.editMem' : 'mem.newMem',
      history: 'mem.revTitle'
    }[this.modalKind];
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t(titleKey);
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.modalKind = null; this.render(); });
    hdr.append(h, cls);
    card.appendChild(hdr);

    if (this.modalKind === 'goal') {
      const form = document.createElement('form');
      const titleIn = mkInput(form, t('pulse.goalName'), '');
      const objIn = mkTextarea(form, t('pulse.goalObj'), '');
      const g = document.createElement('div');
      g.className = 'grid-2';
      const budgetIn = mkInput(g, t('pulse.budget'), '1.00', 'number');
      const delivIn = mkInput(g, t('pulse.deliverable'), '');
      form.appendChild(g);
      const sub = document.createElement('button');
      sub.type = 'submit';
      sub.className = 'btn btn-primary';
      sub.style.width = '100%';
      sub.textContent = t('pulse.launchGoal');
      form.appendChild(sub);
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        try {
          await apiFetch('/api/v1/pulse/goals', {
            method: 'POST',
            body: {
              title: titleIn.value.trim(),
              objective: objIn.value.trim(),
              budgetUsd: Number(budgetIn.value || 0),
              deliverablePath: delivIn.value.trim()
            }
          });
          this.modalKind = null;
          showToast(t('pulse.goalStarted'));
          await this.reload();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      card.appendChild(form);
    } else if (this.modalKind === 'schedule') {
      const form = document.createElement('form');
      const titleIn = mkInput(form, t('pulse.schedName'), '');
      const promptIn = mkTextarea(form, t('pulse.schedPrompt'), '');

      const cadSeg = document.createElement('div');
      cadSeg.className = 'seg-row';
      cadSeg.style.marginBottom = '12px';
      for (const [id, key] of [['daily', 'pulse.cadenceDaily'], ['interval', 'pulse.cadenceInterval']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `seg-btn${this.schedCadence === id ? ' active' : ''}`;
        b.textContent = t(key);
        b.addEventListener('click', () => {
          this.schedCadence = id;
          this.render();
        });
        cadSeg.appendChild(b);
      }
      form.appendChild(cadSeg);

      let everyIn = null;
      let dailyIn = null;
      if (this.schedCadence === 'interval') {
        everyIn = mkInput(form, t('pulse.everyMin'), '60', 'number');
        everyIn.step = '1';
      } else {
        dailyIn = mkInput(form, t('pulse.dailyAt'), '08:30');
      }

      const sub = document.createElement('button');
      sub.type = 'submit';
      sub.className = 'btn btn-primary';
      sub.style.width = '100%';
      sub.textContent = t('pulse.addSched');
      form.appendChild(sub);
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        try {
          await apiFetch('/api/v1/pulse/schedules', {
            method: 'POST',
            body: {
              title: titleIn.value.trim(),
              prompt: promptIn.value.trim(),
              intervalMinutes: this.schedCadence === 'interval' ? Number(everyIn.value || 60) : 0,
              dailyAtHHMM: this.schedCadence === 'daily' ? dailyIn.value.trim() : '',
              mode: 'fast',
              enabled: true
            }
          });
          this.modalKind = null;
          showToast(t('set.saved'));
          await this.reload();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      card.appendChild(form);
    } else if (this.modalKind === 'memory') {
      const editing = this.editingMemory;
      const form = document.createElement('form');
      form.dataset.formScope = (editing && editing.id) || 'new';
      const tIn = mkInput(form, t('mem.fieldTitle'), editing ? (editing.title || '') : '');
      const cIn = mkTextarea(form, t('mem.fieldContent'), editing ? (editing.content || '') : '');
      cIn.rows = 8;
      const sub = document.createElement('button');
      sub.type = 'submit';
      sub.className = 'btn btn-primary';
      sub.style.width = '100%';
      sub.textContent = t('mem.saveBtn');
      form.appendChild(sub);
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (!tIn.value.trim() || !cIn.value.trim()) return;
        try {
          const body = {
            title: tIn.value.trim(),
            content: cIn.value.trim(),
            scope: (editing && editing.scope) || 'owner'
          };
          if (editing && editing.id) body.id = editing.id;
          await apiFetch('/api/v1/memory', { method: 'POST', body });
          this.modalKind = null;
          this.editingMemory = null;
          showToast(t('set.saved'));
          await this.reload();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      card.appendChild(form);
    } else if (this.modalKind === 'history') {
      const pick = document.createElement('select');
      pick.className = 'select';
      pick.style.marginBottom = '12px';
      const names = new Map(this.memories.map((m) => [m.id, m.title || m.id]));
      if (this.historyDocId && !names.has(this.historyDocId)) names.set(this.historyDocId, this.historyDocId);
      for (const [id, label] of [['', t('mem.allDocs')], ...names]) {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = label;
        if (id === this.historyDocId) opt.selected = true;
        pick.appendChild(opt);
      }
      // The choice applies at once and lives in historyDocId, not in a form.
      pick.dataset.ownState = '1';
      pick.addEventListener('change', () => this.openHistory(pick.value));
      card.appendChild(pick);

      if (this.revisions.length === 0) {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = this.revisionsLoading ? t('status.loading') : t('mem.noRevs');
        card.appendChild(p);
      }
      for (const r of this.revisions) {
        const row = document.createElement('div');
        row.className = 'list-row';
        const info = document.createElement('div');
        const snapTitle = (r.snapshot && r.snapshot.title) || r.docId;
        const nm = document.createElement('strong');
        nm.textContent = `${snapTitle} (${r.action})`;
        const meta = document.createElement('div');
        meta.className = 'muted';
        meta.textContent = new Date(r.timestamp).toLocaleString();
        info.append(nm, meta);
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.className = 'btn btn-sm btn-teal';
        rb.textContent = t('mem.rollback');
        rb.addEventListener('click', () => this.act(rb, async () => {
          await apiFetch('/api/v1/memory/rollback', { method: 'POST', body: { revId: r.revId } });
          showToast(t('mem.rolledBack'));
          this.modalKind = null;
        }));
        row.append(info, rb);
        card.appendChild(row);
      }
      if (this.revisionsMore) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'btn btn-sm';
        more.style.width = '100%';
        more.style.marginTop = '10px';
        more.disabled = this.revisionsLoading;
        more.textContent = this.revisionsLoading ? t('status.loading') : t('action.loadMore');
        more.addEventListener('click', () => this.loadRevisions(false));
        card.appendChild(more);
      }
    }

    backdrop.appendChild(card);
    return backdrop;
  }
}

function mkInput(parent, label, value, type = 'text') {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const i = document.createElement('input');
  i.className = 'input';
  i.type = type;
  i.value = value;
  if (type === 'number') i.step = '0.01';
  f.append(l, i);
  parent.appendChild(f);
  return i;
}

function mkTextarea(parent, label, value) {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const ta = document.createElement('textarea');
  ta.className = 'textarea';
  ta.rows = 3;
  ta.value = value;
  f.append(l, ta);
  parent.appendChild(f);
  return ta;
}
