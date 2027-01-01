// Grok-Bot Spatial Computer Stage — Collapsible Right-Hand Live Surface
// Hosts Browser (<canvas> CDP Screencast + Take-Over + Stepwise Blind-Fill),
// Cairn Live Findings, Coding Diff + 1-Click Apply, and Screen Co-Pilot right beside Chat.
import { apiFetch, showToast } from './api.js';
import { mapContainClick } from './browser.js';
import { clientStore } from './client-store.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

export class StagePanel {
  constructor(app) {
    this.app = app;
    this.host = null;
    this.open = false;
    this.tab = 'browser'; // 'browser' | 'cairn' | 'patch' | 'screen'

    // Browser live state
    this.browserState = clientStore.get('browser') || { available: false, running: false, elements: [], tabs: [] };
    this.logins = [];
    this.blindStep = 'auto';
    this.screencastOn = false;
    this._canvas = null;
    this._ctx = null;
    this._lastFrameData = '';
    this._frameImg = new Image();
    this._frameImg.onload = () => this._drawLoadedFrame();

    // Cairn live state
    this.cairnProjects = [];
    this.cairnProject = null;
    this.cairnActivity = [];

    // Coding live state
    this.codingJobs = [];
    this.codingJob = null;
    this.codingActivity = [];
    this.applyingPatch = false;

    // Skydive live state
    this.skydiveDevices = [];
    this.skydiveSelectedId = '';
    this.skydiveLastFrameUrl = '';
    this.shareStream = null;
    this.shareDeviceId = '';
    this.shareTimer = null;
  }

  attach(hostEl) {
    this.host = hostEl;
    if (this.open) this.render();
  }

  async show(tab = null, opts = {}) {
    if (tab) this.tab = tab;
    this.open = true;
    if (this.host) {
      this.host.classList.add('open');
      this.host.setAttribute('aria-hidden', 'false');
    }
    this.render();
    await this.syncTabData(opts);
    this.render();
  }

  async hide() {
    this.open = false;
    this._stopScreencastIfActive();
    this._stopShareStream();
    if (this.host) {
      this.host.classList.remove('open');
      this.host.setAttribute('aria-hidden', 'true');
      this.host.replaceChildren();
    }
  }

  async toggle(tab = null) {
    if (this.open && (!tab || tab === this.tab)) {
      await this.hide();
    } else {
      await this.show(tab || this.tab);
    }
  }

  async setTab(tab, opts = {}) {
    if (this.tab === 'browser' && tab !== 'browser') {
      this._stopScreencastIfActive();
    }
    this.tab = tab;
    this.render();
    await this.syncTabData(opts);
    this.render();
  }

  async syncTabData(opts = {}) {
    if (!this.open) return;
    if (this.tab === 'browser') {
      try {
        const [st, safeResp] = await Promise.all([
          clientStore.swr('browser', (signal) => apiFetch('/api/v1/browser/status', { signal }), { maxAgeMs: 5000 }),
          clientStore.swr('safe', (signal) => apiFetch('/api/v1/safe/items', { signal }), { maxAgeMs: 20000 })
        ]);
        if (st) this.browserState = st;
        this.logins = ((safeResp && safeResp.items) || []).filter((x) => x.kind === 'login');
        if (this.browserState.running) {
          this._startScreencast();
        }
      } catch {
        // ignore transient
      }
      return;
    }
    if (this.tab === 'cairn') {
      try {
        const resp = await clientStore.swr('cairn:list', (signal) => apiFetch('/api/v1/cairn/projects', { signal }), { maxAgeMs: 8000 });
        this.cairnProjects = (resp && resp.projects) || [];
        const targetId = opts.projectId || (this.cairnProject && this.cairnProject.id) || (this.cairnProjects[0] && this.cairnProjects[0].id);
        if (targetId) {
          this.cairnProject = await apiFetch(`/api/v1/cairn/projects/${encodeURIComponent(targetId)}`);
        }
      } catch {
        // ignore
      }
      return;
    }
    if (this.tab === 'patch') {
      try {
        const resp = await clientStore.swr('coding:list', (signal) => apiFetch('/api/v1/coding/jobs', { signal }), { maxAgeMs: 8000 });
        this.codingJobs = (resp && resp.jobs) || [];
        const targetId = opts.jobId || (this.codingJob && this.codingJob.id) || (this.codingJobs[0] && this.codingJobs[0].id);
        if (targetId) {
          this.codingJob = await apiFetch(`/api/v1/coding/jobs/${encodeURIComponent(targetId)}`);
        }
      } catch {
        // ignore
      }
      return;
    }
    if (this.tab === 'screen') {
      try {
        const resp = await clientStore.swr('skydive:devices', (signal) => apiFetch('/api/v1/skydive/devices', { signal }), { maxAgeMs: 6000 });
        this.skydiveDevices = (resp && resp.devices) || [];
        if (!this.skydiveSelectedId && this.skydiveDevices.length > 0) {
          this.skydiveSelectedId = this.skydiveDevices[0].id;
        }
      } catch {
        // ignore
      }
    }
  }

