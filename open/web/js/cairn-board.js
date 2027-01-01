// Deep Investigations (Cairn Fact-Intent Hypergraph) — Warm Film Palette & On-Demand Node Inspector
import { apiFetch, showToast } from './api.js';
import { sha3_512Hex, signApprovalProof } from './auth.js';
import { t } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { loadingState, runAction } from './view-life.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export class CairnBoardView {
  constructor(app) {
    this.app = app;
    this.projects = [];
    this.selectedId = null;
    this.activeProject = null;
    this.selectedNode = null;
    this.showNewModal = false;
    this.pan = { x: 0, y: 0, scale: 1 };
    this.activity = [];
    this.workspaceDirs = [];
    this.workspaceRoot = '';
    this.root = null;
    this._onPointerMove = null;
    this._onPointerUp = null;
    this._projectToken = 0;
    this._listToken = 0;
    this.loaded = false;
  }

  unmount() {
    this._unbindPanZoom();
    this._projectToken += 1;
    this.showNewModal = false;
    this.root = null;
  }

  _unbindPanZoom() {
    if (this._onPointerMove) {
      window.removeEventListener('pointermove', this._onPointerMove);
      this._onPointerMove = null;
    }
    if (this._onPointerUp) {
      window.removeEventListener('pointerup', this._onPointerUp);
      this._onPointerUp = null;
    }
  }

  async mount(container) {
    this.root = container;
    this.render();
    await Promise.all([this.loadList(), this.loadWorkspaceDirs()]);
    if (this.root !== container) return;
    this.loaded = true;
    if (!this.selectedId && this.projects.length > 0) {
      this.selectedId = this.projects[0].id;
    }
    if (this.selectedId) {
      await this.loadProject(this.selectedId);
    }
    this.render();
  }

  async loadWorkspaceDirs() {
    try {
      const resp = await apiFetch('/api/v1/workspace/dirs');
      this.workspaceDirs = (resp && resp.dirs) || [];
      this.workspaceRoot = (resp && resp.root) || '';
    } catch {
      this.workspaceDirs = [];
    }
  }

  openNewModal() {
    this.showNewModal = true;
    this.render();
  }

  async loadList() {
    const token = ++this._listToken;
    try {
      const resp = await apiFetch('/api/v1/cairn/projects');
      if (token !== this._listToken) return;
      this.projects = resp.projects || [];
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // Quick clicks race each other: only the newest one may fill the board.
  async loadProject(id) {
    const token = ++this._projectToken;
    const shown = this.activeProject ? this.activeProject.id : null;
    this.selectedId = id;
    try {
      const project = await apiFetch(`/api/v1/cairn/projects/${encodeURIComponent(id)}`);
      if (token !== this._projectToken) return;
      this.activeProject = project;
      if (shown !== id) {
        this.pan = { x: 0, y: 0, scale: 1 };
        this.activity = [];
      }
      const busy = project && (project.reason || (project.intents || []).some((i) => !i.to && i.worker));
      this.app.setGlobalSigilState(busy ? 'exploring' : 'idle');
    } catch (err) {
      if (token !== this._projectToken) return;
      this.selectedId = shown;
      showToast(err.message, true);
    }
  }

  async reload() {
    await this.loadList();
    if (this.selectedId) await this.loadProject(this.selectedId);
  }

  onSSE(type, data) {
    if (type === 'cairn-activity' && data) {
      if (!this.selectedId || !data.projectId || data.projectId === this.selectedId) {
        this.activity.push(data);
        if (this.activity.length > 20) this.activity = this.activity.slice(-20);
        const ticker = this.root && this.root.querySelector('#cairn-activity-line');
        if (ticker) {
          ticker.textContent = `[${data.intentId || data.stage || 'worker'}] ${data.message || data.command || data.status || ''}`;
        }
      }
      return;
    }
    if (type !== 'cairn-project' || !data) return;
    if (this.selectedId && data.id === this.selectedId) {
      this.activeProject = data;
    }
    this.loadList().then(() => this.render());
  }

  render() {
    if (!this.root) return;
    const showRight = Boolean(this.selectedNode);
    const layout = document.createElement('div');
    layout.className = `cairn-layout${showRight ? ' has-inspector' : ''}`;

    const left = document.createElement('div');
    left.className = 'card';
    left.style.display = 'flex';
    left.style.flexDirection = 'column';
    left.style.minHeight = '0';

    const leftHdr = document.createElement('div');
    leftHdr.className = 'card-header';
    const lh = document.createElement('h3');
    lh.className = 'card-title';
    lh.textContent = t('cairn.projects');
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'btn btn-sm btn-primary';
    newBtn.textContent = `+ ${t('cairn.newProject')}`;
    newBtn.addEventListener('click', () => { this.showNewModal = true; this.render(); });
    leftHdr.append(lh, newBtn);
    left.appendChild(leftHdr);

    const list = document.createElement('div');
    list.className = 'cairn-list';
    if (!this.loaded && this.projects.length === 0) {
      list.appendChild(loadingState());
    } else if (this.projects.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = t('cairn.noProjects');
      list.appendChild(empty);
    } else {
      for (const p of this.projects) {
        const item = document.createElement('div');
        item.className = `cairn-item${p.id === this.selectedId ? ' active' : ''}`;
        const row1 = document.createElement('div');
        row1.className = 'row';
        row1.style.justifyContent = 'space-between';
        const name = document.createElement('strong');
        name.textContent = p.title;
        const st = document.createElement('span');
        st.className = `step-badge ${p.status === 'completed' ? 'done' : (p.reasoning || p.workingIntents > 0 ? 'in_progress' : '')}`;
        st.textContent = p.status;
        row1.append(name, st);

        const meta = document.createElement('div');
        meta.className = 'muted';
        meta.style.marginTop = '4px';
        meta.textContent = `${p.factCount} ${t('cairn.facts')} · ${p.intentCount} ${t('cairn.intents')}`;
        item.append(row1, meta);
        item.addEventListener('click', async () => {
          this.selectedNode = null;
          const loading = this.loadProject(p.id);
          this.render();
          await loading;
          this.render();
        });
        list.appendChild(item);
      }
    }
    left.appendChild(list);

    const center = document.createElement('div');
    center.className = 'cairn-canvas-wrap';
    if (!this.activeProject) {
      const msg = document.createElement('div');
      msg.className = 'empty-state';
      msg.style.margin = 'auto';
      msg.style.border = 'none';
      const p = document.createElement('p');
      p.textContent = t('cairn.selectProject');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = `+ ${t('cairn.newProject')}`;
      b.addEventListener('click', () => { this.showNewModal = true; this.render(); });
      msg.append(p, b);
      center.appendChild(msg);
    } else {
      center.appendChild(this.renderToolbar(this.activeProject));
      const stage = document.createElement('div');
      stage.className = 'cairn-svg-stage';
      const { svg, viewport } = this.buildHypergraphSVG(this.activeProject);
      stage.appendChild(svg);
      this.wirePanZoom(stage, viewport);

      const hud = document.createElement('div');
      hud.className = 'cairn-hud';
      const applyTransform = () => {
        viewport.setAttribute('transform', `translate(${this.pan.x} ${this.pan.y}) scale(${this.pan.scale})`);
      };
      const mkHud = (label, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm btn-ghost';
        b.textContent = label;
        b.addEventListener('click', () => { fn(); applyTransform(); });
        return b;
      };
      hud.append(
        mkHud('+', () => { this.pan.scale = Math.min(2.4, this.pan.scale * 1.18); }),
        mkHud('−', () => { this.pan.scale = Math.max(0.45, this.pan.scale / 1.18); }),
        mkHud(t('cairn.fit'), () => { this.pan = { x: 0, y: 0, scale: 1 }; })
      );
      // Append HUD inside stage so zoom controls NEVER overlap the bottom Hint Send button!
      stage.appendChild(hud);

      const lastAct = this.activity[this.activity.length - 1];
      const actBar = document.createElement('div');
      actBar.id = 'cairn-activity-line';
      actBar.className = 'cairn-activity-bar mono muted';
      actBar.textContent = lastAct
        ? `[${lastAct.intentId || lastAct.stage || 'worker'}] ${lastAct.message || lastAct.command || lastAct.status || ''}`
        : '';
      if (lastAct) stage.appendChild(actBar);

      // Compact bottom guidance bar inside graph
      const hintBar = document.createElement('form');
      hintBar.className = 'row';
      hintBar.dataset.formScope = this.activeProject.id;
      hintBar.style.padding = '10px 14px';
      hintBar.style.borderTop = '1px solid var(--border-subtle)';
      hintBar.style.background = 'var(--bg-1)';
      const hintIn = document.createElement('input');
      hintIn.className = 'input';
      hintIn.style.flex = '1';
      hintIn.placeholder = t('cairn.hintPlaceholder');
      const hintBtn = document.createElement('button');
      hintBtn.type = 'submit';
      hintBtn.className = 'btn btn-sm btn-primary';
      hintBtn.textContent = t('cairn.sendHint');
      hintBar.append(hintIn, hintBtn);
      hintBar.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const content = hintIn.value.trim();
        if (!content) return;
        const pid = this.activeProject.id;
        try {
          const updated = await apiFetch(`/api/v1/cairn/projects/${encodeURIComponent(pid)}/hint`, {
            method: 'POST',
            body: { content }
          });
          if (this.activeProject && this.activeProject.id === pid) this.activeProject = updated;
          hintIn.value = '';
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });

      // Existing owner guidance chips + bottom input bar
      const hints = (this.activeProject.hints || []).slice(-6);
      if (hints.length > 0) {
        const hStrip = document.createElement('div');
        hStrip.className = 'row';
        hStrip.style.padding = '8px 14px 4px';
        hStrip.style.borderTop = '1px solid var(--border-subtle)';
        hStrip.style.background = 'var(--bg-1)';
        const hLbl = document.createElement('span');
        hLbl.className = 'muted';
        hLbl.style.fontSize = '0.75rem';
        hLbl.textContent = `${t('cairn.hintsTitle')}:`;
        hStrip.appendChild(hLbl);
        for (const h of hints) {
          const pill = document.createElement('span');
          pill.className = 'tool-pill';
          pill.textContent = truncate(h.content || h, 42);
          pill.title = h.content || String(h);
          hStrip.appendChild(pill);
        }
        center.append(stage, hStrip, hintBar);
      } else {
        center.append(stage, hintBar);
      }
    }

    layout.append(left, center);
    if (showRight) {
      layout.appendChild(this.renderInspector());
    }
    this.root.replaceChildren(layout);

    if (this.showNewModal) {
      this.root.appendChild(this.renderNewProjectModal());
    }
  }

  wirePanZoom(stage, viewport) {
    this._unbindPanZoom();
    let dragging = false;
    let startX = 0;
    let startY = 0;
    const apply = () => {
      viewport.setAttribute('transform', `translate(${this.pan.x} ${this.pan.y}) scale(${this.pan.scale})`);
    };
    apply();
    stage.addEventListener('pointerdown', (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest('.svg-node')) return;
      dragging = true;
      startX = ev.clientX - this.pan.x;
      startY = ev.clientY - this.pan.y;
      stage.classList.add('dragging');
    });
    this._onPointerMove = (ev) => {
      if (!dragging) return;
      this.pan.x = ev.clientX - startX;
      this.pan.y = ev.clientY - startY;
      apply();
    };
    this._onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      stage.classList.remove('dragging');
    };
    window.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp);
    stage.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.1 : 0.9;
      this.pan.scale = Math.max(0.45, Math.min(2.4, this.pan.scale * factor));
      apply();
    }, { passive: false });
  }

  renderToolbar(proj) {
    const bar = document.createElement('div');
    bar.className = 'cairn-toolbar';

    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = proj.title;
    const sub = document.createElement('div');
    sub.className = 'muted';
    const budgetText = proj.budgetUsd > 0 ? `$${Number(proj.spentUsd || 0).toFixed(3)} / $${Number(proj.budgetUsd).toFixed(2)}` : `$${Number(proj.spentUsd || 0).toFixed(3)}`;
    sub.textContent = `${proj.status} · ${t('cairn.budget')}: ${budgetText}` +
      (proj.lastReasonError ? ` · ${t('cairn.plannerError')}: ${proj.lastReasonError}` : '');
    info.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'row';
    if (proj.status !== 'completed') {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-sm';
      const nextStatus = proj.status === 'active' ? 'stopped' : 'active';
      toggleBtn.textContent = t(proj.status === 'active' ? 'cairn.pause' : 'cairn.resume');
      toggleBtn.addEventListener('click', () => runAction(toggleBtn, async () => {
        const updated = await apiFetch(`/api/v1/cairn/projects/${encodeURIComponent(proj.id)}/status`, {
          method: 'POST',
          body: { status: nextStatus }
        });
        if (this.activeProject && this.activeProject.id === proj.id) this.activeProject = updated;
        await this.loadList();
        this.render();
      }));
      actions.appendChild(toggleBtn);
    }

    if (proj.repoPath) {
      const remBtn = document.createElement('button');
      remBtn.type = 'button';
      remBtn.className = 'btn btn-sm btn-teal';
      remBtn.textContent = t('cairn.remediate');
      remBtn.addEventListener('click', async () => {
        try {
          const job = await apiFetch(`/api/v1/cairn/projects/${encodeURIComponent(proj.id)}/remediate`, {
            method: 'POST',
            body: { repoPath: proj.repoPath }
          });
          showToast(t('cairn.remediateStarted'));
          this.app.openCodingJob(job.id);
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(remBtn);
    }

    bar.append(info, actions);
    return bar;
  }

  buildHypergraphSVG(proj) {
    const facts = proj.facts || [];
    const intents = proj.intents || [];

    const depth = { origin: 0 };
    for (let pass = 0; pass < intents.length + 2; pass++) {
      for (const inEdge of intents) {
        const maxSrc = Math.max(0, ...(inEdge.from || []).map((fid) => (depth[fid] !== undefined ? depth[fid] : 0)));
        if (inEdge.to) depth[inEdge.to] = Math.max(depth[inEdge.to] || 0, maxSrc + 1);
      }
    }
    const maxNonGoal = Math.max(1, ...facts.filter((f) => f.id !== 'goal').map((f) => depth[f.id] || 0));
    depth.goal = Math.max(depth.goal || 0, maxNonGoal + 1);

    const layers = new Map();
    for (const f of facts) {
      const lv = depth[f.id] !== undefined ? depth[f.id] : 1;
      if (!layers.has(lv)) layers.set(lv, []);
      layers.get(lv).push(f);
    }

    const colW = 248;
    const rowH = 114;
    const padX = 48;
    const padY = 56;
    const maxCols = Math.max(1, ...Array.from(layers.keys())) + 1;
    const maxRows = Math.max(1, ...Array.from(layers.values()).map((a) => a.length));

    const width = Math.max(760, padX * 2 + maxCols * colW);
    const height = Math.max(440, padY * 2 + maxRows * rowH + 60);

    const svg = svgEl('svg', { class: 'cairn-svg', viewBox: `0 0 ${width} ${height}` });

    const defs = svgEl('defs');
    const marker = svgEl('marker', {
      id: 'nyx-arrow', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse'
    });
    marker.appendChild(svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--sky)' }));
    defs.appendChild(marker);
    svg.appendChild(defs);

    const viewport = svgEl('g');
    svg.appendChild(viewport);

    const pos = {};
    for (const [lv, nodes] of layers.entries()) {
      const totalH = nodes.length * rowH;
      const startY = Math.max(padY, (height - totalH) / 2);
      nodes.forEach((f, idx) => {
        pos[f.id] = { x: padX + lv * colW + 90, y: startY + idx * rowH + 34 };
      });
    }

    let openOffset = 0;
    for (const inEdge of intents) {
      const srcCoords = (inEdge.from || []).map((fid) => pos[fid]).filter(Boolean);
      if (srcCoords.length === 0) continue;

      const avgX = srcCoords.reduce((a, c) => a + c.x, 0) / srcCoords.length;
      const avgY = srcCoords.reduce((a, c) => a + c.y, 0) / srcCoords.length;

      let jx;
      let jy;
      const dst = inEdge.to ? pos[inEdge.to] : null;
      if (dst) {
        jx = (avgX + dst.x) / 2;
        jy = (avgY + dst.y) / 2;
      } else {
        openOffset += 1;
        jx = avgX + 130;
        jy = avgY + (openOffset % 2 === 0 ? -40 : 40);
      }

      const active = !inEdge.to && Boolean(inEdge.worker);
      const edgeColor = inEdge.to ? 'var(--sky)' : (active ? 'var(--teal)' : 'var(--gold)');
      for (const sc of srcCoords) {
        const cx = (sc.x + jx) / 2;
        const pEl = svgEl('path', {
          d: `M ${sc.x + 84} ${sc.y} C ${cx + 22} ${sc.y}, ${cx - 22} ${jy}, ${jx} ${jy}`,
          fill: 'none', stroke: edgeColor, 'stroke-width': active ? 2.2 : 1.6, opacity: 0.85
        });
        if (active) pEl.setAttribute('class', 'edge-active');
        else if (!inEdge.to) pEl.setAttribute('stroke-dasharray', '5 5');
        viewport.appendChild(pEl);
      }
      if (dst) {
        const cx = (jx + dst.x - 84) / 2;
        viewport.appendChild(svgEl('path', {
          d: `M ${jx} ${jy} C ${cx} ${jy}, ${cx} ${dst.y}, ${dst.x - 86} ${dst.y}`,
          fill: 'none', stroke: 'var(--sky)', 'stroke-width': 1.9, 'marker-end': 'url(#nyx-arrow)'
        }));
      }

      const g = svgEl('g', { class: 'svg-node' });
      g.appendChild(svgEl('circle', {
        cx: jx, cy: jy, r: active ? 15 : 12,
        fill: 'var(--bg-2)', stroke: edgeColor, 'stroke-width': active ? 2.2 : 1.6
      }));
      const lbl = svgEl('text', {
        x: jx, y: jy + 3.5, 'text-anchor': 'middle', fill: edgeColor, 'font-size': 9.5, 'font-family': 'monospace'
      });
      lbl.textContent = inEdge.id;
      g.appendChild(lbl);
      g.addEventListener('click', () => {
        this.selectedNode = { kind: 'intent', data: inEdge };
        this.render();
      });
      viewport.appendChild(g);
    }

    for (const f of facts) {
      const p = pos[f.id];
      if (!p) continue;
      const g = svgEl('g', { class: 'svg-node' });
      const stroke = factStroke(f);
      const isSelected = this.selectedNode && this.selectedNode.kind === 'fact' && this.selectedNode.data.id === f.id;

      g.appendChild(svgEl('rect', {
        x: p.x - 84, y: p.y - 30, width: 168, height: 60, rx: 14,
        fill: 'var(--bg-2)', stroke: isSelected ? 'var(--text-0)' : stroke, 'stroke-width': isSelected ? 2.4 : 1.5
      }));

      const idTxt = svgEl('text', {
        x: p.x - 72, y: p.y - 9, fill: stroke, 'font-size': 10.5, 'font-weight': 650, 'font-family': 'monospace'
      });
      const pocMark = f.verifiedPoc ? ' ✓PoC' : '';
      idTxt.textContent = f.severity ? `${f.id} · ${f.severity.toUpperCase()}${pocMark}` : f.id.toUpperCase();
      g.appendChild(idTxt);

      const descTxt = svgEl('text', {
        x: p.x - 72, y: p.y + 12, fill: 'var(--text-0)', 'font-size': 11.5
      });
      descTxt.textContent = truncate(f.description, 22);
      g.appendChild(descTxt);

      g.addEventListener('click', () => {
        this.selectedNode = { kind: 'fact', data: f };
        this.render();
      });
      viewport.appendChild(g);
    }

    return { svg, viewport };
  }

  renderInspector() {
    const card = document.createElement('div');
    card.className = 'card';
    card.style.overflowY = 'auto';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('cairn.inspector');
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm btn-ghost';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.selectedNode = null; this.render(); });
    hdr.append(h, cls);
    card.appendChild(hdr);

    const { kind, data } = this.selectedNode;
    const badge = document.createElement('div');
    badge.className = 'row';
    badge.style.marginBottom = '10px';
    const idEl = document.createElement('strong');
    idEl.className = 'mono';
    idEl.textContent = `${kind.toUpperCase()} · ${data.id}`;
    badge.appendChild(idEl);
    if (data.severity) {
      const sev = document.createElement('span');
      sev.className = `step-badge sev-${data.severity}`;
      sev.textContent = data.severity;
      badge.appendChild(sev);
    }
    if (data.verifiedPoc) {
      const poc = document.createElement('span');
      poc.className = 'status-pill ok';
      poc.textContent = t('cairn.verifiedPoc');
      badge.appendChild(poc);
    }
    card.appendChild(badge);

    const desc = document.createElement('div');
    desc.className = 'md-prose';
    desc.style.marginBottom = '14px';
    desc.appendChild(renderMarkdown(data.description || ''));
    card.appendChild(desc);

    const det = document.createElement('details');
    det.className = 'disclosure';
    det.style.padding = '10px 12px';
    const sum = document.createElement('summary');
    sum.textContent = t('cairn.evidence');
    const meta = document.createElement('div');
    meta.className = 'digest-box';
    meta.textContent = kind === 'fact'
      ? `by: ${data.createdBy}\nSHA3-512: ${data.evidenceSha3_512 || ''}`
      : `from: [${(data.from || []).join(', ')}]\nto: ${data.to || '(open)'}\nworker: ${data.worker || '(unclaimed)'}`;
    det.append(sum, meta);
    card.appendChild(det);
    return card;
  }

  renderNewProjectModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.showNewModal = false; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('cairn.modalTitle');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-sm';
    closeBtn.textContent = t('action.close');
    closeBtn.addEventListener('click', () => { this.showNewModal = false; this.render(); });
    hdr.append(h, closeBtn);

    const form = document.createElement('form');
    const titleIn = addInput(form, t('cairn.fieldTitle'), 'text', true);
    const originIn = addTextarea(form, t('cairn.fieldOrigin'), true);
    const goalIn = addTextarea(form, t('cairn.fieldGoal'), true);
    const repoIn = addInput(form, t('cairn.fieldRepo'), 'text', false);
    repoIn.setAttribute('list', 'cairn-ws-dirs');
    if (this.workspaceDirs.length > 0) {
      repoIn.placeholder = this.workspaceDirs[0];
      const dl = document.createElement('datalist');
      dl.id = 'cairn-ws-dirs';
      const chips = document.createElement('div');
      chips.className = 'row';
      chips.style.marginTop = '-8px';
      chips.style.marginBottom = '12px';
      const hint = document.createElement('span');
      hint.className = 'muted';
      hint.style.fontSize = '0.74rem';
      hint.textContent = t('cairn.wsDirsHint');
      chips.appendChild(hint);
      for (const dir of this.workspaceDirs) {
        const opt = document.createElement('option');
        opt.value = dir;
        dl.appendChild(opt);
        const ch = document.createElement('button');
        ch.type = 'button';
        ch.className = 'pill-ctrl';
        ch.textContent = dir;
        ch.addEventListener('click', () => { repoIn.value = dir; });
        chips.appendChild(ch);
      }
      form.append(dl, chips);
    }
    const scopeIn = addInput(form, t('cairn.fieldScope'), 'text', false);
    const budgetIn = addInput(form, t('cairn.fieldBudget'), 'number', false, '0');

    const sub = document.createElement('button');
    sub.type = 'submit';
    sub.className = 'btn btn-primary';
    sub.style.width = '100%';
    sub.textContent = t('cairn.createSubmit');
    form.appendChild(sub);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      sub.disabled = true;
      try {
        const scope = scopeIn.value.split(',').map((s) => s.trim()).filter(Boolean);
        const created = await apiFetch('/api/v1/cairn/projects', {
          method: 'POST',
          body: {
            title: titleIn.value.trim(),
            origin: originIn.value.trim(),
            goal: goalIn.value.trim(),
            repoPath: repoIn.value.trim(),
            targetScope: scope,
            budgetUsd: Number(budgetIn.value || 0)
          }
        });
        if (scope.length > 0) {
          try {
            const proof = await signApprovalProof(created.id, sha3_512Hex(JSON.stringify(scope)));
            await apiFetch(`/api/v1/cairn/projects/${encodeURIComponent(created.id)}/target-scope`, {
              method: 'POST',
              body: { targets: scope, hours: 24, proof }
            });
            showToast(t('cairn.scopeSignedOk'));
          } catch (proofErr) {
            showToast(`${t('cairn.scopeSignSkipped')}: ${proofErr.message}`, true);
          }
        }
        this.showNewModal = false;
        this._projectToken += 1;
        this.selectedId = created.id;
        this.activeProject = created;
        await this.loadList();
        this.render();
      } catch (err) {
        showToast(err.message, true);
        sub.disabled = false;
      }
    });

    card.append(hdr, form);
    backdrop.appendChild(card);
    return backdrop;
  }
}

function factStroke(f) {
  if (f.id === 'origin') return 'var(--sky)';
  if (f.id === 'goal') return 'var(--gold)';
  if (f.severity === 'critical') return 'var(--rose)';
  if (f.severity === 'high') return 'var(--amber)';
  if (f.severity === 'medium') return 'var(--sky)';
  return 'var(--teal)';
}

function truncate(s, n) {
  const str = String(s || '');
  return str.length > n ? `${str.slice(0, n - 1)}…` : str;
}

function addInput(form, label, type, required, defVal = '') {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const i = document.createElement('input');
  i.className = 'input';
  i.type = type;
  i.required = required;
  if (defVal) i.value = defVal;
  if (type === 'number') i.step = '0.01';
  f.append(l, i);
  form.appendChild(f);
  return i;
}

function addTextarea(form, label, required) {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const i = document.createElement('textarea');
  i.className = 'textarea';
  i.required = required;
  f.append(l, i);
  form.appendChild(f);
  return i;
}
