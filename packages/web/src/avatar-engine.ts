/**
 * The faces in the advanced view: choosing one, and showing it in the chat. The drawing itself is the app's own file,
 * `app/js/face-drawing.js`, so that both look the same.
 * @module @nyx-os/web/avatar-engine
 */

import { readFileSync } from 'node:fs'

// The same place from `src` and from `dist`.
const DRAWING = new URL('../app/js/face-drawing.js', import.meta.url)
const { renderBotFaceSvg } = await import(DRAWING.href) as { renderBotFaceSvg: (look: object, size: number, state?: string) => string }

/** Her own face, before the owner changes it. */
export const renderServerNyxFaceSvg = (size: number = 48): string => renderBotFaceSvg({}, size)

export const AVATAR_CSS = `
    .nyx-face-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      border-radius: 28%;
      user-select: none;
      --gx: 0px;
      --gy: 0px;
    }
    .nyx-face-wrap svg,
    .nyx-face-wrap img.nyx-face-photo {
      width: 100%;
      height: 100%;
      display: block;
      border-radius: 28%;
      object-fit: cover;
    }
    .nyx-face-interactive {
      cursor: pointer;
      transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .nyx-face-interactive:hover { transform: scale(1.045); }
    .nyx-face-interactive:active { transform: scale(0.96); }
    .nyx-face-wrap .nyx-eyes {
      transform: translate(var(--gx, 0px), var(--gy, 0px));
      transform-box: fill-box;
      transform-origin: center;
      transition: transform 0.12s ease-out;
    }
    .nyx-face-wrap.state-idle .nyx-head-grp {
      transform-origin: 50px 56px;
      animation: nyxHeadFloat 4.2s ease-in-out infinite;
    }
    .nyx-face-wrap.state-idle .nyx-eyes-blink {
      transform-box: fill-box;
      transform-origin: center;
      animation: nyxNaturalBlink 5.8s ease-in-out infinite;
    }
    .nyx-face-wrap.state-thinking .nyx-head-grp {
      transform-origin: 50px 56px;
      animation: nyxThinkTilt 2.1s ease-in-out infinite;
    }
    .nyx-face-wrap.state-thinking .nyx-eyes {
      transform: translate(2.2px, -2px);
    }
    .nyx-face-wrap.state-working .nyx-orbit-ring {
      transform-origin: 50px 50px;
      animation: nyxOrbitSpin 1.9s linear infinite;
    }
    .nyx-face-wrap.state-working .nyx-head-grp {
      transform-origin: 50px 56px;
      animation: nyxWorkBob 1.3s ease-in-out infinite;
    }
    .nyx-face-wrap.state-speaking .nyx-speak-ring {
      transform-origin: 50px 50px;
      animation: nyxSpeakPulse 1.15s ease-out infinite;
    }
    .nyx-face-wrap.state-attention .nyx-attn-dot {
      animation: nyxAttnPulse 1.1s ease-in-out infinite;
    }
    .nyx-face-wrap.state-done .nyx-head-grp {
      transform-origin: 50px 56px;
      animation: nyxDoneBounce 0.65s ease-out;
    }
    .nyx-face-wrap.is-winking .nyx-head-grp {
      transform-origin: 50px 56px;
      animation: nyxDoneBounce 0.45s ease-out;
    }
    .nyx-dot-1, .nyx-dot-2, .nyx-dot-3 { animation: nyxThinkDot 1.2s ease-in-out infinite; }
    .nyx-dot-2 { animation-delay: 0.2s; }
    .nyx-dot-3 { animation-delay: 0.4s; }
    @keyframes nyxHeadFloat {
      0%, 100% { transform: rotate(-2deg) translateY(0px); }
      50% { transform: rotate(1.5deg) translateY(-1.8px); }
    }
    @keyframes nyxNaturalBlink {
      0%, 44%, 48%, 92%, 96%, 100% { transform: scaleY(1); }
      46%, 94% { transform: scaleY(0.12); }
    }
    @keyframes nyxThinkTilt {
      0%, 100% { transform: rotate(-4deg) translateY(-0.5px); }
      50% { transform: rotate(3.5deg) translateY(-2px); }
    }
    @keyframes nyxWorkBob {
      0%, 100% { transform: translateY(0px) scale(1); }
      50% { transform: translateY(-1.8px) scale(1.02); }
    }
    @keyframes nyxOrbitSpin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @keyframes nyxSpeakPulse {
      0% { opacity: 0.72; transform: scale(0.92); }
      100% { opacity: 0; transform: scale(1.16); }
    }
    @keyframes nyxAttnPulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.5; transform: scale(1.22); }
    }
    @keyframes nyxDoneBounce {
      0% { transform: scale(0.96) translateY(0px); }
      40% { transform: scale(1.06) translateY(-3px); }
      100% { transform: scale(1) translateY(0px); }
    }
    @keyframes nyxThinkDot {
      0%, 100% { opacity: 0.3; transform: translateY(0px); }
      50% { opacity: 1; transform: translateY(-1.6px); }
    }

    /* Avatar Studio Modal */
    .studio-grid {
      display: grid;
      grid-template-columns: 248px minmax(0, 1fr);
      gap: 15px;
      padding: 14px 16px;
      overflow-y: auto;
      max-height: 82vh;
    }
    @media (max-width: 780px) {
      .studio-grid { grid-template-columns: 1fr; }
    }
    .studio-preview-col {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px 12px;
    }
    .studio-stage {
      width: 148px;
      height: 148px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 32px;
      background: var(--stage-bg);
      border: 1px solid var(--border-strong);
      box-shadow: 0 14px 34px rgba(0, 0, 0, 0.28);
    }
    .studio-state-pills {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 5px;
    }
    .studio-controls-col {
      display: flex;
      flex-direction: column;
      gap: 9px;
      min-width: 0;
    }
    .studio-section-label {
      font-size: 10.5px;
      font-weight: 640;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--muted);
      margin-bottom: 4px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .studio-shape-grid,
    .studio-expr-grid {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 5px;
    }
    @media (max-width: 640px) {
      .studio-shape-grid,
      .studio-expr-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    .studio-tile {
      border: 1px solid var(--border);
      background: var(--surface-2);
      border-radius: 10px;
      padding: 4px 3px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 2px;
      cursor: pointer;
      color: var(--muted);
      font-size: 10px;
      transition: border-color 0.14s, background 0.14s, color 0.14s;
    }
    .studio-tile:hover { border-color: var(--border-strong); color: var(--text); }
    .studio-tile.active {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent-ink);
      font-weight: 600;
    }
    .studio-color-row {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
    }
    .studio-swatch {
      width: 26px;
      height: 26px;
      border-radius: 999px;
      border: 2px solid transparent;
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.24);
      cursor: pointer;
      position: relative;
      transition: transform 0.14s, border-color 0.14s;
    }
    :root[data-theme="light"] .studio-swatch {
      box-shadow: inset 0 0 0 1px rgba(17, 19, 24, 0.16);
    }
    .studio-swatch:hover { transform: scale(1.12); }
    .studio-swatch.active {
      border-color: var(--text);
      box-shadow: 0 0 0 2px var(--accent);
    }
    .studio-acc-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    /* Quick Bot Recruit Modal */
    .quick-bot-body {
      padding: 16px 18px 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      overflow-y: auto;
      max-height: 78vh;
    }
    .tpl-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 9px;
    }
    @media (max-width: 600px) {
      .tpl-grid { grid-template-columns: 1fr; }
    }
    .tpl-card {
      border: 1px solid var(--border);
      background: var(--surface-2);
      border-radius: 12px;
      padding: 11px 12px;
      cursor: pointer;
      text-align: left;
      display: flex;
      align-items: center;
      gap: 11px;
      transition: border-color 0.15s, background 0.15s;
    }
    .tpl-card:hover { border-color: var(--accent-line); }
    .tpl-card.active { border-color: var(--accent); background: var(--accent-soft); }
    .tpl-card strong { display: block; font-size: 13px; color: var(--text); }
    .tpl-card span { display: block; font-size: 11.5px; color: var(--muted); margin-top: 2px; }
`