  _startScreencast() {
    if (this.screencastOn) return;
    this.screencastOn = true;
    apiFetch('/api/v1/browser/screencast', { method: 'POST', body: { enabled: true } }).catch(() => {
      this.screencastOn = false;
    });
  }

  _stopScreencastIfActive() {
    if (!this.screencastOn) return;
    this.screencastOn = false;
    apiFetch('/api/v1/browser/screencast', { method: 'POST', body: { enabled: false } }).catch(() => {});
  }

  _drawLoadedFrame() {
    if (!this._canvas || !this._ctx) return;
    const w = this._frameImg.naturalWidth || 1280;
    const h = this._frameImg.naturalHeight || 800;
    if (this._canvas.width !== w || this._canvas.height !== h) {
      this._canvas.width = w;
      this._canvas.height = h;
    }
    this._ctx.drawImage(this._frameImg, 0, 0, w, h);
  }

  onSSE(type, data) {
    if (!data) return;
    if (type === 'browser-state') {
      this.browserState = data;
      clientStore.set('browser', data);
      if (this.open && this.tab === 'browser') {
        if (data.running && !this.screencastOn) this._startScreencast();
        this.render();
      }
      return;
    }
    if (type === 'browser-frame' && this.open && this.tab === 'browser' && data.data) {
      this._lastFrameData = `data:image/jpeg;base64,${data.data}`;
      this._frameImg.src = this._lastFrameData;
      return;
    }
    if (type === 'cairn-activity') {
      this.cairnActivity.push(data);
      if (this.cairnActivity.length > 24) this.cairnActivity = this.cairnActivity.slice(-24);
      if (this.open && this.tab === 'cairn') this.render();
      return;
    }
    if (type === 'cairn-project') {
      if (this.cairnProject && data.id === this.cairnProject.id) {
        this.cairnProject = data;
      }
      clientStore.invalidate('cairn:list');
      if (this.open && this.tab === 'cairn') this.render();
      return;
    }
    if (type === 'coding-activity') {
      this.codingActivity.push(data);
      if (this.codingActivity.length > 24) this.codingActivity = this.codingActivity.slice(-24);
      if (this.open && this.tab === 'patch') this.render();
      return;
    }
    if (type === 'coding-job') {
      if (this.codingJob && data.id === this.codingJob.id) {
        this.codingJob = data;
      }
      clientStore.invalidate('coding:list');
      if (this.open && this.tab === 'patch') this.render();
      return;
    }
    if (type === 'skydive-frame' && this.open && this.tab === 'screen') {
      if (!this.skydiveSelectedId || data.deviceId === this.skydiveSelectedId) {
        this.skydiveSelectedId = data.deviceId || this.skydiveSelectedId;
        this.skydiveLastFrameUrl = `/api/v1/skydive/agent/frame?deviceId=${encodeURIComponent(this.skydiveSelectedId)}&t=${Date.now()}`;
        const img = this.host && this.host.querySelector('#stage-skydive-img');
        if (img) img.src = this.skydiveLastFrameUrl;
        else this.render();
      }
      return;
    }
    if ((type === 'skydive-device' || type === 'skydive-halted') && this.open && this.tab === 'screen') {
      this.syncTabData().then(() => this.render());
    }
  }

