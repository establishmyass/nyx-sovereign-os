// Screen Co-Pilot (Nyx Skydive) — Clean Full-Width Stage & Esc x2 Instant Stop
import { apiFetch, showToast } from './api.js';
import { mapContainClick } from './browser.js';
import { t } from './i18n.js';

export class SkydiveView {
  constructor(app) {
    this.app = app;
    this.root = null;
    this.devices = [];
    this.selectedId = '';
    this.pairCode = null;
    this.annotations = [];
    this.frameTick = 0;

    this.shareStream = null;
    this.shareDeviceId = '';
    this.shareTimer = null;
    this.lastEscMs = 0;
    this._onKeyDown = (ev) => this.handleDoubleEsc(ev);
  }

  unmount() {
    window.removeEventListener('keydown', this._onKeyDown);
    this.stopBrowserShare();
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    window.removeEventListener('keydown', this._onKeyDown);
    window.addEventListener('keydown', this._onKeyDown);
    await this.reload();
    this.render();
  }

  handleDoubleEsc(ev) {
    if (ev.key !== 'Escape') {
      this.lastEscMs = 0;
      return;
    }
    const now = Date.now();
    if (now - this.lastEscMs <= 400 && (this.selectedId || this.shareDeviceId)) {
      this.lastEscMs = 0;
      const targetId = this.shareDeviceId || this.selectedId;
      this.stopBrowserShare();
      apiFetch('/api/v1/skydive/agent/emergency-stop', {
        method: 'POST',
        body: { deviceId: targetId, source: 'browser-esc-double-tap' }
      }).then(() => {
        showToast(t('sky.haltedToast'));
        this.reload().then(() => this.render());
      }).catch(() => {});
      return;
    }
    this.lastEscMs = now;
  }

