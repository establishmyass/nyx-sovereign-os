// Personal Safe — Calm Airy Vault with Edit, Live TOTP Countdown & Single Modal
import { apiFetch, showToast } from './api.js';
import { t } from './i18n.js';
import { copyText } from './markdown.js';

export class SafeView {
  constructor(app) {
    this.app = app;
    this.items = [];
    this.filter = 'all';
    this.showAddKind = null;
    this.editingItem = null;
    this.editingNoteBody = '';
    this.openedNote = null;
    this.totpMap = {};
    this._totpTimer = null;
    this.root = null;
  }

  unmount() {
    if (this._totpTimer) {
      clearInterval(this._totpTimer);
      this._totpTimer = null;
    }
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    await this.reload();
    this.render();
    this.ensureTotpTicker();
  }

  ensureTotpTicker() {
    const keys = Object.keys(this.totpMap);
    if (keys.length === 0) {
      if (this._totpTimer) {
        clearInterval(this._totpTimer);
        this._totpTimer = null;
      }
      return;
    }
    if (this._totpTimer) return;
    this._totpTimer = setInterval(() => {
      if (!this.root || !this.root.isConnected) return;
      for (const id of Object.keys(this.totpMap)) {
        const entry = this.totpMap[id];
        if (!entry) continue;
        entry.remainingSec = Number(entry.remainingSec || 0) - 1;
        if (entry.remainingSec <= 0) {
          if (!entry._refreshing) {
            entry._refreshing = true;
            apiFetch(`/api/v1/safe/items/${encodeURIComponent(id)}/totp`, { method: 'POST' })
              .then((resp) => {
                this.totpMap[id] = resp;
                const el = this.root && this.root.querySelector(`[data-totp-id="${id}"]`);
                if (el) el.textContent = `${resp.code} (${resp.remainingSec}s)`;
              })
              .catch(() => {
                delete this.totpMap[id];
                this.ensureTotpTicker();
              });
          }
        } else {
          const el = this.root.querySelector(`[data-totp-id="${id}"]`);
          if (el) el.textContent = `${entry.code} (${entry.remainingSec}s)`;
        }
      }
    }, 1000);
  }

  async reload() {
    try {
      const resp = await apiFetch('/api/v1/safe/items');
      this.items = (resp.items || []).filter((i) => i.kind !== 'card');
    } catch (err) {
      showToast(err.message, true);
    }
  }

  render() {
    if (!this.root) return;
    const wrap = document.createElement('div');
    wrap.className = 'canvas-wide';

    const topRow = document.createElement('div');
    topRow.className = 'section-head';

    const tabs = document.createElement('div');
    tabs.className = 'space-tabs';
    for (const k of ['all', 'login', 'profile', 'note']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `space-tab${this.filter === k ? ' active' : ''}`;
      b.textContent = t(`safe.tab.${k}`);
      b.addEventListener('click', () => { this.filter = k; this.render(); });
      tabs.appendChild(b);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn btn-primary btn-sm';
    addBtn.textContent = `+ ${t('action.add')}`;
    addBtn.addEventListener('click', () => {
      this.editingItem = null;
      this.editingNoteBody = '';
      this.showAddKind = this.filter === 'all' ? 'login' : this.filter;
      this.render();
    });

    topRow.append(tabs, addBtn);
    wrap.appendChild(topRow);

    const list = this.filter === 'all' ? this.items : this.items.filter((i) => i.kind === this.filter);
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('safe.empty');
      const sub = document.createElement('p');
      sub.textContent = t('safe.desc');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = `+ ${t('action.add')}`;
      b.addEventListener('click', () => {
        this.editingItem = null;
        this.editingNoteBody = '';
        this.showAddKind = 'login';
        this.render();
      });
      empty.append(p, sub, b);
      wrap.appendChild(empty);
    } else {
      const grid = document.createElement('div');
      grid.className = 'grid-3';
      for (const item of list) {
        grid.appendChild(this.renderItemCard(item));
      }
      wrap.appendChild(grid);
    }

    this.root.replaceChildren(wrap);
    if (this.showAddKind) this.root.appendChild(this.renderAddModal(this.showAddKind));
    if (this.openedNote) this.root.appendChild(this.renderNoteModal(this.openedNote));
  }

