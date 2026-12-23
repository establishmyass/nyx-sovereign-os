/**
 * Self-contained HTML/CSS/JS module for `Nyx Chat · 主权对话中枢`
 * featuring rich zero-dep Markdown rendering (GFM tables, headings, lists, code copy,
 * inline `/share/` artifact preview cards), Nyx avatar rows, collapsible tool pills,
 * searchable model picker trigger, reasoning effort control, and custom attachment chips.
 * @module @nyx-os/web/chat-ui
 */

import { NYX_CREST_SVG, NYX_MINI_AVATAR_SVG } from './brand-icons.ts'

export const CHAT_CSS = `
    .chat-layout {
      display: grid;
      grid-template-columns: 264px minmax(0, 1fr);
      gap: 14px;
      height: calc(100vh - 112px);
      min-height: 540px;
    }
    @media (max-width: 900px) {
      .chat-layout { grid-template-columns: 1fr; height: auto; }
    }
    .chat-sessions-card {
      display: flex;
      flex-direction: column;
      min-height: 0;
      padding: 13px;
    }
    .chat-sessions {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 4px;
      overflow-y: auto;
      padding-right: 2px;
    }
    .session-item {
      border: 1px solid transparent;
      background: transparent;
      border-radius: 10px;
      padding: 8px 10px;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      transition: background 0.14s, border-color 0.14s;
    }
    .session-item:hover { background: var(--surface-2); border-color: var(--border); }
    .session-item.active {
      border-color: var(--accent-line);
      background: var(--accent-soft);
    }
    .session-title {
      font-size: 12.5px;
      color: var(--text-soft);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .session-item.active .session-title { color: var(--text); font-weight: 560; }
    .chat-main {
      display: flex;
      flex-direction: column;
      min-height: 0;
      padding: 0;
      overflow: hidden;
    }
    .chat-topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      flex: none;
    }
    .chat-topbar-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .chat-topbar-title { font-size: 14px; font-weight: 620; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chat-thread {
      flex: 1;
      overflow-y: auto;
      padding: 20px 22px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      background: var(--stage-bg);
    }
    .chat-empty {
      margin: auto;
      max-width: 620px;
      width: 100%;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 14px;
      padding: 24px 12px;
    }
    .nyx-empty-crest {
      width: 62px;
      height: 62px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 18px;
      box-shadow: 0 0 0 1px var(--accent-line), 0 10px 30px rgba(229, 169, 60, 0.14);
      animation: nyxBreathe 4.2s ease-in-out infinite;
    }
    .nyx-empty-crest svg { width: 62px; height: 62px; display: block; }
    .chat-empty h3 { margin: 0; font-size: 20px; font-weight: 620; letter-spacing: -0.02em; color: var(--text); }
    .chat-empty p { margin: 0; font-size: 13px; color: var(--muted); max-width: 460px; line-height: 1.55; }
    .starter-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      width: 100%;
      margin-top: 4px;
    }
    @media (max-width: 640px) { .starter-grid { grid-template-columns: 1fr; } }
    .starter-card {
      text-align: left;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 13px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 4px;
      transition: border-color 0.16s, background 0.16s;
    }
    .starter-card:hover { border-color: var(--accent-line); background: var(--surface-2); }
    .starter-card strong { font-size: 12.5px; color: var(--text); }
    .starter-card span { font-size: 11.5px; color: var(--muted); line-height: 1.38; }

    /* Message rows */
    .msg-row { display: flex; flex-direction: column; gap: 6px; max-width: 840px; width: 100%; margin: 0 auto; }
    .msg-row.user { align-items: flex-end; }
    .msg-row.assistant { align-items: flex-start; }
    .msg-head { display: flex; align-items: center; gap: 7px; font-size: 11.5px; color: var(--muted); }
    .msg-avatar { width: 22px; height: 22px; flex: none; display: inline-flex; }
    .msg-avatar svg { width: 22px; height: 22px; border-radius: 7px; display: block; }
    .msg {
      border-radius: 14px;
      font-size: 13.5px;
      line-height: 1.62;
      word-break: break-word;
      user-select: text;
    }
    .msg.user {
      max-width: 82%;
      padding: 10px 14px;
      white-space: pre-wrap;
      background: var(--user-bubble);
      border: 1px solid var(--user-bubble-border);
      color: var(--text);
    }
    .msg.assistant {
      width: 100%;
      padding: 12px 15px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
    }
    details.tool-pill {
      max-width: 840px;
      width: 100%;
      margin: 0 auto;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      font-size: 11.5px;
      overflow: hidden;
    }
    details.tool-pill.ok { border-color: rgba(52, 211, 153, 0.28); }
    details.tool-pill.blocked { border-color: rgba(248, 113, 113, 0.5); }
    details.tool-pill summary {
      cursor: pointer;
      padding: 7px 11px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-family: var(--mono);
      color: var(--text-soft);
      list-style: none;
    }
    details.tool-pill summary::-webkit-details-marker { display: none; }
    details.tool-pill pre {
      margin: 0;
      padding: 9px 11px;
      border-top: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11px;
      white-space: pre-wrap;
      color: var(--muted);
      max-height: 220px;
      overflow: auto;
      background: var(--code-bg);
    }
    details.think {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 9px;
      overflow: hidden;
    }
    details.think summary {
      cursor: pointer;
      font-weight: 560;
      color: var(--accent-ink);
      padding: 6px 10px;
    }
    details.think .think-body {
      padding: 8px 10px;
      border-top: 1px solid var(--border);
      white-space: pre-wrap;
      font-family: var(--mono);
      font-size: 11.5px;
      max-height: 200px;
      overflow-y: auto;
    }

    /* Rich Zero-Dep Markdown inside assistant bubbles */
    .md-body p { margin: 0 0 8px; }
    .md-body p:last-child { margin-bottom: 0; }
    .md-body h1, .md-body h2, .md-body h3, .md-body h4 {
      margin: 12px 0 6px;
      font-weight: 640;
      letter-spacing: -0.015em;
      color: var(--text);
    }
    .md-body h1 { font-size: 17px; }
    .md-body h2 { font-size: 15px; }
    .md-body h3, .md-body h4 { font-size: 13.8px; }
    .md-body ul, .md-body ol { margin: 6px 0 10px 20px; padding: 0; }
    .md-body li { margin: 3px 0; }
    .md-body blockquote {
      margin: 8px 0;
      padding: 6px 12px;
      border-left: 2.5px solid var(--accent);
      background: var(--surface-2);
      color: var(--text-soft);
      border-radius: 0 8px 8px 0;
    }
    .md-body hr { border: 0; border-top: 1px solid var(--border); margin: 12px 0; }
    .md-body code.inl {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 1px 5px;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--accent-ink);
    }
    .code-wrap {
      margin: 9px 0;
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      background: var(--code-bg);
    }
    .code-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 10px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
    }
    .code-wrap pre.code-blk {
      margin: 0;
      padding: 10px 12px;
      overflow-x: auto;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.5;
      white-space: pre;
      color: var(--text);
    }
    .md-table-wrap { overflow-x: auto; margin: 9px 0; border: 1px solid var(--border); border-radius: 10px; }
    .md-body table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    .md-body th, .md-body td {
      padding: 7px 11px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      font-variant-numeric: tabular-nums;
    }
    .md-body th { background: var(--surface-2); font-weight: 600; color: var(--text); }
    .md-body tr:last-child td { border-bottom: 0; }
    .share-card {
      margin: 10px 0 4px;
      padding: 10px 12px;
      border-radius: 11px;
      background: var(--surface-2);
      border: 1px solid var(--accent-line);
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
    }
    .share-card-info { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
    .share-card-path { font-family: var(--mono); font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* Unified Composer Dock */
    .composer-dock {
      border-top: 1px solid var(--border);
      background: var(--surface);
      padding: 11px 16px 13px;
      flex: none;
    }
    .composer-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 7px;
      margin-bottom: 8px;
    }
    .composer-controls select {
      width: auto;
      padding: 5px 9px;
      font-size: 12px;
      border-radius: 8px;
      background: var(--surface-2);
    }
    .model-trigger-btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 10px;
      border-radius: 8px;
      font-size: 12px;
      font-family: var(--mono);
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
      max-width: 300px;
      cursor: pointer;
    }
    .model-trigger-btn:hover { border-color: var(--accent-line); }
    .model-trigger-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .attach-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      background: var(--accent-soft);
      border: 1px solid var(--accent-line);
      color: var(--accent-ink);
      margin-bottom: 6px;
    }
    .composer-box {
      display: flex;
      flex-direction: column;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      border-radius: 13px;
      padding: 8px 10px 8px 12px;
      transition: border-color 0.16s;
    }
    .composer-box:focus-within { border-color: var(--accent); }
    .composer-box textarea {
      border: 0;
      background: transparent;
      padding: 2px 0 6px;
      min-height: 44px;
      max-height: 180px;
      resize: none;
      outline: none;
      font-size: 13.5px;
      line-height: 1.48;
      box-shadow: none;
    }
    .composer-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
`

