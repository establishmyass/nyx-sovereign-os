/**
 * Grok Bot-inspired Living Character Face System (`@nyx-os/web/avatar-engine`).
 * Zero-dependency procedural SVG character renderer with 12 silhouettes, 12 couture
 * palettes (zero purple-on-dark), 12 expressive dual-capsule eye states, 8 accessories,
 * 6 animated lifecycle states, cursor gaze tracking, Face & Identity Studio modal,
 * and 1-click Quick Bot Recruit modal.
 * @module @nyx-os/web/avatar-engine
 */

/** Canonical server-side default Nyx face SVG (`neko` + `obsidian-gold` + `curious` + `crescent`). */
export function renderServerNyxFaceSvg(size: number = 48): string {
  const uid = `nyxSvr${size}`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100" fill="none">
  <defs>
    <radialGradient id="${uid}bg" cx="50%" cy="34%" r="72%">
      <stop offset="0%" stop-color="#222736"/>
      <stop offset="100%" stop-color="#101218"/>
    </radialGradient>
    <linearGradient id="${uid}hood" x1="18" y1="12" x2="82" y2="92" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#2a3142"/>
      <stop offset="55%" stop-color="#1b1f2b"/>
      <stop offset="100%" stop-color="#12151d"/>
    </linearGradient>
    <linearGradient id="${uid}gold" x1="60" y1="14" x2="84" y2="38" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#fae2aa"/>
      <stop offset="55%" stop-color="#e5a93c"/>
      <stop offset="100%" stop-color="#b7791f"/>
    </linearGradient>
    <radialGradient id="${uid}face" cx="46%" cy="38%" r="68%">
      <stop offset="0%" stop-color="#fffdf8"/>
      <stop offset="100%" stop-color="#efe8db"/>
    </radialGradient>
  </defs>
  <rect x="2" y="2" width="96" height="96" rx="28" fill="url(#${uid}bg)" stroke="#e5a93c" stroke-opacity="0.28" stroke-width="1.6"/>
  <ellipse cx="50" cy="86" rx="26" ry="5.5" fill="#000000" fill-opacity="0.34"/>
  <g transform="rotate(-2.5 50 56)">
    <path d="M23 44 L17 17 C16.5 14 19.5 12.2 22.4 13.8 L38.5 23.2 C42.2 21.8 46 21.2 50 21.2 C54 21.2 57.8 21.8 61.5 23.2 L77.6 13.8 C80.5 12.2 83.5 14 83 17 L77 44 C81.6 50.8 83 60 80.2 69.2 C76.6 80.2 64.8 86 50 86 C35.2 86 23.4 80.2 19.8 69.2 C17 60 18.4 50.8 23 44 Z" fill="url(#${uid}hood)" stroke="#475068" stroke-opacity="0.55" stroke-width="1.4"/>
    <path d="M24.2 35 L20.8 20.6 C20.6 19.6 21.6 18.9 22.6 19.4 L33.5 25.8 C29.5 28.1 26.3 31.3 24.2 35 Z" fill="#e5a93c" fill-opacity="0.32"/>
    <path d="M75.8 35 L79.2 20.6 C79.4 19.6 78.4 18.9 77.4 19.4 L66.5 25.8 C70.5 28.1 73.7 31.3 75.8 35 Z" fill="#e5a93c" fill-opacity="0.32"/>
    <path d="M29 36 C36 28 64 28 71 36" stroke="#ffffff" stroke-opacity="0.14" stroke-width="2.2" stroke-linecap="round"/>
    <ellipse cx="50" cy="57.5" rx="26.5" ry="22.8" fill="url(#${uid}face)"/>
    <ellipse cx="32.5" cy="64.5" rx="5.2" ry="3" fill="#f28b82" fill-opacity="0.34"/>
    <ellipse cx="67.5" cy="64.5" rx="5.2" ry="3" fill="#f28b82" fill-opacity="0.34"/>
    <rect x="35.2" y="45.2" width="8.6" height="19.6" rx="4.3" fill="#171a22"/>
    <circle cx="38.2" cy="49.8" r="2.1" fill="#ffffff" fill-opacity="0.92"/>
    <ellipse cx="40.6" cy="60.4" rx="2" ry="1.3" fill="#e5a93c" fill-opacity="0.55"/>
    <rect x="56.2" y="44.2" width="8.8" height="20.6" rx="4.4" fill="#171a22"/>
    <circle cx="59.2" cy="49.2" r="2.2" fill="#ffffff" fill-opacity="0.94"/>
    <ellipse cx="61.6" cy="60.4" rx="2" ry="1.3" fill="#e5a93c" fill-opacity="0.55"/>
    <g transform="translate(65 16)">
      <path d="M11.2 1.8 A8.4 8.4 0 1 0 17.6 13.8 A6.8 6.8 0 1 1 11.2 1.8 Z" fill="url(#${uid}gold)"/>
      <path d="M14.2 3.4 L15.2 6.2 L18 7.2 L15.2 8.2 L14.2 11 L13.2 8.2 L10.4 7.2 L13.2 6.2 Z" fill="#fffdf8"/>
    </g>
  </g>
</svg>`
}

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

/** Her faces: shapes, colors, expressions and accessories, and the function that draws them. */
export const AVATAR_DRAWING_SCRIPT = `
      const AV_SHAPES = [
        { id: 'neko', label: '猫耳' },
        { id: 'pebble', label: '鹅卵石' },
        { id: 'squircle', label: '方圆' },
        { id: 'circle', label: '团子' },
        { id: 'cloud', label: '云朵' },
        { id: 'crystal', label: '棱晶' },
        { id: 'droplet', label: '水滴' },
        { id: 'capsule', label: '胶囊' },
        { id: 'shield', label: '盾徽' },
        { id: 'starblob', label: '星泡' },
        { id: 'arch', label: '穹顶' },
        { id: 'hexagon', label: '六角' },
      ];
      const AV_EXPRS = [
        { id: 'curious', label: '好奇' },
        { id: 'happy', label: '开心' },
        { id: 'attentive', label: '专注' },
        { id: 'wink', label: '眨眼' },
        { id: 'excited', label: '星眼' },
        { id: 'proud', label: '得意' },
        { id: 'focused', label: '锐利' },
        { id: 'shy', label: '害羞' },
        { id: 'surprised', label: '惊讶' },
        { id: 'mischievous', label: '坏笑' },
        { id: 'sleepy', label: '慵懒' },
        { id: 'cool', label: '酷墨镜' },
      ];
      const AV_PALETTES = {
        'obsidian-gold': { name: '黑金夜曜', stageA: '#222736', stageB: '#101218', bodyA: '#2a3142', bodyB: '#141720', stroke: '#4b556e', faceA: '#fffdf8', faceB: '#efe8db', eye: '#171a22', glint: '#e5a93c', blush: '#f28b82', accent: '#e5a93c', spirit: false },
        'sakura':        { name: '樱花粉雾', stageA: '#2a1d24', stageB: '#130f12', bodyA: '#f5aac0', bodyB: '#d87590', stroke: '#f8ccd8', faceA: '#fffaf8', faceB: '#f7e9ec', eye: '#2a161c', glint: '#ffffff', blush: '#ee6a88', accent: '#f4a4b8', spirit: false },
        'arctic':        { name: '极光冰蓝', stageA: '#162432', stageB: '#0d131a', bodyA: '#5bc9f5', bodyB: '#2782b8', stroke: '#9be0fc', faceA: '#f7fbff', faceB: '#e3f0f8', eye: '#102130', glint: '#38bdf8', blush: '#f299a0', accent: '#38bdf8', spirit: false },
        'jade':          { name: '翡翠青玉', stageA: '#142620', stageB: '#0c1411', bodyA: '#46d39a', bodyB: '#1e8c63', stroke: '#93ecc7', faceA: '#f7fcf9', faceB: '#e2f2eb', eye: '#10261e', glint: '#34d399', blush: '#f29b94', accent: '#34d399', spirit: false },
        'amber':         { name: '暖阳琥珀', stageA: '#292014', stageB: '#130f0a', bodyA: '#f7bd52', bodyB: '#d57c1c', stroke: '#fde09e', faceA: '#fffbf3', faceB: '#f7ecd9', eye: '#26190c', glint: '#f59e0b', blush: '#ef7a68', accent: '#f59e0b', spirit: false },
        'crimson':       { name: '朱砂绯红', stageA: '#2a1719', stageB: '#140c0d', bodyA: '#ee6363', bodyB: '#b52b2b', stroke: '#f8a5a5', faceA: '#fff9f8', faceB: '#f6e4e4', eye: '#281213', glint: '#f87171', blush: '#e85d68', accent: '#f87171', spirit: false },
        'porcelain':     { name: '羊脂白玉', stageA: '#242730', stageB: '#14161b', bodyA: '#fbf8f2', bodyB: '#ddd6c7', stroke: '#ffffff', faceA: '#fffdf9', faceB: '#f2ece0', eye: '#181b22', glint: '#e5a93c', blush: '#f08c84', accent: '#e5a93c', spirit: true },
        'mint':          { name: '薄荷青绿', stageA: '#152626', stageB: '#0d1414', bodyA: '#55d8cc', bodyB: '#238c84', stroke: '#a0ede6', faceA: '#f5fcfb', faceB: '#e1f2f0', eye: '#102624', glint: '#2dd4bf', blush: '#f29b98', accent: '#2dd4bf', spirit: false },
        'titanium':      { name: '钛金岩灰', stageA: '#20242c', stageB: '#101216', bodyA: '#7a8496', bodyB: '#444c5b', stroke: '#aeb7c7', faceA: '#f7f8fa', faceB: '#e5e8ee', eye: '#171a20', glint: '#cbd5e1', blush: '#eb8f8a', accent: '#94a3b8', spirit: false },
        'mocha':         { name: '摩卡暖棕', stageA: '#261e18', stageB: '#120e0b', bodyA: '#b4825b', bodyB: '#744c30', stroke: '#d8b496', faceA: '#fdf8f3', faceB: '#f1e4d6', eye: '#24180f', glint: '#d69e66', blush: '#ec8474', accent: '#d69e66', spirit: false },
        'starlight':     { name: '星辰鎏金', stageA: '#241f14', stageB: '#120f09', bodyA: '#f9dc98', bodyB: '#c58a22', stroke: '#fef0ca', faceA: '#fffdf7', faceB: '#f7edcf', eye: '#21190b', glint: '#f6d58e', blush: '#ee7f6e', accent: '#f6d58e', spirit: true },
        'ink':           { name: '深渊纯墨', stageA: '#1a1d26', stageB: '#0c0e13', bodyA: '#222632', bodyB: '#11141c', stroke: '#444d63', faceA: '#252a38', faceB: '#171b24', eye: '#f6d58e', glint: '#38bdf8', blush: '#e5857b', accent: '#38bdf8', spirit: true },
      };
      const AV_COLOR_KEYS = Object.keys(AV_PALETTES);
      const AV_ACCS = [
        { id: 'crescent', label: '星月发卡' },
        { id: 'none', label: '极简留白' },
        { id: 'headphones', label: '耳机' },
        { id: 'halo', label: '光环' },
        { id: 'visor', label: '极光护目镜' },
        { id: 'crown', label: '迷你皇冠' },
        { id: 'sprout', label: '小嫩芽' },
        { id: 'antenna', label: '灵感天线' },
      ];
      const DEFAULT_NYX_AVATAR = {
        botId: 'primary',
        shape: 'neko',
        color: 'obsidian-gold',
        expression: 'curious',
        accessory: 'crescent',
        label: '私人主权搭档',
        customImage: '',
      };
      let __avUidCounter = 1;

      function avShapeBody(shape, pal, uid) {
        const fill = 'url(#' + uid + 'body)';
        const isDarkBody = pal.name === '黑金夜曜' || pal.name === '深渊纯墨';
        const isSpiritShape = shape !== 'neko' && shape !== 'squircle' && shape !== 'arch' && shape !== 'shield' && shape !== 'hexagon';
        const strokeAttr = (isDarkBody && isSpiritShape)
          ? ' stroke="' + pal.accent + '" stroke-opacity="0.58" stroke-width="1.6"'
          : ' stroke="' + pal.stroke + '" stroke-opacity="0.52" stroke-width="1.35"';
        const innerFace = function(cy, rx, ry) {
          if (pal.spirit && pal.bodyA !== '#2a3142' && pal.stroke !== '#444d63') {
            return '<ellipse cx="38" cy="34" rx="16" ry="7" transform="rotate(-18 38 34)" fill="#ffffff" fill-opacity="0.22"/>';
          }
          if (!isSpiritShape) {
            return '<ellipse cx="50" cy="' + cy + '" rx="' + rx + '" ry="' + ry + '" fill="url(#' + uid + 'face)"/>';
          }
          return '<ellipse cx="39" cy="33" rx="15" ry="6.5" transform="rotate(-18 39 33)" fill="#ffffff" fill-opacity="0.18"/>';
        };
        if (shape === 'neko') {
          return '<path d="M23 44 L17 17 C16.5 14 19.5 12.2 22.4 13.8 L38.5 23.2 C42.2 21.8 46 21.2 50 21.2 C54 21.2 57.8 21.8 61.5 23.2 L77.6 13.8 C80.5 12.2 83.5 14 83 17 L77 44 C81.6 50.8 83 60 80.2 69.2 C76.6 80.2 64.8 86 50 86 C35.2 86 23.4 80.2 19.8 69.2 C17 60 18.4 50.8 23 44 Z" fill="' + fill + '"' + strokeAttr + '/>' +
            '<path d="M24.2 35 L20.8 20.6 C20.6 19.6 21.6 18.9 22.6 19.4 L33.5 25.8 C29.5 28.1 26.3 31.3 24.2 35 Z" fill="' + pal.accent + '" fill-opacity="0.34"/>' +
            '<path d="M75.8 35 L79.2 20.6 C79.4 19.6 78.4 18.9 77.4 19.4 L66.5 25.8 C70.5 28.1 73.7 31.3 75.8 35 Z" fill="' + pal.accent + '" fill-opacity="0.34"/>' +
            innerFace(57.5, 26.5, 22.8);
        }
        if (shape === 'pebble') {
          return '<path d="M22 52 C20 31 35 17 55 18 C74 19 85 33 83 54 C81 74 68 85 48 85 C29 85 23 71 22 52 Z" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(56, 25, 21);
        }
        if (shape === 'squircle') {
          return '<rect x="16" y="19" width="68" height="66" rx="26" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(55, 26.5, 22.5);
        }
        if (shape === 'circle') {
          return '<circle cx="50" cy="52" r="34" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(55, 25, 21);
        }
        if (shape === 'cloud') {
          return '<path d="M26 78 C15 76 11 62 19 54 C16 42 26 30 38 33 C42 21 60 20 65 32 C77 30 87 41 82 54 C90 63 85 77 73 79 C63 83 37 83 26 78 Z" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(55, 24, 19);
        }
        if (shape === 'crystal') {
          return '<path d="M50 15 L77 31 L82 62 L58 85 L34 83 L17 58 L24 29 Z" stroke-linejoin="round" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(55, 23, 19);
        }
        if (shape === 'droplet') {
          return '<path d="M50 14 C64 31 82 46 82 61 C82 77 68 86 50 86 C32 86 18 77 18 61 C18 46 36 31 50 14 Z" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(59, 23, 19);
        }
        if (shape === 'capsule') {
          return '<rect x="23" y="16" width="54" height="70" rx="27" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(54, 21, 18);
        }
        if (shape === 'shield') {
          return '<path d="M50 16 L80 27 C81 51 74 73 50 86 C26 73 19 51 20 27 Z" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(53, 23.5, 20);
        }
        if (shape === 'starblob') {
          return '<path d="M50 15 C59 15 62 28 71 31 C80 34 86 43 81 53 C77 61 81 73 72 79 C63 85 56 80 50 80 C44 80 37 85 28 79 C19 73 23 61 19 53 C14 43 20 34 29 31 C38 28 41 15 50 15 Z" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(54, 23, 19);
        }
        if (shape === 'arch') {
          return '<path d="M18 60 C18 32 31 18 50 18 C69 18 82 32 82 60 L82 70 C82 79 75 84 66 84 L34 84 C25 84 18 79 18 70 Z" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(56, 25.5, 21.5);
        }
        return '<path d="M50 16 L80 33 L80 68 L50 85 L20 68 L20 33 Z" stroke-linejoin="round" fill="' + fill + '"' + strokeAttr + '/>' + innerFace(54, 24.5, 20.5);
      }

      function avEyesMarkup(expr, pal, isSpiritBody) {
        const isDarkSpirit = (pal.name === '深渊纯墨') || (isSpiritBody && pal.name === '黑金夜曜');
        const eyeCol = isDarkSpirit ? pal.accent : pal.eye;
        const hi = isDarkSpirit ? '#fffdf8' : '#ffffff';
        const g = isDarkSpirit ? '#fffdf8' : pal.glint;
        const cheek = '<ellipse cx="31.5" cy="64.5" rx="5" ry="2.8" fill="' + pal.blush + '" fill-opacity="' + (expr === 'shy' ? '0.58' : (isDarkSpirit ? '0.42' : '0.32')) + '"/>' +
          '<ellipse cx="68.5" cy="64.5" rx="5" ry="2.8" fill="' + pal.blush + '" fill-opacity="' + (expr === 'shy' ? '0.58' : (isDarkSpirit ? '0.42' : '0.32')) + '"/>';
        const wrap = function(inner) {
          return cheek + '<g class="nyx-eyes"><g class="' + (expr === 'cool' || expr === 'happy' || expr === 'sleepy' ? '' : 'nyx-eyes-blink') + '">' + inner + '</g></g>';
        };
        if (expr === 'happy') {
          return wrap('<path d="M33 56 Q39 46 45 56" stroke="' + eyeCol + '" stroke-width="5.2" stroke-linecap="round" fill="none"/>' +
            '<path d="M55 56 Q61 46 67 56" stroke="' + eyeCol + '" stroke-width="5.2" stroke-linecap="round" fill="none"/>');
        }
        if (expr === 'wink') {
          return wrap('<rect x="35.2" y="45" width="8.6" height="19.8" rx="4.3" fill="' + eyeCol + '"/>' +
            '<circle cx="38.2" cy="49.8" r="2.1" fill="' + hi + '" fill-opacity="0.92"/>' +
            '<path d="M55 55.5 Q61 47.5 67 55.5" stroke="' + eyeCol + '" stroke-width="5" stroke-linecap="round" fill="none"/>');
        }
        if (expr === 'excited') {
          return wrap('<path d="M39.5 43 L42.1 51.2 L49 54.4 L42.1 57.6 L39.5 65.8 L36.9 57.6 L30 54.4 L36.9 51.2 Z" fill="' + eyeCol + '"/>' +
            '<circle cx="39.5" cy="54.4" r="2.1" fill="' + g + '"/>' +
            '<path d="M60.5 43 L63.1 51.2 L70 54.4 L63.1 57.6 L60.5 65.8 L57.9 57.6 L51 54.4 L57.9 51.2 Z" fill="' + eyeCol + '"/>' +
            '<circle cx="60.5" cy="54.4" r="2.1" fill="' + g + '"/>');
        }
        if (expr === 'proud') {
          return wrap('<path d="M33.5 52 Q39.5 60 45.5 52" stroke="' + eyeCol + '" stroke-width="5" stroke-linecap="round" fill="none"/>' +
            '<path d="M54.5 52 Q60.5 60 66.5 52" stroke="' + eyeCol + '" stroke-width="5" stroke-linecap="round" fill="none"/>');
        }
        if (expr === 'focused') {
          return wrap('<path d="M33.5 48.5 L45 52.5 L45 60 C45 62.6 42.6 64 39.2 64 C35.8 64 33.5 62.2 33.5 59 Z" fill="' + eyeCol + '"/>' +
            '<circle cx="38" cy="54.8" r="1.7" fill="' + hi + '" fill-opacity="0.9"/>' +
            '<path d="M66.5 48.5 L55 52.5 L55 60 C55 62.6 57.4 64 60.8 64 C64.2 64 66.5 62.2 66.5 59 Z" fill="' + eyeCol + '"/>' +
            '<circle cx="62" cy="54.8" r="1.7" fill="' + hi + '" fill-opacity="0.9"/>');
        }
        if (expr === 'shy') {
          return wrap('<rect x="35.8" y="47.5" width="7.8" height="17" rx="3.9" transform="rotate(6 39.7 56)" fill="' + eyeCol + '"/>' +
            '<circle cx="38.8" cy="51.6" r="1.8" fill="' + hi + '" fill-opacity="0.92"/>' +
            '<rect x="56.4" y="47.5" width="7.8" height="17" rx="3.9" transform="rotate(-6 60.3 56)" fill="' + eyeCol + '"/>' +
            '<circle cx="59.4" cy="51.6" r="1.8" fill="' + hi + '" fill-opacity="0.92"/>');
        }
        if (expr === 'surprised') {
          return wrap('<ellipse cx="39.5" cy="54.5" rx="6.2" ry="7.4" fill="' + eyeCol + '"/>' +
            '<circle cx="37.6" cy="51.5" r="2.2" fill="' + hi + '"/>' +
            '<ellipse cx="60.5" cy="54.5" rx="6.2" ry="7.4" fill="' + eyeCol + '"/>' +
            '<circle cx="58.6" cy="51.5" r="2.2" fill="' + hi + '"/>');
        }
        if (expr === 'mischievous') {
          return wrap('<rect x="34.5" y="51.5" width="9.8" height="11.8" rx="4.5" transform="rotate(-8 39.4 57)" fill="' + eyeCol + '"/>' +
            '<circle cx="38" cy="54.5" r="1.7" fill="' + g + '"/>' +
            '<rect x="55.7" y="49.5" width="9.8" height="13.8" rx="4.5" transform="rotate(8 60.6 56)" fill="' + eyeCol + '"/>' +
            '<circle cx="59.5" cy="53.5" r="1.8" fill="' + hi + '"/>');
        }
        if (expr === 'sleepy') {
          return wrap('<path d="M33.5 56 Q39.5 59.5 45.5 56" stroke="' + eyeCol + '" stroke-width="4.4" stroke-linecap="round" fill="none"/>' +
            '<path d="M54.5 56 Q60.5 59.5 66.5 56" stroke="' + eyeCol + '" stroke-width="4.4" stroke-linecap="round" fill="none"/>');
        }
        if (expr === 'cool') {
          return wrap('<path d="M27 50 H73 L70 59.5 C69 62.5 66 64 62.5 64 H56.5 C53 64 51.5 61.5 50 57.5 C48.5 61.5 47 64 43.5 64 H37.5 C34 64 31 62.5 30 59.5 Z" fill="#121620" stroke="' + pal.accent + '" stroke-opacity="0.7" stroke-width="1.2"/>' +
            '<path d="M31.5 52.5 L38 52.5 L35 60 L32 60 Z" fill="#ffffff" fill-opacity="0.22"/>' +
            '<path d="M54.5 52.5 L61 52.5 L58 60 L55 60 Z" fill="#ffffff" fill-opacity="0.22"/>');
        }
        if (expr === 'attentive') {
          return wrap('<rect x="35.4" y="45" width="8.6" height="19.6" rx="4.3" fill="' + eyeCol + '"/>' +
            '<circle cx="38.2" cy="49.8" r="2.1" fill="' + hi + '" fill-opacity="0.92"/>' +
            '<rect x="56" y="45" width="8.6" height="19.6" rx="4.3" fill="' + eyeCol + '"/>' +
            '<circle cx="58.8" cy="49.8" r="2.1" fill="' + hi + '" fill-opacity="0.92"/>');
        }
        // default: curious
        return wrap('<rect x="35.2" y="45.2" width="8.6" height="19.6" rx="4.3" fill="' + eyeCol + '"/>' +
          '<circle cx="38.2" cy="49.8" r="2.1" fill="' + hi + '" fill-opacity="0.92"/>' +
          '<ellipse cx="40.6" cy="60.4" rx="2" ry="1.3" fill="' + g + '" fill-opacity="0.55"/>' +
          '<rect x="56.2" y="44.2" width="8.8" height="20.6" rx="4.4" fill="' + eyeCol + '"/>' +
          '<circle cx="59.2" cy="49.2" r="2.2" fill="' + hi + '" fill-opacity="0.94"/>' +
          '<ellipse cx="61.6" cy="60.4" rx="2" ry="1.3" fill="' + g + '" fill-opacity="0.55"/>');
      }

      function avAccessoryMarkup(acc, pal, uid) {
        if (acc === 'none') return '';
        if (acc === 'crescent') {
          return '<g transform="translate(65 16)">' +
            '<path d="M11.2 1.8 A8.4 8.4 0 1 0 17.6 13.8 A6.8 6.8 0 1 1 11.2 1.8 Z" fill="url(#' + uid + 'acc)"/>' +
            '<path d="M14.2 3.4 L15.2 6.2 L18 7.2 L15.2 8.2 L14.2 11 L13.2 8.2 L10.4 7.2 L13.2 6.2 Z" fill="#fffdf8"/>' +
            '</g>';
        }
        if (acc === 'headphones') {
          return '<path d="M18 51 C18 28 32 14 50 14 C68 14 82 28 82 51" stroke="' + pal.accent + '" stroke-width="4.4" stroke-linecap="round" fill="none"/>' +
            '<rect x="11" y="46" width="10" height="21" rx="5" fill="#181c26" stroke="' + pal.accent + '" stroke-width="2"/>' +
            '<rect x="79" y="46" width="10" height="21" rx="5" fill="#181c26" stroke="' + pal.accent + '" stroke-width="2"/>';
        }
        if (acc === 'halo') {
          return '<ellipse cx="50" cy="14" rx="22" ry="5.5" stroke="' + pal.accent + '" stroke-width="3.2" fill="none"/>';
        }
        if (acc === 'visor') {
          return '<rect x="26" y="46" width="48" height="17" rx="8.5" fill="#38bdf8" fill-opacity="0.22" stroke="#38bdf8" stroke-opacity="0.88" stroke-width="1.8"/>' +
            '<path d="M32 49.5 L42 49.5 L38 58 L30 58 Z" fill="#ffffff" fill-opacity="0.22"/>';
        }
        if (acc === 'crown') {
          return '<path d="M34 21 L37 10 L44 16 L50 8 L56 16 L63 10 L66 21 Z" fill="url(#' + uid + 'acc)" stroke="#fffdf5" stroke-opacity="0.55" stroke-width="0.9" stroke-linejoin="round"/>';
        }
        if (acc === 'sprout') {
          return '<path d="M50 22 C50 14 54 10 60 8" stroke="#34d399" stroke-width="2.6" stroke-linecap="round" fill="none"/>' +
            '<ellipse cx="44.5" cy="14" rx="6" ry="3.2" transform="rotate(-24 44.5 14)" fill="#4ade80"/>' +
            '<ellipse cx="57" cy="12" rx="6.2" ry="3.3" transform="rotate(18 57 12)" fill="#22c55e"/>';
        }
        // antenna
        return '<path d="M50 22 L50 12" stroke="' + pal.accent + '" stroke-width="2.8" stroke-linecap="round"/>' +
          '<circle cx="50" cy="10" r="4.5" fill="' + pal.accent + '" stroke="#fffdf5" stroke-width="1.2"/>';
      }

      function avOverlayMarkup(state, pal) {
        if (state === 'thinking') {
          return '<g fill="' + pal.accent + '">' +
            '<circle class="nyx-dot-1" cx="76" cy="18" r="2.8"/>' +
            '<circle class="nyx-dot-2" cx="84" cy="13" r="3.4"/>' +
            '<circle class="nyx-dot-3" cx="90" cy="8" r="2.2"/>' +
            '</g>';
        }
        if (state === 'working') {
          return '<g class="nyx-orbit-ring">' +
            '<circle cx="50" cy="50" r="46.5" stroke="' + pal.accent + '" stroke-opacity="0.45" stroke-width="2.2" stroke-dasharray="18 14" fill="none"/>' +
            '<circle cx="50" cy="3.5" r="3.6" fill="' + pal.accent + '"/>' +
            '</g>';
        }
        if (state === 'speaking') {
          return '<circle class="nyx-speak-ring" cx="50" cy="50" r="44" stroke="' + pal.accent + '" stroke-width="2.5" fill="none"/>';
        }
        if (state === 'attention') {
          return '<circle class="nyx-attn-dot" cx="84" cy="16" r="8" fill="#38bdf8" stroke="#0d0e11" stroke-width="2.5"/>';
        }
        if (state === 'done') {
          return '<path d="M84 12 L86 17 L91 19 L86 21 L84 26 L82 21 L77 19 L82 17 Z" fill="#34d399"/>';
        }
        return '';
      }

      function renderBotFaceSvg(spec, size, state) {
        const s = Object.assign({}, DEFAULT_NYX_AVATAR, spec || {});
        const sz = size || 48;
        const st = state || 'idle';
        if (s.customImage && s.customImage.indexOf('data:image/') === 0) {
          return '<img class="nyx-face-photo" src="' + esc(s.customImage) + '" width="' + sz + '" height="' + sz + '" alt="avatar" />';
        }
        const pal = AV_PALETTES[s.color] || AV_PALETTES['obsidian-gold'];
        const uid = 'av' + (__avUidCounter++);
        const isSpirit = s.shape !== 'neko' && s.shape !== 'squircle' && s.shape !== 'arch' && s.shape !== 'shield' && s.shape !== 'hexagon';
        return '<svg xmlns="http://www.w3.org/2000/svg" width="' + sz + '" height="' + sz + '" viewBox="0 0 100 100" fill="none">' +
          '<defs>' +
            '<radialGradient id="' + uid + 'bg" cx="50%" cy="32%" r="74%"><stop offset="0%" stop-color="' + pal.stageA + '"/><stop offset="100%" stop-color="' + pal.stageB + '"/></radialGradient>' +
            '<linearGradient id="' + uid + 'body" x1="18" y1="12" x2="82" y2="90" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="' + pal.bodyA + '"/><stop offset="100%" stop-color="' + pal.bodyB + '"/></linearGradient>' +
            '<radialGradient id="' + uid + 'face" cx="46%" cy="36%" r="68%"><stop offset="0%" stop-color="' + pal.faceA + '"/><stop offset="100%" stop-color="' + pal.faceB + '"/></radialGradient>' +
            '<linearGradient id="' + uid + 'acc" x1="0" y1="0" x2="20" y2="20" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#fae2aa"/><stop offset="60%" stop-color="' + pal.accent + '"/><stop offset="100%" stop-color="#b7791f"/></linearGradient>' +
          '</defs>' +
          '<rect x="2" y="2" width="96" height="96" rx="28" fill="url(#' + uid + 'bg)" stroke="' + pal.accent + '" stroke-opacity="0.28" stroke-width="1.6"/>' +
          '<ellipse cx="50" cy="86.5" rx="26" ry="5.5" fill="#000000" fill-opacity="0.32"/>' +
          '<g class="nyx-head-grp">' +
            avShapeBody(s.shape, pal, uid) +
            avEyesMarkup(s.expression, pal, isSpirit) +
            avAccessoryMarkup(s.accessory, pal, uid) +
          '</g>' +
          avOverlayMarkup(st, pal) +
        '</svg>';
      }
`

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
            '<button type="button" class="roster-edit-btn" data-edit-bot="' + esc(item.id) + '" title="定制脸面">🎨</button>' +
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