  async reload() {
    try {
      const resp = await apiFetch('/api/v1/skydive/devices');
      this.devices = (resp && resp.devices) || [];
      if (!this.selectedId && this.devices.length > 0) {
        this.selectedId = this.devices[0].id;
      }
      if (this.selectedId) {
        try {
          const meta = await apiFetch(`/api/v1/skydive/agent/frame?deviceId=${encodeURIComponent(this.selectedId)}&meta=1`);
          this.annotations = (meta && meta.annotations) || [];
        } catch {
          this.annotations = [];
        }
      }
      this.frameTick = Date.now();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  onSSE(type, data) {
    if (type === 'skydive-frame' && data) {
      if (!this.selectedId || data.deviceId === this.selectedId) {
        this.selectedId = data.deviceId || this.selectedId;
        this.frameTick = Date.now();
        const img = document.getElementById('skydive-live-img');
        if (img) {
          img.src = `/api/v1/skydive/agent/frame?deviceId=${encodeURIComponent(this.selectedId)}&t=${this.frameTick}`;
        } else {
          this.reload().then(() => this.render());
        }
      }
      return;
    }
    if (type === 'skydive-device' || type === 'skydive-halted') {
      if (type === 'skydive-halted') showToast(t('sky.haltedToast'));
      this.reload().then(() => this.render());
    } else if (type === 'skydive-action' && data && data.result) {
      if (data.result.status !== 'done') showToast(`${t('sky.actionFailed')}: ${data.result.error || data.result.status}`, true);
    } else if (type === 'skydive-annotation' && data && data.annotation) {
      if (!this.selectedId || data.deviceId === this.selectedId) {
        this.annotations = this.annotations.concat([data.annotation]);
        this.render();
      }
    }
  }

  async startBrowserShare() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showToast(t('sky.noDisplayMedia'), true);
      return;
    }
    try {
      const dev = await apiFetch('/api/v1/skydive/browser-session', {
        method: 'POST',
        body: { name: `${navigator.platform || 'Desktop'} Screen` }
      });
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 5, max: 10 } }, audio: false });
      this.shareStream = stream;
      this.shareDeviceId = dev.id;
      this.selectedId = dev.id;

      const video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      await video.play();

      const canvas = document.createElement('canvas');
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        this.stopBrowserShare();
        this.render();
      });

      this.shareTimer = setInterval(async () => {
        if (!this.shareStream || video.videoWidth === 0) return;
        const w = Math.min(1280, video.videoWidth);
        const h = Math.round((video.videoHeight / video.videoWidth) * w);
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.68);
        const b64 = dataUrl.split(',')[1] || '';
        try {
          const hb = await apiFetch('/api/v1/skydive/agent/heartbeat', {
            method: 'POST',
            body: {
              deviceId: this.shareDeviceId,
              mimeType: 'image/jpeg',
              frameBase64: b64,
              width: w,
              height: h,
              windowTitle: document.title || 'Shared Screen'
            }
          });
          this.annotations = (hb && hb.annotations) || [];
          this.frameTick = Date.now();
          const img = document.getElementById('skydive-live-img');
          if (img) img.src = `/api/v1/skydive/agent/frame?deviceId=${encodeURIComponent(this.selectedId)}&t=${this.frameTick}`;
        } catch {
          // ignore transient
        }
      }, 650);

      await this.reload();
      this.render();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  stopBrowserShare() {
    if (this.shareTimer) {
      clearInterval(this.shareTimer);
      this.shareTimer = null;
    }
    if (this.shareStream) {
      for (const tr of this.shareStream.getTracks()) tr.stop();
      this.shareStream = null;
    }
    if (this.shareDeviceId) {
      const oldId = this.shareDeviceId;
      this.shareDeviceId = '';
      if (this.selectedId === oldId) this.selectedId = '';
      apiFetch(`/api/v1/skydive/devices/${encodeURIComponent(oldId)}`, { method: 'DELETE' })
        .then(() => {
          if (this.root && this.root.isConnected) {
            this.reload().then(() => this.render());
          }
        })
        .catch(() => {});
    }
  }

  render() {
    if (!this.root) return;
    const wrap = document.createElement('div');
    wrap.className = 'canvas-wide';

    // Calm top bar
    const head = document.createElement('div');
    head.className = 'section-head';

    const left = document.createElement('div');
    const h2 = document.createElement('h2');
    h2.textContent = t('sky.heroTitle');
    const desc = document.createElement('div');
    desc.className = 'muted';
    desc.textContent = t('sky.heroDesc');
    left.append(h2, desc);

    const btns = document.createElement('div');
    btns.className = 'row';
    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = this.shareStream ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm';
    shareBtn.textContent = this.shareStream ? t('sky.stopShare') : t('sky.startShare');
    shareBtn.addEventListener('click', () => {
      if (this.shareStream) {
        this.stopBrowserShare();
        this.render();
      } else {
        this.startBrowserShare();
      }
    });

    const pairBtn = document.createElement('button');
    pairBtn.type = 'button';
    pairBtn.className = 'btn btn-sm';
    pairBtn.textContent = t('sky.pairNative');
    pairBtn.addEventListener('click', async () => {
      try {
        this.pairCode = await apiFetch('/api/v1/skydive/pair', { method: 'POST', body: { label: 'Desktop' } });
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    btns.append(shareBtn, pairBtn);
    head.append(left, btns);
    wrap.appendChild(head);

    if (this.pairCode) {
      const card = document.createElement('div');
      card.className = 'card';
      const codeEl = document.createElement('div');
      codeEl.className = 'pair-code-display';
      codeEl.textContent = this.pairCode.code;
      const cmd = document.createElement('div');
      cmd.className = 'digest-box';
      cmd.style.marginTop = '10px';
      cmd.style.whiteSpace = 'pre-wrap';
      cmd.textContent = `nyx-skydive pair ${window.location.origin} ${this.pairCode.code}\nnyx-skydive run`;
      const hint = document.createElement('div');
      hint.className = 'muted';
      hint.textContent = `${t('sky.controlHint')} nyx-skydive run --allow-control`;
      card.append(codeEl, cmd, hint);
      wrap.appendChild(card);
    }

    const selDev = this.devices.find((d) => d.id === this.selectedId) || null;
    if (selDev) {
      const ctrlBar = document.createElement('div');
      ctrlBar.className = 'browser-bar';
      ctrlBar.style.justifyContent = 'space-between';

      const selWrap = document.createElement('div');
      selWrap.className = 'row';
      for (const d of this.devices) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `pill-ctrl${d.id === this.selectedId ? ' active' : ''}`;
        b.textContent = d.name;
        b.addEventListener('click', () => {
          this.selectedId = d.id;
          this.reload().then(() => this.render());
        });
        selWrap.appendChild(b);
      }

      const acts = document.createElement('div');
      acts.className = 'row';
      const armBtn = document.createElement('button');
      armBtn.type = 'button';
      armBtn.className = selDev.armed ? 'btn btn-sm btn-primary' : 'btn btn-sm';
      // Lifting a stop only brings back the view; control has to be switched on again separately.
      const canControl = Boolean(selDev.control && selDev.control.available);
      armBtn.textContent = selDev.suspended ? t('sky.resume') : (selDev.armed ? t('sky.armedOn') : t('sky.observeOnly'));
      armBtn.disabled = !selDev.suspended && !selDev.armed && !canControl;
      armBtn.addEventListener('click', async () => {
        try {
          await apiFetch(`/api/v1/skydive/devices/${encodeURIComponent(selDev.id)}/arm`, {
            method: 'POST',
            body: { armed: !selDev.suspended && !selDev.armed, clearSuspend: selDev.suspended }
          });
          await this.reload();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });

      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn btn-sm btn-danger';
      stopBtn.textContent = t('sky.emergencyStop');
      stopBtn.addEventListener('click', async () => {
        this.stopBrowserShare();
        await apiFetch(`/api/v1/skydive/devices/${encodeURIComponent(selDev.id)}/stop`, { method: 'POST' });
        await this.reload();
        this.render();
      });

      const revBtn = document.createElement('button');
      revBtn.type = 'button';
      revBtn.className = 'btn btn-sm btn-ghost';
      revBtn.textContent = t('set.revoke');
      revBtn.addEventListener('click', async () => {
        await apiFetch(`/api/v1/skydive/devices/${encodeURIComponent(selDev.id)}`, { method: 'DELETE' });
        this.selectedId = '';
        await this.reload();
        this.render();
      });

      acts.append(armBtn, stopBtn, revBtn);
      ctrlBar.append(selWrap, acts);
      wrap.appendChild(ctrlBar);

      if (!canControl) {
        const why = document.createElement('div');
        why.className = 'muted';
        why.style.margin = '0 0 12px';
        why.textContent = selDev.platform === 'browser-share'
          ? t('sky.shareViewOnly')
          : `${t('sky.controlHint')} nyx-skydive run --allow-control${selDev.control && selDev.control.reason ? ` (${selDev.control.reason})` : ''}`;
        wrap.appendChild(why);
      }
    }

    const stage = document.createElement('div');
    stage.className = 'skydive-stage';
    const isLocalLive = Boolean(this.shareStream && selDev && selDev.id === this.shareDeviceId);
    if (isLocalLive || (selDev && selDev.hasFrame)) {
      let mediaEl;
      if (isLocalLive) {
        const vid = document.createElement('video');
        vid.muted = true;
        vid.playsInline = true;
        vid.autoplay = true;
        vid.srcObject = this.shareStream;
        vid.play().catch(() => {});
        mediaEl = vid;
      } else {
        const img = document.createElement('img');
        img.id = 'skydive-live-img';
        img.alt = 'Live shared screen';
        img.src = `/api/v1/skydive/agent/frame?deviceId=${encodeURIComponent(selDev.id)}&t=${this.frameTick}`;
        mediaEl = img;
      }
      mediaEl.addEventListener('click', async (ev) => {
        const iw = (mediaEl.videoWidth || mediaEl.naturalWidth || selDev.width || 1280);
        const ih = (mediaEl.videoHeight || mediaEl.naturalHeight || selDev.height || 800);
        const pt = mapContainClick(mediaEl, ev.clientX, ev.clientY, iw, ih);
        if (!pt) return;
        const wTarget = selDev.width || iw;
        const hTarget = selDev.height || ih;
        const x = Math.round((pt.x / iw) * wTarget);
        const y = Math.round((pt.y / ih) * hTarget);
        await apiFetch(`/api/v1/skydive/devices/${encodeURIComponent(selDev.id)}/annotate`, {
          method: 'POST',
          body: { kind: 'ring', x, y, label: t('sky.pointHere'), ttlMs: 8000 }
        });
        await this.reload();
        this.render();
      });
      stage.appendChild(mediaEl);

      const ov = document.createElement('div');
      ov.className = 'annotation-overlay';
      const wBase = selDev.width || 1280;
      const hBase = selDev.height || 800;
      for (const a of this.annotations) {
        const el = document.createElement('div');
        el.className = a.kind === 'box' ? 'annotation-box' : 'annotation-ring';
        el.style.left = `${(a.x / wBase) * 100}%`;
        el.style.top = `${(a.y / hBase) * 100}%`;
        if (a.kind === 'box' && a.width && a.height) {
          el.style.width = `${(a.width / wBase) * 100}%`;
          el.style.height = `${(a.height / hBase) * 100}%`;
        }
        if (a.label) {
          const tag = document.createElement('span');
          tag.className = 'annotation-tag';
          tag.textContent = a.label;
          el.appendChild(tag);
        }
        ov.appendChild(el);
      }
      stage.appendChild(ov);
    } else {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.style.padding = '32px';
      empty.style.textAlign = 'center';
      empty.textContent = t('sky.noFrame');
      stage.appendChild(empty);
    }
    wrap.appendChild(stage);

    this.root.replaceChildren(wrap);
  }
}