export const AVATAR_MODALS_HTML = `
  <div class="modal-backdrop" id="avatar-studio-modal" role="dialog" aria-modal="true" aria-label="脸面与身份工坊">
    <div class="modal-box wide" style="max-width:880px;">
      <div class="modal-head" style="justify-content:space-between;">
        <div style="display:flex;align-items:center;gap:9px;min-width:0;">
          <span style="color:var(--accent);font-size:15px;">✦</span>
          <strong id="avatar-studio-heading" style="font-size:14px;">脸面与身份工坊 · Face &amp; Identity Studio</strong>
        </div>
        <div style="display:flex;align-items:center;gap:7px;">
          <button type="button" id="avatar-random-btn" style="padding:4px 10px;font-size:12px;">随机搭配</button>
          <button type="button" id="avatar-reset-btn" style="padding:4px 10px;font-size:12px;">恢复默认</button>
          <button type="button" id="avatar-studio-close" style="padding:4px 9px;font-size:12px;">Esc</button>
        </div>
      </div>
      <div class="studio-grid">
        <div class="studio-preview-col">
          <div class="studio-stage" id="avatar-studio-preview"></div>
          <div style="text-align:center;">
            <strong id="avatar-preview-name" style="font-size:15px;color:var(--text);">Nyx</strong>
            <div id="avatar-preview-label" class="sub" style="margin-top:2px;">私人主权搭档</div>
          </div>
          <div class="studio-state-pills" id="avatar-state-pills">
            <button type="button" class="chip-btn active" data-astate="idle">待命</button>
            <button type="button" class="chip-btn" data-astate="thinking">思考</button>
            <button type="button" class="chip-btn" data-astate="working">工作中</button>
            <button type="button" class="chip-btn" data-astate="speaking">语音</button>
            <button type="button" class="chip-btn" data-astate="attention">需要你</button>
            <button type="button" class="chip-btn" data-astate="done">完成</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px;width:100%;margin-top:4px;">
            <input type="file" id="avatar-photo-input" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
            <button type="button" id="avatar-photo-btn" style="width:100%;font-size:12px;">上传自定义头像照片</button>
            <button type="button" id="avatar-photo-clear" style="width:100%;font-size:11.5px;display:none;">切回动态角色脸</button>
            <button type="button" id="avatar-download-btn" style="width:100%;font-size:12px;">下载 SVG 头像</button>
          </div>
        </div>

        <div class="studio-controls-col">
          <div class="row2" id="avatar-identity-fields">
            <div>
              <div class="studio-section-label"><span>名字</span></div>
              <input id="avatar-name-input" placeholder="例如：Nyx" />
            </div>
            <div>
              <div class="studio-section-label"><span>对你的称呼</span></div>
              <input id="avatar-owner-input" placeholder="例如：亲爱的" />
            </div>
          </div>
          <div class="row2">
            <div>
              <div class="studio-section-label"><span>一句话定位标签</span></div>
              <input id="avatar-label-input" placeholder="例如：私人主权搭档" />
            </div>
            <div id="avatar-archetype-wrap">
              <div class="studio-section-label"><span>性格氛围</span></div>
              <select id="avatar-archetype-select">
                <option value="hacker-girlfriend">超级黑客女友 · 默契平衡</option>
                <option value="chief-of-staff">首席参谋 · 干练果决</option>
                <option value="warm-companion">温暖伴侣 · 贴心倾听</option>
                <option value="shadow-operator">暗影执行官 · 极简利落</option>
              </select>
            </div>
          </div>

          <div>
            <div class="studio-section-label"><span>头型轮廓 · 12 款</span></div>
            <div class="studio-shape-grid" id="avatar-shape-grid"></div>
          </div>

          <div>
            <div class="studio-section-label"><span>眼神表情 · 12 款</span></div>
            <div class="studio-expr-grid" id="avatar-expr-grid"></div>
          </div>

          <div>
            <div class="studio-section-label"><span>配色质感 · 12 款</span><span id="avatar-color-name" class="mono"></span></div>
            <div class="studio-color-row" id="avatar-color-row"></div>
          </div>

          <div>
            <div class="studio-section-label"><span>专属配饰 · 8 款</span></div>
            <div class="studio-acc-row" id="avatar-acc-row"></div>
          </div>

          <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:6px;border-top:1px solid var(--border);">
            <button type="button" id="avatar-cancel-btn">取消</button>
            <button type="button" class="primary" id="avatar-save-btn">保存并换上新脸面</button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <div class="modal-backdrop" id="quick-bot-modal" role="dialog" aria-modal="true" aria-label="招募专职分身">
    <div class="modal-box" style="max-width:600px;">
      <div class="modal-head" style="justify-content:space-between;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="color:var(--accent);">+</span>
          <strong style="font-size:14px;">招募专职分身 · New Bot</strong>
        </div>
        <button type="button" id="quick-bot-close" style="padding:4px 9px;font-size:12px;">Esc</button>
      </div>
      <form class="quick-bot-body" id="quick-bot-form">
        <div class="sub" style="margin:0;">选一个模板，一秒拥有带专属面孔和职责的长期分身搭档（可随时在左侧切换对话）。</div>
        <div class="tpl-grid" id="quick-bot-templates"></div>
        <div style="display:flex;align-items:center;gap:14px;background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:12px;">
          <div id="quick-bot-preview"></div>
          <div style="flex:1;display:flex;flex-direction:column;gap:8px;min-width:0;">
            <div class="row2">
              <input name="name" id="qb-name" placeholder="分身名字（如：阿研）" required />
              <input name="label" id="qb-label" placeholder="职责标签（如：深度调研员）" />
            </div>
            <div class="actions" style="margin:0;">
              <button type="button" id="qb-randomize-face" style="padding:4px 9px;font-size:11.5px;">换个脸面</button>
              <select name="role" id="qb-role" style="width:auto;padding:4px 8px;font-size:11.5px;">
                <option value="researcher">调研大脑</option>
                <option value="coder">工程大脑</option>
                <option value="architect">架构大脑</option>
                <option value="companion">陪伴大脑</option>
                <option value="coordinator">总控大脑</option>
              </select>
            </div>
          </div>
        </div>
        <textarea name="personaPrompt" id="qb-prompt" placeholder="简单告诉 TA 平时负责什么、怎么汇报给你..." style="min-height:68px;"></textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" id="quick-bot-cancel">取消</button>
          <button type="submit" class="primary">立即招募并开始对话</button>
        </div>
      </form>
    </div>
  </div>
`