  async _startShareStream() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showToast(t('sky.noDisplayMedia'), true);
      return;
    }
    try {
      const dev = await apiFetch('/api/v1/skydive/browser-session', {
        method: 'POST',
        body: { name: `${navigator.platform || 'Desktop'} Stage` }
      });
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 5, max: 10 } }, audio: false });
      this.shareStream = stream;
      this.shareDeviceId = dev.id;
      this.skydiveSelectedId = dev.id;

      const video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      const canvas = document.createElement('canvas');
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        this._stopShareStream();
        this.render();
      });

      this.shareTimer = setInterval(async () => {
        if (!this.shareStream || video.videoWidth === 0) return;
        const w = Math.min(1280, video.videoWidth);
        const h = Math.round((video.videoHeight / video.videoWidth) * w);
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(video, 0, 0, w, h);
        const b64 = (canvas.toDataURL('image/jpeg', 0.68).split(',')[1]) || '';
        apiFetch('/api/v1/skydive/agent/heartbeat', {
          method: 'POST',
          body: {
            deviceId: this.shareDeviceId,
            mimeType: 'image/jpeg',
            frameBase64: b64,
            width: w,
            height: h,
            windowTitle: document.title || 'Shared Screen'
          }
        }).catch(() => {});
      }, 650);
      await this.syncTabData();
      this.render();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  _stopShareStream() {
    if (this.shareTimer) {
      clearInterval(this.shareTimer);
      this.shareTimer = null;
    }
    if (this.shareStream) {
      for (const tr of this.shareStream.getTracks()) tr.stop();
      this.shareStream = null;
    }
    if (this.shareDeviceId) {
      const id = this.shareDeviceId;
      this.shareDeviceId = '';
      apiFetch(`/api/v1/skydive/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    }
  }

  render() {
    if (!this.host || !this.open) return;
    const panel = document.createElement('div');
    panel.className = 'stage-inner';

    // Header: Segmented tabs + Expand + Close
    const hdr = document.createElement('div');
    hdr.className = 'stage-header';

    const tabs = document.createElement('div');
    tabs.className = 'stage-tabs';
    const items = [
      { id: 'browser', ico: 'globe', key: 'nav.tabBrowser' },
      { id: 'cairn', ico: 'lab', key: 'nav.tabCairn' },
      { id: 'patch', ico: 'code', key: 'nav.tabCoding' },
      { id: 'screen', ico: 'screen', key: 'nav.tabScreen' }
    ];
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `stage-tab${this.tab === it.id ? ' active' : ''}`;
      b.append(icon(it.ico, 14), document.createTextNode(t(it.key)));
      b.addEventListener('click', () => this.setTab(it.id));
      tabs.appendChild(b);
    }

    const hdrActs = document.createElement('div');
    hdrActs.className = 'row';
    hdrActs.style.gap = '4px';

    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'icon-btn';
    expBtn.title = t('stage.expand');
    expBtn.appendChild(icon('external', 14));
    expBtn.addEventListener('click', () => {
      const map = {
        browser: ['stage', 'browser'],
        cairn: ['lab', 'cairn'],
        patch: ['lab', 'coding'],
        screen: ['stage', 'screen']
      };
      const dest = map[this.tab] || ['stage', 'browser'];
      this.hide();
      this.app.openSpace(dest[0], dest[1]);
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.title = t('action.close');
    closeBtn.appendChild(icon('close', 15));
    closeBtn.addEventListener('click', () => {
      this.hide();
      this.app.syncShellState();
    });

    hdrActs.append(expBtn, closeBtn);
    hdr.append(tabs, hdrActs);

    const body = document.createElement('div');
    body.className = 'stage-body';
    if (this.tab === 'browser') body.appendChild(this.renderBrowserTab());
    else if (this.tab === 'cairn') body.appendChild(this.renderCairnTab());
    else if (this.tab === 'patch') body.appendChild(this.renderPatchTab());
    else body.appendChild(this.renderScreenTab());

    panel.append(hdr, body);
    this.host.replaceChildren(panel);
  }

  renderBrowserTab() {
    const frag = document.createDocumentFragment();
    const st = this.browserState || {};

    // URL Bar
    const urlForm = document.createElement('form');
    urlForm.className = 'stage-toolbar';
    const urlIn = document.createElement('input');
    urlIn.className = 'input';
    urlIn.style.flex = '1';
    urlIn.style.padding = '6px 10px';
    urlIn.style.fontSize = '0.82rem';
    urlIn.placeholder = 'https://example.com';
    urlIn.value = st.url || '';
    const goBtn = document.createElement('button');
    goBtn.type = 'submit';
    goBtn.className = 'btn btn-primary btn-sm';
    goBtn.textContent = t('br.openUrl');
    urlForm.append(urlIn, goBtn);
    urlForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const target = urlIn.value.trim();
      if (!target) return;
      try {
        this.browserState = await apiFetch('/api/v1/browser/navigate', { method: 'POST', body: { url: target } });
        clientStore.set('browser', this.browserState);
        this._startScreencast();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    frag.appendChild(urlForm);

    if (st.takeoverRequired) {
      const banner = document.createElement('div');
      banner.className = 'takeover-banner';
      banner.style.padding = '10px 12px';
      const txt = document.createElement('div');
      txt.style.fontSize = '0.82rem';
      txt.textContent = st.takeoverReason || t('br.takeoverDesc');
      const done = document.createElement('button');
      done.type = 'button';
      done.className = 'btn btn-primary btn-sm';
      done.textContent = t('br.handBack');
      done.addEventListener('click', async () => {
        this.browserState = await apiFetch('/api/v1/browser/takeover', { method: 'POST', body: { active: false } });
        this.render();
      });
      banner.append(txt, done);
      frag.appendChild(banner);
    }

    // Live <canvas> Screencast Viewport
    const vp = document.createElement('div');
    vp.className = 'viewport-stage stage-viewport';
    vp.tabIndex = 0;
    if (st.running) {
      const canvas = document.createElement('canvas');
      canvas.className = 'stage-canvas';
      const wBase = (st.activeProfile && st.activeProfile.viewportW) || 1366;
      const hBase = (st.activeProfile && st.activeProfile.viewportH) || 768;
      canvas.width = wBase;
      canvas.height = hBase;
      this._canvas = canvas;
      this._ctx = canvas.getContext('2d');

      if (this._lastFrameData) {
        this._frameImg.src = this._lastFrameData;
      } else {
        this._frameImg.src = `/api/v1/browser/screenshot?t=${Date.now()}`;
      }

      canvas.addEventListener('click', async (ev) => {
        vp.focus();
        const pt = mapContainClick(canvas, ev.clientX, ev.clientY, canvas.width || wBase, canvas.height || hBase);
        if (!pt) return;
        const x = Math.round((pt.x / (canvas.width || wBase)) * wBase);
        const y = Math.round((pt.y / (canvas.height || hBase)) * hBase);
        try {
          this.browserState = await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'click', x, y } });
          if (!this.screencastOn) this._frameImg.src = `/api/v1/browser/screenshot?t=${Date.now()}`;
        } catch (err) {
          showToast(err.message, true);
        }
      });

      let wheelLock = null;
      vp.addEventListener('wheel', (ev) => {
        ev.preventDefault();
        if (wheelLock) return;
        const dy = Math.round(Math.max(-600, Math.min(600, ev.deltaY)));
        wheelLock = setTimeout(async () => {
          wheelLock = null;
          try {
            await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'wheel', x: Math.round(wBase / 2), y: Math.round(hBase / 2), deltaY: dy } });
          } catch {}
        }, 100);
      }, { passive: false });

      vp.addEventListener('keydown', async (ev) => {
        const keys = ['Backspace', 'Tab', 'Escape', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
        if (keys.includes(ev.key)) {
          ev.preventDefault();
          await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'key', key: ev.key } }).catch(() => {});
        } else if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          ev.preventDefault();
          await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'text', text: ev.key } }).catch(() => {});
        }
      });
      vp.appendChild(canvas);
    } else {
      this._canvas = null;
      this._ctx = null;
      const emp = document.createElement('div');
      emp.className = 'muted';
      emp.style.padding = '24px';
      emp.style.textAlign = 'center';
      emp.textContent = t('br.idleHint');
      vp.appendChild(emp);
    }
    frag.appendChild(vp);

    // Controls: Take-Over, Safe Stepwise Blind-Fill, Stop
    if (st.running) {
      const ctrl = document.createElement('div');
      ctrl.className = 'row';
      ctrl.style.justifyContent = 'space-between';

      const leftActs = document.createElement('div');
      leftActs.className = 'row';
      const takeBtn = document.createElement('button');
      takeBtn.type = 'button';
      takeBtn.className = st.takeoverRequired ? 'btn btn-sm btn-primary' : 'btn btn-sm';
      takeBtn.textContent = st.takeoverRequired ? t('br.handBack') : t('br.takeOver');
      takeBtn.addEventListener('click', async () => {
        this.browserState = await apiFetch('/api/v1/browser/takeover', {
          method: 'POST',
          body: { active: !st.takeoverRequired, reason: 'Owner interactive session' }
        });
        this.render();
      });
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn btn-sm btn-ghost';
      stopBtn.textContent = t('br.stop');
      stopBtn.addEventListener('click', async () => {
        this._stopScreencastIfActive();
        this.browserState = await apiFetch('/api/v1/browser/stop', { method: 'POST' });
        this._lastFrameData = '';
        this.render();
      });
      leftActs.append(takeBtn, stopBtn);
      ctrl.appendChild(leftActs);

      if (this.logins.length > 0) {
        const bfRow = document.createElement('div');
        bfRow.className = 'row';
        const sel = document.createElement('select');
        sel.className = 'select';
        sel.style.width = 'auto';
        sel.style.padding = '4px 8px';
        sel.style.fontSize = '0.78rem';
        for (const lg of this.logins) {
          const opt = document.createElement('option');
          opt.value = lg.id;
          opt.textContent = lg.label;
          sel.appendChild(opt);
        }
        const stepSel = document.createElement('select');
        stepSel.className = 'select';
        stepSel.style.width = 'auto';
        stepSel.style.padding = '4px 8px';
        stepSel.style.fontSize = '0.78rem';
        for (const [v, key] of [['auto', 'br.stepAuto'], ['username', 'br.stepUser'], ['password', 'br.stepPass'], ['totp', 'br.stepTotp']]) {
          const o = document.createElement('option');
          o.value = v;
          o.textContent = t(key);
          if (v === this.blindStep) o.selected = true;
          stepSel.appendChild(o);
        }
        stepSel.addEventListener('change', () => { this.blindStep = stepSel.value; });
        const fillBtn = document.createElement('button');
        fillBtn.type = 'button';
        fillBtn.className = 'btn btn-sm btn-teal';
        fillBtn.textContent = t('br.blindFill');
        fillBtn.addEventListener('click', async () => {
          try {
            const res = await apiFetch('/api/v1/browser/blind-fill', {
              method: 'POST',
              body: { safeItemId: sel.value, step: this.blindStep }
            });
            showToast(`${t('br.blindFillOk')}: ${(res.filled || []).join(', ')}`);
          } catch (err) {
            showToast(err.message, true);
          }
        });
        bfRow.append(sel, stepSel, fillBtn);
        ctrl.appendChild(bfRow);
      }
      frag.appendChild(ctrl);
    }

    return frag;
  }

  renderCairnTab() {
    const frag = document.createDocumentFragment();
    if (!this.cairnProject && this.cairnProjects.length === 0) {
      const emp = document.createElement('div');
      emp.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('cairn.noProjects');
      emp.appendChild(p);
      frag.appendChild(emp);
      return frag;
    }

    if (this.cairnProjects.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'select';
      for (const p of this.cairnProjects) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `${p.title} (${p.status})`;
        if (this.cairnProject && p.id === this.cairnProject.id) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', async () => {
        await this.syncTabData({ projectId: sel.value });
        this.render();
      });
      frag.appendChild(sel);
    }

    const proj = this.cairnProject;
    if (proj) {
      const head = document.createElement('div');
      head.className = 'row';
      head.style.justifyContent = 'space-between';
      const info = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = proj.title;
      const sub = document.createElement('div');
      sub.className = 'muted mono';
      sub.textContent = `${proj.status} · ${(proj.facts || []).length} ${t('cairn.facts')} · $${Number(proj.spentUsd || 0).toFixed(3)}`;
      info.append(strong, sub);
      head.appendChild(info);
      if (proj.repoPath) {
        const rem = document.createElement('button');
        rem.type = 'button';
        rem.className = 'btn btn-sm btn-teal';
        rem.textContent = t('cairn.remediate');
        rem.addEventListener('click', async () => {
          try {
            const job = await apiFetch(`/api/v1/cairn/projects/${encodeURIComponent(proj.id)}/remediate`, {
              method: 'POST',
              body: { repoPath: proj.repoPath }
            });
            showToast(t('cairn.remediateStarted'));
            await this.setTab('patch', { jobId: job.id });
          } catch (err) {
            showToast(err.message, true);
          }
        });
        head.appendChild(rem);
      }
      frag.appendChild(head);

      const findings = (proj.facts || []).filter((f) => f.id !== 'origin' && f.id !== 'goal');
      const list = document.createElement('div');
      list.className = 'cairn-list';
      for (const f of findings.slice(-14).reverse()) {
        const card = document.createElement('div');
        card.className = 'cairn-item';
        const r1 = document.createElement('div');
        r1.className = 'row';
        const idEl = document.createElement('strong');
        idEl.className = 'mono';
        idEl.textContent = f.id;
        r1.appendChild(idEl);
        if (f.severity) {
          const sev = document.createElement('span');
          sev.className = `step-badge sev-${f.severity}`;
          sev.textContent = f.severity;
          r1.appendChild(sev);
        }
        if (f.verifiedPoc) {
          const poc = document.createElement('span');
          poc.className = 'status-pill ok';
          poc.textContent = t('cairn.verifiedPoc');
          r1.appendChild(poc);
        }
        const desc = document.createElement('div');
        desc.className = 'muted';
        desc.style.marginTop = '4px';
        desc.textContent = String(f.description || '').slice(0, 180);
        card.append(r1, desc);
        list.appendChild(card);
      }
      frag.appendChild(list);
    }

    if (this.cairnActivity.length > 0) {
      const actBox = document.createElement('div');
      actBox.className = 'code-box';
      actBox.style.maxHeight = '140px';
      actBox.textContent = this.cairnActivity
        .slice(-8)
        .map((a) => `[${a.intentId || a.stage || 'cairn'}] ${a.message || a.command || a.status || ''}`)
        .join('\n');
      frag.appendChild(actBox);
    }
    return frag;
  }

  renderPatchTab() {
    const frag = document.createDocumentFragment();
    if (!this.codingJob && this.codingJobs.length === 0) {
      const emp = document.createElement('div');
      emp.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('code.noJobs');
      emp.appendChild(p);
      frag.appendChild(emp);
      return frag;
    }

    if (this.codingJobs.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'select';
      for (const j of this.codingJobs) {
        const opt = document.createElement('option');
        opt.value = j.id;
        opt.textContent = `${j.title} (${j.status})`;
        if (this.codingJob && j.id === this.codingJob.id) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', async () => {
        await this.syncTabData({ jobId: sel.value });
        this.render();
      });
      frag.appendChild(sel);
    }

    const job = this.codingJob;
    if (job) {
      const head = document.createElement('div');
      head.className = 'row';
      head.style.justifyContent = 'space-between';
      const info = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = job.title;
      const sub = document.createElement('div');
      sub.className = 'muted mono';
      sub.textContent = `${job.repoPath} · ${job.status}${job.appliedAt ? ` · ${t('code.applied')}` : ''}`;
      info.append(strong, sub);

      const acts = document.createElement('div');
      acts.className = 'row';
      if (job.patch && job.receipt && !job.appliedAt) {
        const appBtn = document.createElement('button');
        appBtn.type = 'button';
        appBtn.className = 'btn btn-sm btn-primary';
        appBtn.disabled = this.applyingPatch;
        appBtn.textContent = this.applyingPatch ? '...' : t('code.applyPatch');
        appBtn.addEventListener('click', async () => {
          this.applyingPatch = true;
          this.render();
          try {
            const res = await apiFetch(`/api/v1/coding/jobs/${encodeURIComponent(job.id)}/apply`, { method: 'POST' });
            this.codingJob = res.job || this.codingJob;
            showToast(t('code.applyOk'));
          } catch (err) {
            showToast(err.message, true);
          } finally {
            this.applyingPatch = false;
            this.render();
          }
        });
        acts.appendChild(appBtn);
      }
      head.append(info, acts);
      frag.appendChild(head);

      if (job.patch) {
        const box = document.createElement('div');
        box.className = 'diff-box';
        box.style.maxHeight = '48vh';
        for (const line of String(job.patch).split('\n').slice(0, 400)) {
          const span = document.createElement('span');
          if (line.startsWith('+') && !line.startsWith('+++')) span.className = 'diff-add';
          else if (line.startsWith('-') && !line.startsWith('---')) span.className = 'diff-del';
          else if (line.startsWith('@@')) span.className = 'diff-hunk';
          span.textContent = line + '\n';
          box.appendChild(span);
        }
        frag.appendChild(box);
      } else if (this.codingActivity.length > 0) {
        const act = document.createElement('pre');
        act.className = 'code-box';
        act.textContent = this.codingActivity
          .slice(-10)
          .map((a) => `[${a.stage || 'coding'}] ${a.message || a.tool || ''}`)
          .join('\n');
        frag.appendChild(act);
      }
    }
    return frag;
  }

  renderScreenTab() {
    const frag = document.createDocumentFragment();
    const top = document.createElement('div');
    top.className = 'row';
    top.style.justifyContent = 'space-between';

    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = this.shareStream ? 'btn btn-sm btn-danger' : 'btn btn-sm btn-primary';
    shareBtn.textContent = this.shareStream ? t('sky.stopShare') : t('sky.startShare');
    shareBtn.addEventListener('click', () => {
      if (this.shareStream) {
        this._stopShareStream();
        this.render();
      } else {
        this._startShareStream();
      }
    });
    top.appendChild(shareBtn);

    if (this.skydiveSelectedId) {
      const haltBtn = document.createElement('button');
      haltBtn.type = 'button';
      haltBtn.className = 'btn btn-sm btn-danger';
      haltBtn.textContent = t('sky.emergencyStop');
      haltBtn.addEventListener('click', async () => {
        this._stopShareStream();
        await apiFetch(`/api/v1/skydive/devices/${encodeURIComponent(this.skydiveSelectedId)}/stop`, { method: 'POST' }).catch(() => {});
        showToast(t('sky.haltedToast'));
        this.render();
      });
      top.appendChild(haltBtn);
    }
    frag.appendChild(top);

    const vp = document.createElement('div');
    vp.className = 'skydive-stage stage-viewport';
    if (this.shareStream) {
      const vid = document.createElement('video');
      vid.muted = true;
      vid.playsInline = true;
      vid.autoplay = true;
      vid.srcObject = this.shareStream;
      vid.play().catch(() => {});
      vp.appendChild(vid);
    } else if (this.skydiveSelectedId) {
      const img = document.createElement('img');
      img.id = 'stage-skydive-img';
      img.alt = 'Live screen';
      img.src = this.skydiveLastFrameUrl || `/api/v1/skydive/agent/frame?deviceId=${encodeURIComponent(this.skydiveSelectedId)}&t=${Date.now()}`;
      vp.appendChild(img);
    } else {
      const emp = document.createElement('div');
      emp.className = 'muted';
      emp.style.padding = '24px';
      emp.style.textAlign = 'center';
      emp.textContent = t('sky.noFrame');
      vp.appendChild(emp);
    }
    frag.appendChild(vp);
    return frag;
  }
}