  renderItemCard(item) {
    const card = document.createElement('div');
    card.className = 'card artifact-card';

    const hdr = document.createElement('div');
    hdr.className = 'row';
    hdr.style.justifyContent = 'space-between';
    const title = document.createElement('h3');
    title.className = 'card-title';
    title.textContent = item.label;
    const badge = document.createElement('span');
    badge.className = `status-pill${item.kind === 'note' && item.aiReadable ? ' ok' : ''}`;
    badge.textContent = item.kind === 'note'
      ? (item.aiReadable ? t('safe.aiReadable') : t('safe.ownerOnly'))
      : t(`safe.tab.${item.kind}`);
    hdr.append(title, badge);
    card.appendChild(hdr);

    const detail = document.createElement('div');
    detail.className = 'muted';
    detail.style.whiteSpace = 'pre-wrap';
    if (item.kind === 'login') {
      detail.textContent = [item.site, item.username].filter(Boolean).join('\n');
    } else if (item.kind === 'profile') {
      detail.textContent = [item.fullName, item.email, item.phone, item.city].filter(Boolean).join('\n');
    } else {
      detail.textContent = t('safe.sealedNote');
    }
    card.appendChild(detail);

    if (item.kind === 'login' && this.totpMap[item.id]) {
      const live = this.totpMap[item.id];
      const box = document.createElement('div');
      box.className = 'recovery-code';
      box.dataset.totpId = item.id;
      box.style.cursor = 'pointer';
      box.textContent = `${live.code} (${live.remainingSec}s)`;
      box.addEventListener('click', () => copyText(this.totpMap[item.id] ? this.totpMap[item.id].code : live.code));
      card.appendChild(box);
    }

    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.marginTop = 'auto';

    if (item.kind === 'login' && item.hasTotp) {
      const totpBtn = document.createElement('button');
      totpBtn.type = 'button';
      totpBtn.className = 'btn btn-sm btn-teal';
      totpBtn.textContent = t('safe.genTotp');
      totpBtn.addEventListener('click', async () => {
        try {
          const resp = await apiFetch(`/api/v1/safe/items/${encodeURIComponent(item.id)}/totp`, { method: 'POST' });
          this.totpMap[item.id] = resp;
          this.ensureTotpTicker();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(totpBtn);
    }

    if (item.kind === 'note') {
      const readBtn = document.createElement('button');
      readBtn.type = 'button';
      readBtn.className = 'btn btn-sm btn-primary';
      readBtn.textContent = t('safe.decryptNote');
      readBtn.addEventListener('click', async () => {
        try {
          const resp = await apiFetch(`/api/v1/safe/items/${encodeURIComponent(item.id)}/note`);
          this.openedNote = { label: item.label, body: resp.body };
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(readBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-sm btn-ghost';
    editBtn.textContent = t('action.edit');
    editBtn.addEventListener('click', async () => {
      this.editingItem = item;
      this.editingNoteBody = '';
      if (item.kind === 'note') {
        try {
          const resp = await apiFetch(`/api/v1/safe/items/${encodeURIComponent(item.id)}/note`);
          this.editingNoteBody = resp.body || '';
        } catch (err) {
          showToast(err.message, true);
          return;
        }
      }
      this.showAddKind = item.kind;
      this.render();
    });
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm btn-ghost';
    delBtn.style.marginLeft = 'auto';
    delBtn.textContent = t('action.delete');
    delBtn.addEventListener('click', async () => {
      await apiFetch(`/api/v1/safe/items/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      delete this.totpMap[item.id];
      this.ensureTotpTicker();
      await this.reload();
      this.render();
    });
    actions.appendChild(delBtn);
    card.appendChild(actions);
    return card;
  }

  renderAddModal(kind) {
    const isEdit = Boolean(this.editingItem);
    const cur = this.editingItem || {};
    const closeModal = () => {
      this.showAddKind = null;
      this.editingItem = null;
      this.editingNoteBody = '';
      this.render();
    };

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) closeModal();
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = `${isEdit ? t('action.edit') : t('action.add')} · ${t(`safe.tab.${kind}`)}`;
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', closeModal);
    hdr.append(h, cls);

    card.appendChild(hdr);

    if (!isEdit) {
      const kindSeg = document.createElement('div');
      kindSeg.className = 'seg-row';
      kindSeg.style.marginBottom = '16px';
      for (const k of ['login', 'profile', 'note']) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `seg-btn${kind === k ? ' active' : ''}`;
        b.textContent = t(`safe.tab.${k}`);
        b.addEventListener('click', () => { this.showAddKind = k; this.render(); });
        kindSeg.appendChild(b);
      }
      card.appendChild(kindSeg);
    }

    const form = document.createElement('form');
    const fields = {};
    fields.label = mkIn(form, t('safe.fieldLabel'), 'text', true, '', cur.label || '');

    if (kind === 'login') {
      fields.site = mkIn(form, t('safe.fieldSite'), 'text', true, 'github.com', cur.site || '');
      fields.username = mkIn(form, t('safe.fieldUser'), 'text', false, '', cur.username || '');
      fields.password = mkIn(
        form,
        t('safe.fieldPass'),
        'password',
        !isEdit,
        isEdit && cur.hasPassword ? t('safe.keepSecretPlaceholder') : ''
      );
      fields.totpSecret = mkIn(
        form,
        t('safe.fieldTotp'),
        'password',
        false,
        isEdit && cur.hasTotp ? t('safe.keepSecretPlaceholder') : ''
      );
    } else if (kind === 'profile') {
      fields.fullName = mkIn(form, t('safe.fieldFullName'), 'text', true, '', cur.fullName || '');
      fields.email = mkIn(form, t('safe.fieldEmail'), 'email', false, '', cur.email || '');
      fields.phone = mkIn(form, t('safe.fieldPhone'), 'text', false, '', cur.phone || '');
      fields.address = mkIn(form, t('safe.fieldAddress'), 'text', false, '', cur.address || '');
      fields.city = mkIn(form, t('safe.fieldCity'), 'text', false, '', cur.city || '');
      fields.sensitiveId = mkIn(
        form,
        t('safe.fieldSensitiveId'),
        'password',
        false,
        isEdit && cur.hasSensitiveId ? t('safe.keepSecretPlaceholder') : ''
      );
    } else if (kind === 'note') {
      fields.noteBody = mkArea(form, t('safe.fieldNoteBody'), true, isEdit ? this.editingNoteBody : '');
      const chkWrap = document.createElement('label');
      chkWrap.className = 'row';
      chkWrap.style.marginBottom = '14px';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = Boolean(cur.aiReadable);
      const span = document.createElement('span');
      span.textContent = t('safe.allowAiNote');
      chkWrap.append(chk, span);
      form.appendChild(chkWrap);
      fields.aiReadable = chk;
    }

    const sub = document.createElement('button');
    sub.type = 'submit';
    sub.className = 'btn btn-primary';
    sub.style.width = '100%';
    sub.textContent = t('action.save');
    form.appendChild(sub);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      sub.disabled = true;
      const body = { kind };
      if (isEdit) body.id = cur.id;
      for (const [k, el] of Object.entries(fields)) {
        if (el.type === 'checkbox') body[k] = el.checked;
        else body[k] = el.value.trim();
      }
      try {
        await apiFetch('/api/v1/safe/items', { method: 'POST', body });
        this.showAddKind = null;
        this.editingItem = null;
        this.editingNoteBody = '';
        showToast(t('set.saved'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
        sub.disabled = false;
      }
    });

    card.appendChild(form);
    backdrop.appendChild(card);
    return backdrop;
  }

  renderNoteModal(note) {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.openedNote = null; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = note.label;
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.openedNote = null; this.render(); });
    hdr.append(h, cls);

    const pre = document.createElement('pre');
    pre.className = 'diff-box';
    pre.style.whiteSpace = 'pre-wrap';
    pre.textContent = note.body || '';

    const cp = document.createElement('button');
    cp.type = 'button';
    cp.className = 'btn btn-sm btn-teal';
    cp.style.marginTop = '12px';
    cp.textContent = t('action.copy');
    cp.addEventListener('click', () => copyText(note.body || ''));

    card.append(hdr, pre, cp);
    backdrop.appendChild(card);
    return backdrop;
  }
}

function mkIn(form, label, type, required, ph = '', val = '') {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const i = document.createElement('input');
  i.className = 'input';
  i.type = type;
  i.required = required;
  if (ph) i.placeholder = ph;
  if (val) i.value = val;
  f.append(l, i);
  form.appendChild(f);
  return i;
}

function mkArea(form, label, required, val = '') {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const i = document.createElement('textarea');
  i.className = 'textarea';
  i.rows = 6;
  i.required = required;
  if (val) i.value = val;
  f.append(l, i);
  form.appendChild(f);
  return i;
}
