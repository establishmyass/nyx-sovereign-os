// Code Patches — Calm Diff & Collapsible Signed Receipt View
import { apiFetch, isAbortError, showToast } from './api.js';
import { t } from './i18n.js';
import { loadingState, runAction, ViewLife } from './view-life.js';

const JOB_STATUS = ['queued', 'running', 'verified', 'unverified', 'failed', 'stopped'];

function jobStatusText(status) {
  return JOB_STATUS.includes(status) ? t(`code.status.${status}`) : String(status || '');
}

export class CodingPanelView {
  constructor(app) {
    this.app = app;
    this.jobs = [];
    this.selectedId = null;
    this.activeJob = null;
    this.activity = [];
    this.applying = false;
    this.showNewModal = false;
    this.workspaceDirs = [];
    this.confirmUnverifiedId = '';
    this.loaded = false;
    this.root = null;
    this._life = new ViewLife();
    this._detailToken = 0;
  }

  unmount() {
    this._life.stop();
    this._detailToken += 1;
    this.showNewModal = false;
    this.confirmUnverifiedId = '';
    this.root = null;
  }

  async mount(container, selectJobId = null) {
    this.root = container;
    if (selectJobId && selectJobId !== this.selectedId) {
      this.selectedId = selectJobId;
      this.activity = [];
    }
    this.render();
    const token = this._life.start();
    await Promise.all([this.reload(), this.loadWorkspaceDirs()]);
    if (!this._life.isCurrent(token)) return;
    this.loaded = true;
    if (!this.selectedId && this.jobs.length > 0) {
      this.selectedId = this.jobs[0].id;
    }
    if (this.selectedId) {
      await this.loadJobDetail(this.selectedId);
    }
    this.render();
  }

  async selectJob(id) {
    this.selectedId = id;
    this.activity = [];
    this.confirmUnverifiedId = '';
    this.render();
    await this.loadJobDetail(id);
    this.render();
  }

  // Only the newest selection may fill the detail pane.
  async loadJobDetail(id) {
    const token = ++this._detailToken;
    if (!id) {
      this.activeJob = null;
      return;
    }
    let job;
    try {
      job = await apiFetch(`/api/v1/coding/jobs/${encodeURIComponent(id)}`);
    } catch {
      job = this.jobs.find((j) => j.id === id) || null;
    }
    if (token === this._detailToken) this.activeJob = job;
  }

  async loadWorkspaceDirs() {
    try {
      const resp = await apiFetch('/api/v1/workspace/dirs');
      this.workspaceDirs = (resp && resp.dirs) || [];
    } catch {
      this.workspaceDirs = [];
    }
  }

  async reload() {
    try {
      const resp = await apiFetch('/api/v1/coding/jobs', { signal: this._life.signal });
      this.jobs = resp.jobs || [];
    } catch (err) {
      if (!isAbortError(err)) showToast(err.message, true);
    }
  }

  onSSE(type, data) {
    if (type === 'coding-activity' && data) {
      if (!this.selectedId || data.jobId === this.selectedId) {
        this.activity.push(data);
        if (this.activity.length > 24) this.activity = this.activity.slice(-24);
        this.render();
      }
      return;
    }
    if (type !== 'coding-job' || !data) return;
    const idx = this.jobs.findIndex((j) => j.id === data.id);
    if (idx >= 0) this.jobs[idx] = data;
    else this.jobs.unshift(data);
    if (this.selectedId === data.id) {
      this.activeJob = data;
    }
    this.render();
  }

  render() {
    if (!this.root) return;
    const outer = document.createElement('div');
    outer.className = 'canvas-wide';

    const layout = document.createElement('div');
    layout.className = 'split-view';
    layout.style.gridTemplateColumns = '280px 1fr';

    const left = document.createElement('div');
    left.className = 'card';
    left.style.display = 'flex';
    left.style.flexDirection = 'column';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('code.jobs');
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'btn btn-sm btn-primary';
    newBtn.textContent = `+ ${t('code.newJob')}`;
    newBtn.addEventListener('click', () => { this.showNewModal = true; this.render(); });
    hdr.append(h, newBtn);
    left.appendChild(hdr);

    const list = document.createElement('div');
    list.className = 'cairn-list';
    if (!this.loaded && this.jobs.length === 0) {
      list.appendChild(loadingState());
    } else if (this.jobs.length === 0) {
      const p = document.createElement('div');
      p.className = 'muted';
      p.textContent = t('code.noJobs');
      list.appendChild(p);
    } else {
      for (const j of this.jobs) {
        const item = document.createElement('div');
        item.className = `cairn-item${j.id === this.selectedId ? ' active' : ''}`;
        const r1 = document.createElement('div');
        r1.className = 'row';
        r1.style.justifyContent = 'space-between';
        const title = document.createElement('strong');
        title.textContent = j.title;
        const st = document.createElement('span');
        st.className = `step-badge ${j.status === 'verified' ? 'done' : (j.status === 'running' ? 'in_progress' : (j.status === 'failed' ? 'failed' : ''))}`;
        st.textContent = jobStatusText(j.status);
        r1.append(title, st);
        item.appendChild(r1);
        item.addEventListener('click', () => this.selectJob(j.id));
        list.appendChild(item);
      }
    }
    left.appendChild(list);

    const right = document.createElement('div');
    right.style.display = 'flex';
    right.style.flexDirection = 'column';
    right.style.gap = '14px';

    const job = (this.activeJob && this.activeJob.id === this.selectedId)
      ? this.activeJob
      : this.jobs.find((j) => j.id === this.selectedId);
    if (!job) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('code.selectJob');
      empty.appendChild(p);
      right.appendChild(empty);
    } else {
      right.appendChild(this.renderJobDetail(job));
    }

