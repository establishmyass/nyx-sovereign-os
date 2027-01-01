// Calm 4-Tab Settings Control Center (AI & Plans · Proxy · Appearance · Security & Apps)
import { apiFetch, showToast } from './api.js';
import { renderAppearanceInline, updateCachedPrompts } from './appearance.js';
import { enrollBrowserApprovalKey } from './auth.js';
import { clientStore } from './client-store.js';
import { renderDownloadStudioContent } from './downloads.js';
import { t } from './i18n.js';

const QUICK_KEY_PROVIDERS = [
  { key: 'ANTHROPIC_API_KEY', label: 'Anthropic (Claude)' },
  { key: 'OPENAI_API_KEY', label: 'OpenAI (GPT)' },
  { key: 'XAI_API_KEY', label: 'xAI (Grok)' },
  { key: 'GEMINI_API_KEY', label: 'Google Gemini' },
  { key: 'DEEPSEEK_API_KEY', label: 'DeepSeek' },
  { key: 'OPENROUTER_API_KEY', label: 'OpenRouter' }
];

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str || ''));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export class SettingsView {
  constructor(app) {
    this.app = app;
    this.activeTab = 'ai';
    this.data = {};
    this.auditVerifyResult = null;
    this.proxyTestResult = null;
    this.installingVendor = '';
    this.syncingModels = false;
    this.syncingVendor = '';
    this.root = null;
    this._activeSignInHandler = null;
    this._activeSignInCleanup = null;
  }

  unmount() {
    if (typeof this._activeSignInCleanup === 'function') {
      this._activeSignInCleanup(true);
    }
    this._activeSignInHandler = null;
    this._activeSignInCleanup = null;
    this.root = null;
  }

  onSSE(type, data) {
    if (type === 'plan-signin' && data && typeof this._activeSignInHandler === 'function') {
      this._activeSignInHandler(data);
    } else if (type === 'plan-updated' && this.root && this.activeTab === 'ai') {
      this.reload().then(() => this.render());
    }
  }

  async mount(container, tab = 'ai') {
    this.root = container;
    this.activeTab = tab || 'ai';
    // 0ms immediate paint from clientStore cache (eliminates tab-switch latency!)
    this._hydrateFromStore();
    this.render();
    await this.reload(false);
    if (this.root && this.root.isConnected) this.render();
  }

  _hydrateFromStore() {
    this.data = {
      health: clientStore.get('health') || this.data.health,
      models: clientStore.get('models') || this.data.models,
      plans: clientStore.get('plans') || this.data.plans,
      vault: clientStore.get('vault') || this.data.vault,
      outbound: clientStore.get('outbound') || this.data.outbound,
      audit: clientStore.get('audit') || this.data.audit,
      devices: clientStore.get('devices') || this.data.devices,
      downloads: clientStore.get('downloads') || this.data.downloads,
      prefs: clientStore.get('preferences') || this.data.prefs
    };
  }

  async reload(force = true) {
    try {
      const tab = this.activeTab || 'ai';
      const jobs = [];
      const fetchSlice = (key, url, field, maxAgeMs = 15000) => {
        jobs.push(
          clientStore.swr(key, (signal) => apiFetch(url, { signal }), { maxAgeMs, force, waitFresh: force })
            .then((val) => {
              if (val !== undefined) this.data[field] = val;
            })
        );
      };

      if (tab === 'ai') {
        fetchSlice('models', '/api/v1/models', 'models', 15000);
        fetchSlice('plans', '/api/v1/plans', 'plans', 15000);
        fetchSlice('vault', '/api/v1/vault/keys', 'vault', 15000);
        fetchSlice('preferences', '/api/v1/preferences', 'prefs', 30000);
      } else if (tab === 'network') {
        fetchSlice('outbound', '/api/v1/egress/outbound-policy', 'outbound', 10000);
      } else if (tab === 'appearance') {
        fetchSlice('preferences', '/api/v1/preferences', 'prefs', 30000);
      } else {
        fetchSlice('health', '/api/v1/health', 'health', 15000);
        fetchSlice('audit', '/api/v1/security/audit?limit=40', 'audit', 15000);
        fetchSlice('devices', '/api/v1/auth/devices', 'devices', 15000);
        fetchSlice('downloads', '/api/v1/downloads', 'downloads', 60000);
      }

      await Promise.all(jobs);
      if (this.data.prefs) updateCachedPrompts(this.data.prefs);
      if (this.data.outbound && this.data.outbound.policy) {
        this.app.outboundPolicy = this.data.outbound.policy;
        this.app.updatePrivacyShield();
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  render() {
    if (!this.root) return;
    const wrap = document.createElement('div');
    wrap.className = 'canvas-center';

    if (this.activeTab === 'network') {
      wrap.appendChild(this.renderOutboundProxyCard());
    } else if (this.activeTab === 'appearance') {
      wrap.appendChild(this.renderAppearanceTab());
    } else if (this.activeTab === 'security') {
      wrap.appendChild(this.renderAppsCard());
      wrap.appendChild(this.renderBackupCard());
      wrap.appendChild(this.renderDevicesCard());
      wrap.appendChild(this.renderSecurityAuditDisclosure());
    } else {
      wrap.appendChild(this.renderCodePlansCard());
      wrap.appendChild(this.renderQuickApiKeysCard());
      wrap.appendChild(this.renderPromptsStudioCard());
      wrap.appendChild(this.renderAdvancedAiDisclosure());
    }

    this.root.replaceChildren(wrap);
  }

  async setDefaultRoute(route) {
    const cfg = (this.data.models && this.data.models.config) || {};
    await apiFetch('/api/v1/models/config', {
      method: 'POST',
      body: {
        routes: { planner: route, executor: route, cairn_worker: route },
        dailyLimitUsd: Number(cfg.dailyLimitUsd || 0),
        reasoningEffort: cfg.reasoningEffort || ''
      }
    });
    showToast(t('set.saved'));
    await this.reload();
    this.render();
  }

  // ── Tab 1: AI & Plans ─────────────────────────────────────────────────────
  renderCodePlansCard() {
    const card = document.createElement('div');
    card.className = 'card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('set.plansTitle');
    const hdrActs = document.createElement('div');
    hdrActs.className = 'row';
    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.className = 'btn btn-sm btn-teal';
    syncBtn.disabled = this.syncingModels;
    syncBtn.textContent = this.syncingModels ? t('cmd.syncingModels') : t('set.syncModels');
    syncBtn.addEventListener('click', async () => {
      this.syncingModels = true;
      this.render();
      try {
        await apiFetch('/api/v1/models/discover', { method: 'POST', body: {} });
        showToast(t('set.syncModelsOk'));
      } catch (err) {
        showToast(err.message, true);
      } finally {
        this.syncingModels = false;
        await this.reload();
        this.render();
      }
    });
    const ref = document.createElement('button');
    ref.type = 'button';
    ref.className = 'btn btn-sm btn-ghost';
    ref.textContent = t('action.refresh');
    ref.addEventListener('click', async () => {
      await this.reload();
      this.render();
    });
    hdrActs.append(syncBtn, ref);
    hdr.append(h, hdrActs);

    const desc = document.createElement('p');
    desc.className = 'muted';
    desc.style.margin = '-4px 0 14px';
    desc.textContent = t('set.plansDesc');
    card.append(hdr, desc);

    const plans = (this.data.plans && this.data.plans.plans) || [];
    const curExec = (this.data.models && this.data.models.resolvedRoute)
      || (this.data.models && this.data.models.config && this.data.models.config.routes && this.data.models.config.routes.executor)
      || '';

    for (const pl of plans) {
      const block = document.createElement('div');
      block.className = 'plan-row-block';

      const row = document.createElement('div');
      row.className = 'list-row';
      row.style.borderBottom = 'none';
      row.style.padding = '0';

      const left = document.createElement('div');
      const nameRow = document.createElement('div');
      nameRow.className = 'row';
      const strong = document.createElement('strong');
      strong.textContent = pl.label;
      const stPill = document.createElement('span');
      stPill.className = `status-pill${pl.signedIn ? ' ok' : ''}`;
      stPill.textContent = !pl.installed ? t('set.planNotInstalled') : (pl.signedIn ? t('set.planSignedIn') : t('set.planInstalled'));
      nameRow.append(strong, stPill);

      const sub = document.createElement('div');
      sub.className = 'muted';
      const extraMeta = [pl.planName, pl.cliVersion].filter(Boolean).join(' · ');
      const modCount = (pl.models || []).length;
      sub.textContent = modCount > 1 ? `${extraMeta} · ${modCount} models` : extraMeta;
      left.append(nameRow, sub);

      const acts = document.createElement('div');
      acts.className = 'row';

      if (!pl.installed) {
        const instBtn = document.createElement('button');
        instBtn.type = 'button';
        instBtn.className = 'btn btn-sm btn-primary';
        instBtn.disabled = this.installingVendor === pl.id;
        instBtn.textContent = this.installingVendor === pl.id ? t('set.planInstalling') : t('set.planInstall');
        instBtn.addEventListener('click', async () => {
          this.installingVendor = pl.id;
          this.render();
          try {
            await apiFetch(`/api/v1/plans/${encodeURIComponent(pl.id)}/install`, { method: 'POST' });
            showToast(`${pl.label}: ${t('set.planInstalled')}`);
          } catch (err) {
            showToast(err.message, true);
          } finally {
            this.installingVendor = '';
            await this.reload();
            this.render();
          }
        });
        acts.appendChild(instBtn);
      } else {
        const updBtn = document.createElement('button');
        updBtn.type = 'button';
        updBtn.className = 'btn btn-sm btn-ghost';
        updBtn.disabled = this.installingVendor === pl.id;
        updBtn.textContent = t('set.planUpdate');
        updBtn.addEventListener('click', async () => {
          this.installingVendor = pl.id;
          this.render();
          try {
            await apiFetch(`/api/v1/plans/${encodeURIComponent(pl.id)}/update`, { method: 'POST' });
            showToast(`${pl.label}: ${t('set.syncModelsOk')}`);
          } catch (err) {
            showToast(err.message, true);
          } finally {
            this.installingVendor = '';
            await this.reload();
            this.render();
          }
        });
        acts.appendChild(updBtn);

        if (!pl.signedIn) {
          const signBtn = document.createElement('button');
          signBtn.type = 'button';
          signBtn.className = 'btn btn-sm btn-primary';
          signBtn.textContent = t('set.planSignIn');
          signBtn.addEventListener('click', () => this.openPlanSignInModal(pl));
          acts.appendChild(signBtn);
        } else {
          const discBtn = document.createElement('button');
          discBtn.type = 'button';
          discBtn.className = 'btn btn-sm btn-ghost';
          discBtn.disabled = this.syncingVendor === pl.id;
          discBtn.textContent = this.syncingVendor === pl.id ? t('cmd.syncingModels') : t('mail.sync');
          discBtn.addEventListener('click', async () => {
            this.syncingVendor = pl.id;
            this.render();
            try {
              await apiFetch(`/api/v1/plans/${encodeURIComponent(pl.id)}/discover`, { method: 'POST' });
              showToast(`${pl.label}: ${t('set.syncModelsOk')}`);
            } catch (err) {
              showToast(err.message, true);
            } finally {
              this.syncingVendor = '';
              await this.reload();
              this.render();
            }
          });

          const isDefault = curExec === pl.defaultRoute || curExec.startsWith(`${pl.routeProvider}/`);
          const useBtn = document.createElement('button');
          useBtn.type = 'button';
          useBtn.className = isDefault ? 'btn btn-sm btn-teal' : 'btn btn-sm btn-primary';
          useBtn.disabled = isDefault;
          useBtn.textContent = isDefault ? t('set.planActive') : t('set.planUseForNyx');
          useBtn.addEventListener('click', async () => {
            try {
              await this.setDefaultRoute(pl.defaultRoute);
            } catch (err) {
              showToast(err.message, true);
            }
          });

          const outBtn = document.createElement('button');
          outBtn.type = 'button';
          outBtn.className = 'btn btn-sm btn-ghost';
          outBtn.textContent = t('set.planSignOut');
          outBtn.addEventListener('click', async () => {
            await apiFetch(`/api/v1/plans/${encodeURIComponent(pl.id)}/signout`, { method: 'POST' });
            await this.reload();
            this.render();
          });
          acts.append(discBtn, useBtn, outBtn);
        }
      }

      row.append(left, acts);
      block.appendChild(row);

      if (pl.signedIn) {
        const modelsWrap = document.createElement('div');
        modelsWrap.className = 'plan-models-bar';
        const customSet = new Set(pl.customModels || []);
        const mods = (pl.models && pl.models.length > 0) ? pl.models : ['default'];

        for (const m of mods) {
          const route = `${pl.routeProvider}/${m}`;
          const active = curExec === route;
          const chip = document.createElement('span');
          chip.className = `plan-model-chip${active ? ' active' : ''}`;

          const pick = document.createElement('button');
          pick.type = 'button';
          pick.className = 'plan-model-pick';
          pick.textContent = m === 'default' ? t('cmd.modelAutoLatest') : m;
          pick.addEventListener('click', async () => {
            try {
              await this.setDefaultRoute(route);
            } catch (err) {
              showToast(err.message, true);
            }
          });
          chip.appendChild(pick);

          if (customSet.has(m)) {
            const rm = document.createElement('button');
            rm.type = 'button';
            rm.className = 'plan-model-rm';
            rm.title = t('action.delete');
            rm.textContent = '×';
            rm.addEventListener('click', async (ev) => {
              ev.stopPropagation();
              try {
                await apiFetch(`/api/v1/plans/${encodeURIComponent(pl.id)}/models`, {
                  method: 'POST',
                  body: { action: 'remove', model: m }
                });
                await this.reload();
                this.render();
              } catch (err) {
                showToast(err.message, true);
              }
            });
            chip.appendChild(rm);
          }
          modelsWrap.appendChild(chip);
        }

        const addForm = document.createElement('form');
        addForm.className = 'plan-add-model-form';
        const addIn = document.createElement('input');
        addIn.className = 'input';
        addIn.style.padding = '3px 9px';
        addIn.style.fontSize = '0.76rem';
        addIn.style.width = '155px';
        addIn.placeholder = t('set.planAddModelPlaceholder');
        const addBtn = document.createElement('button');
        addBtn.type = 'submit';
        addBtn.className = 'btn btn-sm';
        addBtn.style.padding = '3px 9px';
        addBtn.textContent = `+ ${t('action.add')}`;
        addForm.append(addIn, addBtn);
        addForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const model = addIn.value.trim();
          if (!model) return;
          try {
            await apiFetch(`/api/v1/plans/${encodeURIComponent(pl.id)}/models`, {
              method: 'POST',
              body: { action: 'add', model }
            });
            addIn.value = '';
            await this.reload();
            this.render();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        modelsWrap.appendChild(addForm);
        block.appendChild(modelsWrap);
      }

      card.appendChild(block);
    }
    return card;
  }

  renderQuickApiKeysCard() {
    const card = document.createElement('div');
    card.className = 'card';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('set.apiKeysTitle');
    const desc = document.createElement('p');
    desc.className = 'muted';
    desc.style.margin = '4px 0 14px';
    desc.textContent = t('set.apiKeysDesc');
    card.append(h, desc);

    const savedSet = new Set((this.data.vault && this.data.vault.keys) || []);
    const provList = (this.data.models && this.data.models.providers) || [];
    const pills = document.createElement('div');
    pills.className = 'row';
    pills.style.marginBottom = '14px';
    for (const kp of QUICK_KEY_PROVIDERS) {
      const matched = provList.find((p) => p.secretKey === kp.key);
      const cnt = matched && Array.isArray(matched.models) ? matched.models.length : 0;
      const sp = document.createElement('span');
      sp.className = `status-pill${savedSet.has(kp.key) ? ' ok' : ''}`;
      sp.textContent = `${kp.label}${savedSet.has(kp.key) ? (cnt > 0 ? ` ✓ · ${cnt}` : ' ✓') : ''}`;
      pills.appendChild(sp);
    }
    card.appendChild(pills);

    const form = document.createElement('form');
    form.className = 'row';
    const sel = document.createElement('select');
    sel.className = 'select';
    sel.style.width = 'auto';
    for (const kp of QUICK_KEY_PROVIDERS) {
      const opt = document.createElement('option');
      opt.value = kp.key;
      opt.textContent = kp.label;
      sel.appendChild(opt);
    }
    const valIn = document.createElement('input');
    valIn.className = 'input';
    valIn.type = 'password';
    valIn.style.flex = '1';
    valIn.style.minWidth = '180px';
    valIn.placeholder = t('set.apiKeyValue');

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-primary';
    saveBtn.textContent = t('set.apiKeySave');

    form.append(sel, valIn, saveBtn);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!valIn.value.trim()) return;
      try {
        await apiFetch('/api/v1/vault/set', {
          method: 'POST',
          body: { key: sel.value, value: valIn.value.trim() }
        });
        valIn.value = '';
        showToast(t('set.saved'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    card.appendChild(form);
    return card;
  }

  renderPromptsStudioCard() {
    const card = document.createElement('div');
    card.className = 'card';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('set.promptsTitle');
    const desc = document.createElement('p');
    desc.className = 'muted';
    desc.style.margin = '4px 0 14px';
    desc.textContent = t('set.promptsDesc');
    card.append(h, desc);

    const prefs = this.data.prefs || {};
    const form = document.createElement('form');

    const mkPromptArea = (label, val) => {
      const f = document.createElement('div');
      f.className = 'field';
      const l = document.createElement('label');
      l.textContent = label;
      const ta = document.createElement('textarea');
      ta.className = 'textarea';
      ta.rows = 3;
      ta.value = val || '';
      f.append(l, ta);
      form.appendChild(f);
      return ta;
    };

    const customIn = mkPromptArea(t('set.promptCustom'), prefs.customPrompt);
    const codingIn = mkPromptArea(t('set.promptCoding'), prefs.codingPrompt);
    const secIn = mkPromptArea(t('set.promptSecurity'), prefs.securityPrompt);

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-sm btn-primary';
    saveBtn.textContent = t('action.save');
    form.appendChild(saveBtn);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const nextPrompts = {
          customPrompt: customIn.value,
          codingPrompt: codingIn.value,
          securityPrompt: secIn.value
        };
        await apiFetch('/api/v1/preferences', {
          method: 'POST',
          body: {
            ...prefs,
            ...nextPrompts
          }
        });
        updateCachedPrompts(nextPrompts);
        showToast(t('set.saved'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    card.appendChild(form);
    return card;
  }

  renderAdvancedAiDisclosure() {
    const det = document.createElement('details');
    det.className = 'disclosure';
    const sum = document.createElement('summary');
    sum.textContent = t('set.modelsTitle');
    det.appendChild(sum);

    const cfg = (this.data.models && this.data.models.config) || {};
    const routes = cfg.routes || {};
    const ledger = (this.data.models && this.data.models.ledger) || {};

    const dl = document.createElement('datalist');
    dl.id = 'nyx-live-routes';
    for (const pl of ((this.data.plans && this.data.plans.plans) || [])) {
      for (const m of (pl.models || ['default'])) {
        const opt = document.createElement('option');
        opt.value = `${pl.routeProvider}/${m}`;
        dl.appendChild(opt);
      }
    }
    for (const pr of ((this.data.models && this.data.models.providers) || [])) {
      for (const m of (pr.models || [])) {
        const opt = document.createElement('option');
        opt.value = `${pr.id}/${typeof m === 'string' ? m : m.id}`;
        dl.appendChild(opt);
      }
    }
    det.appendChild(dl);

    const ledg = document.createElement('div');
    ledg.className = 'muted mono';
    ledg.style.marginBottom = '12px';
    ledg.textContent = `Today: $${Number(ledger.spentUsd || 0).toFixed(4)} · Hold: $${Number(ledger.heldUsd || 0).toFixed(4)}`;
    det.appendChild(ledg);

    const form = document.createElement('form');
    const g = document.createElement('div');
    g.className = 'grid-2';
    const pIn = mkField(g, t('set.plannerRoute'), routes.planner || '');
    const eIn = mkField(g, t('set.executorRoute'), routes.executor || '');
    const cIn = mkField(g, t('set.cairnRoute'), routes.cairn_worker || '');
    pIn.setAttribute('list', 'nyx-live-routes');
    eIn.setAttribute('list', 'nyx-live-routes');
    cIn.setAttribute('list', 'nyx-live-routes');
    const dIn = mkField(g, t('set.dailyLimit'), String(cfg.dailyLimitUsd || 0), 'number');
    form.appendChild(g);
    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-sm btn-primary';
    saveBtn.textContent = t('action.save');
    form.appendChild(saveBtn);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await apiFetch('/api/v1/models/config', {
          method: 'POST',
          body: {
            routes: { planner: pIn.value.trim(), executor: eIn.value.trim(), cairn_worker: cIn.value.trim() },
            dailyLimitUsd: Number(dIn.value || 0),
            reasoningEffort: cfg.reasoningEffort || ''
          }
        });
        showToast(t('set.saved'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    det.appendChild(form);

    // Custom API endpoint
    const hr = document.createElement('hr');
    hr.style.border = '0';
    hr.style.borderTop = '1px solid var(--border-subtle)';
    hr.style.margin = '18px 0';
    det.appendChild(hr);

    const ph = document.createElement('div');
    ph.className = 'look-label';
    ph.style.marginBottom = '10px';
    ph.textContent = t('set.providerTitle');
    det.appendChild(ph);

    const pForm = document.createElement('form');
    const pg = document.createElement('div');
    pg.className = 'grid-2';
    const idIn = mkField(pg, t('set.providerName'), '');
    idIn.placeholder = 'custom-provider';
    const protoSel = mkSelect(pg, t('set.providerProto'), [
      ['anthropic', 'anthropic'],
      ['openai-chat', 'openai-chat'],
      ['openai-responses', 'openai-responses'],
      ['gemini', 'gemini']
    ], 'openai-chat');
    const urlIn = mkField(pg, t('set.providerUrl'), '');
    urlIn.placeholder = 'https://api.example.com/v1';
    const keyIn = mkField(pg, t('set.providerKey'), '');
    keyIn.placeholder = 'CUSTOM_API_KEY';
    const keyValIn = mkField(pg, t('set.apiKeyValue'), '', 'password');
    keyValIn.placeholder = t('set.providerKeyValueOpt');
    const modIn = mkField(pg, t('set.providerDefaultModel'), '');
    modIn.placeholder = '(auto-discovered)';
    pForm.appendChild(pg);
    const pSave = document.createElement('button');
    pSave.type = 'submit';
    pSave.className = 'btn btn-sm';
    pSave.textContent = t('action.save');
    pForm.appendChild(pSave);
    pForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const secretKey = keyIn.value.trim();
        const secretVal = keyValIn.value.trim();
        if (secretKey && secretVal) {
          await apiFetch('/api/v1/vault/set', {
            method: 'POST',
            body: { key: secretKey, value: secretVal }
          });
        }
        await apiFetch('/api/v1/models/provider', {
          method: 'POST',
          body: {
            id: idIn.value.trim(),
            label: idIn.value.trim(),
            protocol: protoSel.value,
            baseUrl: urlIn.value.trim(),
            secretKey,
            defaultModel: modIn.value.trim()
          }
        });
        keyValIn.value = '';
        showToast(t('set.saved'));
        await this.reload(true);
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    det.appendChild(pForm);

    const keys = (this.data.vault && this.data.vault.keys) || [];
    const kh = document.createElement('div');
    kh.className = 'look-label';
    kh.style.margin = '16px 0 8px';
    kh.textContent = t('set.vaultTitle');
    det.appendChild(kh);
    if (keys.length > 0) {
      const kRow = document.createElement('div');
      kRow.className = 'row';
      kRow.style.marginBottom = '10px';
      for (const k of keys) {
        const pill = document.createElement('span');
        pill.className = 'tool-pill';
        const lbl = document.createElement('span');
        lbl.textContent = k;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn btn-sm btn-ghost';
        del.style.padding = '0 5px';
        del.textContent = '×';
        del.addEventListener('click', async () => {
          try {
            await apiFetch(`/api/v1/vault/${encodeURIComponent(k)}`, { method: 'DELETE' });
            await this.reload(true);
            this.render();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        pill.append(lbl, del);
        kRow.appendChild(pill);
      }
      det.appendChild(kRow);
    }
    const vForm = document.createElement('form');
    vForm.className = 'row';
    const vkIn = document.createElement('input');
    vkIn.className = 'input';
    vkIn.style.width = '180px';
    vkIn.placeholder = t('set.vaultKey');
    const vvIn = document.createElement('input');
    vvIn.className = 'input';
    vvIn.type = 'password';
    vvIn.style.flex = '1';
    vvIn.minWidth = '160px';
    vvIn.placeholder = t('set.vaultVal');
    const vBtn = document.createElement('button');
    vBtn.type = 'submit';
    vBtn.className = 'btn btn-sm';
    vBtn.textContent = t('set.vaultAdd');
    vForm.append(vkIn, vvIn, vBtn);
    vForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!vkIn.value.trim() || !vvIn.value.trim()) return;
      try {
        await apiFetch('/api/v1/vault/set', {
          method: 'POST',
          body: { key: vkIn.value.trim(), value: vvIn.value.trim() }
        });
        vkIn.value = '';
        vvIn.value = '';
        showToast(t('set.saved'));
        await this.reload(true);
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    det.appendChild(vForm);

    return det;
  }

  openPlanSignInModal(plan) {
    if (typeof this._activeSignInCleanup === 'function') {
      this._activeSignInCleanup(true);
    }
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    const modal = document.createElement('div');
    modal.className = 'modal-card';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const title = document.createElement('h3');
    title.className = 'card-title';
    title.textContent = `${plan.label} — ${t('set.planSignInTitle')}`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-sm';
    closeBtn.textContent = t('action.close');
    hdr.append(title, closeBtn);

    const statusBadge = document.createElement('div');
    statusBadge.className = 'status-pill mono';
    statusBadge.style.marginBottom = '12px';
    statusBadge.textContent = t('set.planSignInStarting');

    const linkBox = document.createElement('div');
    linkBox.className = 'card';
    linkBox.style.display = 'none';
    linkBox.style.padding = '12px 14px';
    linkBox.style.marginBottom = '10px';
    const linkLbl = document.createElement('div');
    linkLbl.className = 'muted';
    linkLbl.style.marginBottom = '6px';
    linkLbl.textContent = t('set.planAuthUrl');
    const linkRow = document.createElement('div');
    linkRow.className = 'row';
    const anchor = document.createElement('a');
    anchor.className = 'mono';
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.style.wordBreak = 'break-all';
    anchor.style.flex = '1';
    const copyUrlBtn = document.createElement('button');
    copyUrlBtn.type = 'button';
    copyUrlBtn.className = 'btn btn-sm';
    copyUrlBtn.textContent = t('action.copy');
    copyUrlBtn.addEventListener('click', () => {
      if (anchor.href && navigator.clipboard) {
        navigator.clipboard.writeText(anchor.href).then(() => showToast(t('action.copied'))).catch(() => {});
      }
    });
    linkRow.append(anchor, copyUrlBtn);
    linkBox.append(linkLbl, linkRow);

    const codeBox = document.createElement('div');
    codeBox.className = 'card row';
    codeBox.style.display = 'none';
    codeBox.style.justifyContent = 'space-between';
    codeBox.style.padding = '12px 14px';
    codeBox.style.marginBottom = '10px';
    const codeTxt = document.createElement('div');
    codeTxt.className = 'mono';
    codeTxt.style.fontSize = '1.15rem';
    codeTxt.style.fontWeight = '700';
    const copyCodeBtn = document.createElement('button');
    copyCodeBtn.type = 'button';
    copyCodeBtn.className = 'btn btn-sm btn-teal';
    copyCodeBtn.textContent = t('action.copy');
    copyCodeBtn.addEventListener('click', () => {
      if (codeTxt.dataset.code && navigator.clipboard) {
        navigator.clipboard.writeText(codeTxt.dataset.code).then(() => showToast(t('action.copied'))).catch(() => {});
      }
    });
    codeBox.append(codeTxt, copyCodeBtn);

    const inputForm = document.createElement('form');
    inputForm.className = 'row';
    const inputEl = document.createElement('input');
    inputEl.className = 'input';
    inputEl.style.flex = '1';
    inputEl.placeholder = t('set.planPasteCode');
    const sendBtn = document.createElement('button');
    sendBtn.type = 'submit';
    sendBtn.className = 'btn btn-primary btn-sm';
    sendBtn.textContent = t('set.planSendCode');
    inputForm.append(inputEl, sendBtn);

    const logPre = document.createElement('pre');
    logPre.className = 'code-box';
    logPre.style.maxHeight = '160px';
    logPre.style.marginTop = '12px';

    modal.append(hdr, statusBadge, linkBox, codeBox, inputForm, logPre);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    let pollTimer = null;
    let autoCloseTimer = null;
    let closed = false;
    let currentState = 'running';

    const cleanup = async (skipReload = false) => {
      if (closed) return;
      closed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (autoCloseTimer) clearTimeout(autoCloseTimer);
      this._activeSignInHandler = null;
      this._activeSignInCleanup = null;
      backdrop.remove();
      if (currentState === 'running') {
        try {
          await apiFetch(`/api/v1/plans/${encodeURIComponent(plan.id)}/signin/stop`, { method: 'POST' });
        } catch {
          // ignore
        }
      }
      if (!skipReload && this.root) {
        await this.reload();
        this.render();
      }
    };

    closeBtn.addEventListener('click', () => cleanup(false));
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) cleanup(false);
    });

    const applyStatus = (si) => {
      if (!si || closed) return;
      if (si.vendor && si.vendor !== plan.id) return;
      currentState = si.state || 'idle';
      statusBadge.textContent = `${plan.id} · ${currentState}${si.error ? ` · ${si.error}` : ''}`;
      if (si.url) {
        linkBox.style.display = 'block';
        anchor.href = si.url;
        anchor.textContent = si.url;
      }
      if (si.deviceCode) {
        codeBox.style.display = 'flex';
        codeTxt.dataset.code = si.deviceCode;
        codeTxt.textContent = `${t('set.planDeviceCode')}: ${si.deviceCode}`;
      }
      if (si.output) {
        logPre.textContent = si.output;
        logPre.scrollTop = logPre.scrollHeight;
      }
      if (si.state === 'completed') {
        statusBadge.classList.add('ok');
        showToast(`${plan.label}: ${t('set.planSignedIn')}`);
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (!autoCloseTimer) {
          autoCloseTimer = setTimeout(() => cleanup(false), 900);
        }
      }
    };

    this._activeSignInHandler = applyStatus;
    this._activeSignInCleanup = cleanup;

    inputForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const val = inputEl.value.trim();
      if (!val) return;
      try {
        const si = await apiFetch(`/api/v1/plans/${encodeURIComponent(plan.id)}/signin/input`, {
          method: 'POST',
          body: { input: val }
        });
        inputEl.value = '';
        applyStatus(si);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    (async () => {
      try {
        const started = await apiFetch(`/api/v1/plans/${encodeURIComponent(plan.id)}/signin/start`, { method: 'POST' });
        applyStatus(started);
        pollTimer = setInterval(async () => {
          if (closed) return;
          try {
            const st = await apiFetch(`/api/v1/plans/${encodeURIComponent(plan.id)}/signin/status`);
            applyStatus(st);
          } catch {
            // ignore transient
          }
        }, 1200);
      } catch (err) {
        statusBadge.textContent = `error: ${err.message}`;
        showToast(err.message, true);
      }
    })();
  }

  // ── Tab 2: Smart Outbound Proxy ───────────────────────────────────────────
  renderOutboundProxyCard() {
    const card = document.createElement('div');
    card.className = 'card';
    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('set.outboundTitle');
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'btn btn-sm btn-teal';
    testBtn.textContent = t('set.outboundTest');
    hdr.append(h, testBtn);

    const desc = document.createElement('p');
    desc.className = 'muted';
    desc.style.margin = '-4px 0 14px';
    desc.textContent = t('set.outboundDesc');
    card.append(hdr, desc);

    const pol = (this.data.outbound && this.data.outbound.policy) || {
      enabled: false,
      mode: 'selective',
      protocol: 'socks5',
      host: '',
      port: 0,
      username: '',
      passwordSet: false,
      presets: ['preset:ai', 'preset:high-risk'],
      customDomains: [],
      bypassDomains: [],
      blockUdp: true
    };
    const presetSet = new Set(pol.presets || []);

    // High-contrast warning whenever proxy server is saved while master switch is OFF!
    if (!pol.enabled && pol.host) {
      const warn = document.createElement('div');
      warn.className = 'proxy-warn-banner';
      const wTxt = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = t('set.outboundDisabledTitle');
      const sub = document.createElement('div');
      sub.className = 'muted';
      sub.textContent = t('set.outboundDisabledDesc');
      wTxt.append(strong, sub);

      const quickBtn = document.createElement('button');
      quickBtn.type = 'button';
      quickBtn.className = 'btn btn-sm btn-primary';
      quickBtn.textContent = t('set.outboundEnableNow');
      quickBtn.addEventListener('click', async () => {
        quickBtn.disabled = true;
        try {
          await apiFetch('/api/v1/egress/outbound-policy', {
            method: 'POST',
            body: { ...pol, enabled: true }
          });
          this.proxyTestResult = await apiFetch('/api/v1/egress/outbound-policy/test', { method: 'POST', body: {} });
          this.proxyTestResult._testedEnabled = true;
          showToast(this.proxyTestResult.ok ? `${t('set.outboundTestActive')}: ${this.proxyTestResult.ip}` : (this.proxyTestResult.error || t('set.outboundTestFail')), !this.proxyTestResult.ok);
          await this.reload();
          await this.app.refreshPrivacyShield();
          this.render();
        } catch (err) {
          showToast(err.message, true);
          quickBtn.disabled = false;
        }
      });
      warn.append(wTxt, quickBtn);
      card.appendChild(warn);
    }

    if (this.proxyTestResult) {
      const res = this.proxyTestResult;
      const pill = document.createElement('div');
      const isActive = res._testedEnabled !== undefined ? res._testedEnabled : Boolean(pol.enabled);
      pill.className = `status-pill mono${res.ok ? (isActive ? ' ok' : ' warn') : ''}`;
      pill.style.marginBottom = '14px';
      if (res.ok) {
        const prefix = isActive ? t('set.outboundTestActive') : t('set.outboundTestInactive');
        const loc = [res.city, res.country, res.timezone].filter(Boolean).join(' · ');
        pill.textContent = `${prefix} · IP ${res.ip}${loc ? ` · ${loc}` : ''} (${res.latencyMs}ms)`;
      } else {
        pill.textContent = `${res.error}`;
      }
      card.appendChild(pill);
    } else if (pol.enabled && pol.lastExitIp) {
      const pill = document.createElement('div');
      pill.className = 'status-pill mono ok';
      pill.style.marginBottom = '14px';
      const loc = [pol.lastExitCountry, pol.lastExitTimezone].filter(Boolean).join(' · ');
      pill.textContent = `${t('set.outboundTestActive')} · IP ${pol.lastExitIp}${loc ? ` · ${loc}` : ''}`;
      card.appendChild(pill);
    }

    const form = document.createElement('form');
    let userTouchedEnable = false;
    const enCb = mkCheckbox(form, t('set.outboundEnabled'), Boolean(pol.enabled));
    enCb.addEventListener('change', () => { userTouchedEnable = true; });
    const aiCb = mkCheckbox(form, t('set.outboundPresetAi'), presetSet.has('preset:ai'));
    const riskCb = mkCheckbox(form, t('set.outboundPresetRisk'), presetSet.has('preset:high-risk'));
    const udpCb = mkCheckbox(form, t('set.outboundBlockUdp'), pol.blockUdp !== false);

    const g1 = document.createElement('div');
    g1.className = 'grid-2';
    g1.style.marginTop = '12px';
    const protoSel = mkSelect(g1, t('set.outboundProto'), [
      ['socks5', 'SOCKS5'],
      ['http', 'HTTP'],
      ['https', 'HTTPS']
    ], pol.protocol || 'socks5');
    const modeSel = mkSelect(g1, t('set.outboundMode'), [
      ['selective', t('set.outboundModeSelective')],
      ['all', t('set.outboundModeAll')]
    ], pol.mode || 'selective');
    const hostIn = mkField(g1, t('set.outboundHost'), pol.host || '');
    hostIn.addEventListener('input', () => {
      if (!pol.host && !userTouchedEnable && hostIn.value.trim()) {
        enCb.checked = true;
      }
    });
    const portIn = mkField(g1, t('set.outboundPort'), pol.port ? String(pol.port) : '', 'number');
    portIn.step = '1';
    const userIn = mkField(g1, t('set.outboundUser'), pol.username || '');
    const passIn = mkField(g1, t('set.outboundPass'), '', 'password');
    passIn.placeholder = pol.passwordSet ? t('set.outboundPassKept') : '';
    form.appendChild(g1);

    const advDet = document.createElement('details');
    advDet.style.margin = '4px 0 14px';
    const advSum = document.createElement('summary');
    advSum.className = 'muted';
    advSum.style.cursor = 'pointer';
    advSum.style.marginBottom = '8px';
    advSum.textContent = t('set.outboundAdvanced');
    const customIn = mkField(advDet, t('set.outboundCustom'), (pol.customDomains || []).join(', '));
    const bypassIn = mkField(advDet, t('set.outboundBypass'), (pol.bypassDomains || []).join(', '));
    advDet.insertBefore(advSum, advDet.firstChild);
    form.appendChild(advDet);

    const splitCSV = (raw) => String(raw || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    const buildPayload = (clearPassword = false) => {
      const presets = [];
      if (aiCb.checked) presets.push('preset:ai');
      if (riskCb.checked) presets.push('preset:high-risk');
      return {
        enabled: enCb.checked,
        mode: modeSel.value,
        protocol: protoSel.value,
        host: hostIn.value.trim(),
        port: Number(portIn.value || 0),
        username: userIn.value.trim(),
        password: passIn.value,
        clearPassword,
        presets,
        customDomains: splitCSV(customIn.value),
        bypassDomains: splitCSV(bypassIn.value),
        blockUdp: udpCb.checked
      };
    };

    const btnRow = document.createElement('div');
    btnRow.className = 'row';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-primary';
    saveBtn.textContent = t('action.save');
    btnRow.appendChild(saveBtn);

    if (pol.passwordSet) {
      const clrBtn = document.createElement('button');
      clrBtn.type = 'button';
      clrBtn.className = 'btn btn-sm btn-ghost';
      clrBtn.textContent = t('set.outboundClearPass');
      clrBtn.addEventListener('click', async () => {
        try {
          await apiFetch('/api/v1/egress/outbound-policy', {
            method: 'POST',
            body: buildPayload(true)
          });
          passIn.value = '';
          showToast(t('set.saved'));
          await this.reload();
          await this.app.refreshPrivacyShield();
          this.render();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      btnRow.appendChild(clrBtn);
    }
    form.appendChild(btnRow);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await apiFetch('/api/v1/egress/outbound-policy', {
          method: 'POST',
          body: buildPayload(false)
        });
        passIn.value = '';
        showToast(t('set.saved'));
        await this.reload();
        await this.app.refreshPrivacyShield();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      try {
        const cand = buildPayload(false);
        const res = await apiFetch('/api/v1/egress/outbound-policy/test', {
          method: 'POST',
          body: cand
        });
        res._testedEnabled = cand.enabled;
        this.proxyTestResult = res;
        if (res.ok) {
          const msg = cand.enabled
            ? `${t('set.outboundTestActive')}: ${res.ip}`
            : `${t('set.outboundTestInactive')}: ${res.ip}`;
          showToast(msg, !cand.enabled);
        } else {
          showToast(res.error || t('set.outboundTestFail'), true);
        }
        await this.reload();
        await this.app.refreshPrivacyShield();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        testBtn.disabled = false;
      }
    });

    card.appendChild(form);
    return card;
  }

  // ── Tab 3: Appearance & Language ──────────────────────────────────────────
  renderAppearanceTab() {
    const card = document.createElement('div');
    card.className = 'card';

    const langRow = document.createElement('div');
    langRow.className = 'list-row';
    langRow.style.marginBottom = '16px';
    const ll = document.createElement('strong');
    ll.textContent = t('look.language');
    const lb = document.createElement('button');
    lb.type = 'button';
    lb.className = 'btn btn-sm';
    lb.textContent = t('action.lang');
    lb.addEventListener('click', () => {
      this.app.switchLanguageLive();
    });
    langRow.append(ll, lb);

    const lookBody = document.createElement('div');
    renderAppearanceInline(lookBody, () => this.app.syncAppearanceLive());
    card.append(langRow, lookBody);
    return card;
  }

  // ── Tab 4: Security & Apps ────────────────────────────────────────────────
  renderAppsCard() {
    const wrap = document.createElement('div');
    wrap.appendChild(renderDownloadStudioContent(this.data.downloads));
    return wrap;
  }

  renderBackupCard() {
    const card = document.createElement('div');
    card.className = 'card';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.style.marginBottom = '12px';
    h.textContent = t('set.backupTitle');
    card.appendChild(h);

    const passIn = mkField(card, t('set.backupPass'), '', 'password');
    const acts = document.createElement('div');
    acts.className = 'row';

    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'btn btn-primary btn-sm';
    expBtn.textContent = t('set.backupExport');
    expBtn.addEventListener('click', async () => {
      try {
        const resp = await apiFetch('/api/v1/backup/export', {
          method: 'POST',
          body: { mode: 'scrypt-pq', passphrase: passIn.value },
          raw: true
        });
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'nyx-backup.nyxpqbak';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    const fileIn = document.createElement('input');
    fileIn.type = 'file';
    fileIn.accept = '.nyxpqbak';
    fileIn.style.display = 'none';
    fileIn.addEventListener('change', async () => {
      const file = fileIn.files && fileIn.files[0];
      if (!file) return;
      try {
        await apiFetch('/api/v1/backup/restore', {
          method: 'POST',
          timeoutMs: 300000,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Nyx-Passphrase-B64': utf8ToBase64(passIn.value)
          },
          body: file
        });
        window.location.reload();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        fileIn.value = '';
      }
    });

    const resBtn = document.createElement('button');
    resBtn.type = 'button';
    resBtn.className = 'btn btn-sm';
    resBtn.textContent = t('set.backupRestore');
    resBtn.addEventListener('click', () => fileIn.click());

    acts.append(expBtn, resBtn, fileIn);
    card.appendChild(acts);
    return card;
  }

  renderDevicesCard() {
    const card = document.createElement('div');
    card.className = 'card';
    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = t('set.devicesTitle');
    const enBtn = document.createElement('button');
    enBtn.type = 'button';
    enBtn.className = 'btn btn-sm btn-ghost';
    enBtn.textContent = t('set.enrollKey');
    enBtn.addEventListener('click', async () => {
      try {
        const res = await enrollBrowserApprovalKey(true);
        showToast(res.enrolled ? t('auth.pqDeviceEnrolled') : t('auth.pqDeviceSkipped'));
        await this.reload();
        this.render();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    hdr.append(h, enBtn);
    card.appendChild(hdr);

    const list = (this.data.devices && this.data.devices.devices) || [];
    const curId = this.data.devices && this.data.devices.currentId;
    for (const d of list) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const info = document.createElement('div');
      const nm = document.createElement('strong');
      nm.textContent = `${d.name}${d.id === curId ? ' · current' : ''}`;
      const sub = document.createElement('div');
      sub.className = 'muted mono';
      sub.textContent = d.ip || '';
      info.append(nm, sub);
      const rev = document.createElement('button');
      rev.type = 'button';
      rev.className = 'btn btn-sm btn-ghost';
      rev.textContent = t('set.revoke');
      rev.addEventListener('click', async () => {
        await apiFetch(`/api/v1/auth/devices/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
        await this.reload();
        this.render();
      });
      row.append(info, rev);
      card.appendChild(row);
    }
    return card;
  }

  renderSecurityAuditDisclosure() {
    const det = document.createElement('details');
    det.className = 'disclosure';
    const sum = document.createElement('summary');
    sum.textContent = t('set.pqTitle');
    det.appendChild(sum);

    const top = document.createElement('div');
    top.className = 'row';
    top.style.justifyContent = 'space-between';
    top.style.marginBottom = '12px';

    const pq = (this.data.health && this.data.health.pqSuite) || {};
    const suiteLine = document.createElement('span');
    suiteLine.className = 'muted mono';
    suiteLine.textContent = `${pq.kem || 'ML-KEM-1024'} · ${pq.signature || 'ML-DSA-87'} · ${pq.hashAndAudit || 'SHA3-512'}`;

    const verBtn = document.createElement('button');
    verBtn.type = 'button';
    verBtn.className = 'btn btn-sm btn-teal';
    verBtn.textContent = t('set.auditVerify');
    verBtn.addEventListener('click', async () => {
      try {
        this.auditVerifyResult = await apiFetch('/api/v1/security/audit/verify', { method: 'POST' });
        showToast(`${t('set.auditOk')} (${this.auditVerifyResult.verifiedCount})`);
        this.render();
      } catch (err) {
        showToast(`${t('set.auditFail')}: ${err.message}`, true);
      }
    });
    top.append(suiteLine, verBtn);
    det.appendChild(top);

    if (this.auditVerifyResult) {
      const ok = document.createElement('div');
      ok.className = 'status-pill ok mono';
      ok.style.marginBottom = '10px';
      ok.textContent = `Verified ${this.auditVerifyResult.verifiedCount} entries · ${this.auditVerifyResult.algorithm}`;
      det.appendChild(ok);
    }

    const entries = ((this.data.audit && this.data.audit.entries) || []).slice(0, 10);
    if (entries.length > 0) {
      const table = document.createElement('table');
      table.className = 'table';
      for (const e of entries) {
        const tr = document.createElement('tr');
        const c1 = document.createElement('td');
        c1.className = 'mono muted';
        c1.textContent = `#${e.seq}`;
        const c2 = document.createElement('td');
        c2.textContent = `${e.actor} · ${e.action}`;
        const c3 = document.createElement('td');
        c3.className = 'mono muted';
        c3.textContent = e.decision;
        tr.append(c1, c2, c3);
        table.appendChild(tr);
      }
      det.appendChild(table);
    }
    return det;
  }
}

function mkField(parent, label, value, type = 'text') {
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

function mkSelect(parent, label, options, selected) {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('label');
  l.textContent = label;
  const sel = document.createElement('select');
  sel.className = 'select';
  for (const [val, txt] of options) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = txt;
    if (val === selected) opt.selected = true;
    sel.appendChild(opt);
  }
  f.append(l, sel);
  parent.appendChild(f);
  return sel;
}

function mkCheckbox(parent, label, checked) {
  const row = document.createElement('label');
  row.className = 'row';
  row.style.marginBottom = '8px';
  row.style.cursor = 'pointer';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = checked;
  const sp = document.createElement('span');
  sp.textContent = label;
  row.append(cb, sp);
  parent.appendChild(row);
  return cb;
}
