/**
 * Self-contained HTML/CSS/JS module for `Nyx Chat · 对话与委托`
 * featuring an interactive Grok Bot-inspired Living Face welcome stage,
 * 3-step beginner quick-start strip, inline first-key onboarding card,
 * 6 plain-Chinese everyday starter cards, pinned `"她的电脑"` split-screen side drawer
 * (live headless Chrome screen, signed artifacts, live action feed),
 * progressive-disclosure composer, and rich zero-dep Markdown rendering.
 * @module @nyx-os/web/chat-ui
 */

import { NYX_CREST_SVG, NYX_MINI_AVATAR_SVG } from './brand-icons.ts'

export const CHAT_CSS = `
    .chat-layout {
      display: grid;
      grid-template-columns: 224px minmax(0, 1fr);
      gap: 12px;
      height: calc(100vh - 102px);
      min-height: 540px;
      transition: grid-template-columns 0.18s ease;
    }
    .chat-layout.with-computer {
      grid-template-columns: 204px minmax(0, 1fr) 352px;
    }
    @media (max-width: 1180px) {
      .chat-layout.with-computer {
        grid-template-columns: 204px minmax(0, 1fr);
      }
      .chat-layout.with-computer .computer-drawer {
        position: fixed;
        right: 14px;
        top: 66px;
        bottom: 14px;
        width: min(360px, calc(100vw - 28px));
        z-index: 45;
        box-shadow: 0 18px 46px rgba(0, 0, 0, 0.45);
      }
    }
    @media (max-width: 900px) {
      .chat-layout, .chat-layout.with-computer { grid-template-columns: 1fr; height: auto; }
    }
    .chat-sessions-card {
      display: flex;
      flex-direction: column;
      min-height: 0;
      padding: 12px;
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
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      flex: none;
    }
    .chat-topbar-left { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .chat-topbar-title { font-size: 13.5px; font-weight: 620; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chat-live-pill { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .computer-toggle-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      font-size: 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text-soft);
      cursor: pointer;
    }
    .computer-toggle-btn:hover { border-color: var(--accent-line); color: var(--text); }
    .computer-toggle-btn.active { border-color: var(--accent); background: var(--accent-soft); color: var(--text); font-weight: 560; }
    .comp-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); display: inline-block; }

    .chat-thread {
      flex: 1;
      overflow-y: auto;
      padding: 18px 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      background: var(--stage-bg);
    }
    .chat-empty {
      margin: auto;
      max-width: 680px;
      width: 100%;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 11px;
      padding: 14px 8px 18px;
    }
    .hero-face-shell {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 4px;
      border-radius: 34px;
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.28);
    }
    .hero-face-shell .nyx-face-wrap { width: 108px; height: 108px; }
    .hero-status-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text-soft);
    }
    .chat-empty h3 { margin: 2px 0 0; font-size: 21px; font-weight: 650; letter-spacing: -0.02em; color: var(--text); }
    .chat-empty p { margin: 0; font-size: 13px; color: var(--muted); max-width: 480px; line-height: 1.5; }
    .hero-quick-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 7px;
    }
    .hero-pill-btn {
      font: inherit;
      font-size: 12px;
      padding: 5px 11px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-soft);
      cursor: pointer;
      transition: border-color 0.14s, color 0.14s, background 0.14s;
    }
    .hero-pill-btn:hover { border-color: var(--accent-line); color: var(--text); background: var(--surface-2); }

    /* Dismissible 3-step onboarding strip */
    .onboard-strip {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 11px;
      border-radius: 12px;
      background: var(--surface);
      border: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .onboard-steps { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; flex: 1; justify-content: center; }
    .ob-step {
      font-size: 11.5px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text-soft);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .ob-step:hover { border-color: var(--accent-line); color: var(--text); }
    .ob-step.done { border-color: rgba(52, 211, 153, 0.36); color: var(--ok); }
    .ob-dismiss { border: 0; background: transparent; color: var(--muted); cursor: pointer; font-size: 14px; padding: 2px 5px; }

    /* Inline First API Key Card (shown only when 0 providers configured) */
    .first-key-card {
      width: 100%;
      text-align: left;
      background: var(--surface);
      border: 1px solid var(--accent-line);
      border-radius: 13px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    /* 6 Everyday Starter Cards (3x2 on desktop) */
    .starter-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 9px;
      width: 100%;
      margin-top: 2px;
    }
    @media (max-width: 980px) { .starter-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 600px) { .starter-grid { grid-template-columns: 1fr; } }
    .starter-card {
      text-align: left;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 11px 12px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 3px;
      transition: border-color 0.16s, background 0.16s, transform 0.12s;
    }
    .starter-card:hover { border-color: var(--accent-line); background: var(--surface-2); transform: translateY(-1px); }
    .starter-card strong { font-size: 12.5px; color: var(--text); }
    .starter-card span { font-size: 11.2px; color: var(--muted); line-height: 1.38; }

    /* Her Computer Side Drawer */
    .computer-drawer {
      display: none;
      flex-direction: column;
      min-height: 0;
      padding: 0;
      overflow: hidden;
    }
    .chat-layout.with-computer .computer-drawer { display: flex; }
    .comp-head {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex: none;
    }
    .comp-tabs {
      display: flex;
      gap: 4px;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex: none;
    }
    .comp-tab {
      flex: 1;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      border-radius: 8px;
      padding: 5px 6px;
      font-size: 11.5px;
      cursor: pointer;
      white-space: nowrap;
    }
    .comp-tab.active {
      background: var(--surface);
      border-color: var(--accent-line);
      color: var(--text);
      font-weight: 600;
    }
    .comp-body {
      flex: 1;
      overflow-y: auto;
      padding: 11px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      background: var(--stage-bg);
    }
    .comp-pane { display: none; flex-direction: column; gap: 9px; }
    .comp-pane.active { display: flex; }
    .comp-screen-box {
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      background: #0b0d12;
      min-height: 170px;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
    }
    .comp-screen-box img { width: 100%; height: auto; display: block; cursor: crosshair; }
    .comp-screen-box:focus { outline: 1px solid var(--accent); outline-offset: -1px; }
    .comp-nav-bar { display: flex; align-items: center; gap: 4px; }
    .comp-nav-bar input { padding: 4px 8px; font-size: 11.5px; font-family: var(--mono); min-width: 0; flex: 1; }
    .comp-nav-bar button { padding: 4px 7px; font-size: 11.5px; flex: none; }
    .comp-text-bar { display: flex; align-items: center; gap: 5px; }
    .comp-text-bar input { padding: 5px 8px; font-size: 12px; flex: 1; min-width: 0; }
    .live-call-btn.active { border-color: rgba(52, 211, 153, 0.55); background: rgba(16, 185, 129, 0.16); color: var(--ok); }
    .inline-act-card {
      max-width: 820px;
      width: 100%;
      margin: 0 auto;
      background: var(--surface);
      border: 1px solid var(--accent-line);
      border-radius: 12px;
      padding: 11px 13px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .inline-act-card.warn { border-color: rgba(240, 180, 41, 0.55); }
    .inline-act-card.resolved { opacity: 0.78; border-color: var(--border); }
    .inline-act-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.8px; font-weight: 620; }
    .inline-act-meta { font-family: var(--mono); font-size: 11px; color: var(--muted); word-break: break-word; }

    /* Message rows */
    .msg-row { display: flex; flex-direction: column; gap: 6px; max-width: 820px; width: 100%; margin: 0 auto; }
    .msg-row.user { align-items: flex-end; }
    .msg-row.assistant { align-items: flex-start; }
    .msg-head { display: flex; align-items: center; gap: 7px; font-size: 11.5px; color: var(--muted); }
    .msg-avatar { width: 24px; height: 24px; flex: none; display: inline-flex; }
    .msg-avatar svg, .msg-avatar img { width: 24px; height: 24px; border-radius: 7px; display: block; object-fit: cover; }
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
      max-width: 820px;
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

    /* Progressive-Disclosure Composer Dock */
    .composer-dock {
      border-top: 1px solid var(--border);
      background: var(--surface);
      padding: 9px 14px 12px;
      flex: none;
    }
    .composer-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 7px;
      margin-bottom: 7px;
    }
    .composer-adv-bar {
      display: none;
      flex-wrap: wrap;
      align-items: center;
      gap: 7px;
      padding: 7px 10px;
      margin-bottom: 7px;
      border-radius: 9px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .composer-adv-bar.open { display: flex; }
    .composer-adv-bar select {
      width: auto;
      padding: 4px 8px;
      font-size: 12px;
      border-radius: 7px;
      background: var(--surface);
    }
    .active-bot-pill {
      display: none;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      background: var(--accent-soft);
      border: 1px solid var(--accent-line);
      color: var(--accent-ink);
    }
    .active-bot-pill.show { display: inline-flex; }
    .model-trigger-btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 4px 10px;
      border-radius: 8px;
      font-size: 12px;
      font-family: var(--mono);
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
      max-width: 280px;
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
      <div class="chat-layout" id="chat-layout-grid">
        <div class="card chat-sessions-card">
          <div class="item-head" style="margin-bottom:8px;">
            <strong style="font-size:12.5px;">对话记录</strong>
            <button type="button" class="primary" id="chat-new-btn" style="padding:3px 9px;font-size:11.5px;">+ 新对话</button>
          </div>
          <input id="chat-search-input" placeholder="搜索历史对话..." style="margin-bottom:7px;padding:5px 9px;font-size:12px;" />
          <div id="chat-search-results" class="list" style="margin-bottom:6px;"></div>
          <div class="chat-sessions" id="chat-session-list">
            <div class="muted sub">还没有历史对话。</div>
          </div>
        </div>

        <div class="card chat-main">
          <div class="chat-topbar">
            <div class="chat-topbar-left">
              <span class="nyx-face-wrap nyx-face-interactive state-idle" id="chat-header-face" style="width:30px;height:30px;" title="点击定制她的脸面">${NYX_MINI_AVATAR_SVG}</span>
              <div style="min-width:0;display:flex;flex-direction:column;">
                <strong class="chat-topbar-title" id="chat-session-title">Nyx Chat · 对话与委托</strong>
                <span class="chat-live-pill" id="chat-live-activity">在线待命</span>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex:none;">
              <span class="badge ok mono" id="chat-route-badge">ready</span>
              <button type="button" id="chat-face-btn" style="padding:4px 9px;font-size:12px;" title="定制脸面与身份">🎨 换脸</button>
              <button type="button" class="computer-toggle-btn" id="chat-computer-toggle-btn" title="展开/收起她的电脑工作台">
                <span class="comp-dot"></span>她的电脑
              </button>
            </div>
          </div>

          <div class="chat-thread" id="chat-thread">
            <div class="chat-empty">
              <div class="hero-face-shell">
                <div class="nyx-face-wrap nyx-face-interactive state-idle" id="hero-nyx-face" title="点我眨眼，点下方按钮可以给我换脸">${NYX_CREST_SVG}</div>
              </div>
              <span class="hero-status-chip" id="hero-readiness-pill">● 在线待命 · 私人主权服务器</span>
              <h3 id="hero-greeting-title">嗨，我是 Nyx，今天想让我帮你做什么？</h3>
              <p id="hero-greeting-sub">我有专属面孔、长期记忆和独立浏览器。直接点下面卡片或打字交代就行，复杂参数都帮你藏好了。</p>

              <div class="hero-quick-actions">
                <button type="button" class="hero-pill-btn" id="hero-customize-face-btn">🎨 定制脸面与性格</button>
                <button type="button" class="hero-pill-btn" id="hero-pick-model-btn">🔑 切换模型 / 方案</button>
                <button type="button" class="hero-pill-btn" id="hero-recruit-bot-btn">＋ 招募专职分身</button>
              </div>

              <div class="first-key-card" id="hero-first-key-card" style="display:none;">
                <div class="item-head">
                  <strong style="font-size:12.5px;">⚡ 首次启用：填入任意一个模型钥匙即可开聊</strong>
                  <button type="button" id="hero-go-models-btn" style="padding:3px 9px;font-size:11.5px;">看全部 29 家</button>
                </div>
                <form id="hero-quick-key-form" style="display:flex;gap:7px;flex-wrap:wrap;">
                  <select name="keyName" style="width:auto;min-width:160px;padding:6px 8px;font-size:12px;">
                    <option value="DEEPSEEK_API_KEY">DeepSeek (极省钱)</option>
                    <option value="OPENAI_API_KEY">OpenAI</option>
                    <option value="ANTHROPIC_API_KEY">Anthropic Claude</option>
                    <option value="GEMINI_API_KEY">Google Gemini</option>
                  </select>
                  <input name="keyVal" type="password" placeholder="粘贴 API Key（加密写入本机 Vault）" style="flex:1;min-width:180px;padding:6px 9px;font-size:12px;" required />
                  <button type="submit" class="primary" style="padding:6px 12px;font-size:12px;">加密保存并激活</button>
                </form>
              </div>

              <div class="onboard-strip" id="hero-onboarding-strip">
                <div class="onboard-steps">
                  <button type="button" class="ob-step" id="ob-step-face">① 捏一张喜欢的脸</button>
                  <button type="button" class="ob-step" id="ob-step-model">② 连接大脑模型</button>
                  <button type="button" class="ob-step" id="ob-step-task">③ 点卡片交代第一件事</button>
                </div>
                <button type="button" class="ob-dismiss" id="ob-dismiss-btn" title="隐藏新手引导">×</button>
              </div>

              <div class="starter-grid">
                <button type="button" class="starter-card" data-starter="帮我看看今天服务器运行得健康吗？顺便告诉我现在接入了哪些模型和待办。">
                  <strong>🩺 帮我体检一下服务器</strong>
                  <span>看看内存、磁盘、队列状态和当前可用模型</span>
                </button>
                <button type="button" class="starter-card" data-starter="帮我打开网页 https://example.com 截图看看，并总结页面核心内容。">
                  <strong>🌐 替我打开网页看看</strong>
                  <span>使用她自带的浏览器访问页面并带回截图和总结</span>
                </button>
                <button type="button" class="starter-card" data-starter="用一份示例数据做个简单统计分析，并做成一份好看的可交互 HTML 看板给我直接预览。">
                  <strong>✦ 做一份可交互数据看板</strong>
                  <span>自动算好数字并生成带签名链接的网页图表</span>
                </button>
                <button type="button" class="starter-card" data-starter="帮我对比当前已配置的模型方案，给我推荐一个又省钱又好用的搭配。">
                  <strong>🧭 帮我选最划算的模型</strong>
                  <span>看看 5 大皇冠、Magpie 池和 DeepSeek 怎么配最省</span>
                </button>
                <button type="button" class="starter-card" data-starter="帮我整理今天的工作重点，记下一条待办承诺，明天提醒我跟进。">
                  <strong>📝 记住我的偏好与待办</strong>
                  <span>存入长期记忆与承诺清单，下次打开也记得你</span>
                </button>
                <button type="button" class="starter-card" data-starter="我们轻松聊会儿天吧，顺便告诉我你现在是什么心情？">
                  <strong>💬 陪我聊会儿天</strong>
                  <span>不谈参数与工作，就像老搭档一样说说话</span>
                </button>
              </div>
            </div>
          </div>

          <div class="composer-dock">
            <div class="composer-controls">
              <span class="active-bot-pill" id="chat-active-bot-pill">
                <span id="chat-active-bot-name">Nyx</span>
                <button type="button" id="chat-reset-bot-btn" style="border:0;background:transparent;color:inherit;cursor:pointer;padding:0 2px;" title="切回主搭档 Nyx">×</button>
              </span>
              <button type="button" class="model-trigger-btn" id="chat-model-picker-btn" title="切换模型 (⌘M)">
                <span id="chat-model-picker-icon"></span>
                <span class="model-trigger-label" id="chat-model-picker-label">自动选模型</span>
              </button>
              <button type="button" id="chat-route-clear-btn" title="恢复自动选模型" style="display:none;padding:3px 7px;font-size:11px;">×</button>
              <input id="chat-route-override" type="hidden" value="" />
              <button type="button" id="chat-adv-toggle-btn" style="padding:4px 9px;font-size:11.5px;margin-left:auto;">⚙️ 高级参数</button>
            </div>

            <div class="composer-adv-bar" id="chat-adv-bar">
              <select id="chat-role-select" title="Cognitive Role">
                <option value="coordinator">coordinator (总控)</option>
                <option value="architect">architect (架构)</option>
                <option value="coder">coder (工程)</option>
                <option value="researcher">researcher (调研)</option>
                <option value="vision-gui">vision-gui (视觉)</option>
                <option value="companion">companion (陪伴)</option>
                <option value="heartbeat-daemon">heartbeat-daemon (巡检)</option>
                <option value="private-local">private-local (私密本地)</option>
              </select>
              <select id="chat-effort-select" title="Reasoning Effort">
                <option value="">思考强度：自动</option>
                <option value="low">思考强度：轻度</option>
                <option value="medium">思考强度：中等</option>
                <option value="high">思考强度：深度</option>
                <option value="max">思考强度：极致</option>
              </select>
              <select id="chat-teammate-id" title="Persona / Teammate">
                <option value="">搭档：Nyx</option>
              </select>
            </div>

            <div id="chat-attach-chip-wrap"></div>
            <input type="file" id="chat-attachment" accept="image/*,audio/*,.pdf,.docx,.xlsx,.pptx,.csv,.md,.txt,.json,application/pdf" hidden />

            <form id="chat-form" class="composer-box">
              <textarea id="chat-input" placeholder="直接告诉她你想做什么…（回车发送，Shift+回车换行，⌘M 切换模型）" rows="2"></textarea>
              <div class="composer-foot">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <button type="button" id="chat-attach-btn" style="padding:4px 9px;font-size:12px;">📎 附件</button>
                  <button type="button" id="chat-voice-btn" style="padding:4px 9px;font-size:12px;">🎙️ 语音</button>
                  <button type="button" id="chat-call-btn" class="live-call-btn" style="padding:4px 9px;font-size:12px;" title="免提实时连续语音通话（支持随时打断）">📞 实时通话</button>
                  <button type="button" id="chat-tts-btn" style="padding:4px 9px;font-size:12px;" title="回复自动朗读（零 Key 浏览器语音兜底）">🔇 朗读</button>
                  <span class="sub muted mono" id="chat-status" style="margin:0 4px;">idle</span>
                </div>
                <div style="display:flex;align-items:center;gap:7px;">
                  <button type="button" class="danger" id="chat-stop-btn" style="padding:5px 10px;font-size:12px;">⏹ 停止</button>
                  <button type="submit" class="primary" id="chat-send-btn" style="padding:5px 14px;font-size:12.5px;font-weight:600;">发送 ↵</button>
                </div>
              </div>
            </form>
          </div>
        </div>

        <aside class="card computer-drawer" id="chat-computer-drawer" aria-label="她的电脑工作台">
          <div class="comp-head">
            <div style="display:flex;align-items:center;gap:7px;">
              <span class="comp-dot"></span>
              <strong style="font-size:13px;">她的电脑 · Live View</strong>
            </div>
            <button type="button" id="comp-close-btn" style="padding:3px 8px;font-size:11.5px;">收起</button>
          </div>
          <div class="comp-tabs">
            <button type="button" class="comp-tab active" data-ctab="screen">实时屏幕</button>
            <button type="button" class="comp-tab" data-ctab="artifacts">产出作品</button>
            <button type="button" class="comp-tab" data-ctab="feed">动作流</button>
          </div>
          <div class="comp-body">
            <div class="comp-pane active" id="comp-pane-screen">
              <div class="comp-nav-bar">
                <button type="button" id="comp-back-btn" title="后退">←</button>
                <button type="button" id="comp-fwd-btn" title="前进">→</button>
                <button type="button" id="comp-reload-btn" title="重新加载">↻</button>
                <input id="comp-url-input" placeholder="https://..." />
                <button type="button" id="comp-go-btn" class="primary">Go</button>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <span class="sub muted" id="comp-page-label" style="margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">等待抓取浏览器画面…</span>
                <div style="display:flex;gap:4px;flex:none;">
                  <button type="button" id="comp-live-btn" style="padding:3px 8px;font-size:11.5px;">○ 连续画面</button>
                  <button type="button" id="comp-refresh-btn" style="padding:3px 8px;font-size:11.5px;">刷新</button>
                </div>
              </div>
              <div class="comp-screen-box" id="comp-screen-box" tabindex="0" title="单击转发坐标，滚轮滚动，聚焦后可直接键盘输入">
                <div class="sub muted" style="padding:18px;text-align:center;">点“刷新”即可看到她当前操控的浏览器画面，也可以直接点屏幕替她点击。</div>
              </div>
              <div class="comp-text-bar">
                <input id="comp-text-input" placeholder="输入中文/密码并发送到当前焦点…" />
                <button type="button" id="comp-text-send-btn" class="primary" style="padding:4px 9px;font-size:11.5px;flex:none;">输入</button>
              </div>
              <div class="sub muted" style="margin:0;font-size:11px;">支持单击、滚轮滚动、聚焦后直接按键，以及上方 IME 文本直传。</div>
            </div>
            <div class="comp-pane" id="comp-pane-artifacts">
              <div class="list" id="comp-artifact-list">
                <div class="sub muted">还没有生成看板或网页作品。</div>
              </div>
            </div>
            <div class="comp-pane" id="comp-pane-feed">
              <div class="list" id="comp-feed-list">
                <div class="sub muted">本轮对话还没有调用工具。</div>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </section>
`

