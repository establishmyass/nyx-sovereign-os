// Files — Calm Encrypted Cloud Drive
import { apiFetch, isAbortError, showToast } from './api.js';
import { t } from './i18n.js';
import { copyText, renderMarkdown } from './markdown.js';
import { createQrElement } from './qr.js';
import { loadingState, runAction, ViewLife } from './view-life.js';

function fmtSize(n) {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

export class DriveView {
  constructor(app) {
    this.app = app;
    this.currentPath = '/';
    this.aiAccess = 'none';
    this.items = [];
    this.shares = [];
    this.davTokens = [];
    this.newDavToken = null;
    this.showDavModal = false;
    this.shareTarget = null;
    this.createdShare = null;
    this.previewItem = null;
    this.showMkdirBar = false;
    this.uploading = false;
    this.loaded = false;
    this.extrasError = '';
    this.root = null;
    this._life = new ViewLife();
  }

  unmount() {
    this._life.stop();
    this.newDavToken = null;
    this.showDavModal = false;
    this.shareTarget = null;
    this.createdShare = null;
    this.previewItem = null;
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    this.render();
    this.loadExtras();
    await this.openDir(this.currentPath);
  }

  async openDir(path) {
    await this.loadDir(path);
    this.render();
  }

  // Lists one folder. Only the newest request counts, so quick clicks cannot show an older folder.
  async loadDir(p) {
    const token = this._life.start();
    try {
      const resp = await apiFetch(`/api/v1/drive/list?path=${encodeURIComponent(p)}`, { signal: this._life.signal });
      if (!this._life.isCurrent(token)) return;
      this.currentPath = resp.path || p;
      this.aiAccess = resp.aiAccess || 'none';
      this.items = resp.items || [];
    } catch (err) {
      if (this._life.isCurrent(token) && !isAbortError(err)) showToast(err.message, true);
    }
    if (this._life.isCurrent(token)) this.loaded = true;
  }

  // Share links and WebDAV passwords load on their own, and never hold up browsing.
  async loadExtras() {
    const [shares, tokens] = await Promise.all([
      apiFetch('/api/v1/drive/shares').catch((err) => err),
      apiFetch('/api/v1/drive/webdav-tokens').catch((err) => err)
    ]);
    if (!(shares instanceof Error)) this.shares = shares.shares || [];
    if (!(tokens instanceof Error)) this.davTokens = tokens.tokens || [];
    const failed = [shares, tokens].find((r) => r instanceof Error);
    this.extrasError = failed ? failed.message : '';
    this.render();
  }

  async reload() {
    await Promise.all([this.loadDir(this.currentPath), this.loadExtras()]);
  }

  act(button, fn) {
    return runAction(button, async () => {
      await fn();
      await this.reload();
      this.render();
    });
  }

  render() {
    if (!this.root) return;
    const outer = document.createElement('div');
    outer.className = 'canvas-wide';

    const layout = document.createElement('div');
    layout.className = 'split-view';
    layout.style.gridTemplateColumns = '220px 1fr';

    const left = document.createElement('div');
    left.className = 'card';
    left.style.display = 'flex';
    left.style.flexDirection = 'column';
    left.style.gap = '4px';
    left.style.padding = '14px 10px';

    const spaces = [
      { path: '/', label: t('drive.root') },
      { path: '/Personal', label: t('drive.spacePersonal') },
      { path: '/Nyx-Shared', label: t('drive.spaceShared') }
    ];
    for (const sp of spaces) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `nav-btn${this.currentPath === sp.path ? ' active' : ''}`;
      btn.textContent = sp.label;
      btn.addEventListener('click', () => this.openDir(sp.path));
      left.appendChild(btn);
    }

    const davBtn = document.createElement('button');
    davBtn.type = 'button';
    davBtn.className = 'btn btn-sm';
    davBtn.style.marginTop = '16px';
    davBtn.textContent = t('drive.webdavBtn');
    davBtn.addEventListener('click', () => { this.showDavModal = true; this.render(); });
    left.appendChild(davBtn);

    const right = document.createElement('div');
    right.style.display = 'flex';
    right.style.flexDirection = 'column';
    right.style.gap = '14px';
    right.style.minWidth = '0';

    // Quiet toolbar
    const bar = document.createElement('div');
    bar.className = 'section-head';

    const crumb = document.createElement('div');
    crumb.className = 'row';
    if (this.currentPath !== '/') {
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'btn btn-sm';
      upBtn.textContent = '↑';
      upBtn.addEventListener('click', () => {
        const parts = this.currentPath.split('/').filter(Boolean);
        parts.pop();
        this.openDir(parts.length ? `/${parts.join('/')}` : '/');
      });
      crumb.appendChild(upBtn);
    }
    const pathLbl = document.createElement('strong');
    pathLbl.textContent = this.currentPath === '/' ? t('drive.root') : this.currentPath;
    crumb.appendChild(pathLbl);

    const actions = document.createElement('div');
    actions.className = 'row';

    if (this.currentPath !== '/') {
      const accSel = document.createElement('select');
      accSel.className = 'select';
      accSel.style.width = 'auto';
      accSel.style.padding = '5px 10px';
      for (const opt of [
        ['none', t('drive.aiNone')],
        ['read', t('drive.aiRead')],
        ['read-write', t('drive.aiReadWrite')]
      ]) {
        const o = document.createElement('option');
        o.value = opt[0];
        o.textContent = opt[1];
        if (this.aiAccess === opt[0]) o.selected = true;
        accSel.appendChild(o);
      }
      accSel.addEventListener('change', async () => {
        try {
          await apiFetch('/api/v1/drive/access', {
            method: 'POST',
            body: { path: this.currentPath, aiAccess: accSel.value }
          });
          showToast(t('set.saved'));
          await this.openDir(this.currentPath);
        } catch (err) {
          showToast(err.message, true);
          this.render();
        }
      });
      actions.appendChild(accSel);
    }

    const mkdirBtn = document.createElement('button');
    mkdirBtn.type = 'button';
    mkdirBtn.className = 'btn btn-sm';
    mkdirBtn.textContent = t('drive.newFolder');
    mkdirBtn.addEventListener('click', () => {
      this.showMkdirBar = !this.showMkdirBar;
      this.render();
    });

    const upInput = document.createElement('input');
    upInput.type = 'file';
    upInput.multiple = true;
    upInput.style.display = 'none';
    upInput.addEventListener('change', () => {
      this.uploadFiles(upInput.files);
      upInput.value = '';
    });

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'btn btn-sm btn-primary';
    upBtn.disabled = this.uploading;
    upBtn.textContent = this.uploading ? t('cmd.uploadingFile') : t('drive.upload');
    upBtn.addEventListener('click', () => upInput.click());

    actions.append(mkdirBtn, upInput, upBtn);
    bar.append(crumb, actions);
    right.appendChild(bar);

    if (this.showMkdirBar) {
      const mkForm = document.createElement('form');
      mkForm.className = 'card row';
      mkForm.style.padding = '10px 14px';
      const nameIn = document.createElement('input');
      nameIn.className = 'input';
      nameIn.style.flex = '1';
      nameIn.placeholder = t('drive.folderPrompt');
      nameIn.required = true;
      const okBtn = document.createElement('button');
      okBtn.type = 'submit';
      okBtn.className = 'btn btn-sm btn-primary';
      okBtn.textContent = t('action.add');
      const canBtn = document.createElement('button');
      canBtn.type = 'button';
      canBtn.className = 'btn btn-sm btn-ghost';
      canBtn.textContent = t('action.cancel');
      canBtn.addEventListener('click', () => { this.showMkdirBar = false; this.render(); });
      mkForm.append(nameIn, okBtn, canBtn);
      mkForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const name = nameIn.value.trim();
        if (!name) return;
        const target = this.currentPath === '/' ? `/${name}` : `${this.currentPath}/${name}`;
        try {
          await apiFetch('/api/v1/drive/mkdir', { method: 'POST', body: { path: target } });
          this.showMkdirBar = false;
          await this.loadDir(this.currentPath);
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      right.appendChild(mkForm);
      requestAnimationFrame(() => nameIn.focus());
    }

    if (!this.loaded) {
      right.appendChild(loadingState());
    } else if (this.items.length === 0) {
      const emp = document.createElement('div');
      emp.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('drive.empty');
      emp.appendChild(p);
      right.appendChild(emp);
    } else {
      const card = document.createElement('div');
      card.className = 'card';
      card.style.padding = '8px 18px';
      for (const it of this.items) {
        const row = document.createElement('div');
        row.className = 'list-row';

        const leftCell = document.createElement('div');
        leftCell.className = 'row';
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'btn btn-sm btn-ghost';
        link.style.padding = '4px 6px';
        link.style.fontWeight = '550';
        link.textContent = `${it.isDir ? '📁' : '📄'} ${it.name}`;
        link.addEventListener('click', async () => {
          if (it.isDir) {
            await this.openDir(it.path);
          } else {
            await this.openPreview(it);
          }
        });
        leftCell.appendChild(link);
        if (it.aiAccess && it.aiAccess !== 'none') {
          const b = document.createElement('span');
          b.className = 'status-pill ok';
          b.textContent = t(it.aiAccess === 'read-write' ? 'drive.aiReadWrite' : 'drive.aiRead');
          leftCell.appendChild(b);
        }

        const rightCell = document.createElement('div');
        rightCell.className = 'row';
        if (!it.isDir) {
          const sz = document.createElement('span');
          sz.className = 'muted mono';
          sz.textContent = fmtSize(it.sizeBytes);
          const dl = document.createElement('a');
          dl.className = 'btn btn-sm btn-ghost';
          dl.href = `/api/v1/drive/download?path=${encodeURIComponent(it.path)}`;
          dl.download = it.name;
          dl.textContent = t('drive.download');
          const sh = document.createElement('button');
          sh.type = 'button';
          sh.className = 'btn btn-sm btn-ghost';
          sh.textContent = t('drive.share');
          sh.addEventListener('click', () => {
            this.shareTarget = it;
            this.createdShare = null;
            this.render();
          });
          rightCell.append(sz, dl, sh);
        }
        if (it.path !== '/Personal' && it.path !== '/Nyx-Shared') {
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'btn btn-sm btn-ghost';
          del.textContent = t('action.delete');
          del.addEventListener('click', () => this.act(del, () => apiFetch(
            `/api/v1/drive/item?path=${encodeURIComponent(it.path)}`,
            { method: 'DELETE' }
          )));
          rightCell.appendChild(del);
        }
        row.append(leftCell, rightCell);
        card.appendChild(row);
      }
      right.appendChild(card);
    }

    if (this.shares.length > 0) {
      const shCard = document.createElement('div');
      shCard.className = 'card';
      const shTitle = document.createElement('h3');
      shTitle.className = 'card-title';
      shTitle.style.marginBottom = '8px';
      shTitle.textContent = t('drive.activeShares');
      shCard.appendChild(shTitle);
      for (const s of this.shares) {
        const row = document.createElement('div');
        row.className = 'list-row';
        const url = `${window.location.origin}/s/${s.token}`;
        const txt = document.createElement('span');
        txt.className = 'mono';
        txt.textContent = s.stale ? `${s.fileName} · ${t('drive.shareStale')}` : s.fileName;
        const acts = document.createElement('div');
        acts.className = 'row';
        const cp = document.createElement('button');
        cp.type = 'button';
        cp.className = 'btn btn-sm';
        cp.textContent = t('action.copy');
        cp.addEventListener('click', () => copyText(url));
        const rev = document.createElement('button');
        rev.type = 'button';
        rev.className = 'btn btn-sm btn-ghost';
        rev.textContent = t('set.revoke');
        rev.addEventListener('click', () => this.act(rev, () => apiFetch(
          `/api/v1/drive/shares/${encodeURIComponent(s.token)}`,
          { method: 'DELETE' }
        )));
        acts.append(cp, rev);
        row.append(txt, acts);
        shCard.appendChild(row);
      }
      right.appendChild(shCard);
    }
    if (this.extrasError) {
      const note = document.createElement('div');
      note.className = 'muted';
      note.textContent = `${t('drive.extrasFailed')}: ${this.extrasError}`;
      right.appendChild(note);
    }

    layout.append(left, right);
    outer.appendChild(layout);
    this.root.replaceChildren(outer);

    if (this.showDavModal) this.root.appendChild(this.renderWebDAVModal());
    if (this.shareTarget) this.root.appendChild(this.renderShareModal());
    if (this.previewItem) this.root.appendChild(this.renderPreviewModal());
  }

  async uploadFiles(fileList) {
    if (!fileList || fileList.length === 0 || this.uploading) return;
    const from = this.currentPath;
    const base = from === '/' ? '/Personal' : from;
    const files = Array.from(fileList);
    let saved = 0;
    this.uploading = true;
    this.render();
    for (const file of files) {
      const target = `${base}/${file.name}`;
      try {
        await apiFetch(`/api/v1/drive/upload?path=${encodeURIComponent(target)}`, {
          method: 'POST',
          timeoutMs: 300000,
          headers: {
            'Content-Type': file.type || 'application/octet-stream'
          },
          body: file
        });
        saved += 1;
      } catch (err) {
        showToast(`${file.name}: ${err.message}`, true);
      }
    }
    this.uploading = false;
    if (saved === files.length) showToast(t('drive.uploadOk'));
    else showToast(`${t('drive.uploadFailed')}: ${files.length - saved}/${files.length}`, true);
    // Show the result, unless the owner has moved on to another folder or view meanwhile.
    if (this.root && this.currentPath === from) await this.loadDir(saved > 0 ? base : from);
    this.render();
  }

  async openPreview(item) {
    const mime = String(item.mimeType || '').toLowerCase();
    const nameLower = String(item.name || '').toLowerCase();
    const isImage = /^image\/(png|jpeg|jpg|webp|gif)$/.test(mime) || /\.(png|jpe?g|webp|gif)$/.test(nameLower);
    if (isImage) {
      this.previewItem = { item, kind: 'image', url: `/api/v1/drive/download?path=${encodeURIComponent(item.path)}&inline=1` };
      this.render();
      return;
    }
    const isLikelyText = mime.startsWith('text/')
      || /json|xml|yaml|javascript|typescript|markdown|csv/.test(mime)
      || /\.(md|txt|json|yaml|yml|toml|csv|log|js|ts|go|rs|py|c|h|css|html|sh|ini|conf)$/.test(nameLower);
    if (!isLikelyText || item.sizeBytes > 512 * 1024) {
      this.previewItem = { item, kind: 'binary' };
      this.render();
      return;
    }
    try {
      const resp = await apiFetch(`/api/v1/drive/download?path=${encodeURIComponent(item.path)}&inline=1`, { raw: true });
      const text = await resp.text();
      if (text.includes('\u0000')) {
        this.previewItem = { item, kind: 'binary' };
      } else {
        this.previewItem = { item, kind: 'text', text };
      }
      this.render();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  renderPreviewModal() {
    const { item, kind, text, url } = this.previewItem;
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.previewItem = null; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';
    card.style.maxWidth = '720px';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = item.name;
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.previewItem = null; this.render(); });
    hdr.append(h, cls);

    const body = document.createElement('div');
    if (kind === 'image') {
      const img = document.createElement('img');
      img.src = url;
      img.alt = item.name;
      img.style.maxWidth = '100%';
      img.style.maxHeight = '66vh';
      img.style.display = 'block';
      img.style.margin = '0 auto';
      img.style.borderRadius = '12px';
      body.appendChild(img);
    } else if (kind === 'binary') {
      const box = document.createElement('div');
      box.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = `${item.mimeType || 'application/octet-stream'} · ${fmtSize(item.sizeBytes)}`;
      const sub = document.createElement('p');
      sub.textContent = t('drive.binaryNoPreview');
      const dl = document.createElement('a');
      dl.className = 'btn btn-primary btn-sm';
      dl.href = `/api/v1/drive/download?path=${encodeURIComponent(item.path)}`;
      dl.download = item.name;
      dl.textContent = t('drive.download');
      box.append(p, sub, dl);
      body.appendChild(box);
    } else if (item.name.endsWith('.md')) {
      body.className = 'md-prose';
      body.appendChild(renderMarkdown(text));
    } else {
      const pre = document.createElement('pre');
      pre.className = 'diff-box';
      pre.textContent = text;
      body.appendChild(pre);
    }
    card.append(hdr, body);
    backdrop.appendChild(card);
    return backdrop;
  }

  renderShareModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.shareTarget = null; this.createdShare = null; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = `${t('drive.shareTitle')}: ${this.shareTarget.name}`;
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.shareTarget = null; this.createdShare = null; this.render(); });
    hdr.append(h, cls);
    card.appendChild(hdr);

    if (this.createdShare) {
      const url = `${window.location.origin}/s/${this.createdShare.token}`;
      const qrBox = document.createElement('div');
      qrBox.style.textAlign = 'center';
      const frame = document.createElement('div');
      frame.className = 'qr-frame';
      try { frame.appendChild(createQrElement(url, 'Share QR')); } catch {}
      qrBox.appendChild(frame);
      const box = document.createElement('div');
      box.className = 'digest-box';
      box.textContent = url;
      const cp = document.createElement('button');
      cp.type = 'button';
      cp.className = 'btn btn-primary';
      cp.style.width = '100%';
      cp.style.marginTop = '12px';
      cp.textContent = t('action.copy');
      cp.addEventListener('click', () => copyText(url));
      card.append(qrBox, box, cp);
    } else {
      const form = document.createElement('form');
      const ttlWrap = document.createElement('div');
      ttlWrap.className = 'field';
      const tl = document.createElement('label');
      tl.textContent = t('drive.shareTtl');
      const ttlIn = document.createElement('input');
      ttlIn.className = 'input';
      ttlIn.type = 'number';
      ttlIn.value = '24';
      ttlWrap.append(tl, ttlIn);

      const passWrap = document.createElement('div');
      passWrap.className = 'field';
      const pl = document.createElement('label');
      pl.textContent = t('drive.sharePass');
      const passIn = document.createElement('input');
      passIn.className = 'input';
      passIn.type = 'text';
      passWrap.append(pl, passIn);

      const btn = document.createElement('button');
      btn.type = 'submit';
      btn.className = 'btn btn-primary';
      btn.style.width = '100%';
      btn.textContent = t('drive.createShareBtn');
      form.append(ttlWrap, passWrap, btn);

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        try {
          this.createdShare = await apiFetch('/api/v1/drive/share', {
            method: 'POST',
            body: {
              path: this.shareTarget.path,
              ttlHours: Number(ttlIn.value || 24),
              passcode: passIn.value.trim()
            }
          });
          this.render();
          await this.loadExtras();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      card.appendChild(form);
    }

    backdrop.appendChild(card);
    return backdrop;
  }

  renderWebDAVModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.showDavModal = false; this.newDavToken = null; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('drive.webdavTitle');
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.showDavModal = false; this.newDavToken = null; this.render(); });
    hdr.append(h, cls);

    const davUrl = `${window.location.origin}/webdav/`;
    const info = document.createElement('div');
    info.className = 'digest-box';
    info.style.marginBottom = '12px';
    info.textContent = `URL: ${davUrl}\nUsername: nyx`;

    const mintForm = document.createElement('form');
    mintForm.className = 'row';
    mintForm.style.marginBottom = '12px';
    const lblIn = document.createElement('input');
    lblIn.className = 'input';
    lblIn.style.flex = '1';
    lblIn.placeholder = t('drive.webdavLabelPlaceholder');
    const mintBtn = document.createElement('button');
    mintBtn.type = 'submit';
    mintBtn.className = 'btn btn-primary btn-sm';
    mintBtn.textContent = t('drive.webdavMint');
    mintForm.append(lblIn, mintBtn);

    mintForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        this.newDavToken = await apiFetch('/api/v1/drive/webdav-tokens', {
          method: 'POST',
          body: { label: lblIn.value.trim() || 'Desktop' }
        });
        lblIn.value = '';
        this.render();
        await this.loadExtras();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    card.append(hdr, info, mintForm);

    if (this.newDavToken) {
      const box = document.createElement('div');
      box.className = 'approval-card mono';
      box.textContent = `${t('drive.webdavOnce')}\n${this.newDavToken.token}`;
      const cp = document.createElement('button');
      cp.type = 'button';
      cp.className = 'btn btn-sm btn-teal';
      cp.style.marginTop = '8px';
      cp.textContent = t('action.copy');
      cp.addEventListener('click', () => copyText(this.newDavToken.token));
      box.appendChild(document.createElement('br'));
      box.appendChild(cp);
      card.appendChild(box);
    }

    for (const tk of this.davTokens) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const lbl = document.createElement('span');
      lbl.textContent = tk.label;
      const rev = document.createElement('button');
      rev.type = 'button';
      rev.className = 'btn btn-sm btn-ghost';
      rev.textContent = t('set.revoke');
      rev.addEventListener('click', () => this.act(rev, () => apiFetch(
        `/api/v1/drive/webdav-tokens/${encodeURIComponent(tk.id)}`,
        { method: 'DELETE' }
      )));
      row.append(lbl, rev);
      card.appendChild(row);
    }

    backdrop.appendChild(card);
    return backdrop;
  }
}
