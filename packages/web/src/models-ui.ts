/**
 * Magpie-inspired Models & Providers Hub (`#tab-models`) and Searchable Model Picker Modal
 * (`#model-picker-modal`) with one-click Routing Profiles, live `/models` sync, inline Vault
 * configuration, and custom OpenAI/Anthropic/Gemini provider management.
 * @module @nyx-os/web/models-ui
 */

export const MODELS_CSS = `
    .prov-ic {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 7px;
      flex: none;
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    :root[data-theme="light"] .prov-ic {
      border-color: rgba(17, 19, 24, 0.1);
    }
    .profile-strip {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 10px;
      margin-top: 10px;
    }
    @media (max-width: 1200px) {
      .profile-strip {
        grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
      }
    }
    .profile-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 13px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 8px;
      transition: border-color 0.16s, background 0.16s;
    }
    .profile-card:hover { border-color: var(--accent-line); }
    .profile-title { font-size: 12.5px; font-weight: 600; color: var(--text); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 6px; }
    .profile-desc { font-size: 11.5px; color: var(--muted); line-height: 1.4; }
    .filter-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 16px;
      margin-bottom: 12px;
    }
    .filter-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip-btn {
      font: inherit;
      font-size: 12px;
      padding: 5px 11px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
      cursor: pointer;
    }
    .chip-btn:hover { color: var(--text); border-color: var(--border-strong); }
    .chip-btn.active {
      color: var(--accent-ink);
      background: var(--accent-soft);
      border-color: var(--accent-line);
      font-weight: 600;
    }
    .provider-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
      gap: 12px;
    }
    .provider-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 14px 15px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      transition: border-color 0.16s, transform 0.12s;
    }
    .provider-card:hover { border-color: var(--border-strong); }
    .provider-card.configured { border-color: rgba(52, 211, 153, 0.34); }
    .provider-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
    .provider-meta { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .provider-name { font-size: 13.5px; font-weight: 620; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .provider-note { font-size: 11.5px; color: var(--muted); line-height: 1.38; }
    .model-tags { display: flex; flex-wrap: wrap; gap: 5px; }
    .model-tag {
      font-family: var(--mono);
      font-size: 10.5px;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text-soft);
    }
    .provider-drawer {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    /* Magpie-style Searchable Modal & Command Palette shared backdrop */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 60;
      background: rgba(6, 7, 10, 0.66);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      display: none;
      align-items: flex-start;
      justify-content: center;
      padding: 64px 16px 24px;
    }
    .modal-backdrop.open { display: flex; }
    .modal-box {
      width: 100%;
      max-width: 680px;
      max-height: calc(100vh - 96px);
      background: var(--surface-elev);
      border: 1px solid var(--border-strong);
      border-radius: 16px;
      box-shadow: var(--shadow-lg);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .modal-box.wide { max-width: 960px; height: 82vh; }
    .modal-head {
      padding: 13px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .modal-head input {
      flex: 1;
      border: 0;
      background: transparent;
      padding: 4px 2px;
      font-size: 14px;
      outline: none;
      box-shadow: none;
    }
    .modal-filters {
      padding: 8px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .modal-list {
      overflow-y: auto;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      flex: 1;
    }
    .picker-row {
      width: 100%;
      border: 1px solid transparent;
      background: transparent;
      border-radius: 10px;
      padding: 9px 11px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      text-align: left;
      cursor: pointer;
      color: var(--text);
    }
    .picker-row:hover, .picker-row:focus-visible {
      background: var(--surface-2);
      border-color: var(--accent-line);
      outline: none;
    }
    .picker-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
    .picker-title { font-size: 13px; font-weight: 560; color: var(--text); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .picker-id { font-family: var(--mono); font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .picker-right { display: flex; align-items: center; gap: 6px; flex: none; font-family: var(--mono); font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .cap-pill {
      font-family: var(--mono);
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 5px;
      background: var(--surface-3);
      color: var(--text-soft);
      border: 1px solid var(--border);
    }
    .cap-pill.free { color: var(--ok); border-color: rgba(52, 211, 153, 0.36); background: rgba(16, 185, 129, 0.1); }
    .cap-pill.gold { color: var(--accent-ink); border-color: var(--accent-line); background: var(--accent-soft); }
`

