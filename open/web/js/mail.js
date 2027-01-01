// Mail — Calm Two-Pane Reader & Drafts
import { apiFetch, isAbortError, showToast } from './api.js';
import { t } from './i18n.js';
import { loadingState, runAction, ViewLife } from './view-life.js';

const SEND_TIMEOUT_MS = 180000;

export class MailView {
  constructor(app) {
    this.app = app;
    this.accounts = [];
    this.messages = [];
    this.drafts = [];
    this.selectedMsg = null;
    this.showAccountModal = false;
    this.showComposeModal = false;
    this.syncing = false;
    this.sendingDrafts = new Set();
    this.loaded = false;
    this.root = null;
    this._life = new ViewLife();
    this._openToken = 0;
  }

  unmount() {
    this._life.stop();
    this._openToken += 1;
    this.showAccountModal = false;
    this.showComposeModal = false;
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    this.render();
    await this.refresh();
  }

  async reload() {
    if (!this.root) return;
    const token = this._life.start();
    const signal = this._life.signal;
    try {
      const [a, m, d] = await Promise.all([
        apiFetch('/api/v1/mail/accounts', { signal }),
        apiFetch('/api/v1/mail/messages', { signal }),
        apiFetch('/api/v1/mail/drafts', { signal })
      ]);
      if (!this._life.isCurrent(token)) return;
      this.accounts = a.accounts || [];
      this.messages = m.messages || [];
      this.drafts = d.drafts || [];
    } catch (err) {
      if (this._life.isCurrent(token) && !isAbortError(err)) showToast(err.message, true);
    }
    if (this._life.isCurrent(token)) this.loaded = true;
  }

  async refresh() {
    await this.reload();
    this.render();
  }

  act(button, fn) {
    return runAction(button, async () => {
      await fn();
      await this.refresh();
    });
  }

  async openMessage(id) {
    const token = ++this._openToken;
    try {
      const msg = await apiFetch(`/api/v1/mail/messages/${encodeURIComponent(id)}`);
      if (token !== this._openToken) return;
      this.selectedMsg = msg;
      this.render();
    } catch (err) {
      if (token === this._openToken) showToast(err.message, true);
    }
  }

  // One click sends once. The button stays off until the server has answered and the list is fresh.
  async sendDraft(id) {
    if (this.sendingDrafts.has(id)) return;
    this.sendingDrafts.add(id);
    this.render();
    try {
      await apiFetch(`/api/v1/mail/drafts/${encodeURIComponent(id)}/send`, { method: 'POST', timeoutMs: SEND_TIMEOUT_MS });
      showToast(t('mail.sentOk'));
    } catch (err) {
      showToast(err.message, true);
    } finally {
      await this.reload();
      this.sendingDrafts.delete(id);
      this.render();
    }
  }