export const CHAT_SCRIPT = `
      const NYX_MINI_SVG = ${JSON.stringify(NYX_MINI_AVATAR_SVG)};
      const NYX_EMPTY_BASE_HTML = document.getElementById('chat-thread')?.innerHTML || '';
      let activeSessionId = null;
      let activeBotId = 'primary';
      let chatBusy = false;
      let voiceRec = null;
      let voiceChunks = [];
      let voiceSearchTimer = null;
      let pendingAttachment = null;
      let lastCompFrame = null;
      let recentActivityItems = [];
      let latestOverviewArtifacts = [];
      let lastConfiguredCount = 0;

      window.__nyxActiveBotId = function() { return activeBotId || 'primary'; };

      function getCurrentBotMiniSvg() {
        if (window.__nyxRenderBotFace) return window.__nyxRenderBotFace(activeBotId || 'primary', 24, 'idle');
        return NYX_MINI_SVG;
      }

      function getCurrentBotDisplayName() {
        if (!activeBotId || activeBotId === 'primary') {
          return (document.getElementById('sidebar-persona-name')?.textContent || 'Nyx').trim();
        }
        const sel = document.getElementById('chat-teammate-id');
        if (sel) {
          const opt = Array.from(sel.options).find(o => o.value === activeBotId);
          if (opt) return opt.textContent.replace(/\\s*\\([^)]*\\)$/, '').trim();
        }
        return activeBotId;
      }

      function refreshHeroCopy() {
        const titleEl = document.getElementById('hero-greeting-title');
        const subEl = document.getElementById('hero-greeting-sub');
        const name = getCurrentBotDisplayName();
        if (titleEl) {
          titleEl.textContent = activeBotId === 'primary'
            ? ('嗨，我是 ' + name + '，今天想让我帮你做什么？')
            : ('嗨，我是 ' + name + '，随时可以开始配合你。');
        }
        if (subEl) {
          const av = window.__nyxGetAvatar ? window.__nyxGetAvatar(activeBotId) : null;
          if (activeBotId !== 'primary' && av && av.label) {
            subEl.textContent = '专职身份：' + av.label + '。直接交代任务就行，我会用自己的记忆和视角配合你。';
          } else {
            subEl.textContent = '我有专属面孔、长期记忆和独立浏览器。直接点下面卡片或打字交代就行，复杂参数都帮你藏好了。';
          }
        }
      }

      window.__nyxSelectBot = function(botId) {
        activeBotId = botId || 'primary';
        const sel = document.getElementById('chat-teammate-id');
        if (sel) sel.value = activeBotId === 'primary' ? '' : activeBotId;
        const pill = document.getElementById('chat-active-bot-pill');
        const pillName = document.getElementById('chat-active-bot-name');
        if (pill && pillName) {
          pill.classList.toggle('show', activeBotId !== 'primary');
          pillName.textContent = '当前搭档：' + getCurrentBotDisplayName();
        }
        refreshHeroCopy();
        if (window.__nyxSyncLivingFaces) window.__nyxSyncLivingFaces();
      };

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
          label.textContent = '自动选模型';
          if (clr) clr.style.display = 'none';
        }
      }
      window.__nyxSetChatRoute = function(route) {
        const input = document.getElementById('chat-route-override');
        if (input) input.value = route || '';
        updateChatModelTrigger();
      };
      updateChatModelTrigger();

      // Onboarding readiness sync called from renderOverview
      window.__nyxSyncOnboarding = function(configuredCount, artifacts) {
        if (typeof configuredCount === 'number') lastConfiguredCount = configuredCount;
        const readyPill = document.getElementById('hero-readiness-pill');
        const keyCard = document.getElementById('hero-first-key-card');
        const obModel = document.getElementById('ob-step-model');
        const obStrip = document.getElementById('hero-onboarding-strip');
        const dismissed = (() => { try { return localStorage.getItem('nyx-onboard-dismissed') === '1'; } catch { return false; } })();
        if (obStrip) obStrip.style.display = dismissed ? 'none' : 'flex';
        if (configuredCount > 0) {
          if (readyPill) readyPill.textContent = '● 已连接 ' + configuredCount + ' 家模型大脑 · 随时开聊';
          if (keyCard) keyCard.style.display = 'none';
          if (obModel) { obModel.classList.add('done'); obModel.textContent = '✓ ② 模型已就绪'; }
        } else {
          if (readyPill) readyPill.textContent = '○ 尚未连接模型钥匙 · 填入即可唤醒';
          if (keyCard) keyCard.style.display = 'flex';
          if (obModel) { obModel.classList.remove('done'); obModel.textContent = '② 连接大脑模型'; }
        }
        if (Array.isArray(artifacts)) {
          latestOverviewArtifacts = artifacts;
          renderCompArtifacts();
        }
        refreshHeroCopy();
      };

      function renderCompArtifacts() {
        const el = document.getElementById('comp-artifact-list');
        if (!el) return;
        if (!latestOverviewArtifacts.length) {
          el.innerHTML = '<div class="sub muted">还没有生成看板或网页作品。</div>';
          return;
        }
        el.innerHTML = latestOverviewArtifacts.slice(0, 12).map(function(a) {
          return '<div class="item"><div class="item-head"><strong style="font-size:12px;">' + esc(a.title) + '</strong>' +
            '<span class="badge gold">' + esc(a.kind) + '</span></div>' +
            (a.sharePath ? '<div class="actions" style="margin-top:6px;">' +
              '<button type="button" class="primary" data-comp-preview="' + esc(a.sharePath) + '" data-title="' + esc(a.title) + '" style="padding:3px 9px;font-size:11.5px;">页内预览</button>' +
              '<a class="pill-link" href="' + esc(a.sharePath) + '" target="_blank" rel="noopener" style="padding:3px 8px;font-size:11.5px;">新窗口 ↗</a>' +
            '</div>' : '') + '</div>';
        }).join('');
      }

      function pushActivityFeed(name, statusLabel, detail) {
        recentActivityItems.unshift({ name, statusLabel, detail: String(detail || '').slice(0, 140), at: new Date().toLocaleTimeString() });
        if (recentActivityItems.length > 24) recentActivityItems.length = 24;
        const el = document.getElementById('comp-feed-list');
        if (!el) return;
        el.innerHTML = recentActivityItems.map(function(it) {
          const bCls = it.statusLabel === 'OK' ? 'ok' : (it.statusLabel === 'BLOCKED' || it.statusLabel === 'ERR' ? 'danger' : 'warn');
          return '<div class="item"><div class="item-head"><span class="mono" style="font-size:11.5px;">' + esc(it.name) + '</span>' +
            '<span class="badge ' + bCls + '">' + esc(it.statusLabel) + '</span></div>' +
            '<div class="sub muted" style="margin-top:3px;font-size:11px;">' + esc(it.at) + (it.detail ? ' · ' + esc(it.detail) : '') + '</div></div>';
        }).join('');
      }

      let compFrameBusy = false;
      let compLiveTimer = null;
      let lastCompWheelAt = 0;
      let ttsEnabled = false;
      let liveCallActive = false;
      let liveCallRec = null;
      let ttsQueue = [];
      let ttsPlaying = false;
      let activeTtsAudio = null;

      function redactTokenUrl(raw) {
        return raw ? String(raw).replace(/([?&]token=)[^&#]+/gi, '$1***') : '';
      }

      async function sendCompInput(payload, delayMs) {
        try {
          await fetch(base + '/api/browser/input', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (delayMs > 0) setTimeout(() => { void refreshCompBrowserFrame('jpeg'); }, delayMs);
        } catch (err) {
          notify('转发操作失败: ' + err.message, true);
        }
      }

      function stopCompLiveLoop() {
        if (compLiveTimer) {
          clearInterval(compLiveTimer);
          compLiveTimer = null;
        }
        const liveBtn = document.getElementById('comp-live-btn');
        if (liveBtn) liveBtn.textContent = '○ 连续画面';
      }

      async function refreshCompBrowserFrame(fmt) {
        const box = document.getElementById('comp-screen-box');
        const label = document.getElementById('comp-page-label');
        const urlInp = document.getElementById('comp-url-input');
        if (!box || compFrameBusy) return;
        compFrameBusy = true;
        try {
          const res = await fetch(base + '/api/browser/frame?format=' + (fmt || 'jpeg'));
          const data = await res.json();
          if (!res.ok || !data.ok) {
            box.innerHTML = '<div class="sub muted" style="padding:18px;text-align:center;">浏览器暂未连接：' + esc(data.error || ('HTTP ' + res.status)) + '</div>';
            return;
          }
          lastCompFrame = data;
          const cleanUrl = redactTokenUrl(data.url);
          if (label) label.textContent = (data.title || 'Live Browser') + (cleanUrl ? ' · ' + cleanUrl : '');
          if (urlInp && document.activeElement !== urlInp && cleanUrl) urlInp.value = cleanUrl;
          box.innerHTML = '<img id="comp-live-img" src="data:' + esc(data.mimeType || 'image/jpeg') + ';base64,' + esc(data.dataBase64) + '" alt="Live Browser Frame" />';
        } catch (err) {
          box.innerHTML = '<div class="sub muted" style="padding:18px;text-align:center;">读取画面失败：' + esc(err.message) + '</div>';
        } finally {
          compFrameBusy = false;
        }
      }

      function toggleComputerDrawer(forceOpen) {
        const grid = document.getElementById('chat-layout-grid');
        const btn = document.getElementById('chat-computer-toggle-btn');
        if (!grid) return;
        const willOpen = forceOpen !== undefined ? Boolean(forceOpen) : !grid.classList.contains('with-computer');
        grid.classList.toggle('with-computer', willOpen);
        if (btn) btn.classList.toggle('active', willOpen);
        if (willOpen) void refreshCompBrowserFrame('jpeg');
        else stopCompLiveLoop();
      }

      function stopActiveSpeech() {
        ttsQueue = [];
        ttsPlaying = false;
        if (activeTtsAudio) {
          try { activeTtsAudio.pause(); activeTtsAudio.src = ''; } catch {}
          activeTtsAudio = null;
        }
        try { window.speechSynthesis?.cancel(); } catch {}
      }

      function cleanTtsText(raw) {
        return String(raw || '')
          .replace(/\`\`\`[\\s\\S]*?\`\`\`/g, '')
          .replace(/[\`*_#>\\[\\]]+/g, '')
          .replace(/https?:\\/\\/\\S+/g, '')
          .replace(/\\s+/g, ' ')
          .trim();
      }

      async function drainTtsQueue() {
        if (ttsPlaying || ttsQueue.length === 0) return;
        ttsPlaying = true;
        const sentence = ttsQueue.shift();
        try {
          if (window.__nyxSetLiveState) window.__nyxSetLiveState('speaking', '正在说话…');
          const res = await fetch(base + '/api/voice/tts', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: sentence }),
          });
          const data = await res.json().catch(() => ({ ok: false, fallback: 'browser-speech' }));
          if (!ttsPlaying) return;
          if (data.ok && data.dataBase64) {
            await new Promise((resolve) => {
              const audio = new Audio('data:' + (data.mimeType || 'audio/mpeg') + ';base64,' + data.dataBase64);
              activeTtsAudio = audio;
              audio.onended = () => { activeTtsAudio = null; resolve(); };
              audio.onerror = () => { activeTtsAudio = null; resolve(); };
              audio.play().catch(() => resolve());
            });
          } else if (window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
            await new Promise((resolve) => {
              const u = new SpeechSynthesisUtterance(sentence);
              u.lang = /[\\u4e00-\\u9fa5]/.test(sentence) ? 'zh-CN' : 'en-US';
              u.onend = () => resolve();
              u.onerror = () => resolve();
              window.speechSynthesis.speak(u);
            });
          }
        } catch {}
        ttsPlaying = false;
        if (ttsQueue.length > 0) {
          void drainTtsQueue();
        } else if (!chatBusy && window.__nyxSetLiveState) {
          window.__nyxSetLiveState('idle', liveCallActive ? '实时通话聆听中…' : '在线待命');
        }
      }

      function enqueueTtsChunk(text) {
        const cleaned = cleanTtsText(text);
        if (!cleaned) return;
        ttsQueue.push(cleaned.slice(0, 360));
        void drainTtsQueue();
      }

      window.__nyxAppendInlineCard = function(kind, d, beforeNode) {
        if (!d) return;
        const thread = clearEmptyIfPresent();
        if (!thread) return;
        let cardId = '';
        let cardClass = 'inline-act-card';
        let html = '';
        if (kind === 'approval') {
          if (!d.code) return;
          cardId = 'inline-ap-' + d.code;
          cardClass = 'inline-act-card warn';
          html = '<div class="inline-act-title"><span>🛡️ 需要你的授权 · ' + esc(d.toolName || 'action') + '</span>' +
            '<span class="badge warn mono">' + esc(d.code) + '</span></div>' +
            '<div class="inline-act-meta">' + esc(d.reason || 'Sentinel 安全策略请求确认') + '</div>' +
            (d.detail ? '<pre class="approval-detail">' + esc(d.detail) + '</pre>' : '') +
            '<div class="actions">' +
              '<button type="button" class="ok" data-inline-approve="approve" data-code="' + esc(d.code) + '">允许并继续</button>' +
              '<button type="button" data-inline-approve="trust" data-code="' + esc(d.code) + '">信任 30 分钟</button>' +
              '<button type="button" class="danger" data-inline-approve="deny" data-code="' + esc(d.code) + '">拒绝</button>' +
            '</div>';
        } else if (kind === 'draft') {
          if (!d.id) return;
          cardId = 'inline-dr-' + d.id;
          html = '<div class="inline-act-title"><span>✉️ 外发草稿待确认 · ' + esc(d.title || d.id) + '</span>' +
            '<span class="badge gold">' + esc(d.kind || 'draft') + '</span></div>' +
            '<div class="inline-act-meta">目标：' + esc(d.target || '—') + '</div>' +
            '<div class="actions">' +
              '<button type="button" class="ok" data-inline-draft="approve" data-id="' + esc(d.id) + '">批准执行</button>' +
              '<button type="button" class="danger" data-inline-draft="reject" data-id="' + esc(d.id) + '">拒绝</button>' +
            '</div>';
        } else if (kind === 'commerce') {
          const cid = String(d.id || d.merchant || 'order').replace(/[^a-zA-Z0-9_-]/g, '');
          cardId = 'inline-cm-' + cid;
          cardClass = 'inline-act-card warn';
          html = '<div class="inline-act-title"><span>💳 结账风控确认 · ' + esc(d.merchant || 'Merchant') + ' ($' + esc(Number(d.amountUsd || 0).toFixed(2)) + ')</span>' +
            '<span class="badge warn">risk guard</span></div>' +
            '<div class="inline-act-meta">' + esc(d.itemSummary || d.reason || '请在执行前确认交易详情') + '</div>' +
            '<div class="actions"><button type="button" class="primary" data-inline-goto="studio">查看详情</button></div>';
        } else if (kind === 'takeover') {
          const tid = String(d.sessionId || 'cur').replace(/[^a-zA-Z0-9_-]/g, '');
          cardId = 'inline-tk-' + tid;
          html = '<div class="inline-act-title"><span>🖥️ 浏览器需要人工接管（登录 / 2FA）</span>' +
            '<span class="badge warn">takeover</span></div>' +
            '<div class="inline-act-meta">' + esc(redactTokenUrl(d.reason || d.url || '请在右侧画面中完成验证')) + '</div>' +
            '<div class="actions"><button type="button" class="primary" data-inline-open-comp="1">展开她的电脑接管</button></div>';
        } else {
          return;
        }
        if (document.getElementById(cardId)) return;
        const el = document.createElement('div');
        el.id = cardId;
        el.className = cardClass;
        el.innerHTML = html;
        if (beforeNode && beforeNode.parentNode === thread) thread.insertBefore(el, beforeNode);
        else thread.appendChild(el);
        thread.scrollTop = thread.scrollHeight;
      };

      document.getElementById('chat-computer-toggle-btn')?.addEventListener('click', () => toggleComputerDrawer());
      document.getElementById('comp-close-btn')?.addEventListener('click', () => toggleComputerDrawer(false));
      document.getElementById('comp-refresh-btn')?.addEventListener('click', () => refreshCompBrowserFrame('jpeg'));
      document.getElementById('comp-live-btn')?.addEventListener('click', () => {
        const liveBtn = document.getElementById('comp-live-btn');
        if (compLiveTimer) {
          stopCompLiveLoop();
          return;
        }
        if (liveBtn) liveBtn.textContent = '🟢 连续画面';
        void refreshCompBrowserFrame('jpeg');
        compLiveTimer = setInterval(() => {
          const grid = document.getElementById('chat-layout-grid');
          const pane = document.getElementById('comp-pane-screen');
          if (!grid?.classList.contains('with-computer') || !pane?.classList.contains('active')) {
            stopCompLiveLoop();
            return;
          }
          void refreshCompBrowserFrame('jpeg');
        }, 900);
      });
      document.getElementById('comp-back-btn')?.addEventListener('click', () => sendCompInput({ kind: 'navigate', navAction: 'back' }, 350));
      document.getElementById('comp-fwd-btn')?.addEventListener('click', () => sendCompInput({ kind: 'navigate', navAction: 'forward' }, 350));
      document.getElementById('comp-reload-btn')?.addEventListener('click', () => sendCompInput({ kind: 'navigate', navAction: 'reload' }, 350));
      function submitCompUrl() {
        const inp = document.getElementById('comp-url-input');
        const raw = (inp?.value || '').trim();
        if (!raw) return;
        const targetUrl = /^https?:\\/\\//i.test(raw) ? raw : ('https://' + raw);
        void sendCompInput({ kind: 'navigate', url: targetUrl }, 350);
      }
      document.getElementById('comp-go-btn')?.addEventListener('click', submitCompUrl);
      document.getElementById('comp-url-input')?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); submitCompUrl(); }
      });
      function submitCompText() {
        const inp = document.getElementById('comp-text-input');
        const text = inp?.value || '';
        if (!text) return;
        inp.value = '';
        void sendCompInput({ kind: 'text', text }, 250);
      }
      document.getElementById('comp-text-send-btn')?.addEventListener('click', submitCompText);
      document.getElementById('comp-text-input')?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); submitCompText(); }
      });
      document.querySelectorAll('.comp-tab').forEach(tab => {
        tab.addEventListener('click', () => {
          const id = tab.dataset.ctab;
          document.querySelectorAll('.comp-tab').forEach(t => t.classList.toggle('active', t.dataset.ctab === id));
          document.querySelectorAll('.comp-pane').forEach(p => p.classList.toggle('active', p.id === 'comp-pane-' + id));
          if (id === 'screen') void refreshCompBrowserFrame('jpeg');
          else stopCompLiveLoop();
        });
      });
      const compScreenBox = document.getElementById('comp-screen-box');
      if (compScreenBox) {
        compScreenBox.addEventListener('click', async (ev) => {
          const img = ev.target.closest('img#comp-live-img');
          if (!img || !lastCompFrame) return;
          compScreenBox.focus();
          const rect = img.getBoundingClientRect();
          const x = Math.round(((ev.clientX - rect.left) / rect.width) * (lastCompFrame.width || 1280));
          const y = Math.round(((ev.clientY - rect.top) / rect.height) * (lastCompFrame.height || 800));
          await sendCompInput({ kind: 'click', x, y }, 350);
          notify('已向她的浏览器发送点击 (' + x + ', ' + y + ')');
        });
        compScreenBox.addEventListener('contextmenu', async (ev) => {
          const img = ev.target.closest('img#comp-live-img');
          if (!img || !lastCompFrame) return;
          ev.preventDefault();
          const rect = img.getBoundingClientRect();
          const x = Math.round(((ev.clientX - rect.left) / rect.width) * (lastCompFrame.width || 1280));
          const y = Math.round(((ev.clientY - rect.top) / rect.height) * (lastCompFrame.height || 800));
          await sendCompInput({ kind: 'click', x, y, button: 'right' }, 350);
        });
        compScreenBox.addEventListener('wheel', (ev) => {
          const img = ev.target.closest('img#comp-live-img');
          if (!img || !lastCompFrame) return;
          ev.preventDefault();
          const now = Date.now();
          if (now - lastCompWheelAt < 120) return;
          lastCompWheelAt = now;
          const rect = img.getBoundingClientRect();
          const x = Math.round(((ev.clientX - rect.left) / rect.width) * (lastCompFrame.width || 1280));
          const y = Math.round(((ev.clientY - rect.top) / rect.height) * (lastCompFrame.height || 800));
          void sendCompInput({ kind: 'wheel', x, y, deltaX: Math.round(ev.deltaX), deltaY: Math.round(ev.deltaY) }, 250);
        }, { passive: false });
        compScreenBox.addEventListener('keydown', (ev) => {
          if (ev.target !== compScreenBox) return;
          ev.preventDefault();
          if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey) {
            void sendCompInput({ kind: 'text', text: ev.key }, 220);
          } else {
            void sendCompInput({ kind: 'key', key: ev.key }, 220);
          }
        });
      }
      document.getElementById('comp-artifact-list')?.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-comp-preview]');
        if (btn && window.__nyxOpenArtifactPreview) {
          window.__nyxOpenArtifactPreview(btn.dataset.compPreview, btn.dataset.title);
        }
      });

      // Composer controls
      document.getElementById('chat-model-picker-btn')?.addEventListener('click', () => {
        if (window.__nyxOpenModelPicker) {
          window.__nyxOpenModelPicker({
            onSelect: (route) => {
              window.__nyxSetChatRoute(route);
              notify('已临时切换模型：' + route);
            },
          });
        }
      });
      document.getElementById('chat-route-clear-btn')?.addEventListener('click', () => {
        window.__nyxSetChatRoute('');
      });
      document.getElementById('chat-adv-toggle-btn')?.addEventListener('click', () => {
        document.getElementById('chat-adv-bar')?.classList.toggle('open');
      });
      document.getElementById('chat-reset-bot-btn')?.addEventListener('click', () => {
        window.__nyxSelectBot('primary');
      });
      document.getElementById('chat-face-btn')?.addEventListener('click', () => {
        if (window.__nyxOpenAvatarStudio) window.__nyxOpenAvatarStudio(activeBotId || 'primary');
      });
      document.getElementById('chat-header-face')?.addEventListener('click', () => {
        if (window.__nyxOpenAvatarStudio) window.__nyxOpenAvatarStudio(activeBotId || 'primary');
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
            '<button type="button" class="primary" data-preview-share="' + esc(decoded) + '" style="padding:3px 9px;font-size:11.5px;">页内预览</button>' +
            '<a class="pill-link" href="' + esc(decoded) + '" target="_blank" rel="noopener" style="padding:3px 9px;font-size:11.5px;">新窗口 ↗</a></div></div><span>';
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

      function restoreEmptyStage() {
        const thread = document.getElementById('chat-thread');
        if (!thread) return;
        thread.innerHTML = NYX_EMPTY_BASE_HTML;
        if (window.__nyxSyncOnboarding) window.__nyxSyncOnboarding(lastConfiguredCount);
        if (window.__nyxSyncLivingFaces) window.__nyxSyncLivingFaces();
        refreshHeroCopy();
      }

      document.getElementById('chat-thread')?.addEventListener('click', (ev) => {
        if (ev.target.closest('#hero-nyx-face')) {
          const hero = document.getElementById('hero-nyx-face');
          if (hero) {
            const cur = window.__nyxGetAvatar ? window.__nyxGetAvatar(activeBotId) : {};
            const winkSpec = Object.assign({}, cur, { expression: 'wink' });
            hero.classList.add('is-winking');
            if (window.__nyxRenderBotFace && typeof renderBotFaceSvg === 'function') {
              hero.innerHTML = renderBotFaceSvg(winkSpec, 108, 'done');
            }
            setTimeout(() => {
              hero.classList.remove('is-winking');
              if (window.__nyxSyncLivingFaces) window.__nyxSyncLivingFaces();
            }, 950);
          }
          return;
        }
        if (ev.target.closest('#hero-customize-face-btn') || ev.target.closest('#ob-step-face')) {
          if (window.__nyxOpenAvatarStudio) window.__nyxOpenAvatarStudio(activeBotId || 'primary');
          return;
        }
        if (ev.target.closest('#hero-pick-model-btn')) {
          if (window.__nyxOpenModelPicker) {
            window.__nyxOpenModelPicker({ onSelect: (r) => window.__nyxSetChatRoute(r) });
          }
          return;
        }
        if (ev.target.closest('#hero-recruit-bot-btn')) {
          if (window.__nyxOpenQuickBotModal) window.__nyxOpenQuickBotModal();
          return;
        }
        if (ev.target.closest('#hero-go-models-btn') || ev.target.closest('#ob-step-model')) {
          setTab('models');
          return;
        }
        if (ev.target.closest('#ob-step-task')) {
          document.getElementById('chat-input')?.focus();
          return;
        }
        if (ev.target.closest('#ob-dismiss-btn')) {
          try { localStorage.setItem('nyx-onboard-dismissed', '1'); } catch {}
          const st = document.getElementById('hero-onboarding-strip');
          if (st) st.style.display = 'none';
          return;
        }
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
          return;
        }
        const apBtn = ev.target.closest('button[data-inline-approve]');
        if (apBtn) {
          const decision = apBtn.dataset.inlineApprove;
          const code = apBtn.dataset.code;
          const card = apBtn.closest('.inline-act-card');
          const actRow = card?.querySelector('.actions');
          apBtn.disabled = true;
          postAction('sentinel.decide', { code, decision }).then(() => {
            if (card) card.classList.add('resolved');
            if (actRow) {
              actRow.innerHTML = '<span class="sub" style="color:' + (decision === 'deny' ? 'var(--danger)' : 'var(--ok)') + ';">' +
                (decision === 'approve' ? '已允许，继续执行中…' : (decision === 'trust' ? '已开启 30 分钟信任租约' : '已拒绝该操作')) +
                '</span>';
            }
            if ((decision === 'approve' || decision === 'trust') && window.__nyxSetLiveState) {
              window.__nyxSetLiveState('working', '已授权，继续执行…');
            }
            notify('授权决定已提交：' + decision);
          }).catch((err) => {
            apBtn.disabled = false;
            notify('提交授权失败: ' + err.message, true);
          });
          return;
        }
        const drBtn = ev.target.closest('button[data-inline-draft]');
        if (drBtn) {
          const decision = drBtn.dataset.inlineDraft;
          const id = drBtn.dataset.id;
          const card = drBtn.closest('.inline-act-card');
          const actRow = card?.querySelector('.actions');
          drBtn.disabled = true;
          postAction('draft.decide', { id, decision }).then(() => {
            if (card) card.classList.add('resolved');
            if (actRow) {
              actRow.innerHTML = '<span class="sub" style="color:' + (decision === 'approve' ? 'var(--ok)' : 'var(--danger)') + ';">' +
                (decision === 'approve' ? '已批准执行草稿' : '已拒绝草稿') + '</span>';
            }
            notify('草稿处理完成');
            void load();
          }).catch((err) => {
            drBtn.disabled = false;
            notify('草稿处理失败: ' + err.message, true);
          });
          return;
        }
        const gotoBtn = ev.target.closest('button[data-inline-goto]');
        if (gotoBtn) {
          setTab(gotoBtn.dataset.inlineGoto);
          return;
        }
        if (ev.target.closest('button[data-inline-open-comp]')) {
          toggleComputerDrawer(true);
        }
      });

      document.getElementById('chat-thread')?.addEventListener('submit', async (ev) => {
        if (ev.target.id !== 'hero-quick-key-form') return;
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const key = String(fd.get('keyName') || '').trim();
        const value = String(fd.get('keyVal') || '').trim();
        if (!key || !value) return;
        try {
          await postAction('vault.set', { key, value });
          notify('已加密保存 ' + key + ' 到 Vault');
          ev.target.reset();
          await load();
        } catch (err) {
          notify('保存失败: ' + err.message, true);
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
        sel.innerHTML = '<option value="">搭档：Nyx</option>' + items.map(t =>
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
            el.innerHTML = '<div class="muted sub" style="padding:6px;">还没有历史对话。</div>';
            return;
          }
          el.innerHTML = list.map(s =>
            '<div class="session-item ' + (s.id === activeSessionId ? 'active' : '') + '" data-session-id="' + esc(s.id) + '">' +
              '<span class="session-title">' + esc(s.title) + '</span>' +
              '<button type="button" class="ghost-del" data-delete-session="' + esc(s.id) + '" title="删除对话">×</button>' +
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
          if (!msgs.length) {
            restoreEmptyStage();
            await loadSessions();
            return;
          }
          const botName = getCurrentBotDisplayName();
          const miniSvg = getCurrentBotMiniSvg();
          recentActivityItems = [];
          thread.innerHTML = msgs.map(m => {
            if (m.role === 'tool') {
              const blocked = String(m.content || '').includes('Sentinel blocked');
              pushActivityFeed(m.toolName || 'tool', blocked ? 'BLOCKED' : 'OK', m.content || '');
              return createToolPillHtml(m.toolName || 'tool', blocked ? 'BLOCKED' : 'OK', m.content || '', blocked);
            }
            if (m.role === 'user') {
              return '<div class="msg-row user"><div class="msg user">' + esc(m.content || '') + '</div></div>';
            }
            const thinkHtml = m.thinking ? '<details class="think"><summary>思考过程</summary><div class="think-body">' + esc(m.thinking) + '</div></details>' : '';
            return '<div class="msg-row assistant">' +
              '<div class="msg-head"><span class="msg-avatar">' + miniSvg + '</span><strong>' + esc(botName) + '</strong>' +
              (m.routeUsed ? '<span class="badge">' + esc(m.routeUsed) + '</span>' : '') + '</div>' +
              '<div class="msg assistant">' + thinkHtml + formatMsgHtml(m.content || '') + '</div></div>';
          }).join('');
          thread.scrollTop = thread.scrollHeight;
          await loadSessions();
        } catch (err) {
          notify('打开对话失败: ' + err.message, true);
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
                ? '<div class="sub muted">没有找到匹配记录。</div>'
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
        restoreEmptyStage();
        document.getElementById('chat-session-title').textContent = getCurrentBotDisplayName() + ' · 新对话';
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
            restoreEmptyStage();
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
        stopActiveSpeech();
        if (!activeSessionId) { notify('当前没有进行中的对话。'); return; }
        await fetch(base + '/api/chat/stop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: activeSessionId }),
        });
        document.getElementById('chat-status').textContent = 'stopped';
        if (window.__nyxSetLiveState) window.__nyxSetLiveState('idle', '已停止');
        chatBusy = false;
      });

      const ttsBtn = document.getElementById('chat-tts-btn');
      if (ttsBtn) {
        ttsBtn.addEventListener('click', () => {
          ttsEnabled = !ttsEnabled;
          ttsBtn.textContent = ttsEnabled ? '🔊 朗读开' : '🔇 朗读';
          ttsBtn.classList.toggle('primary', ttsEnabled);
          if (!ttsEnabled) stopActiveSpeech();
        });
      }

      const callBtn = document.getElementById('chat-call-btn');
      if (callBtn) {
        callBtn.addEventListener('click', () => {
          const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
          if (liveCallActive) {
            liveCallActive = false;
            callBtn.classList.remove('active');
            callBtn.textContent = '📞 实时通话';
            try { liveCallRec?.stop(); } catch {}
            liveCallRec = null;
            stopActiveSpeech();
            if (window.__nyxSetLiveState) window.__nyxSetLiveState('idle', '在线待命');
            return;
          }
          if (!Rec) {
            notify('当前浏览器不支持实时语音识别，可使用右侧 🎙️ 语音录音。', true);
            return;
          }
          liveCallActive = true;
          callBtn.classList.add('active');
          callBtn.textContent = '🔴 通话中';
          const rec = new Rec();
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang = 'zh-CN';
          rec.onresult = (ev) => {
            const res = ev.results[ev.results.length - 1];
            if (!res || !res[0]) return;
            const spoken = String(res[0].transcript || '').trim();
            if (!spoken) return;
            if (ttsPlaying) stopActiveSpeech();
            if (res.isFinal) {
              const sendSpoken = async () => {
                if (chatBusy && activeSessionId) {
                  await fetch(base + '/api/chat/stop', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ sessionId: activeSessionId }),
                  }).catch(() => {});
                  await new Promise(r => setTimeout(r, 150));
                  chatBusy = false;
                }
                const inp = document.getElementById('chat-input');
                if (inp) {
                  inp.value = spoken;
                  document.getElementById('chat-form')?.requestSubmit();
                }
              };
              void sendSpoken();
            }
          };
          rec.onend = () => {
            if (liveCallActive && liveCallRec === rec) {
              try { rec.start(); } catch {}
            }
          };
          rec.onerror = () => {
            if (liveCallActive) notify('实时通话麦克风异常，请检查浏览器权限。', true);
          };
          liveCallRec = rec;
          try {
            rec.start();
            if (window.__nyxSetLiveState) window.__nyxSetLiveState('speaking', '实时通话聆听中…');
          } catch (err) {
            liveCallActive = false;
            callBtn.classList.remove('active');
            callBtn.textContent = '📞 实时通话';
            notify('启动实时通话失败: ' + err.message, true);
          }
        });
      }

      const voiceBtn = document.getElementById('chat-voice-btn');
      if (voiceBtn) {
        voiceBtn.addEventListener('click', async () => {
          if (voiceRec && voiceRec.state === 'recording') {
            voiceRec.stop();
            voiceBtn.textContent = '🎙️ 语音';
            voiceBtn.classList.remove('warn');
            if (window.__nyxSetLiveState) window.__nyxSetLiveState('thinking', '正在识别语音…');
            return;
          }
          if (!navigator.mediaDevices || !window.MediaRecorder) {
            notify('当前浏览器不支持麦克风录音。', true);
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
                uRow.innerHTML = '<div class="msg user">[语音] ' + esc(data.transcript) + '</div>';
                const aRow = document.createElement('div');
                aRow.className = 'msg-row assistant';
                aRow.innerHTML = '<div class="msg-head"><span class="msg-avatar">' + getCurrentBotMiniSvg() + '</span><strong>' + esc(getCurrentBotDisplayName()) + '</strong></div>' +
                  '<div class="msg assistant">' + formatMsgHtml(data.text) + '</div>';
                thread.appendChild(uRow);
                thread.appendChild(aRow);
                thread.scrollTop = thread.scrollHeight;
                if (data.replyAudio && data.replyAudio.dataBase64) {
                  new Audio('data:' + data.replyAudio.mimeType + ';base64,' + data.replyAudio.dataBase64).play().catch(() => {});
                } else if (ttsEnabled || liveCallActive) {
                  enqueueTtsChunk(data.text);
                }
                document.getElementById('chat-status').textContent = 'voice done';
                if (window.__nyxSetLiveState) {
                  window.__nyxSetLiveState('done', '刚刚完成');
                  setTimeout(() => window.__nyxSetLiveState('idle', '在线待命'), 2200);
                }
                await loadSessions();
              } catch (err) {
                notify('语音对话失败: ' + err.message, true);
                document.getElementById('chat-status').textContent = 'error';
                if (window.__nyxSetLiveState) window.__nyxSetLiveState('idle', '在线待命');
              }
            };
            voiceRec.start();
            voiceBtn.textContent = '停止并发送';
            voiceBtn.classList.add('warn');
            if (window.__nyxSetLiveState) window.__nyxSetLiveState('speaking', '正在聆听语音…');
          } catch (err) {
            notify('无法访问麦克风: ' + err.message, true);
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
        if (window.__nyxSetLiveState) window.__nyxSetLiveState('thinking', '正在思考…');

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
        userDiv.textContent = attachments.length ? message + ' [已附加 ' + attachments[0].kind + ']' : message;
        userRow.appendChild(userDiv);
        thread.appendChild(userRow);

        const asstRow = document.createElement('div');
        asstRow.className = 'msg-row assistant';
        asstRow.innerHTML = '<div class="msg-head"><span class="msg-avatar">' + getCurrentBotMiniSvg() + '</span><strong>' + esc(getCurrentBotDisplayName()) + '</strong><span class="badge" data-role-pill>思考中</span></div>';
        const asstDiv = document.createElement('div');
        asstDiv.className = 'msg assistant';
        const thinkDetails = document.createElement('details');
        thinkDetails.className = 'think';
        thinkDetails.style.display = 'none';
        const thinkSum = document.createElement('summary');
        thinkSum.textContent = '思考过程';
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
        let ttsBuf = '';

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
                if (window.__nyxSetLiveState) window.__nyxSetLiveState('thinking', '正在深入思考…');
              } else if (curEvent === 'text-delta') {
                rawAssistantText += payload.delta;
                textSpan.textContent = rawAssistantText;
                if (ttsEnabled || liveCallActive) {
                  ttsBuf += payload.delta;
                  const sMatch = /^([\\s\\S]{10,}?[。！？.!?\\n])/.exec(ttsBuf);
                  if (sMatch) {
                    enqueueTtsChunk(sMatch[1]);
                    ttsBuf = ttsBuf.slice(sMatch[1].length);
                  }
                }
              } else if (curEvent === 'tool-start') {
                const holder = document.createElement('div');
                holder.id = 'tc-' + payload.call.id;
                holder.innerHTML = createToolPillHtml(payload.call.name, 'RUNNING', JSON.stringify(payload.call.arguments, null, 2), false);
                thread.insertBefore(holder, asstRow);
                pushActivityFeed(payload.call.name, 'RUNNING', '');
                if (window.__nyxSetLiveState) window.__nyxSetLiveState('working', '正在执行 ' + payload.call.name + '…');
              } else if (curEvent === 'tool-end') {
                const holder = document.getElementById('tc-' + payload.call.id) || document.createElement('div');
                const st = payload.blocked ? 'BLOCKED' : (payload.ok ? 'OK' : 'ERR');
                holder.innerHTML = createToolPillHtml(payload.call.name, st, payload.output || '', payload.blocked || !payload.ok);
                if (!holder.parentNode) thread.insertBefore(holder, asstRow);
                pushActivityFeed(payload.call.name, st, payload.output || '');
                if (payload.call.name === 'browser_cdp' && document.getElementById('chat-layout-grid')?.classList.contains('with-computer')) {
                  void refreshCompBrowserFrame('jpeg');
                }
              } else if (curEvent === 'approval-requested') {
                window.__nyxAppendInlineCard('approval', payload, asstRow);
                if (window.__nyxSetLiveState) window.__nyxSetLiveState('attention', '等待授权 ' + (payload.toolName || ''));
              } else if (curEvent === 'draft-staged') {
                window.__nyxAppendInlineCard('draft', payload, asstRow);
              } else if (curEvent === 'commerce-staged') {
                window.__nyxAppendInlineCard('commerce', payload, asstRow);
              } else if (curEvent === 'takeover-requested') {
                window.__nyxAppendInlineCard('takeover', payload, asstRow);
                toggleComputerDrawer(true);
              } else if (curEvent === 'done') {
                if ((ttsEnabled || liveCallActive) && ttsBuf.trim()) {
                  enqueueTtsChunk(ttsBuf.trim());
                  ttsBuf = '';
                }
                textSpan.innerHTML = formatMsgHtml(rawAssistantText);
                routeBadge.textContent = payload.routeUsed;
                const pill = asstRow.querySelector('[data-role-pill]');
                if (pill) pill.textContent = payload.routeUsed;
                statusEl.textContent = 'done (' + payload.steps + ' step)';
                if (window.__nyxSetLiveState) {
                  window.__nyxSetLiveState('done', '刚刚完成');
                  setTimeout(() => { if (!chatBusy && !ttsPlaying) window.__nyxSetLiveState('idle', liveCallActive ? '实时通话聆听中…' : '在线待命'); }, 2400);
                }
              } else if (curEvent === 'error') {
                textSpan.textContent += '\\n[Error: ' + payload.error + ']';
                statusEl.textContent = 'error';
                if (window.__nyxSetLiveState) window.__nyxSetLiveState('attention', '需要处理异常');
              }
              thread.scrollTop = thread.scrollHeight;
            }
          }
          await loadSessions();
        } catch (err) {
          textSpan.textContent = '[Stream error: ' + err.message + ']';
          statusEl.textContent = 'error';
          if (window.__nyxSetLiveState) window.__nyxSetLiveState('attention', '连接异常');
        } finally {
          chatBusy = false;
        }
      });
`