export const MODELS_TAB_HTML = `
    <section id="tab-models" class="panel">
      <div class="card">
        <div class="item-head">
          <div>
            <h2 style="margin:0;">Routing Profiles · 方案一键切换</h2>
            <div class="sub">Atomically swap all 8 cognitive roles between 5-Crown Frontier, local Magpie Pool, DeepSeek Economy, CN Coding Plans, or Zero-Egress PC GPU.</div>
          </div>
          <div class="actions">
            <button type="button" class="primary" id="save-profile-toggle-btn">+ Save Current Profile</button>
            <button type="button" id="open-picker-from-models-btn">Browse All Models (⌘M)</button>
          </div>
        </div>
        <form id="save-profile-form" class="row2" style="margin-top:10px;display:none;">
          <input name="name" placeholder="Profile name (e.g. Late Night Coding)" required />
          <div style="display:flex;gap:8px;">
            <input name="description" placeholder="Short description (optional)" />
            <button type="submit" class="primary" style="white-space:nowrap;">Save</button>
          </div>
        </form>
        <div class="profile-strip" id="routing-profiles-strip"></div>
      </div>

      <div class="filter-bar">
        <div class="filter-chips" id="provider-cat-chips">
          <button type="button" class="chip-btn active" data-pcat="all">All (29+)</button>
          <button type="button" class="chip-btn" data-pcat="configured">Configured</button>
          <button type="button" class="chip-btn" data-pcat="subscription-gateway">Subscription &amp; Magpie</button>
          <button type="button" class="chip-btn" data-pcat="frontier-vendor">Frontier Vendors</button>
          <button type="button" class="chip-btn" data-pcat="coding-plan">Coding Plans</button>
          <button type="button" class="chip-btn" data-pcat="cloud-relay">Cloud Relays</button>
          <button type="button" class="chip-btn" data-pcat="local-gpu">Local / PC GPU</button>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex:1 1 300px;max-width:340px;min-width:290px;">
          <input id="provider-search-input" placeholder="Search provider / model…" style="padding:6px 10px;flex:1;min-width:0;" />
          <button type="button" id="custom-provider-toggle-btn" style="white-space:nowrap;">+ Custom Relay</button>
        </div>
      </div>

      <div class="card" id="custom-provider-card" style="display:none;margin-bottom:14px;">
        <h2>Add Custom OpenAI / Anthropic / Gemini Provider</h2>
        <form class="stack" id="custom-provider-form">
          <div class="row2">
            <input name="providerId" placeholder="slug (e.g. my-relay)" required />
            <input name="name" placeholder="Display name (e.g. Private Gateway)" required />
          </div>
          <div class="row2">
            <select name="protocol">
              <option value="openai">OpenAI Chat Completions (/v1)</option>
              <option value="anthropic">Anthropic Messages (/v1/messages)</option>
              <option value="gemini">Google Gemini (/v1beta)</option>
            </select>
            <input name="baseUrl" placeholder="https://api.example.com/v1" required />
          </div>
          <div class="row2">
            <input name="apiKeyEnv" placeholder="Vault env var name (e.g. MY_RELAY_API_KEY)" />
            <input name="models" placeholder="Models csv (e.g. deepseek-v4-pro, claude-opus-5-5)" />
          </div>
          <div class="actions" style="justify-content:space-between;">
            <label class="sub" style="display:flex;align-items:center;gap:6px;">
              <input type="checkbox" name="flatRatePlan" style="width:auto;" />Flat-rate plan ($0 marginal cash)
            </label>
            <div style="display:flex;gap:8px;">
              <button type="button" id="custom-provider-cancel-btn">Cancel</button>
              <button type="submit" class="primary">Save Provider</button>
            </div>
          </div>
        </form>
      </div>

      <div class="provider-grid" id="provider-catalog-grid">
        <div class="muted sub">Loading Dec-2026 provider catalog...</div>
      </div>
    </section>
`

export const MODEL_PICKER_MODAL_HTML = `
  <div class="modal-backdrop" id="model-picker-modal" role="dialog" aria-modal="true" aria-label="Searchable Model Picker">
    <div class="modal-box">
      <div class="modal-head">
        <span style="color:var(--accent);font-size:15px;" aria-hidden="true">✦</span>
        <input id="model-picker-search" placeholder="Search 29+ providers &amp; models (e.g. opus, deepseek, gemini-4, glm-5.4, magpie)..." autocomplete="off" />
        <button type="button" id="model-picker-close" style="padding:4px 9px;font-size:12px;">Esc</button>
      </div>
      <div class="modal-filters" id="model-picker-chips">
        <button type="button" class="chip-btn active" data-mpfilter="configured">Configured</button>
        <button type="button" class="chip-btn" data-mpfilter="all">All Models</button>
        <button type="button" class="chip-btn" data-mpfilter="reasoning">Reasoning</button>
        <button type="button" class="chip-btn" data-mpfilter="vision">Vision</button>
        <button type="button" class="chip-btn" data-mpfilter="free">$0 Plan / Local</button>
      </div>
      <div class="modal-list" id="model-picker-list"></div>
    </div>
  </div>
`