  render() {
    if (!this.root) return;
    if (!this.loaded) {
      this.root.replaceChildren(loadingState());
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'canvas-wide';

    const top = document.createElement('div');
    top.className = 'section-head';

    const accWrap = document.createElement('div');
    accWrap.className = 'row';
    if (this.accounts.length === 0) {
      const accSpan = document.createElement('span');
      accSpan.className = 'status-pill';
      accSpan.textContent = t('mail.noAccount');
      accWrap.appendChild(accSpan);
    } else {
      for (const acc of this.accounts) {
        const chip = document.createElement('span');
        chip.className = 'plan-model-chip';
        const lbl = document.createElement('span');
        lbl.className = 'plan-model-pick';
        lbl.style.cursor = 'default';
        lbl.textContent = acc.email;
        if (acc.lastSyncError) {
          lbl.textContent += ` · ${t('mail.syncFailed')}`;
          lbl.title = acc.lastSyncError;
        } else if (acc.lastSyncAt) {
          lbl.title = `${t('mail.lastSync')}: ${new Date(acc.lastSyncAt).toLocaleString()}`;
        }
        const delAcc = document.createElement('button');
        delAcc.type = 'button';
        delAcc.className = 'plan-model-rm';
        delAcc.title = t('action.delete');
        delAcc.textContent = '×';
        delAcc.addEventListener('click', async () => {
          try {
            await apiFetch(`/api/v1/mail/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' });
            showToast(t('set.saved'));
            await this.reload();
            this.render();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        chip.append(lbl, delAcc);
        accWrap.appendChild(chip);
      }
    }

    const right = document.createElement('div');
    right.className = 'row';
    if (this.accounts.length > 0) {
      const syncBtn = document.createElement('button');
      syncBtn.type = 'button';
      syncBtn.className = 'btn btn-sm';
      syncBtn.disabled = this.syncing;
      syncBtn.textContent = this.syncing ? t('mail.syncing') : t('mail.sync');
      syncBtn.addEventListener('click', async () => {
        this.syncing = true;
        this.render();
        try {
          const res = await apiFetch('/api/v1/mail/sync', { method: 'POST', timeoutMs: SEND_TIMEOUT_MS, body: {} });
          showToast(`${t('mail.synced')}: ${res.synced}`);
          await this.reload();
        } catch (err) {
          showToast(err.message, true);
        } finally {
          this.syncing = false;
          this.render();
        }
      });
      const compBtn = document.createElement('button');
      compBtn.type = 'button';
      compBtn.className = 'btn btn-sm btn-primary';
      compBtn.textContent = t('mail.compose');
      compBtn.addEventListener('click', () => { this.showComposeModal = true; this.render(); });
      right.append(syncBtn, compBtn);
    }

    const accBtn = document.createElement('button');
    accBtn.type = 'button';
    accBtn.className = this.accounts.length === 0 ? 'btn btn-sm btn-primary' : 'btn btn-sm';
    accBtn.textContent = t('mail.addAccount');
    accBtn.addEventListener('click', () => { this.showAccountModal = true; this.render(); });
    right.appendChild(accBtn);

    top.append(accWrap, right);
    wrap.appendChild(top);

    if (this.accounts.length === 0 && this.messages.length === 0) {
      const emp = document.createElement('div');
      emp.className = 'empty-state';
      const p = document.createElement('p');
      p.textContent = t('mail.emptyInbox');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = t('mail.addAccount');
      b.addEventListener('click', () => { this.showAccountModal = true; this.render(); });
      emp.append(p, b);
      wrap.appendChild(emp);
      this.root.replaceChildren(wrap);
      if (this.showAccountModal) this.root.appendChild(this.renderAccountModal());
      return;
    }

    const grid = document.createElement('div');
    grid.className = 'split-view';
    grid.style.gridTemplateColumns = '320px 1fr';

    const inbox = document.createElement('div');
    inbox.className = 'card';
    const ih = document.createElement('h3');
    ih.className = 'card-title';
    ih.style.marginBottom = '12px';
    ih.textContent = `${t('mail.inbox')} (${this.messages.length})`;
    inbox.appendChild(ih);

    if (this.messages.length === 0) {
      const p = document.createElement('div');
      p.className = 'muted';
      p.textContent = t('mail.emptyInbox');
      inbox.appendChild(p);
    } else {
      const list = document.createElement('div');
      list.className = 'cairn-list';
      for (const m of this.messages) {
        const it = document.createElement('div');
        it.className = `cairn-item${this.selectedMsg && this.selectedMsg.id === m.id ? ' active' : ''}`;
        const subj = document.createElement('strong');
        subj.textContent = m.subject || t('mail.noSubject');
        const from = document.createElement('div');
        from.className = 'muted';
        from.textContent = m.from;
        it.append(subj, from);
        it.addEventListener('click', () => this.openMessage(m.id));
        list.appendChild(it);
      }
      inbox.appendChild(list);
    }

    const pane = document.createElement('div');
    pane.style.display = 'flex';
    pane.style.flexDirection = 'column';
    pane.style.gap = '14px';

    const reader = document.createElement('div');
    reader.className = 'card';
    if (!this.selectedMsg) {
      const p = document.createElement('div');
      p.className = 'muted';
      p.textContent = t('mail.selectMsg');
      reader.appendChild(p);
    } else {
      const hdr = document.createElement('div');
      hdr.className = 'card-header';
      const h = document.createElement('h3');
      h.className = 'card-title';
      h.textContent = this.selectedMsg.subject || t('mail.noSubject');
      const nyxBtn = document.createElement('button');
      nyxBtn.type = 'button';
      nyxBtn.className = 'btn btn-sm btn-primary';
      nyxBtn.textContent = t('mail.askNyxReply');
      nyxBtn.addEventListener('click', () => {
        this.app.openCommanderWithDraft(
          `Read email ${this.selectedMsg.id} from ${this.selectedMsg.from} (Subject: "${this.selectedMsg.subject}") using mail_read and draft a concise reply with mail_draft.`
        );
      });
      hdr.append(h, nyxBtn);

      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.style.marginBottom = '14px';
      meta.textContent = `${this.selectedMsg.from} · ${this.selectedMsg.date}`;

      const body = document.createElement('div');
      body.className = 'md-prose';
      body.style.whiteSpace = 'pre-wrap';
      body.textContent = this.selectedMsg.body || '';
      reader.append(hdr, meta, body);
    }
    pane.appendChild(reader);

    if (this.drafts.length > 0) {
      const draftsCard = document.createElement('div');
      draftsCard.className = 'card';
      const dh = document.createElement('h3');
      dh.className = 'card-title';
      dh.style.marginBottom = '10px';
      dh.textContent = `${t('mail.drafts')} (${this.drafts.length})`;
      draftsCard.appendChild(dh);

      for (const d of this.drafts) {
        const box = document.createElement('div');
        box.className = 'list-row';
        box.style.alignItems = 'flex-start';

        const info = document.createElement('div');
        info.style.flex = '1';
        const titleRow = document.createElement('div');
        titleRow.className = 'row';
        const title = document.createElement('strong');
        title.textContent = `${d.subject} → ${d.to}`;
        const stPill = document.createElement('span');
        const st = this.sendingDrafts.has(d.id) ? 'sending' : (d.status || 'draft');
        stPill.className = st === 'sent'
          ? 'status-pill ok'
          : (st === 'uncertain_delivery' ? 'status-pill warn' : 'status-pill');
        stPill.textContent = st === 'sent'
          ? t('mail.statusSent')
          : (st === 'uncertain_delivery'
            ? t('mail.statusUncertain')
            : (st === 'sending' ? t('mail.statusSending') : t('mail.statusDraft')));
        titleRow.append(title, stPill);
        const bd = document.createElement('div');
        bd.className = 'muted';
        bd.style.marginTop = '4px';
        bd.style.whiteSpace = 'pre-wrap';
        bd.textContent = d.body;
        info.append(titleRow, bd);
        if (d.error) {
          const errNote = document.createElement('div');
          errNote.className = 'sev-critical';
          errNote.style.fontSize = '0.78rem';
          errNote.style.marginTop = '4px';
          errNote.textContent = d.error;
          info.appendChild(errNote);
        }

        const acts = document.createElement('div');
        acts.className = 'row';
        if (st === 'uncertain_delivery') {
          const confBtn = document.createElement('button');
          confBtn.type = 'button';
          confBtn.className = 'btn btn-sm btn-teal';
          confBtn.textContent = t('mail.confirmSent');
          confBtn.addEventListener('click', () => this.act(confBtn, async () => {
            await apiFetch('/api/v1/mail/drafts/resolve', { method: 'POST', body: { id: d.id, action: 'mark_sent' } });
            showToast(t('set.saved'));
          }));
          const discBtn = document.createElement('button');
          discBtn.type = 'button';
          discBtn.className = 'btn btn-sm btn-danger';
          discBtn.textContent = t('mail.discardDraft');
          discBtn.addEventListener('click', () => this.act(discBtn, async () => {
            await apiFetch('/api/v1/mail/drafts/resolve', { method: 'POST', body: { id: d.id, action: 'discard' } });
            showToast(t('set.saved'));
          }));
          acts.append(confBtn, discBtn);
        } else if (st === 'draft' || st === 'sending') {
          const sendBtn = document.createElement('button');
          sendBtn.type = 'button';
          sendBtn.className = 'btn btn-sm btn-primary';
          sendBtn.disabled = st === 'sending';
          sendBtn.textContent = st === 'sending' ? t('mail.statusSending') : t('mail.sendDraft');
          sendBtn.addEventListener('click', () => this.sendDraft(d.id));
          acts.appendChild(sendBtn);
        }
        if (st !== 'sending') {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn btn-sm btn-ghost';
          delBtn.textContent = t('action.delete');
          delBtn.addEventListener('click', () => this.act(delBtn, () => apiFetch(
            `/api/v1/mail/drafts/${encodeURIComponent(d.id)}`,
            { method: 'DELETE' }
          )));
          acts.appendChild(delBtn);
        }
        box.append(info, acts);
        draftsCard.appendChild(box);
      }
      pane.appendChild(draftsCard);
    }

    grid.append(inbox, pane);
    wrap.appendChild(grid);
    this.root.replaceChildren(wrap);

    if (this.showAccountModal) this.root.appendChild(this.renderAccountModal());
    if (this.showComposeModal) this.root.appendChild(this.renderComposeModal());
  }

  renderAccountModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.showAccountModal = false; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('mail.addAccount');
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.showAccountModal = false; this.render(); });
    hdr.append(h, cls);

    const form = document.createElement('form');
    const emailIn = mk(form, 'Email', 'email', true);
    const userIn = mk(form, t('mail.usernameOpt'), 'text', false);
    const passIn = mk(form, t('mail.appPass'), 'password', true);
    const gImap = document.createElement('div');
    gImap.className = 'grid-2';
    const imapIn = mk(gImap, 'IMAP Host', 'text', true, 'imap.gmail.com');
    const imapPortIn = mk(gImap, t('mail.imapPort'), 'number', true, '993');
    imapPortIn.value = '993';
    const smtpIn = mk(gImap, 'SMTP Host', 'text', true, 'smtp.gmail.com');
    const smtpPortIn = mk(gImap, 'SMTP Port', 'number', true, '465');
    smtpPortIn.value = '465';
    form.appendChild(gImap);

    const sub = document.createElement('button');
    sub.type = 'submit';
    sub.className = 'btn btn-primary';
    sub.style.width = '100%';
    sub.textContent = t('action.save');
    form.appendChild(sub);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await apiFetch('/api/v1/mail/accounts', {
          method: 'POST',
          body: {
            email: emailIn.value.trim(),
            username: userIn.value.trim(),
            password: passIn.value,
            imapHost: imapIn.value.trim(),
            imapPort: Number(imapPortIn.value || 993),
            smtpHost: smtpIn.value.trim(),
            smtpPort: Number(smtpPortIn.value || 465)
          }
        });
        this.showAccountModal = false;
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

  renderComposeModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) { this.showComposeModal = false; this.render(); }
    });
    const card = document.createElement('div');
    card.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('mail.compose');
    const cls = document.createElement('button');
    cls.type = 'button';
    cls.className = 'btn btn-sm';
    cls.textContent = t('action.close');
    cls.addEventListener('click', () => { this.showComposeModal = false; this.render(); });
    hdr.append(h, cls);

    const form = document.createElement('form');
    let fromSel = null;
    if (this.accounts.length > 1) {
      const ff = document.createElement('div');
      ff.className = 'field';
      const fl = document.createElement('label');
      fl.textContent = t('mail.fromAccount');
      fromSel = document.createElement('select');
      fromSel.className = 'select';
      for (const acc of this.accounts) {
        const opt = document.createElement('option');
        opt.value = acc.id;
        opt.textContent = acc.email;
        fromSel.appendChild(opt);
      }
      ff.append(fl, fromSel);
      form.appendChild(ff);
    }
    const toIn = mk(form, t('mail.to'), 'email', true);
    const subjIn = mk(form, t('mail.subject'), 'text', true);
    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'field';
    const bl = document.createElement('label');
    bl.textContent = t('mail.body');
    const bodyIn = document.createElement('textarea');
    bodyIn.className = 'textarea';
    bodyIn.rows = 6;
    bodyWrap.append(bl, bodyIn);
    form.appendChild(bodyWrap);

    const sub = document.createElement('button');
    sub.type = 'submit';
    sub.className = 'btn btn-primary';
    sub.style.width = '100%';
    sub.textContent = t('mail.saveDraft');
    form.appendChild(sub);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await apiFetch('/api/v1/mail/drafts', {
          method: 'POST',
          body: {
            accountId: fromSel ? fromSel.value : (this.accounts[0] ? this.accounts[0].id : ''),
            to: toIn.value.trim(),
            subject: subjIn.value.trim(),
            body: bodyIn.value
          }
        });
        this.showComposeModal = false;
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

function mk(form, label, type, req, ph = '') {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const i = document.createElement('input');
  i.className = 'input';
  i.type = type;
  i.required = req;
  if (ph) i.placeholder = ph;
  f.append(l, i);
  form.appendChild(f);
  return i;
}
