// C++ Fingerprint-Kernel AI Browser — Multi-Profile Anti-Detect Stage, Tabs, Set-of-Marks & Take-Over
import { apiFetch, showToast } from './api.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

export function mapContainClick(el, clientX, clientY, intrinsicW, intrinsicH) {
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height || !intrinsicW || !intrinsicH) return null;
  const scale = Math.min(rect.width / intrinsicW, rect.height / intrinsicH);
  const drawnW = intrinsicW * scale;
  const drawnH = intrinsicH * scale;
  const offX = rect.left + (rect.width - drawnW) / 2;
  const offY = rect.top + (rect.height - drawnH) / 2;
  const relX = clientX - offX;
  const relY = clientY - offY;
  if (relX < 0 || relY < 0 || relX > drawnW || relY > drawnH) return null;
  return {
    x: Math.max(0, Math.min(intrinsicW - 1, Math.round(relX / scale))),
    y: Math.max(0, Math.min(intrinsicH - 1, Math.round(relY / scale)))
  };
}

// Safe items Nyx can type into a page for the owner.
export function fillableItems(safeResp) {
  return ((safeResp && safeResp.items) || []).filter((x) => x.kind === 'login' || (x.kind === 'card' && x.hasNumber));
}

export function fillItemLabel(item) {
  return item.kind === 'card' ? `${item.label} · ${item.brand || ''} •••• ${item.last4 || ''}` : item.label;
}

// Connects the item picker, the step picker and the fill button. A card asks for a second click that
// names the site; the server refuses the fill if the page is on another site by then.
export function wireBlindFill({ items, select, stepSelect, button, pageUrl, step, onDone }) {
  const current = () => items.find((x) => x.id === select.value) || items[0];
  let armedHost = '';
  let timer = null;
  const reset = () => {
    clearTimeout(timer);
    armedHost = '';
    const it = current();
    const isCard = Boolean(it && it.kind === 'card');
    stepSelect.style.display = isCard ? 'none' : '';
    button.textContent = isCard ? t('br.cardFill') : t('br.blindFill');
    button.classList.remove('btn-danger');
  };
  select.addEventListener('change', reset);
  button.addEventListener('click', async () => {
    const it = current();
    if (!it) return;
    const body = { safeItemId: it.id, step: step() };
    if (it.kind === 'card') {
      if (!armedHost) {
        try {
          armedHost = new URL(pageUrl()).hostname;
        } catch {
          armedHost = '';
        }
        if (!armedHost) {
          showToast(t('br.blindFillNone'), true);
          return;
        }
        button.textContent = `${t('br.cardFillConfirm')} ${armedHost}`;
        button.classList.add('btn-danger');
        timer = setTimeout(reset, 8000);
        return;
      }
      body.host = armedHost;
    }
    reset();
    button.disabled = true;
    try {
      const res = await apiFetch('/api/v1/browser/blind-fill', { method: 'POST', body });
      if (res.ok) showToast(`${t('br.blindFillOk')}: ${(res.filled || []).join(', ')}`);
      else showToast(t('br.blindFillNone'), true);
      if (onDone) onDone();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      button.disabled = false;
    }
  });
  reset();
}

export class BrowserView {
  constructor(app) {
    this.app = app;
    this.root = null;
    this.state = { available: false, running: false, elements: [], tabs: [] };
    this.profiles = [];
    this.activeProfileId = 'default';
    this.logins = [];
    this.blindStep = 'auto';
    this.annotated = false;
    this.showProfileModal = false;
    this.fpAudit = null;
    this.extractedMd = null;
    this.shotTick = 0;
    this.busy = false;
    this.screencastOn = false;
    this._canvas = null;
    this._ctx = null;
    this._lastFrameData = '';
    this._frameImg = new Image();
    this._frameImg.onload = () => this._drawFrame();
  }