export const CHAT_TAB_HTML = `
    <section id="tab-chat" class="panel active">
      <div class="chat-layout">
        <div class="card chat-sessions-card">
          <div class="item-head" style="margin-bottom:9px;">
            <strong style="font-size:13px;">Conversations</strong>
            <button type="button" class="primary" id="chat-new-btn" style="padding:4px 10px;font-size:12px;">+ New</button>
          </div>
          <input id="chat-search-input" placeholder="Search chats (FTS5)..." style="margin-bottom:8px;padding:6px 10px;font-size:12px;" />
          <div id="chat-search-results" class="list" style="margin-bottom:8px;"></div>
          <div class="chat-sessions" id="chat-session-list">
            <div class="muted sub">No conversations yet.</div>
          </div>
        </div>

        <div class="card chat-main">
          <div class="chat-topbar">
            <div class="chat-topbar-left">
              <span class="msg-avatar">${NYX_MINI_AVATAR_SVG}</span>
              <strong class="chat-topbar-title" id="chat-session-title">Nyx Chat · 主权对话中枢</strong>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex:none;">
              <span class="badge ok mono" id="chat-route-badge">ready</span>
            </div>
          </div>

          <div class="chat-thread" id="chat-thread">
            <div class="chat-empty">
              <span class="nyx-empty-crest">${NYX_CREST_SVG}</span>
              <h3>我在，今天想一起拆解什么？</h3>
              <p>Running sovereignly on your private server with 94 native weapons, live Markdown &amp; artifact preview, and 29+ Magpie-aligned model presets.</p>
              <div class="starter-grid">
                <button type="button" class="starter-card" data-starter="检查一下你的身体状态、内存磁盘、Pulse 队列和已配置的模型厂商。">
                  <strong>🩺 Sovereign Health Check</strong>
                  <span>Inspect RAM, disk, Pulse digest, and active providers</span>
                </button>
                <button type="button" class="starter-card" data-starter="帮我用 browser_cdp 打开一个网页并截图分析，再总结关键内容。">
                  <strong>🌐 Browse &amp; Snapshot</strong>
                  <span>Drive headless Chrome via CDP with Set-of-Mark vision</span>
                </button>
                <button type="button" class="starter-card" data-starter="用 data_query 做一段数据 SQL 聚合，并发布一份签名 HTML 看板给我预览。">
                  <strong>✦ Build Signed Dashboard</strong>
                  <span>Run zero-dep SQL analytics &amp; preview interactive HTML</span>
                </button>
                <button type="button" class="starter-card" data-starter="对比你当前角色矩阵里的路由方案，给我推荐一个最省钱且最强力的模型组合。">
                  <strong>🧭 Optimize Model Routing</strong>
                  <span>Audit 5-Crown, Magpie Pool &amp; DeepSeek routing profiles</span>
                </button>
              </div>
            </div>
          </div>

          <div class="composer-dock">
            <div class="composer-controls">
              <select id="chat-role-select" title="Cognitive Role">
                <option value="coordinator">coordinator</option>
                <option value="architect">architect</option>
                <option value="coder">coder</option>
                <option value="researcher">researcher</option>
                <option value="vision-gui">vision-gui</option>
                <option value="companion">companion</option>
                <option value="heartbeat-daemon">heartbeat-daemon</option>
                <option value="private-local">private-local</option>
              </select>
              <button type="button" class="model-trigger-btn" id="chat-model-picker-btn" title="Pick model override (⌘M)">
                <span id="chat-model-picker-icon"></span>
                <span class="model-trigger-label" id="chat-model-picker-label">Auto by Role</span>
              </button>
              <button type="button" id="chat-route-clear-btn" title="Clear model override" style="display:none;padding:4px 8px;font-size:11px;">×</button>
              <input id="chat-route-override" type="hidden" value="" />
              <select id="chat-effort-select" title="Reasoning Effort">
                <option value="">Effort: Auto</option>
                <option value="low">Effort: Low</option>
                <option value="medium">Effort: Medium</option>
                <option value="high">Effort: High</option>
                <option value="max">Effort: Max</option>
              </select>
              <select id="chat-teammate-id" title="Persona / Teammate">
                <option value="">Persona: Nyx</option>
              </select>
            </div>

            <div id="chat-attach-chip-wrap"></div>
            <input type="file" id="chat-attachment" accept="image/*,audio/*,application/pdf" hidden />

            <form id="chat-form" class="composer-box">
              <textarea id="chat-input" placeholder="Message Nyx… (Enter to send, Shift+Enter for newline, ⌘M to pick model)" rows="2"></textarea>
              <div class="composer-foot">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <button type="button" id="chat-attach-btn" style="padding:4px 10px;font-size:12px;">+ Attach</button>
                  <button type="button" id="chat-voice-btn" style="padding:4px 10px;font-size:12px;">Voice Turn</button>
                  <span class="sub muted mono" id="chat-status" style="margin:0 4px;">idle</span>
                </div>
                <div style="display:flex;align-items:center;gap:7px;">
                  <button type="button" class="danger" id="chat-stop-btn" style="padding:5px 10px;font-size:12px;">Hard Stop</button>
                  <button type="submit" class="primary" id="chat-send-btn" style="padding:5px 14px;font-size:12.5px;font-weight:600;">Send ↵</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>
    </section>
`