/** The drawing as a part of the page's own script, where `esc` is there already. */
const AVATAR_DRAWING_SCRIPT = readFileSync(DRAWING, 'utf8').replace(/^export /gm, '').replace(/^const esc = .*$/m, '')

export const AVATAR_SCRIPT = `${AVATAR_DRAWING_SCRIPT}
      const BOT_TEMPLATES = [
        { id: 'researcher', icon: '🔍', name: '阿研', label: '深度情报研究员', role: 'researcher', face: { shape: 'circle', color: 'arctic', expression: 'curious', accessory: 'antenna' }, prompt: '负责帮我联网查证资料、对比多个来源、整理成清晰简明的结构化简报，并附上关键引用。' },
        { id: 'coder', icon: '💻', name: '阿码', label: '全栈工程搭档', role: 'coder', face: { shape: 'squircle', color: 'jade', expression: 'focused', accessory: 'visor' }, prompt: '负责写代码、排查 Bug、运行测试并验证结果。尽量先看真实文件，交付干净精炼的改动。' },
        { id: 'analyst', icon: '📊', name: '阿析', label: '数据与看板分析师', role: 'architect', face: { shape: 'hexagon', color: 'amber', expression: 'proud', accessory: 'halo' }, prompt: '负责做数据分析、SQL 统计和生成可交互 HTML 看板，把复杂结论用表格和关键数字呈现。' },
        { id: 'muse', icon: '✍️', name: '小鹿', label: '灵感与文案助手', role: 'companion', face: { shape: 'cloud', color: 'sakura', expression: 'happy', accessory: 'sprout' }, prompt: '负责头脑风暴、润色文案、梳理思路和陪伴聊天，语言自然有温度、不机械套话。' },
      ];

      let __nyxAvatarsMap = { primary: Object.assign({}, DEFAULT_NYX_AVATAR) };
      let __nyxPersonaCache = { agentName: 'Nyx', ownerTitle: '亲爱的', archetype: 'hacker-girlfriend', mood: 'balanced', intimacyLevel: 5 };
      let __nyxTeammatesCache = [];
      let __nyxLiveState = 'idle';
      let __nyxLiveText = '在线待命';
      let __studioDraft = Object.assign({}, DEFAULT_NYX_AVATAR);
      let __studioState = 'idle';
      let __studioTargetBotId = 'primary';
      let __qbFaceDraft = Object.assign({}, BOT_TEMPLATES[0].face);
      let __qbSelectedTpl = 'researcher';

      window.__nyxGetAvatar = function(botId) {
        const id = botId || 'primary';
        return __nyxAvatarsMap[id] || (id === 'primary' ? DEFAULT_NYX_AVATAR : { botId: id, shape: 'pebble', color: 'arctic', expression: 'attentive', accessory: 'none', label: '', customImage: '' });
      };
      window.__nyxRenderBotFace = function(botId, size, state) {
        return renderBotFaceSvg(window.__nyxGetAvatar(botId), size, state || (botId === 'primary' ? __nyxLiveState : 'idle'));
      };
      window.__nyxSyncLivingFaces = function() {
        const stateLabelMap = {
          idle: '在线待命',
          thinking: '正在思考…',
          working: '正在执行任务…',
          speaking: '正在聆听语音…',
          attention: '等你确认',
          done: '刚刚完成',
        };
        const labelText = __nyxLiveText || stateLabelMap[__nyxLiveState] || '在线待命';
        const sbFace = document.getElementById('sidebar-nyx-face');
        if (sbFace) {
          sbFace.className = 'nyx-face-wrap nyx-face-interactive state-' + __nyxLiveState;
          sbFace.innerHTML = renderBotFaceSvg(window.__nyxGetAvatar('primary'), 52, __nyxLiveState);
        }
        const sa = document.getElementById('sidebar-persona-arch');
        const primAv = window.__nyxGetAvatar('primary');
        if (sa) sa.textContent = (primAv.label || '私人主权搭档') + ' · ' + labelText;
        const hero = document.getElementById('hero-nyx-face');
        if (hero) {
          const activeBot = window.__nyxActiveBotId ? window.__nyxActiveBotId() : 'primary';
          const st = activeBot === 'primary' ? __nyxLiveState : 'idle';
          hero.className = 'nyx-face-wrap nyx-face-interactive state-' + st;
          hero.innerHTML = renderBotFaceSvg(window.__nyxGetAvatar(activeBot), 108, st);
        }
        const hdrFace = document.getElementById('chat-header-face');
        if (hdrFace) {
          const activeBot = window.__nyxActiveBotId ? window.__nyxActiveBotId() : 'primary';
          const st = activeBot === 'primary' ? __nyxLiveState : 'idle';
          hdrFace.className = 'nyx-face-wrap nyx-face-interactive state-' + st;
          hdrFace.innerHTML = renderBotFaceSvg(window.__nyxGetAvatar(activeBot), 30, st);
        }
        const actEl = document.getElementById('chat-live-activity');
        if (actEl) actEl.textContent = labelText;
        renderBotRoster();
      };

      window.__nyxSetLiveState = function(state, text) {
        __nyxLiveState = state || 'idle';
        if (text !== undefined) __nyxLiveText = text;
        else {
          const map = { idle: '在线待命', thinking: '正在思考…', working: '正在执行任务…', speaking: '正在聆听语音…', attention: '等你确认', done: '刚刚完成' };
          __nyxLiveText = map[__nyxLiveState] || '在线待命';
        }
        window.__nyxSyncLivingFaces();
      };

      function renderBotRoster() {
        const el = document.getElementById('sidebar-bot-roster');
        if (!el) return;
        const activeBot = window.__nyxActiveBotId ? window.__nyxActiveBotId() : 'primary';
        const items = [
          {
            id: 'primary',
            name: __nyxPersonaCache.agentName || 'Nyx',
            sub: window.__nyxGetAvatar('primary').label || '主搭档 · 总控',
          },
        ].concat((__nyxTeammatesCache || []).map(function(t) {
          const av = window.__nyxGetAvatar(t.id);
          return { id: t.id, name: t.name, sub: av.label || t.role };
        }));
        el.innerHTML = items.map(function(item) {
          const av = window.__nyxGetAvatar(item.id);
          const st = item.id === 'primary' ? __nyxLiveState : 'idle';
          const activeCls = activeBot === item.id ? ' active' : '';
          return '<div class="roster-row' + activeCls + '" data-roster-bot="' + esc(item.id) + '">' +
            '<span class="nyx-face-wrap state-' + st + '" style="width:30px;height:30px;">' + renderBotFaceSvg(av, 30, st) + '</span>' +
            '<div class="roster-meta"><strong>' + esc(item.name) + '</strong><span>' + esc(item.sub) + '</span></div>' +
            '<button type="button" class="roster-edit-btn" data-edit-bot="' + esc(item.id) + '" title="定制脸面">…</button>' +
          '</div>';
        }).join('');
      }

      window.__nyxUpdateAvatarsAndRoster = function(persona, avatars, teammates) {
        if (persona) __nyxPersonaCache = persona;
        if (Array.isArray(avatars)) {
          const next = {};
          avatars.forEach(function(a) { next[a.botId] = a; });
          if (!next.primary) next.primary = Object.assign({}, DEFAULT_NYX_AVATAR);
          __nyxAvatarsMap = next;
        }
        if (Array.isArray(teammates)) __nyxTeammatesCache = teammates;
        window.__nyxSyncLivingFaces();
      };

      // Smooth cursor gaze tracking for hero + sidebar living faces
      document.addEventListener('pointermove', function(ev) {
        const targets = document.querySelectorAll('#hero-nyx-face, #sidebar-nyx-face, #avatar-studio-preview .nyx-face-wrap');
        targets.forEach(function(el) {
          const rect = el.getBoundingClientRect();
          if (!rect.width) return;
          const dx = ev.clientX - (rect.left + rect.width / 2);
          const dy = ev.clientY - (rect.top + rect.height / 2);
          const dist = Math.hypot(dx, dy) || 1;
          const mag = Math.min(2.6, dist / 95);
          el.style.setProperty('--gx', ((dx / dist) * mag).toFixed(2) + 'px');
          el.style.setProperty('--gy', ((dy / dist) * mag).toFixed(2) + 'px');
        });
      }, { passive: true });

      // Avatar Studio Modal Rendering
      function renderStudioPreviewAndPickers() {
        const pv = document.getElementById('avatar-studio-preview');
        if (pv) {
          pv.innerHTML = '<div class="nyx-face-wrap state-' + __studioState + '" style="width:136px;height:136px;">' + renderBotFaceSvg(__studioDraft, 136, __studioState) + '</div>';
        }
        const pal = AV_PALETTES[__studioDraft.color] || AV_PALETTES['obsidian-gold'];
        const cn = document.getElementById('avatar-color-name');
        if (cn) cn.textContent = pal.name;
        const pName = document.getElementById('avatar-preview-name');
        if (pName) pName.textContent = (document.getElementById('avatar-name-input')?.value || '').trim() || (__studioTargetBotId === 'primary' ? (__nyxPersonaCache.agentName || 'Nyx') : 'Bot');
        const pLab = document.getElementById('avatar-preview-label');
        if (pLab) pLab.textContent = (document.getElementById('avatar-label-input')?.value || '').trim() || '私人主权搭档';
        const clearBtn = document.getElementById('avatar-photo-clear');
        if (clearBtn) clearBtn.style.display = __studioDraft.customImage ? 'block' : 'none';

        const shGrid = document.getElementById('avatar-shape-grid');
        if (shGrid) {
          shGrid.innerHTML = AV_SHAPES.map(function(sh) {
            const act = __studioDraft.shape === sh.id ? ' active' : '';
            const mini = renderBotFaceSvg({ shape: sh.id, color: __studioDraft.color, expression: __studioDraft.expression, accessory: 'none' }, 30, 'idle');
            return '<button type="button" class="studio-tile' + act + '" data-av-shape="' + sh.id + '"><span style="width:30px;height:30px;display:block;">' + mini + '</span><span>' + sh.label + '</span></button>';
          }).join('');
        }
        const exGrid = document.getElementById('avatar-expr-grid');
        if (exGrid) {
          exGrid.innerHTML = AV_EXPRS.map(function(ex) {
            const act = __studioDraft.expression === ex.id ? ' active' : '';
            const mini = renderBotFaceSvg({ shape: __studioDraft.shape, color: __studioDraft.color, expression: ex.id, accessory: 'none' }, 30, 'idle');
            return '<button type="button" class="studio-tile' + act + '" data-av-expr="' + ex.id + '"><span style="width:30px;height:30px;display:block;">' + mini + '</span><span>' + ex.label + '</span></button>';
          }).join('');
        }
        const colRow = document.getElementById('avatar-color-row');
        if (colRow) {
          colRow.innerHTML = AV_COLOR_KEYS.map(function(ck) {
            const p = AV_PALETTES[ck];
            const act = __studioDraft.color === ck ? ' active' : '';
            return '<button type="button" class="studio-swatch' + act + '" data-av-color="' + ck + '" title="' + p.name + '" style="background:linear-gradient(135deg,' + p.bodyA + ',' + p.bodyB + ');"></button>';
          }).join('');
        }
        const accRow = document.getElementById('avatar-acc-row');
        if (accRow) {
          accRow.innerHTML = AV_ACCS.map(function(ac) {
            const act = __studioDraft.accessory === ac.id ? ' active' : '';
            return '<button type="button" class="chip-btn' + act + '" data-av-acc="' + ac.id + '">' + ac.label + '</button>';
          }).join('');
        }
      }

      window.__nyxOpenAvatarStudio = function(botId) {
        __studioTargetBotId = botId || 'primary';
        const cur = window.__nyxGetAvatar(__studioTargetBotId);
        __studioDraft = Object.assign({}, cur);
        __studioState = 'idle';
        const isPrimary = __studioTargetBotId === 'primary';
        const idFields = document.getElementById('avatar-identity-fields');
        const archWrap = document.getElementById('avatar-archetype-wrap');
        if (idFields) idFields.style.display = isPrimary ? 'grid' : 'none';
        if (archWrap) archWrap.style.display = isPrimary ? 'block' : 'none';
        const heading = document.getElementById('avatar-studio-heading');
        if (heading) {
          if (isPrimary) heading.textContent = '脸面与身份工坊 · ' + (__nyxPersonaCache.agentName || 'Nyx');
          else {
            const tm = (__nyxTeammatesCache || []).find(function(t) { return t.id === __studioTargetBotId; });
            heading.textContent = '定制分身脸面 · ' + (tm ? tm.name : __studioTargetBotId);
          }
        }
        const nameIn = document.getElementById('avatar-name-input');
        const ownerIn = document.getElementById('avatar-owner-input');
        const labelIn = document.getElementById('avatar-label-input');
        const archSel = document.getElementById('avatar-archetype-select');
        if (nameIn) nameIn.value = __nyxPersonaCache.agentName || 'Nyx';
        if (ownerIn) ownerIn.value = __nyxPersonaCache.ownerTitle || '亲爱的';
        if (labelIn) labelIn.value = cur.label || (isPrimary ? '私人主权搭档' : '');
        if (archSel) archSel.value = __nyxPersonaCache.archetype || 'hacker-girlfriend';
        document.querySelectorAll('#avatar-state-pills .chip-btn').forEach(function(b) {
          b.classList.toggle('active', b.dataset.astate === 'idle');
        });
        renderStudioPreviewAndPickers();
        document.getElementById('avatar-studio-modal')?.classList.add('open');
      };
      function closeAvatarStudio() {
        document.getElementById('avatar-studio-modal')?.classList.remove('open');
      }
      document.getElementById('avatar-studio-close')?.addEventListener('click', closeAvatarStudio);
      document.getElementById('avatar-cancel-btn')?.addEventListener('click', closeAvatarStudio);
      document.getElementById('avatar-studio-modal')?.addEventListener('click', function(ev) {
        if (ev.target.id === 'avatar-studio-modal') closeAvatarStudio();
      });
      document.getElementById('avatar-name-input')?.addEventListener('input', renderStudioPreviewAndPickers);
      document.getElementById('avatar-label-input')?.addEventListener('input', renderStudioPreviewAndPickers);
      document.getElementById('avatar-state-pills')?.addEventListener('click', function(ev) {
        const b = ev.target.closest('button[data-astate]');
        if (!b) return;
        __studioState = b.dataset.astate;
        document.querySelectorAll('#avatar-state-pills .chip-btn').forEach(function(x) {
          x.classList.toggle('active', x.dataset.astate === __studioState);
        });
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-shape-grid')?.addEventListener('click', function(ev) {
        const b = ev.target.closest('button[data-av-shape]');
        if (!b) return;
        __studioDraft.shape = b.dataset.avShape;
        __studioDraft.customImage = '';
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-expr-grid')?.addEventListener('click', function(ev) {
        const b = ev.target.closest('button[data-av-expr]');
        if (!b) return;
        __studioDraft.expression = b.dataset.avExpr;
        __studioDraft.customImage = '';
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-color-row')?.addEventListener('click', function(ev) {
        const b = ev.target.closest('button[data-av-color]');
        if (!b) return;
        __studioDraft.color = b.dataset.avColor;
        __studioDraft.customImage = '';
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-acc-row')?.addEventListener('click', function(ev) {
        const b = ev.target.closest('button[data-av-acc]');
        if (!b) return;
        __studioDraft.accessory = b.dataset.avAcc;
        __studioDraft.customImage = '';
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-random-btn')?.addEventListener('click', function() {
        __studioDraft.shape = AV_SHAPES[Math.floor(Math.random() * AV_SHAPES.length)].id;
        __studioDraft.color = AV_COLOR_KEYS[Math.floor(Math.random() * AV_COLOR_KEYS.length)];
        __studioDraft.expression = AV_EXPRS[Math.floor(Math.random() * AV_EXPRS.length)].id;
        __studioDraft.accessory = AV_ACCS[Math.floor(Math.random() * AV_ACCS.length)].id;
        __studioDraft.customImage = '';
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-reset-btn')?.addEventListener('click', function() {
        __studioDraft = Object.assign({}, DEFAULT_NYX_AVATAR, { botId: __studioTargetBotId });
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-photo-btn')?.addEventListener('click', function() {
        document.getElementById('avatar-photo-input')?.click();
      });
      document.getElementById('avatar-photo-clear')?.addEventListener('click', function() {
        __studioDraft.customImage = '';
        renderStudioPreviewAndPickers();
      });
      document.getElementById('avatar-photo-input')?.addEventListener('change', function(ev) {
        const file = ev.target.files && ev.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = function() {
          const img = new Image();
          img.onload = function() {
            const c = document.createElement('canvas');
            c.width = 192;
            c.height = 192;
            const ctx = c.getContext('2d');
            const minSide = Math.min(img.width, img.height);
            const sx = (img.width - minSide) / 2;
            const sy = (img.height - minSide) / 2;
            ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, 192, 192);
            __studioDraft.customImage = c.toDataURL('image/jpeg', 0.88);
            renderStudioPreviewAndPickers();
          };
          img.src = String(reader.result || '');
        };
        reader.readAsDataURL(file);
        ev.target.value = '';
      });
      document.getElementById('avatar-download-btn')?.addEventListener('click', function() {
        const svg = renderBotFaceSvg(Object.assign({}, __studioDraft, { customImage: '' }), 256, 'idle');
        const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'nyx-face-' + __studioDraft.shape + '-' + __studioDraft.color + '.svg';
        a.click();
        setTimeout(function() { URL.revokeObjectURL(a.href); }, 1000);
      });
      document.getElementById('avatar-save-btn')?.addEventListener('click', async function() {
        try {
          const labelVal = (document.getElementById('avatar-label-input')?.value || '').trim();
          await postAction('avatar.update', {
            botId: __studioTargetBotId,
            shape: __studioDraft.shape,
            color: __studioDraft.color,
            expression: __studioDraft.expression,
            accessory: __studioDraft.accessory,
            label: labelVal,
            customImage: __studioDraft.customImage || '',
          });
          if (__studioTargetBotId === 'primary') {
            const agentName = (document.getElementById('avatar-name-input')?.value || '').trim();
            const ownerTitle = (document.getElementById('avatar-owner-input')?.value || '').trim();
            const archetype = document.getElementById('avatar-archetype-select')?.value;
            if (agentName && ownerTitle) {
              await postAction('persona.update', { agentName, ownerTitle, archetype });
            }
          }
          notify('新脸面已保存并换上');
          closeAvatarStudio();
          await load();
        } catch (err) {
          notify('保存失败: ' + err.message, true);
        }
      });

      // Quick Bot Recruit Modal
      function renderQuickBotTemplates() {
        const tplEl = document.getElementById('quick-bot-templates');
        if (tplEl) {
          tplEl.innerHTML = BOT_TEMPLATES.map(function(t) {
            const act = __qbSelectedTpl === t.id ? ' active' : '';
            return '<button type="button" class="tpl-card' + act + '" data-qb-tpl="' + t.id + '">' +
              '<span class="nyx-face-wrap" style="width:44px;height:44px;">' + renderBotFaceSvg(t.face, 44, 'idle') + '</span>' +
              '<div><strong>' + esc(t.name) + '</strong><span>' + esc(t.label) + '</span></div>' +
            '</button>';
          }).join('');
        }
        const pv = document.getElementById('quick-bot-preview');
        if (pv) {
          pv.innerHTML = '<span class="nyx-face-wrap" style="width:62px;height:62px;">' + renderBotFaceSvg(__qbFaceDraft, 62, 'idle') + '</span>';
        }
      }
      function applyQbTemplate(id) {
        const tpl = BOT_TEMPLATES.find(function(t) { return t.id === id; }) || BOT_TEMPLATES[0];
        __qbSelectedTpl = tpl.id;
        __qbFaceDraft = Object.assign({}, tpl.face);
        const n = document.getElementById('qb-name');
        const l = document.getElementById('qb-label');
        const r = document.getElementById('qb-role');
        const p = document.getElementById('qb-prompt');
        if (n) n.value = tpl.name;
        if (l) l.value = tpl.label;
        if (r) r.value = tpl.role;
        if (p) p.value = tpl.prompt;
        renderQuickBotTemplates();
      }
      window.__nyxOpenQuickBotModal = function() {
        applyQbTemplate('researcher');
        document.getElementById('quick-bot-modal')?.classList.add('open');
      };
      function closeQuickBotModal() {
        document.getElementById('quick-bot-modal')?.classList.remove('open');
      }
      document.getElementById('quick-bot-close')?.addEventListener('click', closeQuickBotModal);
      document.getElementById('quick-bot-cancel')?.addEventListener('click', closeQuickBotModal);
      document.getElementById('quick-bot-modal')?.addEventListener('click', function(ev) {
        if (ev.target.id === 'quick-bot-modal') closeQuickBotModal();
      });
      document.getElementById('quick-bot-templates')?.addEventListener('click', function(ev) {
        const btn = ev.target.closest('button[data-qb-tpl]');
        if (btn) applyQbTemplate(btn.dataset.qbTpl);
      });
      document.getElementById('qb-randomize-face')?.addEventListener('click', function() {
        __qbFaceDraft = {
          shape: AV_SHAPES[Math.floor(Math.random() * AV_SHAPES.length)].id,
          color: AV_COLOR_KEYS[Math.floor(Math.random() * AV_COLOR_KEYS.length)],
          expression: AV_EXPRS[Math.floor(Math.random() * AV_EXPRS.length)].id,
          accessory: AV_ACCS[Math.floor(Math.random() * AV_ACCS.length)].id,
        };
        renderQuickBotTemplates();
      });
      document.getElementById('quick-bot-form')?.addEventListener('submit', async function(ev) {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const name = String(fd.get('name') || '').trim();
        const label = String(fd.get('label') || '').trim();
        const role = String(fd.get('role') || 'researcher');
        const personaPrompt = String(fd.get('personaPrompt') || '').trim();
        if (!name) return;
        try {
          const res = await postAction('teammate.create', { name, role, personaPrompt });
          const createdId = res.result && res.result.id;
          if (createdId) {
            await postAction('avatar.update', {
              botId: createdId,
              shape: __qbFaceDraft.shape,
              color: __qbFaceDraft.color,
              expression: __qbFaceDraft.expression,
              accessory: __qbFaceDraft.accessory,
              label: label || role,
            });
          }
          notify('已招募分身搭档：' + name);
          closeQuickBotModal();
          await load();
          if (createdId && window.__nyxSelectBot) window.__nyxSelectBot(createdId);
          setTab('chat');
        } catch (err) {
          notify('招募失败: ' + err.message, true);
        }
      });

      // Roster clicks & Face Studio triggers
      document.getElementById('sidebar-bot-roster')?.addEventListener('click', function(ev) {
        const editBtn = ev.target.closest('button[data-edit-bot]');
        if (editBtn) {
          ev.stopPropagation();
          window.__nyxOpenAvatarStudio(editBtn.dataset.editBot);
          return;
        }
        const row = ev.target.closest('.roster-row[data-roster-bot]');
        if (row && window.__nyxSelectBot) {
          window.__nyxSelectBot(row.dataset.rosterBot);
          setTab('chat');
        }
      });
      document.getElementById('open-avatar-studio-btn')?.addEventListener('click', function() {
        window.__nyxOpenAvatarStudio('primary');
      });
      document.getElementById('sidebar-nyx-face')?.addEventListener('click', function() {
        window.__nyxOpenAvatarStudio('primary');
      });
      document.getElementById('open-quick-bot-btn')?.addEventListener('click', function() {
        window.__nyxOpenQuickBotModal();
      });
`