export const OAUTH_MODAL_HTML = `
  <div class="modal-backdrop" id="oauth-login-modal" role="dialog" aria-modal="true" aria-label="OAuth Subscription Login">
    <div class="modal-box" style="max-width:520px;">
      <div class="modal-head" style="justify-content:space-between;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="color:var(--accent);font-size:15px;">🔐</span>
          <strong id="oauth-modal-title" style="font-size:14px;">OAuth 订阅登录</strong>
        </div>
        <button type="button" id="oauth-modal-close" style="padding:4px 9px;font-size:12px;">Esc</button>
      </div>
      <div style="padding:16px;display:flex;flex-direction:column;gap:12px;overflow-y:auto;">
        <div class="sub" id="oauth-modal-status">选择登录方式。凭据会通过 AES-256-GCM 加密保存在本机 Vault，支持过期自动轮换。</div>

        <div id="oauth-copilot-pane" style="display:none;flex-direction:column;gap:10px;">
          <button type="button" class="primary" id="oauth-copilot-start-btn">启动 GitHub Copilot 设备码授权</button>
          <div id="oauth-copilot-code-box" class="item" style="display:none;text-align:center;">
            <div class="sub muted">打开验证页并输入下方一次性设备码：</div>
            <div id="oauth-copilot-user-code" class="mono" style="font-size:26px;font-weight:700;letter-spacing:0.14em;color:var(--accent-ink);margin:6px 0;">----</div>
            <div class="actions" style="justify-content:center;">
              <button type="button" id="oauth-copilot-copy-btn">复制设备码</button>
              <a class="pill-link" id="oauth-copilot-link" href="https://github.com/login/device" target="_blank" rel="noopener">打开 GitHub 授权页 ↗</a>
            </div>
          </div>
        </div>

        <div id="oauth-pkce-pane" style="display:none;flex-direction:column;gap:10px;">
          <form class="stack" id="oauth-pkce-form">
            <input name="clientId" placeholder="OAuth Client ID（用于官方 PKCE 授权）" required />
            <input name="clientSecret" type="password" placeholder="Client Secret（可选）" />
            <input name="scopes" placeholder="Scopes（留空使用默认）" />
            <button type="submit" class="primary">生成 PKCE S256 授权链接</button>
          </form>
          <div id="oauth-pkce-link-box" class="item" style="display:none;">
            <div class="sub muted">授权完成后回调将自动回写 Vault，若处于远程环境也可将回调中的 code 粘在下方：</div>
            <a class="pill-link" id="oauth-pkce-auth-link" href="#" target="_blank" rel="noopener" style="align-self:flex-start;">前往官方授权页 ↗</a>
            <form id="oauth-pkce-complete-form" style="display:flex;gap:6px;margin-top:6px;">
              <input name="code" placeholder="粘贴 authorization code" required />
              <button type="submit" class="primary" style="white-space:nowrap;">完成换取</button>
            </form>
          </div>
          <div style="border-top:1px solid var(--border);padding-top:10px;">
            <div class="sub" style="margin-bottom:6px;font-weight:600;">或者直接导入 Refresh Token 自动续期</div>
            <form class="stack" id="oauth-refresh-form">
              <input name="refreshToken" type="password" placeholder="refresh_token" required />
              <input name="clientId" placeholder="client_id" required />
              <input name="clientSecret" type="password" placeholder="client_secret（可选）" />
              <button type="submit">保存并立即换取 Access Token</button>
            </form>
          </div>
        </div>
      </div>
    </div>
  </div>
`