export const CHAT_SCRIPT = `
      const NYX_MINI_SVG = ${JSON.stringify(NYX_MINI_AVATAR_SVG)};
      const NYX_EMPTY_HTML = document.getElementById('chat-thread')?.innerHTML || '';
      let activeSessionId = null;
      let chatBusy = false;
      let voiceRec = null;
      let voiceChunks = [];
      let voiceSearchTimer = null;
      let pendingAttachment = null;

      function updateChatModelTrigger() {
        const val = (document.getElementById('chat-route-override')?.value || '').trim();
        const label = document.getElementById('chat-model-picker-label');
        const icon = document.getElementById('chat-model-picker-icon');
        const clr = document.getElementById('chat-route-clear-btn');
        if (!label || !icon) return;
        if (val) {
          const prov = val.includes('/') ? val.split('/')[0] : 'deepseek';
          icon.innerHTML = providerIconSvg(prov, 16);
          label.textContent = val;
          if (clr) clr.style.display = 'inline-block';
        } else {
          icon.innerHTML = '<span style="color:var(--accent);font-size:12px;">✦</span>';
          label.textContent = 'Auto by Role';
          if (clr) clr.style.display = 'none';
        }
      }
      window.__nyxSetChatRoute = function(route) {
        const input = document.getElementById('chat-route-override');
        if (input) input.value = route || '';
        updateChatModelTrigger();
      };
      updateChatModelTrigger();

      document.getElementById('chat-model-picker-btn')?.addEventListener('click', () => {
        if (window.__nyxOpenModelPicker) {
          window.__nyxOpenModelPicker({
            onSelect: (route) => {
              window.__nyxSetChatRoute(route);
              notify('Model override set: ' + route);
            },
          });
        }
      });
      document.getElementById('chat-route-clear-btn')?.addEventListener('click', () => {
        window.__nyxSetChatRoute('');
      });

      function renderInlineMd(escaped) {
        let s = escaped;
        s = s.replace(/\`([^\`\\n]+)\`/g, '<code class="inl">$1</code>');
        s = s.replace(/\\*\\*([^\\*\\n]+)\\*\\*/g, '<strong>$1</strong>');
        s = s.replace(/(^|[\\s(>])\\*([^\\*\\n]+)\\*(?=[\\s)<.,!?;:]|$)/g, '$1<em>$2</em>');
        s = s.replace(/(\\/share\\/art_[a-zA-Z0-9_-]+\\?exp=\\d+&amp;sig=[a-f0-9]+)/g, (match) => {
          const decoded = match.replace(/&amp;/g, '&');
          return '</span><div class="share-card"><div class="share-card-info"><span style="color:var(--accent);">✦</span><span class="share-card-path">' +
            esc(decoded) + '</span></div><div class="actions" style="margin:0;">' +
            '<button type="button" class="primary" data-preview-share="' + esc(decoded) + '" style="padding:3px 9px;font-size:11.5px;">Preview Inline</button>' +
            '<a class="pill-link" href="' + esc(decoded) + '" target="_blank" rel="noopener" style="padding:3px 9px;font-size:11.5px;">Open ↗</a></div></div><span>';
        });
        return s;
      }

      function formatMsgHtml(raw) {
        const src = String(raw || '').replace(/\\r\\n/g, '\\n');
        const codeBlocks = [];
        const withPlaceholders = src.replace(/\`\`\`([a-zA-Z0-9_+-]*)\\n([\\s\\S]*?)\`\`\`/g, (_m, lang, code) => {
          const idx = codeBlocks.length;
          codeBlocks.push({ lang: lang || 'text', code: code.replace(/\\n$/, '') });
          return '\\n@@NYX_CODE_' + idx + '@@\\n';
        });
        const lines = withPlaceholders.split('\\n');
        const out = [];
        let i = 0;
        while (i < lines.length) {
          const line = lines[i];
          const trimmed = line.trim();
          const codeMatch = /^@@NYX_CODE_(\\d+)@@$/.exec(trimmed);
          if (codeMatch) {
            const cb = codeBlocks[Number(codeMatch[1])];
            out.push(
              '<div class="code-wrap"><div class="code-head"><span>' + esc(cb.lang) +
              '</span><button type="button" data-copy-code="1" style="padding:2px 8px;font-size:10.5px;">Copy</button></div>' +
              '<pre class="code-blk">' + esc(cb.code) + '</pre></div>'
            );
            i += 1;
            continue;
          }
          if (!trimmed) { i += 1; continue; }
          if (/^(-{3,}|\\*{3,})$/.test(trimmed)) { out.push('<hr />'); i += 1; continue; }
          const hMatch = /^(#{1,4})\\s+(.*)$/.exec(trimmed);
          if (hMatch) {
            const lvl = hMatch[1].length;
            out.push('<h' + lvl + '>' + renderInlineMd(esc(hMatch[2])) + '</h' + lvl + '>');
            i += 1;
            continue;
          }
          if (trimmed.includes('|') && i + 1 < lines.length && /^\\|?\\s*:?-+:?\\s*(\\|\\s*:?-+:?\\s*)+\\|?$/.test(lines[i + 1].trim())) {
            const splitRow = (r) => r.trim().replace(/^\\|/, '').replace(/\\|$/, '').split('|').map(c => c.trim());
            const headers = splitRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('@@NYX_CODE_')) {
              rows.push(splitRow(lines[i]));
              i += 1;
            }
            out.push(
              '<div class="md-table-wrap"><table><thead><tr>' +
              headers.map(h => '<th>' + renderInlineMd(esc(h)) + '</th>').join('') +
              '</tr></thead><tbody>' +
              rows.map(r => '<tr>' + headers.map((_h, ci) => '<td>' + renderInlineMd(esc(r[ci] || '')) + '</td>').join('') + '</tr>').join('') +
              '</tbody></table></div>'
            );
            continue;
          }
          if (trimmed.startsWith('>')) {
            const qLines = [];
            while (i < lines.length && lines[i].trim().startsWith('>')) {
              qLines.push(lines[i].trim().replace(/^>\\s?/, ''));
              i += 1;
            }
            out.push('<blockquote>' + qLines.map(ql => renderInlineMd(esc(ql))).join('<br />') + '</blockquote>');
            continue;
          }
          if (/^[-*]\\s+/.test(trimmed)) {
            const items = [];
            while (i < lines.length && /^[-*]\\s+/.test(lines[i].trim())) {
              items.push('<li>' + renderInlineMd(esc(lines[i].trim().replace(/^[-*]\\s+/, ''))) + '</li>');
              i += 1;
            }
            out.push('<ul>' + items.join('') + '</ul>');
            continue;
          }
          if (/^\\d+\\.\\s+/.test(trimmed)) {
            const items = [];
            while (i < lines.length && /^\\d+\\.\\s+/.test(lines[i].trim())) {
              items.push('<li>' + renderInlineMd(esc(lines[i].trim().replace(/^\\d+\\.\\s+/, ''))) + '</li>');
              i += 1;
            }
            out.push('<ol>' + items.join('') + '</ol>');
            continue;
          }
          const pLines = [];
          while (
            i < lines.length &&
            lines[i].trim() &&
            !/^@@NYX_CODE_\\d+@@$/.test(lines[i].trim()) &&
            !/^(#{1,4}\\s+|[-*]\\s+|\\d+\\.\\s+|>|-{3,}$|\\*{3,}$)/.test(lines[i].trim())
          ) {
            if (lines[i].trim().includes('|') && i + 1 < lines.length && /^\\|?\\s*:?-+:?\\s*(\\|\\s*:?-+:?\\s*)+\\|?$/.test(lines[i + 1].trim())) break;
            pLines.push(lines[i]);
            i += 1;
          }
          out.push('<p>' + pLines.map(pl => renderInlineMd(esc(pl))).join('<br />') + '</p>');
        }
        return '<div class="md-body">' + out.join('') + '</div>';
      }

      function createToolPillHtml(name, statusLabel, bodyText, isBlocked) {
        const cls = isBlocked ? 'blocked' : (statusLabel === 'OK' ? 'ok' : '');
        return '<details class="tool-pill ' + cls + '">' +
          '<summary><span>' + (isBlocked ? '⊘ ' : (statusLabel === 'OK' ? '✓ ' : '⋯ ')) +
          '<strong>' + esc(name) + '</strong></span>' +
          '<span class="badge ' + (isBlocked ? 'danger' : (statusLabel === 'OK' ? 'ok' : 'warn')) + '">' + esc(statusLabel) + '</span></summary>' +
          '<pre>' + esc(String(bodyText || '').slice(0, 2000)) + '</pre></details>';
      }

      function clearEmptyIfPresent() {
        const thread = document.getElementById('chat-thread');
        if (thread && thread.querySelector('.chat-empty')) thread.innerHTML = '';
        return thread;
      }

      document.getElementById('chat-thread')?.addEventListener('click', (ev) => {
        const starter = ev.target.closest('button[data-starter]');
        if (starter) {
          const inp = document.getElementById('chat-input');
          if (inp) { inp.value = starter.dataset.starter; document.getElementById('chat-form').requestSubmit(); }
          return;
        }
        const copyBtn = ev.target.closest('button[data-copy-code]');
        if (copyBtn) {
          const pre = copyBtn.closest('.code-wrap')?.querySelector('pre');
          if (pre && navigator.clipboard) {
            navigator.clipboard.writeText(pre.textContent || '').then(() => {
              copyBtn.textContent = 'Copied';
              setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
            }).catch(() => {});
          }
          return;
        }
        const prevBtn = ev.target.closest('button[data-preview-share]');
        if (prevBtn && window.__nyxOpenArtifactPreview) {
          window.__nyxOpenArtifactPreview(prevBtn.dataset.previewShare, 'Signed Artifact Preview');
        }
      });

      const chatInputEl = document.getElementById('chat-input');
      chatInputEl?.addEventListener('input', () => {
        chatInputEl.style.height = 'auto';
        chatInputEl.style.height = Math.min(180, Math.max(44, chatInputEl.scrollHeight)) + 'px';
      });

      document.getElementById('chat-attach-btn')?.addEventListener('click', () => {
        document.getElementById('chat-attachment')?.click();
      });
      document.getElementById('chat-attachment')?.addEventListener('change', (ev) => {
        const file = ev.target.files && ev.target.files[0];
        const wrap = document.getElementById('chat-attach-chip-wrap');
        if (!file) { pendingAttachment = null; if (wrap) wrap.innerHTML = ''; return; }
        pendingAttachment = file;
        if (wrap) {
          wrap.innerHTML = '<span class="attach-chip">📎 ' + esc(file.name) +
            ' <button type="button" id="chat-attach-clear" style="border:0;background:transparent;padding:0 2px;cursor:pointer;color:inherit;">×</button></span>';
          document.getElementById('chat-attach-clear')?.addEventListener('click', () => {
            pendingAttachment = null;
            document.getElementById('chat-attachment').value = '';
            wrap.innerHTML = '';
          });
        }
      });

      window.__nyxUpdateTeammateSelect = function(list) {
        const sel = document.getElementById('chat-teammate-id');
        if (!sel) return;
        const prev = sel.value;
        const items = Array.isArray(list) ? list : [];
        sel.innerHTML = '<option value="">Persona: Nyx</option>' + items.map(t =>
          '<option value="' + esc(t.id) + '">' + esc(t.name) + ' (' + esc(t.role) + ')</option>'
        ).join('');
        if (prev && items.some(t => t.id === prev)) sel.value = prev;
      };

      async function loadSessions() {
        try {
          const res = await fetch(base + '/api/sessions');
          if (!res.ok) return;
          const data = await res.json();
          const list = Array.isArray(data.sessions) ? data.sessions : [];
          const el = document.getElementById('chat-session-list');
          if (!el) return;
          if (list.length === 0) {
            el.innerHTML = '<div class="muted sub" style="padding:6px;">No conversations yet.</div>';
            return;
          }
          el.innerHTML = list.map(s =>
            '<div class="session-item ' + (s.id === activeSessionId ? 'active' : '') + '" data-session-id="' + esc(s.id) + '">' +
              '<span class="session-title">' + esc(s.title) + '</span>' +
              '<button type="button" class="ghost-del" data-delete-session="' + esc(s.id) + '" title="Delete">×</button>' +
            '</div>'
          ).join('');
        } catch {}
      }

      async function openSession(sessionId) {
        activeSessionId = sessionId;
        const thread = document.getElementById('chat-thread');
        try {
          const res = await fetch(base + '/api/sessions/messages?sessionId=' + encodeURIComponent(sessionId));
          if (!res.ok) return;
          const data = await res.json();
          const msgs = Array.isArray(data.messages) ? data.messages : [];
          thread.innerHTML = msgs.map(m => {
            if (m.role === 'tool') {
              const blocked = String(m.content || '').includes('Sentinel blocked');
              return createToolPillHtml(m.toolName || 'tool', blocked ? 'BLOCKED' : 'OK', m.content || '', blocked);
            }
            if (m.role === 'user') {
              return '<div class="msg-row user"><div class="msg user">' + esc(m.content || '') + '</div></div>';
            }
            const thinkHtml = m.thinking ? '<details class="think"><summary>Reasoning trace</summary><div class="think-body">' + esc(m.thinking) + '</div></details>' : '';
            return '<div class="msg-row assistant">' +
              '<div class="msg-head"><span class="msg-avatar">' + NYX_MINI_SVG + '</span><strong>Nyx</strong>' +
              (m.routeUsed ? '<span class="badge">' + esc(m.routeUsed) + '</span>' : '') + '</div>' +
              '<div class="msg assistant">' + thinkHtml + formatMsgHtml(m.content || '') + '</div></div>';
          }).join('') || NYX_EMPTY_HTML;
          thread.scrollTop = thread.scrollHeight;
          await loadSessions();
        } catch (err) {
          notify('Failed to open session: ' + err.message, true);
        }
      }

      const searchInputEl = document.getElementById('chat-search-input');
      const searchResultsEl = document.getElementById('chat-search-results');
      if (searchInputEl && searchResultsEl) {
        searchInputEl.addEventListener('input', () => {
          clearTimeout(voiceSearchTimer);
          const q = searchInputEl.value.trim();
          if (!q) { searchResultsEl.innerHTML = ''; return; }
          voiceSearchTimer = setTimeout(async () => {
            try {
              const res = await fetch(base + '/api/sessions/search?q=' + encodeURIComponent(q));
              if (!res.ok) return;
              const data = await res.json();
              const hits = Array.isArray(data.hits) ? data.hits : [];
              searchResultsEl.innerHTML = hits.length === 0
                ? '<div class="sub muted">No matches.</div>'
                : hits.slice(0, 8).map(h =>
                  '<div class="session-item" data-search-session="' + esc(h.sessionId) + '">' +
                    '<span class="sub" style="font-size:11.5px;">' + esc(h.snippet || h.sessionId) + '</span>' +
                  '</div>'
                ).join('');
            } catch {}
          }, 250);
        });
        searchResultsEl.addEventListener('click', async (ev) => {
          const row = ev.target.closest('[data-search-session]');
          if (row) await openSession(row.dataset.searchSession);
        });
      }

      document.getElementById('chat-new-btn')?.addEventListener('click', () => {
        activeSessionId = null;
        const thread = document.getElementById('chat-thread');
        if (thread) thread.innerHTML = NYX_EMPTY_HTML;
        document.getElementById('chat-session-title').textContent = 'Nyx Chat · New Session';
        loadSessions();
      });

      document.getElementById('chat-session-list')?.addEventListener('click', async (ev) => {
        const delBtn = ev.target.closest('button[data-delete-session]');
        if (delBtn) {
          ev.stopPropagation();
          const id = delBtn.dataset.deleteSession;
          await fetch(base + '/api/sessions?id=' + encodeURIComponent(id), { method: 'DELETE' });
          if (activeSessionId === id) {
            activeSessionId = null;
            document.getElementById('chat-thread').innerHTML = NYX_EMPTY_HTML;
          }
          await loadSessions();
          return;
        }
        const row = ev.target.closest('.session-item[data-session-id]');
        if (row) {
          document.getElementById('chat-session-title').textContent = row.querySelector('.session-title').textContent;
          await openSession(row.dataset.sessionId);
        }
      });

      chatInputEl?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          document.getElementById('chat-form').requestSubmit();
        }
      });

      document.getElementById('chat-stop-btn')?.addEventListener('click', async () => {
        if (!activeSessionId) { notify('No active session to stop.'); return; }
        await fetch(base + '/api/chat/stop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: activeSessionId }),
        });
        document.getElementById('chat-status').textContent = 'stopped';
        chatBusy = false;
      });

      const voiceBtn = document.getElementById('chat-voice-btn');
      if (voiceBtn) {
        voiceBtn.addEventListener('click', async () => {
          if (voiceRec && voiceRec.state === 'recording') {
            voiceRec.stop();
            voiceBtn.textContent = 'Voice Turn';
            voiceBtn.classList.remove('warn');
            return;
          }
          if (!navigator.mediaDevices || !window.MediaRecorder) {
            notify('Browser audio recording unavailable.', true);
            return;
          }
          try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            voiceChunks = [];
            voiceRec = new MediaRecorder(stream);
            voiceRec.ondataavailable = (e) => { if (e.data && e.data.size > 0) voiceChunks.push(e.data); };
            voiceRec.onstop = async () => {
              stream.getTracks().forEach(t => t.stop());
              const blob = new Blob(voiceChunks, { type: voiceRec.mimeType || 'audio/webm' });
              const b64 = await new Promise((resolve) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
                reader.readAsDataURL(blob);
              });
              document.getElementById('chat-status').textContent = 'transcribing...';
              try {
                const res = await fetch(base + '/api/voice/turn', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    audioBase64: b64,
                    mimeType: blob.type || 'audio/webm',
                    ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                    role: document.getElementById('chat-role-select').value,
                    synthesizeReply: true,
                  }),
                });
                const data = await res.json();
                if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
                activeSessionId = data.sessionId;
                const thread = clearEmptyIfPresent();
                const uRow = document.createElement('div');
                uRow.className = 'msg-row user';
                uRow.innerHTML = '<div class="msg user">[Voice] ' + esc(data.transcript) + '</div>';
                const aRow = document.createElement('div');
                aRow.className = 'msg-row assistant';
                aRow.innerHTML = '<div class="msg-head"><span class="msg-avatar">' + NYX_MINI_SVG + '</span><strong>Nyx</strong></div>' +
                  '<div class="msg assistant">' + formatMsgHtml(data.text) + '</div>';
                thread.appendChild(uRow);
                thread.appendChild(aRow);
                thread.scrollTop = thread.scrollHeight;
                if (data.replyAudio && data.replyAudio.dataBase64) {
                  new Audio('data:' + data.replyAudio.mimeType + ';base64,' + data.replyAudio.dataBase64).play().catch(() => {});
                }
                document.getElementById('chat-status').textContent = 'voice done';
                await loadSessions();
              } catch (err) {
                notify('Voice turn failed: ' + err.message, true);
                document.getElementById('chat-status').textContent = 'error';
              }
            };
            voiceRec.start();
            voiceBtn.textContent = 'Stop & Send';
            voiceBtn.classList.add('warn');
          } catch (err) {
            notify('Mic access denied: ' + err.message, true);
          }
        });
      }

      document.getElementById('chat-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (chatBusy) return;
        const inputEl = document.getElementById('chat-input');
        const message = inputEl.value.trim();
        if (!message) return;
        inputEl.value = '';
        inputEl.style.height = '44px';
        chatBusy = true;
        const statusEl = document.getElementById('chat-status');
        const routeBadge = document.getElementById('chat-route-badge');
        const thread = clearEmptyIfPresent();

        const attachments = [];
        if (pendingAttachment) {
          const f = pendingAttachment;
          const b64 = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
            reader.readAsDataURL(f);
          });
          const mime = f.type || 'application/octet-stream';
          const kind = mime.startsWith('image/') ? 'image' : (mime.startsWith('audio/') ? 'audio' : 'document');
          attachments.push({ kind, mimeType: mime, dataBase64: b64, filename: f.name });
          pendingAttachment = null;
          document.getElementById('chat-attachment').value = '';
          const wrap = document.getElementById('chat-attach-chip-wrap');
          if (wrap) wrap.innerHTML = '';
        }

        const userRow = document.createElement('div');
        userRow.className = 'msg-row user';
        const userDiv = document.createElement('div');
        userDiv.className = 'msg user';
        userDiv.textContent = attachments.length ? message + ' [' + attachments[0].kind + ' attached]' : message;
        userRow.appendChild(userDiv);
        thread.appendChild(userRow);

        const asstRow = document.createElement('div');
        asstRow.className = 'msg-row assistant';
        asstRow.innerHTML = '<div class="msg-head"><span class="msg-avatar">' + NYX_MINI_SVG + '</span><strong>Nyx</strong><span class="badge" data-role-pill>streaming</span></div>';
        const asstDiv = document.createElement('div');
        asstDiv.className = 'msg assistant';
        const thinkDetails = document.createElement('details');
        thinkDetails.className = 'think';
        thinkDetails.style.display = 'none';
        const thinkSum = document.createElement('summary');
        thinkSum.textContent = 'Reasoning trace';
        const thinkBody = document.createElement('div');
        thinkBody.className = 'think-body';
        thinkDetails.appendChild(thinkSum);
        thinkDetails.appendChild(thinkBody);
        const textSpan = document.createElement('div');
        asstDiv.appendChild(thinkDetails);
        asstDiv.appendChild(textSpan);
        asstRow.appendChild(asstDiv);
        thread.appendChild(asstRow);
        thread.scrollTop = thread.scrollHeight;

        const role = document.getElementById('chat-role-select').value;
        const routeOverride = (document.getElementById('chat-route-override').value || '').trim();
        const reasoningEffort = (document.getElementById('chat-effort-select')?.value || '').trim();
        const teammateId = (document.getElementById('chat-teammate-id')?.value || '').trim();
        statusEl.textContent = 'streaming...';
        let rawAssistantText = '';

        try {
          const res = await fetch(base + '/api/chat/stream', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...(activeSessionId ? { sessionId: activeSessionId } : {}),
              message,
              role,
              ...(routeOverride ? { routeOverride } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(teammateId ? { teammateId } : {}),
              ...(attachments.length ? { attachments } : {}),
            }),
          });
          if (!res.ok || !res.body) {
            const errTxt = await res.text();
            throw new Error(errTxt || ('HTTP ' + res.status));
          }
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          let curEvent = 'message';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\\n\\n')) >= 0) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let dataLine = '';
              for (const line of block.split('\\n')) {
                if (line.startsWith('event:')) curEvent = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
              }
              if (!dataLine) continue;
              const payload = JSON.parse(dataLine);
              if (curEvent === 'session') {
                activeSessionId = payload.sessionId;
                routeBadge.textContent = payload.route;
                const pill = asstRow.querySelector('[data-role-pill]');
                if (pill) pill.textContent = payload.route;
              } else if (curEvent === 'thinking-delta') {
                thinkDetails.style.display = 'block';
                thinkBody.textContent += payload.delta;
              } else if (curEvent === 'text-delta') {
                rawAssistantText += payload.delta;
                textSpan.textContent = rawAssistantText;
              } else if (curEvent === 'tool-start') {
                const holder = document.createElement('div');
                holder.id = 'tc-' + payload.call.id;
                holder.innerHTML = createToolPillHtml(payload.call.name, 'RUNNING', JSON.stringify(payload.call.arguments, null, 2), false);
                thread.insertBefore(holder, asstRow);
              } else if (curEvent === 'tool-end') {
                const holder = document.getElementById('tc-' + payload.call.id) || document.createElement('div');
                const st = payload.blocked ? 'BLOCKED' : (payload.ok ? 'OK' : 'ERR');
                holder.innerHTML = createToolPillHtml(payload.call.name, st, payload.output || '', payload.blocked || !payload.ok);
                if (!holder.parentNode) thread.insertBefore(holder, asstRow);
              } else if (curEvent === 'done') {
                textSpan.innerHTML = formatMsgHtml(rawAssistantText);
                routeBadge.textContent = payload.routeUsed;
                const pill = asstRow.querySelector('[data-role-pill]');
                if (pill) pill.textContent = payload.routeUsed;
                statusEl.textContent = 'done (' + payload.steps + ' step)';
              } else if (curEvent === 'error') {
                textSpan.textContent += '\\n[Error: ' + payload.error + ']';
                statusEl.textContent = 'error';
              }
              thread.scrollTop = thread.scrollHeight;
            }
          }
          await loadSessions();
        } catch (err) {
          textSpan.textContent = '[Stream error: ' + err.message + ']';
          statusEl.textContent = 'error';
        } finally {
          chatBusy = false;
        }
      });
`