    layout.append(left, right);
    outer.appendChild(layout);
    this.root.replaceChildren(outer);
    if (this.showNewModal) this.root.appendChild(this.renderNewModal());
  }

  async applyJob(job, acceptUnverified = false) {
    if (this.applying) return;
    this.applying = true;
    this.render();
    try {
      const res = await apiFetch(`/api/v1/coding/jobs/${encodeURIComponent(job.id)}/apply`, {
        method: 'POST',
        timeoutMs: 120000,
        body: acceptUnverified ? { acceptUnverified: true } : {}
      });
      if (res.job && this.selectedId === job.id) this.activeJob = res.job;
      showToast(acceptUnverified ? t('code.applyUnverifiedOk') : t('code.applyOk'));
      await this.reload();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      this.applying = false;
      this.confirmUnverifiedId = '';
      this.render();
    }
  }

  renderJobDetail(job) {
    const wrap = document.createElement('div');
    wrap.style.display = 'flex';
    wrap.style.flexDirection = 'column';
    wrap.style.gap = '14px';

    const top = document.createElement('div');
    top.className = 'card';
    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const title = document.createElement('h3');
    title.className = 'card-title';
    title.textContent = job.title;

    const actions = document.createElement('div');
    actions.className = 'row';
    if (job.status === 'running' || job.status === 'queued') {
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn btn-sm btn-danger';
      stopBtn.textContent = t('code.stopJob');
      stopBtn.addEventListener('click', () => runAction(stopBtn, async () => {
        await apiFetch(`/api/v1/coding/jobs/${encodeURIComponent(job.id)}/stop`, { method: 'POST' });
        await this.reload();
        this.render();
      }));
      actions.appendChild(stopBtn);
    }
    if (job.patch && job.receipt && !job.appliedAt) {
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn btn-sm btn-teal';
      applyBtn.disabled = this.applying;
      applyBtn.textContent = this.applying ? '...' : t('code.applyPatch');
      applyBtn.addEventListener('click', () => {
        if (job.status === 'unverified') {
          this.confirmUnverifiedId = job.id;
          this.render();
        } else {
          this.applyJob(job);
        }
      });
      actions.appendChild(applyBtn);
    } else if (job.appliedAt) {
      const badge = document.createElement('span');
      badge.className = 'status-pill ok';
      badge.textContent = t('code.applied');
      actions.appendChild(badge);
    }
    if (job.patch) {
      const a = document.createElement('a');
      a.className = 'btn btn-sm btn-primary';
      a.href = `/api/v1/coding/jobs/${encodeURIComponent(job.id)}/patch`;
      a.download = `${job.id}.patch`;
      a.textContent = t('code.downloadPatch');
      actions.appendChild(a);
    }
    if (job.receipt) {
      const a = document.createElement('a');
      a.className = 'btn btn-sm';
      a.href = `/api/v1/coding/jobs/${encodeURIComponent(job.id)}/receipt`;
      a.download = `${job.id}-receipt.json`;
      a.textContent = t('code.downloadReceipt');
      actions.appendChild(a);
    }
    hdr.append(title, actions);
    top.appendChild(hdr);

    const meta = document.createElement('div');
    meta.className = 'muted mono';
    meta.textContent = `${job.repoPath} · ${jobStatusText(job.status)}`;
    top.appendChild(meta);

    if (this.confirmUnverifiedId === job.id && !job.appliedAt) {
      const ask = document.createElement('div');
      ask.className = 'approval-card';
      ask.style.marginTop = '10px';
      const txt = document.createElement('div');
      txt.style.marginBottom = '10px';
      txt.textContent = t('code.unverifiedWarn');
      const row = document.createElement('div');
      row.className = 'row';
      const yes = document.createElement('button');
      yes.type = 'button';
      yes.className = 'btn btn-sm btn-danger';
      yes.disabled = this.applying;
      yes.textContent = t('code.applyUnverified');
      yes.addEventListener('click', () => this.applyJob(job, true));
      const no = document.createElement('button');
      no.type = 'button';
      no.className = 'btn btn-sm';
      no.textContent = t('action.cancel');
      no.addEventListener('click', () => { this.confirmUnverifiedId = ''; this.render(); });
      row.append(yes, no);
      ask.append(txt, row);
      top.appendChild(ask);
    }

    if (job.summary) {
      const sum = document.createElement('p');
      sum.style.marginBottom = '0';
      sum.textContent = job.summary;
      top.appendChild(sum);
    }
    if (job.error) {
      const err = document.createElement('div');
      err.className = 'approval-card';
      err.style.marginTop = '10px';
      err.textContent = job.error;
      top.appendChild(err);
    }
    wrap.appendChild(top);

    if (this.activity.length > 0 && (job.status === 'running' || job.status === 'queued')) {
      const actCard = document.createElement('div');
      actCard.className = 'card';
      const ah = document.createElement('h3');
      ah.className = 'card-title';
      ah.style.marginBottom = '8px';
      ah.textContent = t('cmd.traceWorking');
      const pre = document.createElement('pre');
      pre.className = 'code-box';
      pre.style.maxHeight = '180px';
      pre.textContent = this.activity
        .slice(-12)
        .map((a) => `[${a.stage || 'coding'}] ${a.message || a.tool || ''}`)
        .join('\n');
      actCard.append(ah, pre);
      wrap.appendChild(actCard);
    }

    if (job.patch) {
      const diffCard = document.createElement('div');
      diffCard.className = 'card';
      const dh = document.createElement('h3');
      dh.className = 'card-title';
      dh.style.marginBottom = '10px';
      dh.textContent = `Diff${job.diffStat ? ` · ${job.diffStat}` : ''}`;
      const box = document.createElement('div');
      box.className = 'diff-box';
      for (const line of String(job.patch).split('\n')) {
        const span = document.createElement('span');
        if (line.startsWith('+') && !line.startsWith('+++')) span.className = 'diff-add';
        else if (line.startsWith('-') && !line.startsWith('---')) span.className = 'diff-del';
        else if (line.startsWith('@@')) span.className = 'diff-hunk';
        span.textContent = line + '\n';
        box.appendChild(span);
      }
      diffCard.append(dh, box);
      wrap.appendChild(diffCard);
    }

    if (job.verifyOutput) {
      const vDet = document.createElement('details');
      vDet.className = 'disclosure';
      const sum = document.createElement('summary');
      sum.textContent = t('code.verifyOutput');
      const pre = document.createElement('pre');
      pre.className = 'diff-box';
      pre.textContent = job.verifyOutput;
      vDet.append(sum, pre);
      wrap.appendChild(vDet);
    }

    if (job.receipt) {
      const rDet = document.createElement('details');
      rDet.className = 'disclosure';
      const sum = document.createElement('summary');
      sum.textContent = t('code.receiptTitle');
      const pre = document.createElement('pre');
      pre.className = 'diff-box';
      pre.textContent = JSON.stringify(job.receipt, null, 2);
      rDet.append(sum, pre);
      wrap.appendChild(rDet);
    }

    return wrap;
  }

  renderNewModal() {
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
    h.textContent = t('code.modalTitle');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-sm';
    closeBtn.textContent = t('action.close');
    closeBtn.addEventListener('click', () => { this.showNewModal = false; this.render(); });
    hdr.append(h, closeBtn);

    const form = document.createElement('form');
    const repoIn = makeInput(form, t('code.fieldRepo'), true);
    repoIn.setAttribute('list', 'coding-ws-dirs');
    if (this.workspaceDirs.length > 0) {
      repoIn.placeholder = this.workspaceDirs[0];
      const dl = document.createElement('datalist');
      dl.id = 'coding-ws-dirs';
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
    const goalIn = makeArea(form, t('code.fieldGoal'), true);
    const verIn = makeInput(form, t('code.fieldVerify'), false);

    const sub = document.createElement('button');
    sub.type = 'submit';
    sub.className = 'btn btn-primary';
    sub.style.width = '100%';
    sub.textContent = t('code.startSubmit');
    form.appendChild(sub);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      sub.disabled = true;
      try {
        const job = await apiFetch('/api/v1/coding/jobs', {
          method: 'POST',
          body: {
            repoPath: repoIn.value.trim(),
            goal: goalIn.value.trim(),
            verifyCmd: verIn.value.trim()
          }
        });
        this.showNewModal = false;
        this.selectedId = job.id;
        this.activeJob = job;
        this.activity = [];
        await this.reload();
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

function makeInput(form, label, required) {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const i = document.createElement('input');
  i.className = 'input';
  i.required = required;
  f.append(l, i);
  form.appendChild(f);
  return i;
}

function makeArea(form, label, required) {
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