export const MODELS_SCRIPT = `
      let latestCatalog = [];
      let latestProfiles = [];
      let latestOAuthStatuses = {};
      let activeProviderCat = 'all';
      let openProviderDrawerId = null;
      let modelPickerCallback = null;
      let modelPickerFilter = 'configured';
      let activeOAuthProvider = null;
      let activeOAuthState = null;
      let copilotPollTimer = null;

      function fmtCtx(n) {
        if (!n) return '—';
        if (n >= 1000000) return (n >= 1048576 ? Math.round(n / 1000000) : (n / 1000000).toFixed(1).replace(/\\.0$/, '')) + 'M';
        return Math.round(n / 1000) + 'K';
      }

      function renderProfilesStrip(profiles) {
        latestProfiles = Array.isArray(profiles) ? profiles : [];
        const el = document.getElementById('routing-profiles-strip');
        if (!el) return;
        el.innerHTML = latestProfiles.map(p =>
          '<div class="profile-card">' +
            '<div>' +
              '<div class="profile-title"><span>' + esc(p.name) + '</span>' +
                '<span class="badge ' + (p.builtIn ? 'gold' : 'ok') + '">' + (p.builtIn ? 'preset' : 'custom') + '</span>' +
              '</div>' +
              '<div class="profile-desc" style="margin-top:4px;">' + esc(p.description || '') + '</div>' +
            '</div>' +
            '<div class="actions">' +
              '<button type="button" class="primary" data-action="router.applyProfile" data-id="' + esc(p.id) + '" style="padding:4px 10px;font-size:12px;">Apply Profile</button>' +
              (!p.builtIn ? '<button type="button" class="danger" data-action="router.deleteProfile" data-id="' + esc(p.id) + '" style="padding:4px 9px;font-size:12px;">Delete</button>' : '') +
            '</div>' +
          '</div>'
        ).join('') || '<div class="muted sub">No routing profiles available.</div>';
      }

      function renderProviderCatalog(catalog) {
        latestCatalog = Array.isArray(catalog) ? catalog : [];
        const grid = document.getElementById('provider-catalog-grid');
        if (!grid) return;
        const q = (document.getElementById('provider-search-input')?.value || '').trim().toLowerCase();
        const filtered = latestCatalog.filter(p => {
          if (activeProviderCat === 'configured' && !p.configured) return false;
          if (activeProviderCat !== 'all' && activeProviderCat !== 'configured' && p.category !== activeProviderCat) return false;
          if (!q) return true;
          const hay = (p.id + ' ' + p.name + ' ' + (p.note || '') + ' ' + (p.models || []).map(m => m.id + ' ' + m.name).join(' ')).toLowerCase();
          return hay.includes(q);
        });

        const confCount = latestCatalog.filter(p => p.configured).length;
        const sideProvEl = document.getElementById('sidebar-provider-count');
        if (sideProvEl) sideProvEl.textContent = confCount + '/' + latestCatalog.length + ' providers';

        if (filtered.length === 0) {
          grid.innerHTML = '<div class="muted sub">No providers match this filter.</div>';
          return;
        }
        grid.innerHTML = filtered.map(p => {
          const isOpen = openProviderDrawerId === p.id;
          const primaryKeyEnv = (p.apiKeyEnvs && p.apiKeyEnvs[0]) || (p.oauthTokenEnvs && p.oauthTokenEnvs[0]) || '';
          const models = Array.isArray(p.models) ? p.models : [];
          const regionOpts = Array.isArray(p.regions) && p.regions.length > 0
            ? '<select class="prov-region-sel" style="font-size:12px;padding:6px 8px;">' +
                p.regions.map(r => '<option value="' + esc(r.baseUrl) + '"' + (p.baseUrl === r.baseUrl ? ' selected' : '') + '>' + esc(r.name) + ' — ' + esc(r.baseUrl) + '</option>').join('') +
              '</select>'
            : '';
          const drawerHtml = isOpen ? (
            '<div class="provider-drawer">' +
              (regionOpts ? '<label class="sub">Region / Plan Endpoint' + regionOpts + '</label>' : '') +
              (p.baseUrlEnv ? '<div class="sub mono muted">Base URL: ' + esc(p.baseUrl) + '</div>' : '') +
              (primaryKeyEnv ? (
                '<form class="stack prov-key-form" data-provider="' + esc(p.id) + '" data-key-env="' + esc(primaryKeyEnv) + '" data-url-env="' + esc(p.baseUrlEnv || '') + '">' +
                  '<input name="secretVal" type="password" placeholder="Paste ' + esc(primaryKeyEnv) + ' (encrypted in vault.enc.json)" />' +
                  '<div class="actions">' +
                    '<button type="submit" class="primary" style="padding:5px 10px;font-size:12px;">Save to Vault</button>' +
                    (p.keysUrl ? '<a class="pill-link" href="' + esc(p.keysUrl) + '" target="_blank" rel="noopener" style="padding:5px 10px;font-size:12px;">Get Key ↗</a>' : '') +
                    (p.docsUrl ? '<a class="pill-link" href="' + esc(p.docsUrl) + '" target="_blank" rel="noopener" style="padding:5px 10px;font-size:12px;">Docs ↗</a>' : '') +
                  '</div>' +
                '</form>'
              ) : '<div class="sub muted">No API key required for this endpoint.</div>') +
            '</div>'
          ) : '';

          const oauthInfo = latestOAuthStatuses[p.id];
          const supportsOAuth = window.__nyxPlanSignIn === true && (p.id === 'github-copilot' || p.id === 'openai' || p.id === 'anthropic' || p.id === 'google');
          return '<div class="provider-card ' + (p.configured ? 'configured' : '') + '">' +
            '<div class="provider-head">' +
              '<div class="provider-meta">' +
                providerIconSvg(p.id, 30) +
                '<div style="min-width:0;">' +
                  '<div class="provider-name">' + esc(p.name) + '</div>' +
                  '<div class="sub mono" style="margin-top:1px;">' + esc(p.id) + ' · ' + esc(p.protocol) + (p.source === 'live' ? ' · live' : '') + '</div>' +
                '</div>' +
              '</div>' +
              '<div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">' +
                '<span class="badge ' + (p.configured ? 'ok' : '') + '">' + (p.configured ? 'Configured' : 'Setup') + '</span>' +
                (oauthInfo && oauthInfo.connected && oauthInfo.method !== 'api-key' ? '<span class="cap-pill free">OAuth · ' + esc(oauthInfo.autoRefresh ? 'auto' : oauthInfo.method) + '</span>' : '') +
                (p.flatRatePlan ? '<span class="cap-pill free">$0 Plan</span>' : '') +
              '</div>' +
            '</div>' +
            (p.note ? '<div class="provider-note">' + esc(p.note) + '</div>' : '') +
            '<div class="model-tags">' +
              models.slice(0, 5).map(m => '<span class="model-tag" title="' + esc(m.name) + '">' + esc(m.id) + '</span>').join('') +
              (models.length > 5 ? '<span class="model-tag">+' + (models.length - 5) + '</span>' : '') +
            '</div>' +
            (p.lastError ? '<div class="sub" style="color:var(--warn);">Last sync: ' + esc(p.lastError) + '</div>' : '') +
            '<div class="actions" style="justify-content:space-between;margin-top:auto;">' +
              '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
                '<button type="button" data-toggle-prov-drawer="' + esc(p.id) + '" style="padding:5px 10px;font-size:12px;">' + (isOpen ? 'Close' : 'Configure') + '</button>' +
                (supportsOAuth ? '<button type="button" class="primary" data-oauth-login="' + esc(p.id) + '" style="padding:5px 10px;font-size:12px;">🔐 OAuth 登录</button>' : '') +
                (p.supportsLiveModels ? '<button type="button" data-sync-provider="' + esc(p.id) + '" style="padding:5px 10px;font-size:12px;">Sync /models</button>' : '') +
              '</div>' +
              (p.isCustom ? '<button type="button" class="danger" data-action="router.removeProvider" data-id="' + esc(p.id) + '" style="padding:5px 9px;font-size:12px;">Remove</button>' : '') +
            '</div>' +
            drawerHtml +
          '</div>';
        }).join('');
      }

      function renderModelPickerList() {
        const listEl = document.getElementById('model-picker-list');
        if (!listEl) return;
        const q = (document.getElementById('model-picker-search')?.value || '').trim().toLowerCase();
        const rows = [];
        for (const p of latestCatalog) {
          for (const m of (p.models || [])) {
            const route = p.id + '/' + m.id;
            const isFree = p.flatRatePlan || (m.inputPerMillion === 0 && m.outputPerMillion === 0 && (p.category === 'local-gpu' || m.id.includes(':free')));
            if (modelPickerFilter === 'configured' && !p.configured) continue;
            if (modelPickerFilter === 'reasoning' && !m.reasoning) continue;
            if (modelPickerFilter === 'vision' && !m.vision) continue;
            if (modelPickerFilter === 'free' && !isFree) continue;
            if (q && !(route + ' ' + m.name + ' ' + p.name + ' ' + p.category).toLowerCase().includes(q)) continue;
            rows.push({ p, m, route, isFree });
          }
        }
        if (rows.length === 0 && modelPickerFilter === 'configured') {
          listEl.innerHTML = '<div class="muted sub" style="padding:18px;text-align:center;">No configured models matched. Switch to <strong>All Models</strong> to browse all 29+ presets.</div>';
          return;
        }
        if (rows.length === 0) {
          listEl.innerHTML = '<div class="muted sub" style="padding:18px;text-align:center;">No models match "' + esc(q) + '".</div>';
          return;
        }
        listEl.innerHTML = rows.slice(0, 120).map(({ p, m, route, isFree }) => {
          const priceStr = isFree ? '$0 Plan' : ('$' + m.inputPerMillion + ' / $' + m.outputPerMillion);
          return '<button type="button" class="picker-row" data-pick-route="' + esc(route) + '">' +
            '<div class="picker-left">' +
              providerIconSvg(p.id, 24) +
              '<div style="min-width:0;">' +
                '<div class="picker-title"><span>' + esc(m.name) + '</span>' +
                  (p.configured ? '<span class="cap-pill free">ready</span>' : '') +
                  (m.reasoning ? '<span class="cap-pill gold">think</span>' : '') +
                  (m.vision ? '<span class="cap-pill">vision</span>' : '') +
                '</div>' +
                '<div class="picker-id">' + esc(route) + '</div>' +
              '</div>' +
            '</div>' +
            '<div class="picker-right">' +
              '<span>' + esc(fmtCtx(m.contextWindow)) + '</span>' +
              '<span class="' + (isFree ? 'cap-pill free' : 'cap-pill') + '">' + esc(priceStr) + '</span>' +
            '</div>' +
          '</button>';
        }).join('');
      }

      window.__nyxOpenModelPicker = function(opts) {
        modelPickerCallback = opts && typeof opts.onSelect === 'function' ? opts.onSelect : null;
        const hasConfigured = latestCatalog.some(p => p.configured);
        modelPickerFilter = (opts && opts.filter) || (hasConfigured ? 'configured' : 'all');
        document.querySelectorAll('#model-picker-chips .chip-btn').forEach(btn => {
          btn.classList.toggle('active', btn.dataset.mpfilter === modelPickerFilter);
        });
        const modal = document.getElementById('model-picker-modal');
        const input = document.getElementById('model-picker-search');
        if (modal) modal.classList.add('open');
        if (input) { input.value = ''; setTimeout(() => input.focus(), 30); }
        renderModelPickerList();
      };

      function closeModelPicker() {
        const modal = document.getElementById('model-picker-modal');
        if (modal) modal.classList.remove('open');
      }

      document.getElementById('model-picker-close')?.addEventListener('click', closeModelPicker);
      document.getElementById('model-picker-modal')?.addEventListener('click', (ev) => {
        if (ev.target.id === 'model-picker-modal') closeModelPicker();
      });
      document.getElementById('model-picker-search')?.addEventListener('input', renderModelPickerList);
      document.getElementById('model-picker-chips')?.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-mpfilter]');
        if (!btn) return;
        modelPickerFilter = btn.dataset.mpfilter;
        document.querySelectorAll('#model-picker-chips .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
        renderModelPickerList();
      });
      document.getElementById('model-picker-list')?.addEventListener('click', (ev) => {
        const row = ev.target.closest('button[data-pick-route]');
        if (!row) return;
        const route = row.dataset.pickRoute;
        closeModelPicker();
        if (modelPickerCallback) modelPickerCallback(route);
      });

      document.getElementById('provider-cat-chips')?.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-pcat]');
        if (!btn) return;
        activeProviderCat = btn.dataset.pcat;
        document.querySelectorAll('#provider-cat-chips .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
        renderProviderCatalog(latestCatalog);
      });
      document.getElementById('provider-search-input')?.addEventListener('input', () => renderProviderCatalog(latestCatalog));
      document.getElementById('save-profile-toggle-btn')?.addEventListener('click', () => {
        const f = document.getElementById('save-profile-form');
        if (f) f.style.display = f.style.display === 'none' ? 'grid' : 'none';
      });
      document.getElementById('save-profile-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('router.saveProfile', { name: fd.get('name'), description: fd.get('description') || '' });
          ev.target.reset();
          ev.target.style.display = 'none';
          notify('Routing profile saved.');
          await load();
        } catch (err) { notify(err.message, true); }
      });
      document.getElementById('open-picker-from-models-btn')?.addEventListener('click', () => {
        window.__nyxOpenModelPicker({
          onSelect: (route) => {
            if (window.__nyxSetChatRoute) window.__nyxSetChatRoute(route);
            setTab('chat');
            notify('Selected ' + route + ' in Nyx Chat.');
          },
        });
      });
      document.getElementById('custom-provider-toggle-btn')?.addEventListener('click', () => {
        const card = document.getElementById('custom-provider-card');
        if (card) card.style.display = card.style.display === 'none' ? 'block' : 'none';
      });
      document.getElementById('custom-provider-cancel-btn')?.addEventListener('click', () => {
        const card = document.getElementById('custom-provider-card');
        if (card) card.style.display = 'none';
      });
      document.getElementById('custom-provider-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const models = String(fd.get('models') || '').split(',').map(s => s.trim()).filter(Boolean);
        try {
          await postAction('router.upsertProvider', {
            id: fd.get('providerId'),
            name: fd.get('name'),
            protocol: fd.get('protocol'),
            baseUrl: fd.get('baseUrl'),
            apiKeyEnv: fd.get('apiKeyEnv') || undefined,
            models,
            flatRatePlan: fd.get('flatRatePlan') === 'on',
          });
          ev.target.reset();
          document.getElementById('custom-provider-card').style.display = 'none';
          notify('Custom provider saved.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('provider-catalog-grid')?.addEventListener('click', async (ev) => {
        const oauthBtn = ev.target.closest('button[data-oauth-login]');
        if (oauthBtn) {
          openOAuthModal(oauthBtn.dataset.oauthLogin);
          return;
        }
        const tog = ev.target.closest('button[data-toggle-prov-drawer]');
        if (tog) {
          const id = tog.dataset.toggleProvDrawer;
          openProviderDrawerId = openProviderDrawerId === id ? null : id;
          renderProviderCatalog(latestCatalog);
          return;
        }
        const syncBtn = ev.target.closest('button[data-sync-provider]');
        if (syncBtn) {
          const id = syncBtn.dataset.syncProvider;
          syncBtn.textContent = 'Syncing...';
          syncBtn.disabled = true;
          try {
            const out = await postAction('models.syncLive', { providerId: id });
            const r = out.result || {};
            notify(id + ': ' + (r.source === 'live' ? ('synced ' + (r.models || []).length + ' live models') : ('preset fallback (' + (r.error || 'offline') + ')')));
            await load();
          } catch (err) {
            notify('Sync failed: ' + err.message, true);
          } finally {
            syncBtn.disabled = false;
            syncBtn.textContent = 'Sync /models';
          }
        }
      });

      document.getElementById('provider-catalog-grid')?.addEventListener('submit', async (ev) => {
        const form = ev.target.closest('form.prov-key-form');
        if (!form) return;
        ev.preventDefault();
        const keyEnv = form.dataset.keyEnv;
        const urlEnv = form.dataset.urlEnv;
        const card = form.closest('.provider-card');
        const regionSel = card ? card.querySelector('select.prov-region-sel') : null;
        const secretVal = String(form.secretVal.value || '').trim();
        try {
          if (regionSel && urlEnv) {
            await postAction('vault.set', { key: urlEnv, value: regionSel.value });
          }
          if (secretVal && keyEnv) {
            await postAction('vault.set', { key: keyEnv, value: secretVal });
          }
          form.reset();
          notify('Encrypted credentials saved for ' + form.dataset.provider + '.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      function stopCopilotPolling() {
        if (copilotPollTimer) {
          clearInterval(copilotPollTimer);
          copilotPollTimer = null;
        }
      }

      function closeOAuthModal() {
        stopCopilotPolling();
        document.getElementById('oauth-login-modal')?.classList.remove('open');
      }

      function openOAuthModal(providerId) {
        stopCopilotPolling();
        activeOAuthProvider = providerId || 'github-copilot';
        activeOAuthState = null;
        const modal = document.getElementById('oauth-login-modal');
        const title = document.getElementById('oauth-modal-title');
        const status = document.getElementById('oauth-modal-status');
        const copPane = document.getElementById('oauth-copilot-pane');
        const pkcePane = document.getElementById('oauth-pkce-pane');
        const codeBox = document.getElementById('oauth-copilot-code-box');
        const linkBox = document.getElementById('oauth-pkce-link-box');
        if (title) title.textContent = 'OAuth 订阅登录 · ' + activeOAuthProvider;
        if (status) status.textContent = '凭据通过 AES-256-GCM 加密写入本机 vault.enc.json，支持自动续期轮换。';
        if (codeBox) codeBox.style.display = 'none';
        if (linkBox) linkBox.style.display = 'none';
        if (copPane) copPane.style.display = activeOAuthProvider === 'github-copilot' ? 'flex' : 'none';
        if (pkcePane) pkcePane.style.display = activeOAuthProvider === 'github-copilot' ? 'none' : 'flex';
        if (modal) modal.classList.add('open');
      }
      window.__nyxOpenOAuthModal = openOAuthModal;

      window.__nyxUpdateOAuthStatuses = function(list) {
        latestOAuthStatuses = {};
        if (Array.isArray(list)) {
          for (const st of list) {
            if (st && st.providerId) latestOAuthStatuses[st.providerId] = st;
          }
        }
      };

      document.getElementById('oauth-modal-close')?.addEventListener('click', closeOAuthModal);
      document.getElementById('oauth-login-modal')?.addEventListener('click', (ev) => {
        if (ev.target.id === 'oauth-login-modal') closeOAuthModal();
      });

      document.getElementById('oauth-copilot-start-btn')?.addEventListener('click', async () => {
        const status = document.getElementById('oauth-modal-status');
        try {
          if (status) status.textContent = '正在向 GitHub 申请一次性设备码…';
          const out = await postAction('oauth.copilotStart', {});
          const r = out.result || {};
          const codeEl = document.getElementById('oauth-copilot-user-code');
          const linkEl = document.getElementById('oauth-copilot-link');
          const codeBox = document.getElementById('oauth-copilot-code-box');
          if (codeEl) codeEl.textContent = r.userCode || '----';
          if (linkEl && r.verificationUri) linkEl.href = r.verificationUri;
          if (codeBox) codeBox.style.display = 'block';
          if (status) status.textContent = '请在 GitHub 页面完成授权，正在自动轮询状态…';
          stopCopilotPolling();
          copilotPollTimer = setInterval(async () => {
            try {
              const pOut = await postAction('oauth.copilotPoll', { flowId: r.flowId });
              const pr = pOut.result || {};
              if (pr.status === 'authorized') {
                stopCopilotPolling();
                if (status) status.textContent = '授权成功！Copilot Token 已加密保存。';
                notify('GitHub Copilot OAuth 授权成功');
                await load();
              } else if (pr.status === 'expired' || pr.status === 'error') {
                stopCopilotPolling();
                if (status) status.textContent = '授权失败：' + (pr.error || pr.status);
              }
            } catch {}
          }, Math.max(3000, (r.intervalSec || 5) * 1000));
        } catch (err) {
          if (status) status.textContent = '启动失败：' + err.message;
          notify('Copilot OAuth 启动失败: ' + err.message, true);
        }
      });

      document.getElementById('oauth-copilot-copy-btn')?.addEventListener('click', () => {
        const code = document.getElementById('oauth-copilot-user-code')?.textContent || '';
        if (code && navigator.clipboard) {
          navigator.clipboard.writeText(code).then(() => notify('已复制设备码 ' + code)).catch(() => {});
        }
      });

      document.getElementById('oauth-pkce-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const status = document.getElementById('oauth-modal-status');
        try {
          const redirectUri = location.origin + base + '/api/oauth/callback';
          const out = await postAction('oauth.pkceStart', {
            providerId: activeOAuthProvider,
            clientId: fd.get('clientId'),
            clientSecret: fd.get('clientSecret') || undefined,
            scopes: fd.get('scopes') || undefined,
            redirectUri,
          });
          const r = out.result || {};
          activeOAuthState = r.state;
          const linkEl = document.getElementById('oauth-pkce-auth-link');
          const linkBox = document.getElementById('oauth-pkce-link-box');
          if (linkEl && r.authorizeUrl) linkEl.href = r.authorizeUrl;
          if (linkBox) linkBox.style.display = 'flex';
          if (linkBox) linkBox.style.flexDirection = 'column';
          if (status) status.textContent = 'PKCE S256 授权链接已生成（回调：' + redirectUri + '）。';
        } catch (err) {
          notify('生成 PKCE 失败: ' + err.message, true);
        }
      });

      document.getElementById('oauth-pkce-complete-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const status = document.getElementById('oauth-modal-status');
        if (!activeOAuthState) { notify('请先生成 PKCE 授权链接', true); return; }
        try {
          await postAction('oauth.pkceComplete', { state: activeOAuthState, code: fd.get('code') });
          if (status) status.textContent = 'Token 换取成功并已加密写入 Vault！';
          notify('OAuth PKCE 授权完成');
          await load();
        } catch (err) { notify('换取失败: ' + err.message, true); }
      });

      document.getElementById('oauth-refresh-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const status = document.getElementById('oauth-modal-status');
        try {
          await postAction('oauth.saveRefresh', {
            providerId: activeOAuthProvider,
            refreshToken: fd.get('refreshToken'),
            clientId: fd.get('clientId'),
            clientSecret: fd.get('clientSecret') || undefined,
          });
          if (status) status.textContent = 'Refresh Token 已保存并完成首次续期换取！';
          notify('已启用自动续期 Token');
          ev.target.reset();
          await load();
        } catch (err) { notify('保存失败: ' + err.message, true); }
      });
`