  _drawFrame() {
    if (!this._canvas || !this._ctx) return;
    const w = this._frameImg.naturalWidth || 1366;
    const h = this._frameImg.naturalHeight || 768;
    if (this._canvas.width !== w || this._canvas.height !== h) {
      this._canvas.width = w;
      this._canvas.height = h;
    }
    this._ctx.drawImage(this._frameImg, 0, 0, w, h);
  }

  _setScreencast(enabled) {
    if (enabled && this.screencastOn) return;
    if (!enabled && !this.screencastOn) return;
    this.screencastOn = enabled;
    apiFetch('/api/v1/browser/screencast', { method: 'POST', body: { enabled } }).catch(() => {
      if (enabled) this.screencastOn = false;
    });
  }

  unmount() {
    this._setScreencast(false);
    this._canvas = null;
    this._ctx = null;
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    await this.reload();
    if (this.state.running && !this.annotated) {
      this._setScreencast(true);
    }
    this.render();
  }

  async reload() {
    try {
      const [st, profResp, safeResp] = await Promise.all([
        apiFetch('/api/v1/browser/status'),
        apiFetch('/api/v1/browser/profiles'),
        apiFetch('/api/v1/safe/items')
      ]);
      this.state = st || { available: false, running: false, elements: [], tabs: [] };
      this.profiles = (profResp && profResp.profiles) || [];
      this.activeProfileId = (profResp && profResp.activeProfileId) || 'default';
      this.logins = fillableItems(safeResp);
      this.shotTick = Date.now();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  onSSE(type, data) {
    if (type === 'browser-frame' && data && data.data && !this.annotated) {
      this._lastFrameData = `data:image/jpeg;base64,${data.data}`;
      if (this._canvas) {
        this._frameImg.src = this._lastFrameData;
      }
      return;
    }
    if (type === 'browser-state' && data) {
      this.state = data;
      this.shotTick = Date.now();
      if (data.running && !this.annotated) this._setScreencast(true);
      this.render();
    }
  }

  render() {
    if (!this.root) return;
    const wrap = document.createElement('div');
    wrap.className = 'canvas-wide';

    if (this.state.takeoverRequired) {
      const banner = document.createElement('div');
      banner.className = 'takeover-banner';
      const txt = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = t('br.takeoverActive');
      const sub = document.createElement('div');
      sub.className = 'muted';
      sub.textContent = this.state.takeoverReason || t('br.takeoverDesc');
      txt.append(strong, sub);

      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'btn btn-primary btn-sm';
      doneBtn.textContent = t('br.handBack');
      doneBtn.addEventListener('click', async () => {
        try {
          this.state = await apiFetch('/api/v1/browser/takeover', { method: 'POST', body: { active: false } });
          this.shotTick = Date.now();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      banner.append(txt, doneBtn);
      wrap.appendChild(banner);
    }

    // Compact Fingerprint Kernel & Identity Bar
    const idBar = document.createElement('div');
    idBar.className = 'browser-bar';
    idBar.style.justifyContent = 'space-between';

    const idLeft = document.createElement('div');
    idLeft.className = 'row';

    const kernelBadge = document.createElement('span');
    const isFP = this.state.kernelKind === 'fingerprint-chromium';
    kernelBadge.className = `status-pill mono${isFP ? ' ok' : ''}`;
    const dispTag = this.state.displayMode === 'xvfb-headful' ? ' · Xvfb' : '';
    kernelBadge.textContent = `${isFP ? 'Fingerprint Chromium' : (this.state.kernelKind || 'Chromium')}${dispTag}`;
    idLeft.appendChild(kernelBadge);

    if (this.profiles.length > 0) {
      const profSel = document.createElement('select');
      profSel.className = 'select';
      profSel.style.width = 'auto';
      profSel.style.padding = '5px 10px';
      profSel.title = t('br.profile');
      for (const p of this.profiles) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `${p.name} · ${p.platform}/${p.brand} #${p.seed}`;
        if (p.id === this.activeProfileId) opt.selected = true;
        profSel.appendChild(opt);
      }
      profSel.addEventListener('change', async () => {
        try {
          await apiFetch('/api/v1/browser/profiles', {
            method: 'POST',
            body: { action: 'switch', profileId: profSel.value }
          });
          await this.reload();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      idLeft.appendChild(profSel);
    }

    const rotBtn = document.createElement('button');
    rotBtn.type = 'button';
    rotBtn.className = 'btn btn-sm';
    rotBtn.textContent = t('br.rotateSeed');
    rotBtn.addEventListener('click', async () => {
      try {
        await apiFetch('/api/v1/browser/profiles', {
          method: 'POST',
          body: { action: 'rotate_seed', profileId: this.activeProfileId }
        });
        showToast(t('br.rotatedSeed'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    const newProfBtn = document.createElement('button');
    newProfBtn.type = 'button';
    newProfBtn.className = 'btn btn-sm btn-ghost';
    newProfBtn.textContent = `+ ${t('br.newProfile')}`;
    newProfBtn.addEventListener('click', () => {
      this.showProfileModal = true;
      this.render();
    });

    const clearProfBtn = document.createElement('button');
    clearProfBtn.type = 'button';
    clearProfBtn.className = 'btn btn-sm btn-ghost';
    clearProfBtn.textContent = t('br.clearStorage');
    clearProfBtn.addEventListener('click', async () => {
      try {
        await apiFetch('/api/v1/browser/profiles', {
          method: 'POST',
          body: { action: 'reset_storage', profileId: this.activeProfileId }
        });
        showToast(t('set.saved'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    idLeft.append(rotBtn, newProfBtn, clearProfBtn);

    if (this.activeProfileId && this.activeProfileId !== 'default') {
      const delProfBtn = document.createElement('button');
      delProfBtn.type = 'button';
      delProfBtn.className = 'btn btn-sm btn-ghost';
      delProfBtn.textContent = t('action.delete');
      delProfBtn.addEventListener('click', async () => {
        try {
          await apiFetch('/api/v1/browser/profiles', {
            method: 'POST',
            body: { action: 'delete', profileId: this.activeProfileId }
          });
          showToast(t('set.saved'));
          await this.reload();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      idLeft.appendChild(delProfBtn);
    }

    const idRight = document.createElement('div');
    idRight.className = 'row';

    const somBtn = document.createElement('button');
    somBtn.type = 'button';
    somBtn.className = `pill-ctrl${this.annotated ? ' active' : ''}`;
    somBtn.textContent = t('br.refsOverlay');
    somBtn.addEventListener('click', () => {
      this.annotated = !this.annotated;
      this.shotTick = Date.now();
      this.render();
    });

    const fpBtn = document.createElement('button');
    fpBtn.type = 'button';
    fpBtn.className = 'btn btn-sm btn-teal';
    fpBtn.textContent = t('br.verifyFp');
    fpBtn.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/v1/browser/extract', { method: 'POST', body: { mode: 'fingerprint' } });
        this.fpAudit = res.fingerprint || res;
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    const mdBtn = document.createElement('button');
    mdBtn.type = 'button';
    mdBtn.className = 'btn btn-sm';
    mdBtn.disabled = !this.state.running;
    mdBtn.textContent = t('br.extractMd');
    mdBtn.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/v1/browser/extract', { method: 'POST', body: { mode: 'markdown' } });
        this.extractedMd = res.markdown || '';
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    idRight.append(somBtn, mdBtn, fpBtn);
    idBar.append(idLeft, idRight);
    wrap.appendChild(idBar);

    // Unified Safari-like Browser Bar
    const bar = document.createElement('div');
    bar.className = 'browser-bar';

    const statusBadge = document.createElement('span');
    statusBadge.className = `status-pill${this.state.running ? ' ok' : ''}`;
    statusBadge.textContent = this.state.running
      ? t('br.running')
      : (this.state.available ? t('br.standby') : t('br.noBinary'));
    bar.appendChild(statusBadge);

    const form = document.createElement('form');
    form.className = 'row';
    form.style.flex = '1';
    form.style.minWidth = '240px';
    const urlIn = document.createElement('input');
    urlIn.className = 'input';
    urlIn.style.flex = '1';
    urlIn.type = 'url';
    urlIn.placeholder = 'https://example.com';
    urlIn.value = this.state.url || '';

    const goBtn = document.createElement('button');
    goBtn.type = 'submit';
    goBtn.className = 'btn btn-primary btn-sm';
    goBtn.disabled = this.busy;
    goBtn.textContent = this.busy ? '...' : t('br.openUrl');

    const refBtn = document.createElement('button');
    refBtn.type = 'button';
    refBtn.className = 'icon-btn subtle';
    refBtn.title = t('action.refresh');
    refBtn.disabled = this.busy || !this.state.running;
    refBtn.appendChild(icon('refresh', 15));
    refBtn.addEventListener('click', async () => {
      if (!this.state.url) return;
      this.busy = true;
      this.render();
      try {
        this.state = await apiFetch('/api/v1/browser/navigate', { method: 'POST', body: { url: this.state.url } });
        this.shotTick = Date.now();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        this.busy = false;
        this.render();
      }
    });

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const target = urlIn.value.trim();
      if (!target) return;
      this.busy = true;
      this.render();
      try {
        this.state = await apiFetch('/api/v1/browser/navigate', { method: 'POST', body: { url: target } });
        this.shotTick = Date.now();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        this.busy = false;
        this.render();
      }
    });
    form.append(urlIn, goBtn, refBtn);
    bar.appendChild(form);

    if (this.state.running) {
      if (this.logins.length > 0) {
        const sel = document.createElement('select');
        sel.className = 'select';
        sel.style.width = 'auto';
        sel.style.padding = '5px 10px';
        for (const lg of this.logins) {
          const opt = document.createElement('option');
          opt.value = lg.id;
          opt.textContent = fillItemLabel(lg);
          sel.appendChild(opt);
        }
        const stepSel = document.createElement('select');
        stepSel.className = 'select';
        stepSel.style.width = 'auto';
        stepSel.style.padding = '5px 8px';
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
        wireBlindFill({
          items: this.logins,
          select: sel,
          stepSelect: stepSel,
          button: fillBtn,
          pageUrl: () => this.state.url,
          step: () => this.blindStep,
          onDone: () => {
            this.shotTick = Date.now();
            this.render();
          }
        });
        bar.append(sel, stepSel, fillBtn);
      }

      const takeBtn = document.createElement('button');
      takeBtn.type = 'button';
      takeBtn.className = this.state.takeoverRequired ? 'btn btn-sm btn-primary' : 'btn btn-sm';
      takeBtn.textContent = this.state.takeoverRequired ? t('br.handBack') : t('br.takeOver');
      takeBtn.addEventListener('click', async () => {
        this.state = await apiFetch('/api/v1/browser/takeover', {
          method: 'POST',
          body: { active: !this.state.takeoverRequired, reason: 'Owner interactive session' }
        });
        this.render();
      });

      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn btn-sm btn-ghost';
      stopBtn.textContent = t('br.stop');
      stopBtn.addEventListener('click', async () => {
        this.state = await apiFetch('/api/v1/browser/stop', { method: 'POST' });
        this.fpAudit = null;
        this.extractedMd = null;
        this.render();
      });
      bar.append(takeBtn, stopBtn);
    }

    wrap.appendChild(bar);

    // Multi-Tab Strip when running
    if (this.state.running && Array.isArray(this.state.tabs) && this.state.tabs.length > 0) {
      const tabStrip = document.createElement('div');
      tabStrip.className = 'row';
      for (const tb of this.state.tabs) {
        const pillWrap = document.createElement('span');
        pillWrap.className = `plan-model-chip${tb.active ? ' active' : ''}`;
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'plan-model-pick';
        pill.style.maxWidth = '195px';
        pill.style.overflow = 'hidden';
        pill.style.textOverflow = 'ellipsis';
        pill.textContent = tb.title || tb.url || 'Tab';
        pill.addEventListener('click', async () => {
          this.state = await apiFetch('/api/v1/browser/tabs', { method: 'POST', body: { action: 'switch', tabId: tb.id } });
          this.shotTick = Date.now();
          this.render();
        });
        pillWrap.appendChild(pill);
        if (this.state.tabs.length > 1) {
          const xBtn = document.createElement('button');
          xBtn.type = 'button';
          xBtn.className = 'plan-model-rm';
          xBtn.title = t('action.close');
          xBtn.textContent = '×';
          xBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            try {
              this.state = await apiFetch('/api/v1/browser/tabs', { method: 'POST', body: { action: 'close', tabId: tb.id } });
              this.shotTick = Date.now();
              this.render();
            } catch (err) {
              showToast(err.message, true);
            }
          });
          pillWrap.appendChild(xBtn);
        }
        tabStrip.appendChild(pillWrap);
      }
      const addTab = document.createElement('button');
      addTab.type = 'button';
      addTab.className = 'pill-ctrl';
      addTab.textContent = `+ ${t('br.newTab')}`;
      addTab.addEventListener('click', async () => {
        this.state = await apiFetch('/api/v1/browser/tabs', { method: 'POST', body: { action: 'new', url: '' } });
        this.shotTick = Date.now();
        this.render();
      });
      tabStrip.appendChild(addTab);
      wrap.appendChild(tabStrip);
    }

    // Full-Width Live Viewport (<canvas> CDP Screencast + Set-of-Marks fallback)
    const stage = document.createElement('div');
    stage.className = 'viewport-stage';
    stage.tabIndex = 0;
    if (this.state.running) {
      const wBase = (this.state.activeProfile && this.state.activeProfile.viewportW) || 1366;
      const hBase = (this.state.activeProfile && this.state.activeProfile.viewportH) || 768;
      let viewEl;
      if (!this.annotated) {
        this._setScreencast(true);
        const canvas = document.createElement('canvas');
        canvas.className = 'stage-canvas';
        canvas.width = wBase;
        canvas.height = hBase;
        this._canvas = canvas;
        this._ctx = canvas.getContext('2d');
        this._frameImg.src = this._lastFrameData || `/api/v1/browser/screenshot?t=${this.shotTick}`;
        viewEl = canvas;
      } else {
        this._setScreencast(false);
        this._canvas = null;
        this._ctx = null;
        const img = document.createElement('img');
        img.alt = 'Browser viewport';
        img.src = `/api/v1/browser/screenshot?t=${this.shotTick}&annotated=1`;
        viewEl = img;
      }
      viewEl.addEventListener('click', async (ev) => {
        stage.focus();
        const iw = viewEl.naturalWidth || viewEl.width || wBase;
        const ih = viewEl.naturalHeight || viewEl.height || hBase;
        const pt = mapContainClick(viewEl, ev.clientX, ev.clientY, iw, ih);
        if (!pt) return;
        const x = Math.round((pt.x / iw) * wBase);
        const y = Math.round((pt.y / ih) * hBase);
        try {
          this.state = await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'click', x, y } });
          this.shotTick = Date.now();
          if (this.annotated) this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      let wheelTimer = null;
      stage.addEventListener('wheel', (ev) => {
        if (!this.state.running) return;
        ev.preventDefault();
        if (wheelTimer) return;
        const dy = Math.round(Math.max(-600, Math.min(600, ev.deltaY)));
        wheelTimer = setTimeout(async () => {
          wheelTimer = null;
          try {
            this.state = await apiFetch('/api/v1/browser/input', {
              method: 'POST',
              body: { kind: 'wheel', x: Math.round(wBase / 2), y: Math.round(hBase / 2), deltaY: dy }
            });
            this.shotTick = Date.now();
            if (this.annotated) {
              viewEl.src = `/api/v1/browser/screenshot?t=${this.shotTick}&annotated=1`;
            }
          } catch {
            // ignore transient scroll error
          }
        }, 110);
      }, { passive: false });
      stage.addEventListener('keydown', async (ev) => {
        const forwardKeys = ['Backspace', 'Tab', 'Escape', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
        if (!forwardKeys.includes(ev.key)) return;
        ev.preventDefault();
        try {
          this.state = await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'key', key: ev.key } });
          this.shotTick = Date.now();
          if (this.annotated) this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      stage.appendChild(viewEl);
    } else {
      this._canvas = null;
      this._ctx = null;
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.style.padding = '32px';
      empty.style.textAlign = 'center';
      empty.textContent = t('br.idleHint');
      stage.appendChild(empty);
    }
    wrap.appendChild(stage);

    if (this.fpAudit) {
      const card = document.createElement('div');
      card.className = 'card';
      const hdr = document.createElement('div');
      hdr.className = 'card-header';
      const h = document.createElement('h3');
      h.className = 'card-title';
      h.textContent = t('br.verifyFp');
      const cls = document.createElement('button');
      cls.type = 'button';
      cls.className = 'btn btn-sm btn-ghost';
      cls.textContent = t('action.close');
      cls.addEventListener('click', () => { this.fpAudit = null; this.render(); });
      hdr.append(h, cls);
      const pre = document.createElement('pre');
      pre.className = 'code-box';
      pre.textContent = JSON.stringify(this.fpAudit, null, 2);
      card.append(hdr, pre);
      wrap.appendChild(card);
    }

    if (this.extractedMd !== null) {
      const card = document.createElement('div');
      card.className = 'card';
      const hdr = document.createElement('div');
      hdr.className = 'card-header';
      const h = document.createElement('h3');
      h.className = 'card-title';
      h.textContent = t('br.extractMd');
      const cls = document.createElement('button');
      cls.type = 'button';
      cls.className = 'btn btn-sm btn-ghost';
      cls.textContent = t('action.close');
      cls.addEventListener('click', () => { this.extractedMd = null; this.render(); });
      hdr.append(h, cls);
      const pre = document.createElement('pre');
      pre.className = 'code-box';
      pre.style.whiteSpace = 'pre-wrap';
      pre.textContent = this.extractedMd || '(empty)';
      card.append(hdr, pre);
      wrap.appendChild(card);
    }

    if (this.state.running) {
      const keyForm = document.createElement('form');
      keyForm.className = 'row';
      const txtIn = document.createElement('input');
      txtIn.className = 'input';
      txtIn.style.flex = '1';
      txtIn.placeholder = t('br.typePlaceholder');
      const sendTxt = document.createElement('button');
      sendTxt.type = 'submit';
      sendTxt.className = 'btn btn-sm btn-primary';
      sendTxt.textContent = t('br.typeBtn');
      const enterBtn = document.createElement('button');
      enterBtn.type = 'button';
      enterBtn.className = 'btn btn-sm';
      enterBtn.textContent = 'Enter';
      enterBtn.addEventListener('click', async () => {
        this.state = await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'key', key: 'Enter' } });
        this.shotTick = Date.now();
        this.render();
      });
      keyForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const val = txtIn.value;
        if (!val) return;
        txtIn.value = '';
        this.state = await apiFetch('/api/v1/browser/input', { method: 'POST', body: { kind: 'text', text: val } });
        this.shotTick = Date.now();
        this.render();
      });
      keyForm.append(txtIn, sendTxt, enterBtn);
      wrap.appendChild(keyForm);

      const els = this.state.elements || [];
      if (els.length > 0) {
        const det = document.createElement('details');
        det.className = 'disclosure';
        const sum = document.createElement('summary');
        sum.textContent = `${t('br.elementsTitle')} (${els.length})`;
        det.appendChild(sum);
        for (const el of els.slice(0, 40)) {
          const row = document.createElement('div');
          row.className = 'plan-step';
          const b = document.createElement('span');
          b.className = 'step-badge';
          b.textContent = `#${el.ref}`;
          const lbl = document.createElement('span');
          lbl.textContent = `${el.tag}${el.type ? `[${el.type}]` : ''} ${el.label || el.name || ''}`.trim();
          row.append(b, lbl);
          det.appendChild(row);
        }
        wrap.appendChild(det);
      }
    }

    this.root.replaceChildren(wrap);
    if (this.showProfileModal) {
      this.root.appendChild(this.renderNewProfileModal());
    }
  }

  renderNewProfileModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.showProfileModal = false; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('br.newProfile');
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.showProfileModal = false; this.render(); });
    hdr.append(h, cls);

    const form = document.createElement('form');
    const mkIn = (label, val = '') => {
      const f = document.createElement('div');
      f.className = 'field';
      const l = document.createElement('label');
      l.textContent = label;
      const i = document.createElement('input');
      i.className = 'input';
      i.value = val;
      f.append(l, i);
      form.appendChild(f);
      return i;
    };
    const mkSel = (label, opts) => {
      const f = document.createElement('div');
      f.className = 'field';
      const l = document.createElement('label');
      l.textContent = label;
      const s = document.createElement('select');
      s.className = 'select';
      for (const [v, txt] of opts) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = txt;
        s.appendChild(o);
      }
      f.append(l, s);
      form.appendChild(f);
      return s;
    };

    const nameIn = mkIn(t('br.profName'), '');
    nameIn.required = true;
    const platSel = mkSel(t('br.profPlatform'), [['windows', 'Windows'], ['macos', 'macOS'], ['linux', 'Linux']]);
    const brandSel = mkSel(t('br.profBrand'), [['Chrome', 'Chrome'], ['Edge', 'Edge'], ['Opera', 'Opera'], ['Vivaldi', 'Vivaldi']]);
    const tzIn = mkIn(t('br.profTimezone'), 'America/New_York');
    const locIn = mkIn(t('br.profLocale'), 'en-US');

    const geoLbl = document.createElement('label');
    geoLbl.className = 'row';
    geoLbl.style.marginBottom = '14px';
    geoLbl.style.cursor = 'pointer';
    const geoCb = document.createElement('input');
    geoCb.type = 'checkbox';
    geoCb.checked = true;
    const geoTxt = document.createElement('span');
    geoTxt.textContent = t('br.profAutoGeo');
    geoLbl.append(geoCb, geoTxt);
    form.appendChild(geoLbl);

    const sub = document.createElement('button');
    sub.type = 'submit';
    sub.className = 'btn btn-primary';
    sub.style.width = '100%';
    sub.textContent = t('action.save');
    form.appendChild(sub);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const name = nameIn.value.trim();
        const id = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || `prof_${Date.now() % 100000}`;
        await apiFetch('/api/v1/browser/profiles', {
          method: 'POST',
          body: {
            action: 'save',
            profile: {
              id,
              name,
              platform: platSel.value,
              brand: brandSel.value,
              timezone: tzIn.value.trim() || 'America/New_York',
              locale: locIn.value.trim() || 'en-US',
              autoGeoAlign: geoCb.checked
            }
          }
        });
        await apiFetch('/api/v1/browser/profiles', { method: 'POST', body: { action: 'switch', profileId: id } });
        this.showProfileModal = false;
        showToast(t('set.saved'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    card.append(hdr, form);
    backdrop.appendChild(card);
    return backdrop;
  }
}
