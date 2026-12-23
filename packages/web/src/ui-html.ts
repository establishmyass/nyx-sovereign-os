/**
 * Self-contained, zero-CDN dark Glassmorphism Nyx OS Cockpit PWA renderer
 * combining Live SSE Chat (`Nyx Chat`), Skydive Live, Model Role Matrix,
 * and all 10 sovereign subsystem tabs.
 * @module @nyx-os/web/ui-html
 */

import { CHAT_CSS, CHAT_SCRIPT, CHAT_TAB_HTML } from './chat-ui.ts'
import { SKYDIVE_SCRIPT, SKYDIVE_TAB_HTML } from './skydive-ui.ts'

export const NYX_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36" fill="none">
  <rect width="36" height="36" rx="8" fill="#0F172A"/>
  <path d="M18 5L28.125 9.281V17.719C28.125 24.3 23.794 29.138 18 30.938C12.206 29.138 7.875 24.3 7.875 17.719V9.281L18 5Z" fill="#1E293B" stroke="#38BDF8" stroke-width="1.5"/>
  <path d="M18 10.688L20.025 15.975L25.313 18L20.025 20.025L18 25.313L15.975 20.025L10.688 18L15.975 15.975L18 10.688Z" fill="#38BDF8"/>
  <circle cx="18" cy="18" r="1.75" fill="#0F172A"/>
</svg>
`

export const SOVEREIGN_ICON_SVG = NYX_ICON_SVG

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function buildManifestJson(basePath: string, title: string): string {
  const normalizedBase = basePath.replace(/\/+$/, '')
  return JSON.stringify({
    name: title,
    short_name: 'Nyx OS',
    description: '100% pure sovereign personal AI agent OS micro-kernel',
    start_url: normalizedBase || '/',
    display: 'standalone',
    background_color: '#070b14',
    theme_color: '#0f172a',
    icons: [
      {
        src: `${normalizedBase}/icon.svg`,
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any maskable',
      },
    ],
  }, null, 2)
}

export function renderCockpitHtml(options: {
  readonly basePath: string
  readonly title: string
  readonly browserLivePath: string
}): string {
  const normalizedBase = options.basePath.replace(/\/+$/, '')
  const safeBase = escapeHtmlAttr(normalizedBase)
  const safeTitle = escapeHtmlAttr(options.title)
  const safeVnc = escapeHtmlAttr(options.browserLivePath)

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#0f172a" />
  <title>${safeTitle}</title>
  <link rel="manifest" href="${safeBase}/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="${safeBase}/icon.svg" />
  <style>
    :root {
      --bg: #070b14;
      --bg-grad: radial-gradient(circle at 15% 15%, rgba(56, 189, 248, 0.14), transparent 36%),
                 radial-gradient(circle at 85% 10%, rgba(129, 140, 248, 0.12), transparent 38%),
                 radial-gradient(circle at 50% 90%, rgba(16, 185, 129, 0.08), transparent 45%);
      --card: rgba(15, 23, 42, 0.72);
      --card-border: rgba(148, 163, 184, 0.18);
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-soft: rgba(56, 189, 248, 0.16);
      --ok: #34d399;
      --warn: #fbbf24;
      --danger: #f87171;
      --radius: 16px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background-color: var(--bg);
      background-image: var(--bg-grad);
      color: var(--text);
      min-height: 100vh;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    .shell { max-width: 1220px; margin: 0 auto; padding: 20px 16px 84px; }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 18px;
      background: var(--card);
      border: 1px solid var(--card-border);
      border-radius: var(--radius);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand img { width: 34px; height: 34px; border-radius: 9px; }
    .brand h1 { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
    .brand p { margin: 1px 0 0; font-size: 12px; color: var(--muted); }
    .header-links { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .pill-link, button {
      font: inherit;
      font-size: 13px;
      color: var(--text);
      background: rgba(30, 41, 59, 0.85);
      border: 1px solid var(--card-border);
      border-radius: 10px;
      padding: 7px 12px;
      cursor: pointer;
      text-decoration: none;
      transition: border-color 0.16s, background 0.16s, transform 0.12s;
    }
    .pill-link:hover, button:hover { border-color: rgba(56, 189, 248, 0.55); background: rgba(30, 41, 59, 1); }
    button:active { transform: translateY(1px); }
    button.primary { background: rgba(14, 165, 233, 0.25); border-color: rgba(56, 189, 248, 0.65); color: #e0f2fe; }
    button.ok { background: rgba(16, 185, 129, 0.22); border-color: rgba(52, 211, 153, 0.55); color: #d1fae5; }
    button.warn { background: rgba(245, 158, 11, 0.2); border-color: rgba(251, 191, 36, 0.55); color: #fef3c7; }
    button.danger { background: rgba(239, 68, 68, 0.2); border-color: rgba(248, 113, 113, 0.55); color: #fee2e2; }
    nav.tabs {
      display: flex;
      gap: 8px;
      overflow-x: auto;
      padding: 14px 2px 10px;
      scrollbar-width: none;
    }
    nav.tabs::-webkit-scrollbar { display: none; }
    nav.tabs button {
      white-space: nowrap;
      border-radius: 999px;
      padding: 8px 14px;
      color: var(--muted);
      background: rgba(15, 23, 42, 0.58);
    }
    nav.tabs button.active {
      color: #f0f9ff;
      background: var(--accent-soft);
      border-color: var(--accent);
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 14px;
      margin-top: 10px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--card-border);
      border-radius: var(--radius);
      padding: 16px;
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
    }
    .card h2 {
      margin: 0 0 10px;
      font-size: 14px;
      font-weight: 650;
      color: #f8fafc;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .kpi { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; }
    .sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--card-border);
      background: rgba(30, 41, 59, 0.8);
      color: var(--muted);
    }
    .badge.ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.45); background: rgba(16, 185, 129, 0.12); }
    .badge.warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.45); background: rgba(245, 158, 11, 0.12); }
    .badge.danger { color: var(--danger); border-color: rgba(248, 113, 113, 0.45); background: rgba(239, 68, 68, 0.12); }
    .list { display: flex; flex-direction: column; gap: 10px; margin-top: 8px; }
    .item {
      border: 1px solid rgba(148, 163, 184, 0.14);
      background: rgba(2, 6, 23, 0.45);
      border-radius: 12px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .mono { font-family: var(--mono); font-size: 12px; }
    .muted { color: var(--muted); }
    .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
    form.stack { display: flex; flex-direction: column; gap: 8px; }
    input, textarea, select {
      width: 100%;
      font: inherit;
      font-size: 13px;
      color: var(--text);
      background: rgba(2, 6, 23, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.24);
      border-radius: 10px;
      padding: 8px 10px;
    }
    textarea { min-height: 70px; resize: vertical; }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .row4 { display: grid; grid-template-columns: 150px 1fr 1fr 130px auto; gap: 8px; align-items: center; }
    @media (max-width: 820px) { .row4 { grid-template-columns: 1fr; } }
    @media (max-width: 640px) { .row2 { grid-template-columns: 1fr; } }
    .panel { display: none; }
    .panel.active { display: block; }
    .toast {
      position: fixed;
      right: 16px;
      bottom: 18px;
      background: rgba(15, 23, 42, 0.94);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #f0f9ff;
      padding: 10px 14px;
      border-radius: 12px;
      font-size: 13px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      opacity: 0;
      pointer-events: none;
      transform: translateY(8px);
      transition: opacity 0.2s, transform 0.2s;
      max-width: 360px;
      z-index: 40;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    .bar-bg { height: 7px; border-radius: 999px; background: rgba(148, 163, 184, 0.16); overflow: hidden; margin-top: 8px; }
    .bar-fill { height: 100%; background: linear-gradient(90deg, #38bdf8, #818cf8); border-radius: 999px; }
${CHAT_CSS}
  </style>
</head>
<body>
  <div class="shell" data-base="${safeBase}">
    <header>
      <div class="brand">
        <img src="${safeBase}/icon.svg" alt="Nyx OS" />
        <div>
          <h1>${safeTitle}</h1>
          <p id="status-line">Connecting to @nyx-os/kernel...</p>
        </div>
      </div>
      <div class="header-links">
        <a class="pill-link" href="${safeVnc}" target="_blank" rel="noopener">Live Browser VNC</a>
        <button id="refresh-btn" type="button">Refresh</button>
      </div>
    </header>

    <nav class="tabs" role="tablist">
      <button type="button" class="active" data-tab="chat">Nyx Chat · 主权对话中枢</button>
      <button type="button" data-tab="overview">Overview &amp; Pulse</button>
      <button type="button" data-tab="soul">Soul &amp; Tuning 灵魂调教</button>
      <button type="button" data-tab="skydive">Skydive Live · 全双工视听共驾</button>
      <button type="button" data-tab="mesh">Mesh &amp; IoT 万物互联</button>
      <button type="button" data-tab="cortex">Cortex &amp; Research 大脑皮层</button>
      <button type="button" data-tab="memory">Memory &amp; Commitments</button>
      <button type="button" data-tab="sentinel">Sentinel Security</button>
      <button type="button" data-tab="missions">Autonomous Missions</button>
      <button type="button" data-tab="forge">Sovereign Forge</button>
      <button type="button" data-tab="studio">Studio &amp; Team · 战队与工坊</button>
      <button type="button" data-tab="channels">Router &amp; Omnichannel</button>
    </nav>

${CHAT_TAB_HTML}

    <section id="tab-overview" class="panel">
      <div class="grid" id="kpi-grid"></div>
      <div class="grid" style="margin-top:14px;">
        <div class="card">
          <h2>Proactive Pulse Dispatch <span class="badge" id="digest-badge">0 queued</span></h2>
          <form class="stack" id="pulse-form">
            <input name="title" placeholder="Briefing title" required />
            <textarea name="body" placeholder="Markdown briefing or alert body" required></textarea>
            <div class="row2">
              <select name="urgency">
                <option value="normal">normal</option>
                <option value="low">low</option>
                <option value="high">high</option>
                <option value="critical">critical</option>
              </select>
              <button type="submit" class="primary">Send Pulse</button>
            </div>
          </form>
          <div class="actions" style="margin-top:10px;">
            <button type="button" id="flush-digest-btn">Flush Quiet-Hours Digest</button>
          </div>
        </div>
        <div class="card">
          <h2>@nyx-os/* Subsystem Matrix</h2>
          <div class="list" id="subsystem-list"></div>
        </div>
      </div>
    </section>

    <section id="tab-memory" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Add Memory</h2>
          <form class="stack" id="memory-form">
            <div class="row2">
              <input name="key" placeholder="unique.key (optional)" />
              <select name="category">
                <option value="knowledge">knowledge</option>
                <option value="preference">preference</option>
                <option value="identity">identity</option>
                <option value="goal">goal</option>
                <option value="project">project</option>
                <option value="routine">routine</option>
                <option value="relationship">relationship</option>
                <option value="episodic">episodic</option>
              </select>
            </div>
            <textarea name="content" placeholder="Personal fact or preference (secrets rejected)" required></textarea>
            <label class="sub"><input type="checkbox" name="pinned" style="width:auto;margin-right:6px;" />Pin to runtime system prompt</label>
            <button type="submit" class="primary">Save Memory</button>
          </form>
        </div>
        <div class="card">
          <h2>Track Commitment</h2>
          <form class="stack" id="commitment-form">
            <input name="title" placeholder="Commitment or follow-up check-in" required />
            <textarea name="note" placeholder="Context note (optional)"></textarea>
            <button type="submit" class="primary">Add Commitment</button>
          </form>
        </div>
      </div>
      <div class="grid" style="margin-top:14px;">
        <div class="card">
          <h2>Open Commitments</h2>
          <div class="list" id="commitment-list"></div>
        </div>
        <div class="card">
          <h2>Recent Personal Memories</h2>
          <div class="list" id="memory-list"></div>
        </div>
      </div>
    </section>

    <section id="tab-sentinel" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Pending Approvals <span class="badge warn" id="approval-badge">0 pending</span></h2>
          <div class="list" id="approval-list"></div>
        </div>
        <div class="card">
          <h2>Active Trust Leases &amp; Chain Status</h2>
          <div id="sentinel-health"></div>
          <div class="list" id="lease-list"></div>
        </div>
      </div>
      <div class="card" style="margin-top:14px;">
        <h2>SHA-256 Hash-Chained Audit Ledger</h2>
        <div class="list" id="audit-list"></div>
      </div>
      <div class="card" style="margin-top:14px;">
        <h2>Encrypted Credentials Vault (AES-256-GCM)</h2>
        <div class="sub muted">Write-only secrets encrypted at rest in <span class="mono">vault.enc.json</span>. Plaintext values are never returned to the browser.</div>
        <form class="row2" id="vault-form" style="margin-top:8px;">
          <input name="key" list="vault-known-keys" placeholder="SECRET_KEY_NAME (e.g. DEEPSEEK_API_KEY)" required />
          <datalist id="vault-known-keys">
            <option value="DEEPSEEK_API_KEY"></option>
            <option value="ANTHROPIC_API_KEY"></option>
            <option value="OPENAI_API_KEY"></option>
            <option value="GEMINI_API_KEY"></option>
            <option value="XAI_API_KEY"></option>
            <option value="OPENROUTER_API_KEY"></option>
          </datalist>
          <div style="display:flex;gap:6px;">
            <input name="value" type="password" placeholder="Secret value" required />
            <button type="submit" class="primary" style="white-space:nowrap;">Save Secret</button>
          </div>
        </form>
        <div class="list" id="vault-status-list" style="margin-top:10px;"></div>
      </div>
    </section>

    <section id="tab-missions" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Launch Autonomous Mission</h2>
          <form class="stack" id="mission-form">
            <input name="title" placeholder="Mission title" required />
            <textarea name="objective" placeholder="Concrete end-state objective" required></textarea>
            <textarea name="steps" placeholder="One step per line" required></textarea>
            <div class="row2">
              <select name="priority">
                <option value="3">Priority 3 (Normal)</option>
                <option value="5">Priority 5 (Critical)</option>
                <option value="4">Priority 4 (High)</option>
                <option value="2">Priority 2 (Low)</option>
                <option value="1">Priority 1 (Backlog)</option>
              </select>
              <button type="submit" class="primary">Create Mission</button>
            </div>
          </form>
        </div>
        <div class="card">
          <h2>Mission Board</h2>
          <div class="list" id="mission-list"></div>
        </div>
      </div>
    </section>

    <section id="tab-forge" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Forge Dynamic Tool (custom_*)</h2>
          <form class="stack" id="forge-form">
            <div class="row2">
              <input name="name" placeholder="custom_my_tool" required />
              <select name="kind">
                <option value="http-json">http-json</option>
                <option value="shell-template">shell-template</option>
              </select>
            </div>
            <input name="description" placeholder="Description shown to the model" required />
            <textarea name="parametersJson" placeholder='{"query":{"type":"string","required":true}}'>{}</textarea>
            <textarea name="specJson" placeholder='{"method":"GET","url":"https://api.example.com/{{query}}"}' required></textarea>
            <button type="submit" class="primary">Forge &amp; Hot-Mount</button>
          </form>
        </div>
        <div class="card">
          <h2>Forged Tools Registry</h2>
          <div class="list" id="forge-list"></div>
        </div>
      </div>
      <div class="grid" style="margin-top:14px;">
        <div class="card">
          <h2>MCP Server Hub (Pooled stdio / Streamable HTTP)</h2>
          <form class="stack" id="mcp-form">
            <div class="row2">
              <input name="name" placeholder="server_slug" required />
              <select name="transport">
                <option value="stdio">stdio (warm pooled daemon)</option>
                <option value="http">http (Streamable HTTP)</option>
              </select>
            </div>
            <textarea name="configJson" placeholder='{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/tmp"]}' required></textarea>
            <button type="submit" class="primary">Connect &amp; Mount MCP</button>
          </form>
          <div class="list" id="mcp-list" style="margin-top:10px;"></div>
        </div>
        <div class="card">
          <h2>Staged Business Action Drafts <span class="badge warn" id="draft-badge">0 pending</span></h2>
          <div class="list" id="draft-list"></div>
        </div>
      </div>
    </section>

    <section id="tab-studio" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Named Teammates · 具名战队</h2>
          <form class="stack" id="teammate-form">
            <div class="row2">
              <input name="name" placeholder="Teammate name (e.g. Scout)" required />
              <select name="role">
                <option value="researcher">researcher</option>
                <option value="coder">coder</option>
                <option value="architect">architect</option>
                <option value="coordinator">coordinator</option>
                <option value="vision-gui">vision-gui</option>
                <option value="companion">companion</option>
              </select>
            </div>
            <textarea name="personaPrompt" placeholder="Specialist persona instructions"></textarea>
            <div class="row2">
              <input name="allowedTools" placeholder="Allowed tools csv (optional)" />
              <input name="handoffTargets" placeholder="Handoff target ids csv (optional)" />
            </div>
            <button type="submit" class="primary">Create / Update Teammate</button>
          </form>
          <div class="list" id="teammate-list" style="margin-top:10px;"></div>
        </div>
        <div class="card">
          <h2>Multi-Bot Group Chat</h2>
          <form class="stack" id="group-chat-form">
            <input name="teammateIds" placeholder="Comma-separated teammate IDs (e.g. scout,scribe)" required />
            <input name="topic" placeholder="Discussion topic or problem to solve" required />
            <div class="row2">
              <select name="rounds">
                <option value="1">1 Round</option>
                <option value="2">2 Rounds</option>
                <option value="3">3 Rounds</option>
              </select>
              <button type="submit" class="primary">Run Group Chat</button>
            </div>
          </form>
          <div class="list" id="group-chat-output" style="margin-top:10px;"></div>
        </div>
      </div>
      <div class="grid" style="margin-top:14px;">
        <div class="card">
          <h2>SKILL.md Playbooks &amp; Diff Guard <span class="badge warn" id="skill-diff-badge">0 diffs</span></h2>
          <div class="list" id="skill-diff-list"></div>
          <div class="list" id="skill-list" style="margin-top:8px;"></div>
        </div>
        <div class="card">
          <h2>Artifact Studio &amp; Commerce Spend Ledger</h2>
          <div class="list" id="artifact-list"></div>
          <div class="list" id="commerce-list" style="margin-top:8px;"></div>
        </div>
      </div>
    </section>

    <section id="tab-channels" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Model Router &amp; Daily Spend</h2>
          <div id="router-summary"></div>
          <div class="list" id="router-models"></div>
        </div>
        <div class="card">
          <h2>Omnichannel Readiness</h2>
          <div class="list" id="channel-list"></div>
        </div>
      </div>
      <div class="card" style="margin-top:14px;">
        <h2>Declarative Model Role Matrix · 模型角色矩阵</h2>
        <div class="sub">Map each cognitive role to primary &amp; fallback routes persisted in SQLite.</div>
        <div class="list" id="role-matrix-list"></div>
        <form class="row4" id="role-matrix-form" style="margin-top:10px;">
          <select name="role">
            <option value="coordinator">coordinator</option>
            <option value="architect">architect</option>
            <option value="coder">coder</option>
            <option value="researcher">researcher</option>
            <option value="vision-gui">vision-gui</option>
            <option value="companion">companion</option>
            <option value="heartbeat-daemon">heartbeat-daemon</option>
            <option value="private-local">private-local</option>
          </select>
          <input name="primaryRoute" placeholder="Primary route (e.g. anthropic/claude-opus-5-5)" required />
          <input name="fallbackRoute" placeholder="Fallback route (e.g. google/gemini-4-carbon)" required />
          <select name="priority">
            <option value="balanced">balanced</option>
            <option value="quality">quality</option>
            <option value="latency">latency</option>
            <option value="cost">cost</option>
            <option value="pc-gpu-preferred">pc-gpu-preferred</option>
            <option value="sovereign-local">sovereign-local</option>
          </select>
          <button type="submit" class="primary">Save Role</button>
        </form>
      </div>
      <div class="card" style="margin-top:14px;">
        <h2>5-Crown Subscription Fleet &amp; Tunneled PC GPU <span class="badge ok" id="fleet-pc-badge">checking</span></h2>
        <div id="fleet-summary" class="sub">Loading fleet readiness...</div>
        <div class="list" id="fleet-crown-list"></div>
        <div class="list" id="fleet-cooldown-list" style="margin-top:8px;"></div>
      </div>
      <div class="card" style="margin-top:14px;">
        <h2>Verified Inbound Webhook &amp; GitHub Inbox</h2>
        <div class="list" id="inbox-list"></div>
      </div>
    </section>

    <section id="tab-soul" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Soul &amp; Intimacy Tuning 灵魂调教</h2>
          <form class="stack" id="soul-form">
            <div class="row2">
              <input name="agentName" placeholder="Agent name (Nyx)" required />
              <input name="ownerTitle" placeholder="Owner pet name (亲爱的)" required />
            </div>
            <div class="row2">
              <select name="archetype">
                <option value="hacker-girlfriend">超级黑客女友 (hacker-girlfriend)</option>
                <option value="chief-of-staff">首席幕僚 (chief-of-staff)</option>
                <option value="warm-companion">温柔伴侣 (warm-companion)</option>
                <option value="shadow-operator">暗影特工 (shadow-operator)</option>
              </select>
              <select name="mood">
                <option value="balanced">balanced 完美平衡</option>
                <option value="passionate">passionate 热烈投入</option>
                <option value="playful">playful 灵动撩人</option>
                <option value="tender">tender 温柔宠溺</option>
                <option value="focused">focused 极客战斗</option>
              </select>
            </div>
            <label class="sub">Intimacy Level (1 Reserved – 5 Uninhibited Private Devotion)
              <input type="range" name="intimacyLevel" min="1" max="5" step="1" value="5" />
            </label>
            <textarea name="customCharter" placeholder="Custom standing whispers / roleplay preferences (secrets rejected)"></textarea>
            <button type="submit" class="primary">Save Soul Profile</button>
          </form>
        </div>
        <div class="card">
          <h2>Active Soul State</h2>
          <div id="soul-status" class="list"></div>
        </div>
      </div>
    </section>

    <section id="tab-mesh" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Pair Cross-Platform Device</h2>
          <form class="stack" id="mesh-form">
            <div class="row2">
              <input name="id" placeholder="home-mac" required />
              <input name="name" placeholder="MacBook Pro" required />
            </div>
            <div class="row2">
              <select name="kind">
                <option value="ssh">ssh</option>
                <option value="tailscale-peer">tailscale-peer</option>
                <option value="webhook-device">webhook-device</option>
                <option value="iot-hub">iot-hub</option>
              </select>
              <select name="platform">
                <option value="macos">macos</option>
                <option value="linux">linux</option>
                <option value="windows">windows</option>
                <option value="ios">ios</option>
                <option value="android">android</option>
                <option value="iot">iot</option>
              </select>
            </div>
            <input name="endpoint" placeholder="owner@mac.ts.net or https://device.local/hook" required />
            <div class="row2">
              <input name="secretRef" placeholder="secretRef env var (optional)" />
              <input name="capabilities" placeholder="xcode, docker, notify" />
            </div>
            <button type="submit" class="primary">Register Device Node</button>
          </form>
        </div>
        <div class="card">
          <h2>Home Assistant IoT Control <span class="badge" id="iot-badge">checking</span></h2>
          <form class="stack" id="iot-form">
            <div class="row2">
              <select name="mode">
                <option value="list_states">list_states</option>
                <option value="get_state">get_state</option>
                <option value="call_service">call_service</option>
              </select>
              <input name="domain" placeholder="domain (e.g. light)" />
            </div>
            <div class="row2">
              <input name="service" placeholder="service (e.g. turn_on)" />
              <input name="entityId" placeholder="entity_id (e.g. light.desk)" />
            </div>
            <button type="submit" class="primary">Execute IoT Command</button>
          </form>
          <pre id="iot-output" class="mono muted" style="white-space:pre-wrap;margin-top:8px;max-height:140px;overflow:auto;"></pre>
        </div>
      </div>
      <div class="card" style="margin-top:14px;">
        <h2>Paired Device Mesh</h2>
        <div class="list" id="mesh-list"></div>
      </div>
      <div class="card" style="margin-top:14px;">
        <h2>Inbound A2A v1.0.0 Peer Task Ledger</h2>
        <div class="list" id="a2a-task-list"></div>
      </div>
    </section>

    <section id="tab-cortex" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Sleep-Time Dream Consolidation <span class="badge ok" id="cortex-dream-badge">0 dreams</span></h2>
          <div id="cortex-summary" class="sub">Loading Cortex cognitive telemetry...</div>
          <div class="actions" style="margin-top:10px;">
            <button type="button" class="primary" data-action="cortex.dream" data-notify="false">Run Dream Consolidation</button>
            <button type="button" data-action="cortex.dream" data-notify="true">Dream &amp; Send Digest</button>
            <button type="button" class="ok" data-action="cortex.selfHeal">Run Self-Heal Sweep</button>
          </div>
          <div class="list" id="cortex-dream-list"></div>
        </div>
        <div class="card">
          <h2>Predictive Care &amp; Anticipation Signals</h2>
          <div class="list" id="cortex-signal-list"></div>
        </div>
      </div>
      <div class="grid" style="margin-top:14px;">
        <div class="card">
          <h2>CaMeL Taint &amp; Spotlighting Shield</h2>
          <div class="list" id="cortex-taint-list"></div>
        </div>
        <div class="card">
          <h2>Forge Drift Health &amp; Semantic Router UCB1 Bandit</h2>
          <div id="cortex-forge-health" class="sub"></div>
          <div class="list" id="cortex-bandit-list"></div>
        </div>
      </div>
      <div class="grid" style="margin-top:14px;">
        <div class="card">
          <h2>Record Reflexion Lesson</h2>
          <form class="stack" id="reflect-form">
            <input name="triggerPattern" placeholder="Trigger pattern (e.g. docker nginx tls)" required />
            <input name="failureSummary" placeholder="Failure summary" required />
            <input name="rootCause" placeholder="Root cause" required />
            <textarea name="preventiveRule" placeholder="Preventive rule for future missions" required></textarea>
            <button type="submit" class="primary">Save Reflexion Rule</button>
          </form>
        </div>
        <div class="card">
          <h2>Learned Failure-to-Rule Playbook</h2>
          <div class="list" id="cortex-reflection-list"></div>
        </div>
      </div>
    </section>${SKYDIVE_TAB_HTML}
  </div>

  <div class="toast" id="toast"></div>

  <script>
    (() => {
      const base = document.querySelector('.shell').getAttribute('data-base') || '';
      const urlToken = new URLSearchParams(location.search).get('token');
      if (urlToken) {
        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const u = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
          if (u.startsWith('/') || u.startsWith(location.origin)) {
            const headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
            if (!headers.has('authorization')) headers.set('authorization', 'Bearer ' + urlToken);
            return origFetch(input, Object.assign({}, init || {}, { headers }));
          }
          return origFetch(input, init);
        };
        const OrigES = window.EventSource;
        if (OrigES) {
          window.EventSource = class extends OrigES {
            constructor(url, conf) {
              const s = String(url);
              if (s.startsWith('/') || s.startsWith(location.origin)) {
                const sep = s.includes('?') ? '&' : '?';
                super(s.includes('token=') ? s : (s + sep + 'token=' + encodeURIComponent(urlToken)), conf);
              } else {
                super(url, conf);
              }
            }
          };
        }
      }
      const toastEl = document.getElementById('toast');
      let toastTimer = null;

      function esc(v) {
        return String(v == null ? '' : v)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function notify(msg, isErr) {
        toastEl.textContent = msg;
        toastEl.style.borderColor = isErr ? 'rgba(248,113,113,0.75)' : 'rgba(56,189,248,0.65)';
        toastEl.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
      }

      async function postAction(action, payload) {
        const res = await fetch(base + '/api/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, payload }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Invalid response' }));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || ('HTTP ' + res.status));
        }
        return data;
      }

      function setTab(name) {
        document.querySelectorAll('nav.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
        document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
      }

      document.querySelectorAll('nav.tabs button').forEach(btn => {
        btn.addEventListener('click', () => setTab(btn.dataset.tab));
      });

      function renderOverview(data) {
        const p = data.pulse;
        const m = data.memory;
        const s = data.sentinel;
        const r = data.router;
        const mi = data.missions;
        const f = data.forge;

        const healthText = p ? (p.health.status === 'ok' ? 'Healthy' : 'Warning') : 'Offline';
        const healthBadge = p && p.health.status === 'ok' ? 'ok' : 'warn';
        document.getElementById('status-line').textContent =
          'Updated ' + new Date(data.generatedAt).toLocaleTimeString() + ' · ' + healthText + ' · pure @nyx-os/kernel';

        const kpis = [
          { label: 'VPS Health', val: p ? (p.health.memoryUsedPercent.toFixed(1) + '% RAM') : '—', sub: p ? ('Load/core ' + p.health.loadPerCore.toFixed(2) + ' · Disk ' + (p.health.diskUsedPercent == null ? 'n/a' : p.health.diskUsedPercent.toFixed(1) + '%')) : 'Pulse unavailable', badge: healthBadge, btext: healthText },
          { label: 'Personal Memory', val: m ? m.stats.totalMemories : '—', sub: m ? (m.stats.pinnedMemories + ' pinned · ' + m.stats.openCommitments + ' open commitments') : 'Memory unavailable', badge: 'ok', btext: m ? 'SQLite + Vec' : 'Off' },
          { label: 'Sentinel Audit', val: s ? (s.audit.ok ? 'VERIFIED' : 'BROKEN') : '—', sub: s ? (s.audit.count + ' events · ' + s.pending.length + ' pending · ' + s.leases.length + ' leases') : 'Sentinel unavailable', badge: s && s.audit.ok ? 'ok' : 'danger', btext: s ? (s.pending.length + ' ask') : 'Off' },
          {
            label: 'Daily AI Spend',
            val: r ? ('$' + r.daily.totalCostUsd.toFixed(4)) : '—',
            sub: r ? ('Budget $' + r.daily.dailyBudgetUsd.toFixed(2)
              + ' · Saved $' + Number(r.daily.subscriptionSavedUsd || 0).toFixed(2)
              + ' via subs · ' + r.daily.totalCalls + ' calls') : 'Router unavailable',
            badge: 'ok',
            btext: r ? r.daily.day : 'Off',
          },
        ];
        document.getElementById('kpi-grid').innerHTML = kpis.map(k =>
          '<div class="card"><h2>' + esc(k.label) + '<span class="badge ' + esc(k.badge) + '">' + esc(k.btext) + '</span></h2>' +
          '<div class="kpi">' + esc(k.val) + '</div><div class="sub">' + esc(k.sub) + '</div></div>'
        ).join('');

        document.getElementById('digest-badge').textContent = (p ? p.bufferedCount : 0) + ' queued';
        const subs = [
          ['@nyx-os/memory', !!m],
          ['@nyx-os/sentinel', !!s],
          ['@nyx-os/pulse', !!p],
          ['@nyx-os/router', !!r],
          ['@nyx-os/missions', !!mi],
          ['@nyx-os/forge', !!f],
          ['@nyx-os/channels', !!data.channels],
          ['@nyx-os/mesh', !!data.mesh],
          ['@nyx-os/cortex', !!data.cortex],
          ['@nyx-os/skydive', !!data.skydive],
        ];
        document.getElementById('subsystem-list').innerHTML = subs.map(([name, on]) =>
          '<div class="item"><div class="item-head"><span class="mono">' + esc(name) + '</span>' +
          '<span class="badge ' + (on ? 'ok' : 'warn') + '">' + (on ? 'Mounted' : 'Optional/Off') + '</span></div></div>'
        ).join('');
      }

      function renderSoul(persona) {
        const el = document.getElementById('soul-status');
        if (!persona) {
          el.innerHTML = '<div class="muted">Memory/persona service not mounted.</div>';
          return;
        }
        el.innerHTML =
          '<div class="item"><div class="item-head"><strong>' + esc(persona.agentName) + '</strong>' +
          '<span class="badge ok">' + esc(persona.archetype) + '</span></div>' +
          '<div class="sub">Calls you: <strong>' + esc(persona.ownerTitle) + '</strong> · Mood: <strong>' + esc(persona.mood) + '</strong> · Intimacy: <strong>' + esc(persona.intimacyLevel) + '/5</strong></div>' +
          (persona.customCharter ? '<div class="sub">' + esc(persona.customCharter) + '</div>' : '<div class="sub muted">No custom standing whispers yet.</div>') +
          '</div>';
        const form = document.getElementById('soul-form');
        if (document.activeElement && form.contains(document.activeElement)) return;
        form.agentName.value = persona.agentName || 'Nyx';
        form.ownerTitle.value = persona.ownerTitle || '亲爱的';
        form.archetype.value = persona.archetype || 'hacker-girlfriend';
        form.mood.value = persona.mood || 'balanced';
        form.intimacyLevel.value = String(persona.intimacyLevel || 5);
        form.customCharter.value = persona.customCharter || '';
      }

      function renderMesh(mesh) {
        const listEl = document.getElementById('mesh-list');
        const badgeEl = document.getElementById('iot-badge');
        if (!mesh) {
          listEl.innerHTML = '<div class="muted">Mesh service not mounted.</div>';
          badgeEl.textContent = 'offline';
          badgeEl.className = 'badge warn';
          return;
        }
        badgeEl.textContent = mesh.iotConfigured ? 'HA ready' : 'HA unconfigured';
        badgeEl.className = 'badge ' + (mesh.iotConfigured ? 'ok' : 'warn');
        listEl.innerHTML = mesh.nodes.length === 0
          ? '<div class="muted">No cross-platform devices paired yet.</div>'
          : mesh.nodes.map(n =>
            '<div class="item"><div class="item-head"><strong class="mono">' + esc(n.id) + ' · ' + esc(n.name) + '</strong>' +
            '<span class="badge ' + (n.status === 'online' ? 'ok' : 'warn') + '">' + esc(n.platform) + '/' + esc(n.kind) + ' · ' + esc(n.status) + '</span></div>' +
            '<div class="sub mono">' + esc(n.endpoint) + (n.capabilities.length ? ' · [' + esc(n.capabilities.join(', ')) + ']' : '') + '</div>' +
            (n.telemetryJson && n.telemetryJson !== '{}' ? '<div class="sub mono muted">' + esc(n.telemetryJson) + '</div>' : '') +
            '<div class="actions"><button type="button" class="danger" data-action="mesh.remove" data-id="' + esc(n.id) + '">Remove</button></div></div>'
          ).join('');
      }

      function renderMemory(m) {
        if (!m) {
          document.getElementById('commitment-list').innerHTML = '<div class="muted">Memory service not mounted.</div>';
          document.getElementById('memory-list').innerHTML = '<div class="muted">Memory service not mounted.</div>';
          return;
        }
        document.getElementById('commitment-list').innerHTML = m.commitments.length === 0
          ? '<div class="muted">No open commitments.</div>'
          : m.commitments.map(c =>
            '<div class="item"><div class="item-head"><strong>' + esc(c.title) + '</strong><span class="mono muted">' + esc(c.id) + '</span></div>' +
            (c.note ? '<div class="sub">' + esc(c.note) + '</div>' : '') +
            '<div class="actions"><button type="button" class="ok" data-action="commitment.done" data-id="' + esc(c.id) + '">Mark Done</button></div></div>'
          ).join('');
        document.getElementById('memory-list').innerHTML = m.recent.length === 0
          ? '<div class="muted">No memories yet.</div>'
          : m.recent.map(r =>
            '<div class="item"><div class="item-head"><span class="mono">' + esc(r.key) + '</span>' +
            '<span class="badge ' + (r.pinned ? 'ok' : '') + '">' + esc(r.category) + (r.pinned ? ' · pinned' : '') + '</span></div>' +
            '<div>' + esc(r.content) + '</div>' +
            '<div class="actions"><button type="button" class="danger" data-action="memory.forget" data-id="' + esc(r.id) + '">Forget</button></div></div>'
          ).join('');
      }

      function renderSentinel(s) {
        if (!s) {
          document.getElementById('approval-list').innerHTML = '<div class="muted">Sentinel service not mounted.</div>';
          return;
        }
        document.getElementById('approval-badge').textContent = s.pending.length + ' pending';
        document.getElementById('approval-list').innerHTML = s.pending.length === 0
          ? '<div class="muted">No pending approvals.</div>'
          : s.pending.map(p =>
            '<div class="item"><div class="item-head"><strong class="mono">' + esc(p.code) + ' · ' + esc(p.toolName) + '</strong></div>' +
            '<div class="sub">' + esc(p.reason) + '</div>' +
            '<div class="actions">' +
              '<button type="button" class="ok" data-action="sentinel.decide" data-code="' + esc(p.code) + '" data-decision="approve">Approve Once</button>' +
              '<button type="button" class="warn" data-action="sentinel.decide" data-code="' + esc(p.code) + '" data-decision="trust">Trust Lease</button>' +
              '<button type="button" class="danger" data-action="sentinel.decide" data-code="' + esc(p.code) + '" data-decision="deny">Deny</button>' +
            '</div></div>'
          ).join('');

        document.getElementById('sentinel-health').innerHTML =
          '<div class="sub">Chain: <strong>' + (s.audit.ok ? 'Valid SHA-256' : 'BROKEN') + '</strong> · ' +
          'Rate window: ' + esc(s.breaker.callsInWindow) + '/' + esc(s.breaker.maxCallsPerWindow) +
          ' · Trips: ' + esc(s.breaker.trips) + '</div>';

        document.getElementById('lease-list').innerHTML = s.leases.length === 0
          ? '<div class="muted" style="margin-top:8px;">No active trust leases.</div>'
          : s.leases.map(l =>
            '<div class="item"><div class="item-head"><span class="mono">' + esc(l.toolName) + '</span>' +
            '<span class="badge ok">until ' + esc(new Date(l.expiresAt).toLocaleTimeString()) + '</span></div>' +
            '<div class="sub">session ' + esc(l.sessionId) + ' · by ' + esc(l.grantedBy) + '</div></div>'
          ).join('');

        document.getElementById('audit-list').innerHTML = s.recentAudit.slice(0, 20).map(a =>
          '<div class="item"><div class="item-head"><span class="mono">#' + esc(a.seq) + ' ' + esc(a.decision) + ' · ' + esc(a.toolName) + '</span>' +
          '<span class="muted mono">' + esc(String(a.entryHash || a.hash || '').slice(0, 12)) + '…</span></div>' +
          '<div class="sub">' + esc(a.actor) + ' — ' + esc(a.reason) + '</div></div>'
        ).join('') || '<div class="muted">Audit ledger empty.</div>';
      }

      function renderMissions(mi) {
        if (!mi) {
          document.getElementById('mission-list').innerHTML = '<div class="muted">Mission service not mounted.</div>';
          return;
        }
        document.getElementById('mission-list').innerHTML = mi.length === 0
          ? '<div class="muted">No missions yet.</div>'
          : mi.map(m => {
            const done = m.steps.filter(st => st.status === 'verified').length;
            const badge = m.status === 'completed' ? 'ok' : (m.status === 'blocked' ? 'danger' : 'warn');
            const pct = m.steps.length ? Math.round((done / m.steps.length) * 100) : 0;
            return '<div class="item"><div class="item-head"><strong>' + esc(m.title) + '</strong>' +
              '<span class="badge ' + badge + '">' + esc(m.status) + ' · P' + esc(m.priority) + '</span></div>' +
              '<div class="sub">' + esc(m.objective) + ' (' + done + '/' + m.steps.length + ' verified)</div>' +
              '<div class="bar-bg"><div class="bar-fill" style="width:' + pct + '%"></div></div>' +
              (m.status !== 'completed' ? '<div class="actions">' +
                '<button type="button" class="primary" data-action="mission.autopilot" data-id="' + esc(m.id) + '">▶ Step Autopilot</button>' +
                '<button type="button" class="ok" data-action="mission.complete" data-id="' + esc(m.id) + '">Complete Mission</button>' +
                '</div>' : '') +
              '</div>';
          }).join('');
      }

      function renderForge(f) {
        if (!f) {
          document.getElementById('forge-list').innerHTML = '<div class="muted">Forge service not mounted.</div>';
          return;
        }
        document.getElementById('forge-list').innerHTML = f.length === 0
          ? '<div class="muted">No dynamic tools forged yet.</div>'
          : f.map(t =>
            '<div class="item"><div class="item-head"><strong class="mono">' + esc(t.name) + '</strong>' +
            '<span class="badge ' + (t.enabled ? 'ok' : 'warn') + '">' + esc(t.kind) + ' · ' + (t.enabled ? 'Mounted' : 'Paused') + '</span></div>' +
            '<div class="sub">' + esc(t.description) + '</div>' +
            '<div class="actions">' +
              '<button type="button" data-action="forge.toggle" data-name="' + esc(t.name) + '" data-enabled="' + (t.enabled ? 'false' : 'true') + '">' + (t.enabled ? 'Disable' : 'Enable') + '</button>' +
              '<button type="button" class="danger" data-action="forge.delete" data-name="' + esc(t.name) + '">Delete</button>' +
            '</div></div>'
          ).join('');
      }

      function renderRoleMatrix(roles) {
        const el = document.getElementById('role-matrix-list');
        if (!el) return;
        const list = Array.isArray(roles) ? roles : [];
        el.innerHTML = list.length === 0
          ? '<div class="muted">No role matrix entries available.</div>'
          : list.map(item =>
            '<div class="item"><div class="item-head"><strong class="mono">' + esc(item.role) + '</strong>' +
            '<span class="badge ok">' + esc(item.priority) + '</span></div>' +
            '<div class="sub mono">primary: ' + esc(item.primaryRoute) + ' · fallback: ' + esc(item.fallbackRoute) + '</div></div>'
          ).join('');
      }

      function renderChannelsAndRouter(r, ch, roles) {
        if (!r) {
          document.getElementById('router-summary').innerHTML = '<div class="muted">Router service not mounted.</div>';
        } else {
          const pct = r.daily.dailyBudgetUsd > 0 ? Math.min(100, Math.round((r.daily.totalCostUsd / r.daily.dailyBudgetUsd) * 100)) : 0;
          document.getElementById('router-summary').innerHTML =
            '<div class="kpi">$' + r.daily.totalCostUsd.toFixed(4) + '</div>' +
            '<div class="sub">of $' + r.daily.dailyBudgetUsd.toFixed(2) + ' daily budget (' + pct + '%) · ' + r.daily.totalInputTokens + ' in / ' + r.daily.totalOutputTokens + ' out tokens</div>' +
            '<div class="bar-bg"><div class="bar-fill" style="width:' + pct + '%"></div></div>';
          document.getElementById('router-models').innerHTML = r.daily.models.map(m =>
            '<div class="item"><div class="item-head"><span class="mono">' + esc(m.provider) + '/' + esc(m.model) + '</span>' +
            '<span class="mono">$' + m.costUsd.toFixed(4) + '</span></div>' +
            '<div class="sub">' + m.calls + ' calls · ' + m.inputTokens + ' in / ' + m.outputTokens + ' out</div></div>'
          ).join('') || '<div class="muted" style="margin-top:8px;">No LLM calls recorded today.</div>';
        }

        renderRoleMatrix(roles);

        if (!ch) {
          document.getElementById('channel-list').innerHTML = '<div class="muted">Channels service not mounted.</div>';
          document.getElementById('inbox-list').innerHTML = '<div class="muted">Channels service not mounted.</div>';
        } else {
          document.getElementById('channel-list').innerHTML = ch.status.map(item =>
            '<div class="item"><div class="item-head"><strong style="text-transform:capitalize;">' + esc(item.channel) + '</strong>' +
            '<span class="badge ' + (item.configured ? 'ok' : 'warn') + '">' + (item.configured ? esc(item.mode) : 'unconfigured') + '</span></div></div>'
          ).join('');
          document.getElementById('inbox-list').innerHTML = ch.inbox.map(item =>
            '<div class="item"><div class="item-head"><strong>[' + esc(item.source) + '] ' + esc(item.title) + '</strong>' +
            '<span class="badge ' + (item.urgency === 'critical' || item.urgency === 'high' ? 'danger' : '') + '">' + esc(item.urgency) + '</span></div>' +
            '<div class="sub">' + esc(item.body) + '</div></div>'
          ).join('') || '<div class="muted">No verified inbound webhook events yet.</div>';
        }
      }

      function renderCortex(data) {
        const c = data.cortex;
        const badgeEl = document.getElementById('cortex-dream-badge');
        const sumEl = document.getElementById('cortex-summary');
        const dreamList = document.getElementById('cortex-dream-list');
        const sigList = document.getElementById('cortex-signal-list');
        const taintList = document.getElementById('cortex-taint-list');
        const forgeHealthEl = document.getElementById('cortex-forge-health');
        const banditList = document.getElementById('cortex-bandit-list');
        const reflectList = document.getElementById('cortex-reflection-list');

        if (!c) {
          badgeEl.textContent = 'offline';
          sumEl.textContent = 'Cortex service not mounted.';
          dreamList.innerHTML = '';
          sigList.innerHTML = '';
        } else {
          badgeEl.textContent = c.status.totalDreams + ' dreams';
          sumEl.textContent =
            'Last dream: ' + (c.status.lastDreamAt ? new Date(c.status.lastDreamAt).toLocaleString() : 'never') +
            ' · Urgent: ' + c.status.urgentSignalCount +
            ' · Attention: ' + c.status.attentionSignalCount +
            ' · Suspicious taints: ' + c.status.suspiciousTaints +
            ' · Reflections: ' + c.status.reflectionCount;
          dreamList.innerHTML = c.dreams.length === 0
            ? '<div class="muted">No sleep-time dream syntheses yet.</div>'
            : c.dreams.map(d =>
              '<div class="item"><div class="item-head"><span class="mono">' + esc(d.trigger) + '</span>' +
              '<span class="muted mono">' + esc(new Date(d.createdAt).toLocaleString()) + '</span></div>' +
              '<div class="sub">' + esc(d.synthesis) + '</div></div>'
            ).join('');
          sigList.innerHTML = c.anticipation.signals.length === 0
            ? '<div class="muted">All subsystems serene — zero pending predictive-care signals.</div>'
            : c.anticipation.signals.map(sig =>
              '<div class="item"><div class="item-head"><strong>[' + esc(sig.category) + '] ' + esc(sig.summary) + '</strong>' +
              '<span class="badge ' + (sig.severity === 'urgent' ? 'danger' : (sig.severity === 'attention' ? 'warn' : '')) + '">' + esc(sig.severity) + '</span></div>' +
              '<div class="sub">' + esc(sig.recommendedAction) + '</div></div>'
            ).join('');
        }

        const taints = (data.sentinel && Array.isArray(data.sentinel.taints)) ? data.sentinel.taints : [];
        taintList.innerHTML = taints.length === 0
          ? '<div class="muted">No active CaMeL session taints.</div>'
          : taints.map(t =>
            '<div class="item"><div class="item-head"><strong class="mono">' + esc(t.sessionId) + ' · ' + esc(t.sourceTool) + '</strong>' +
            '<span class="badge ' + (t.suspicious ? 'danger' : 'warn') + '">' + (t.suspicious ? esc(t.matchedRule || 'suspicious') : 'untrusted-read') + '</span></div>' +
            '<div class="actions"><button type="button" class="warn" data-action="sentinel.clearTaint" data-id="' + esc(t.sessionId) + '">Clear Taint</button></div></div>'
          ).join('');

        const fh = data.forgeHealth;
        forgeHealthEl.textContent = fh
          ? ('Tools: ' + fh.totalTools + ' total / ' + fh.mountedTools + ' mounted / ' + fh.quarantinedTools.length + ' quarantined / ' + fh.driftingTools.length + ' drifting · Avg success: ' + Math.round(fh.avgSuccessRate * 100) + '%')
          : 'Forge health unavailable.';

        const arms = Array.isArray(data.routerBandit) ? data.routerBandit : [];
        banditList.innerHTML = arms.length === 0
          ? '<div class="muted">No UCB1 bandit feedback recorded yet.</div>'
          : arms.map(a =>
            '<div class="item"><div class="item-head"><span class="mono">' + esc(a.route) + '</span>' +
            '<span class="badge ok">mean ' + esc(a.meanReward) + '</span></div>' +
            '<div class="sub">' + esc(a.pulls) + ' pulls · avg ' + esc(a.avgLatencyMs) + 'ms</div></div>'
          ).join('');

        const refs = Array.isArray(data.missionsReflections) ? data.missionsReflections : [];
        reflectList.innerHTML = refs.length === 0
          ? '<div class="muted">No Reflexion lessons recorded yet.</div>'
          : refs.map(r =>
            '<div class="item"><div class="item-head"><strong>' + esc(r.triggerPattern) + '</strong><span class="mono muted">' + esc(r.id) + '</span></div>' +
            '<div class="sub">' + esc(r.preventiveRule) + '</div>' +
            '<div class="sub muted">Cause: ' + esc(r.rootCause) + '</div></div>'
          ).join('');
      }

      function renderFleet(fleet) {
        const badge = document.getElementById('fleet-pc-badge');
        const sumEl = document.getElementById('fleet-summary');
        const crownEl = document.getElementById('fleet-crown-list');
        const cdEl = document.getElementById('fleet-cooldown-list');
        if (!badge || !sumEl) return;
        if (!fleet) {
          badge.textContent = 'offline';
          badge.className = 'badge warn';
          sumEl.textContent = 'Model router fleet status unavailable.';
          crownEl.innerHTML = '';
          cdEl.innerHTML = '';
          return;
        }
        const pcOnline = fleet.pcGpuNodes.length > 0;
        badge.textContent = pcOnline ? ('PC GPU online: ' + fleet.pcGpuNodes.length) : 'PC GPU asleep';
        badge.className = 'badge ' + (pcOnline ? 'ok' : 'warn');
        sumEl.textContent = 'Elastic API fallback: ' + fleet.elasticFallback +
          (pcOnline ? (' · Bridge: ' + fleet.pcGpuNodes.map(n => n.nodeId + ' [' + n.models.join(', ') + ']').join('; '))
            : ' · No live home PC GPU heartbeat (auto-failover to subscriptions/DeepSeek)');
        crownEl.innerHTML = fleet.subscriptions.length === 0
          ? '<div class="muted">No flat-rate subscriptions configured.</div>'
          : fleet.subscriptions.map(s =>
            '<div class="item"><div class="item-head"><strong>' + esc(s.label) + '</strong>' +
            '<span class="badge ' + (s.healthy ? 'ok' : 'danger') + '">' +
            (s.healthy ? ('ready · ' + s.quotaMultiplier + 'x') : 'cooldown') + '</span></div>' +
            '<div class="sub mono">' + esc(s.primaryRoute) + ' · specialty: ' + esc(s.specialty) + '</div></div>'
          ).join('');
        cdEl.innerHTML = fleet.cooldowns.length === 0
          ? ''
          : fleet.cooldowns.map(c =>
            '<div class="item"><div class="item-head"><span class="mono danger">' +
            esc(c.providerOrRoute) + ' · ' + esc(c.reason) + '</span>' +
            '<button type="button" data-action="router.clearCooldown" data-id="' +
            esc(c.providerOrRoute) + '">Clear Cooldown</button></div></div>'
          ).join('');
      }

${CHAT_SCRIPT}
${SKYDIVE_SCRIPT}

      function renderVault(vaultStatus) {
        const el = document.getElementById('vault-status-list');
        if (!el) return;
        const list = Array.isArray(vaultStatus) ? vaultStatus : [];
        el.innerHTML = list.length === 0
          ? '<div class="muted">Vault unavailable.</div>'
          : list.map(entry =>
            '<div class="item"><div class="item-head"><span class="mono">' + esc(entry.key) + '</span>' +
            '<span class="badge ' + (entry.configured ? 'ok' : 'warn') + '">' + esc(entry.source) + '</span></div>' +
            (entry.source === 'vault' ? '<div class="actions"><button type="button" class="danger" data-action="vault.delete" data-key="' + esc(entry.key) + '">Delete Vault Key</button></div>' : '') +
            '</div>'
          ).join('');
      }

      function renderMcpAndDrafts(servers, drafts) {
        const mcpEl = document.getElementById('mcp-list');
        if (mcpEl) {
          const list = Array.isArray(servers) ? servers : [];
          mcpEl.innerHTML = list.length === 0
            ? '<div class="muted">No MCP servers connected yet.</div>'
            : list.map(s =>
              '<div class="item"><div class="item-head"><strong class="mono">' + esc(s.name) + '</strong>' +
              '<span class="badge ' + (s.lastError ? 'danger' : 'ok') + '">' + esc(s.transport) + ' · ' + (Array.isArray(s.tools) ? s.tools.length : 0) + ' tools</span></div>' +
              (s.lastError ? '<div class="sub" style="color:#fecaca;">' + esc(s.lastError) + '</div>' : '') +
              '<div class="actions">' +
                '<button type="button" data-action="mcp.sync" data-name="' + esc(s.name) + '">Sync</button>' +
                '<button type="button" class="danger" data-action="mcp.remove" data-name="' + esc(s.name) + '">Remove</button>' +
              '</div></div>'
            ).join('');
        }
        const draftEl = document.getElementById('draft-list');
        const badgeEl = document.getElementById('draft-badge');
        const dList = Array.isArray(drafts) ? drafts : [];
        const pendingCount = dList.filter(d => d.status === 'pending').length;
        if (badgeEl) badgeEl.textContent = pendingCount + ' pending';
        if (draftEl) {
          draftEl.innerHTML = dList.length === 0
            ? '<div class="muted">No outbound drafts staged.</div>'
            : dList.map(d =>
              '<div class="item"><div class="item-head"><strong>' + esc(d.title) + '</strong>' +
              '<span class="badge ' + (d.status === 'executed' ? 'ok' : (d.status === 'pending' ? 'warn' : 'danger')) + '">' + esc(d.status) + '</span></div>' +
              '<div class="sub mono">' + esc(d.kind) + ' → ' + esc(d.target) + '</div>' +
              '<div class="sub mono muted">' + esc(String(d.payloadJson || '').slice(0, 260)) + '</div>' +
              (d.status === 'pending' ? '<div class="actions">' +
                '<button type="button" class="ok" data-action="draft.decide" data-id="' + esc(d.id) + '" data-decision="approve">Approve &amp; Execute</button>' +
                '<button type="button" class="danger" data-action="draft.decide" data-id="' + esc(d.id) + '" data-decision="reject">Reject</button>' +
              '</div>' : '') + '</div>'
            ).join('');
        }
      }

      function renderA2ATasks(tasks) {
        const el = document.getElementById('a2a-task-list');
        if (!el) return;
        const list = Array.isArray(tasks) ? tasks : [];
        el.innerHTML = list.length === 0
          ? '<div class="muted">No inbound A2A peer tasks received.</div>'
          : list.map(t =>
            '<div class="item"><div class="item-head"><span class="mono">' + esc(t.id) + '</span>' +
            '<span class="badge ' + (t.state === 'completed' ? 'ok' : (t.state === 'working' ? 'warn' : 'danger')) + '">' + esc(t.state) + '</span></div>' +
            '<div class="sub">' + esc(String(t.inputText || '').slice(0, 200)) + '</div>' +
            (t.outputText ? '<div class="sub muted">' + esc(String(t.outputText).slice(0, 240)) + '</div>' : '') +
            (t.state === 'working' ? '<div class="actions"><button type="button" class="danger" data-action="a2a.cancel" data-id="' + esc(t.id) + '">Cancel</button></div>' : '') +
            '</div>'
          ).join('');
      }

      function renderStudio(data) {
        const tmEl = document.getElementById('teammate-list');
        const tms = Array.isArray(data.teammates) ? data.teammates : [];
        if (window.__nyxUpdateTeammateSelect) window.__nyxUpdateTeammateSelect(tms);
        if (tmEl) {
          tmEl.innerHTML = tms.length === 0
            ? '<div class="muted">No named teammates configured yet.</div>'
            : tms.map(t =>
              '<div class="item"><div class="item-head"><strong class="mono">' + esc(t.id) + ' · ' + esc(t.name) + '</strong>' +
              '<span class="badge ok">' + esc(t.role) + '</span></div>' +
              '<div class="sub">' + esc(String(t.personaPrompt || '').slice(0, 200)) + '</div>' +
              '<div class="sub mono muted">workspace: ' + esc(t.workspaceSubdir) + (t.handoffTargets && t.handoffTargets.length ? ' · handoff: [' + esc(t.handoffTargets.join(', ')) + ']' : '') + '</div>' +
              '<div class="actions"><button type="button" class="danger" data-action="teammate.delete" data-id="' + esc(t.id) + '">Delete</button></div></div>'
            ).join('');
        }
        const diffEl = document.getElementById('skill-diff-list');
        const diffBadge = document.getElementById('skill-diff-badge');
        const diffs = Array.isArray(data.skillDiffs) ? data.skillDiffs : [];
        if (diffBadge) diffBadge.textContent = diffs.length + ' diffs';
        if (diffEl) {
          diffEl.innerHTML = diffs.map(df =>
            '<div class="item"><div class="item-head"><strong class="mono">' + esc(df.slug) + '</strong>' +
            '<span class="badge warn">proposed by ' + esc(df.proposedBy) + '</span></div>' +
            '<pre class="mono muted" style="white-space:pre-wrap;max-height:120px;overflow:auto;">' + esc(String(df.proposedMarkdown || '').slice(0, 500)) + '</pre>' +
            '<div class="actions">' +
              '<button type="button" class="ok" data-action="skill.decideDiff" data-id="' + esc(df.id) + '" data-decision="approve">Approve Diff</button>' +
              '<button type="button" class="danger" data-action="skill.decideDiff" data-id="' + esc(df.id) + '" data-decision="reject">Reject Diff</button>' +
            '</div></div>'
          ).join('');
        }
        const skEl = document.getElementById('skill-list');
        const skills = Array.isArray(data.skills) ? data.skills : [];
        if (skEl) {
          skEl.innerHTML = skills.length === 0
            ? '<div class="muted">No SKILL.md playbooks crystallized yet.</div>'
            : skills.map(sk =>
              '<div class="item"><div class="item-head"><strong>' + esc(sk.name) + '</strong>' +
              '<span class="badge ok">' + esc(sk.slug) + '</span></div>' +
              '<div class="sub">' + esc(sk.description) + '</div></div>'
            ).join('');
        }
        const artEl = document.getElementById('artifact-list');
        const arts = Array.isArray(data.artifacts) ? data.artifacts : [];
        if (artEl) {
          artEl.innerHTML = arts.length === 0
            ? '<div class="muted">No artifacts published yet.</div>'
            : arts.map(a =>
              '<div class="item"><div class="item-head"><strong>' + esc(a.title) + '</strong>' +
              '<span class="badge ok">' + esc(a.kind) + '</span></div>' +
              (a.sharePath ? '<div class="actions"><a class="pill-link" href="' + esc(a.sharePath) + '" target="_blank" rel="noopener">Open Signed Share</a></div>' : '') +
              '</div>'
            ).join('');
        }
        const comEl = document.getElementById('commerce-list');
        const orders = Array.isArray(data.commerceOrders) ? data.commerceOrders : [];
        if (comEl) {
          comEl.innerHTML = orders.length === 0
            ? '<div class="muted">No commerce checkout checks recorded.</div>'
            : orders.map(o =>
              '<div class="item"><div class="item-head"><strong>' + esc(o.merchant) + ' · $' + esc(Number(o.amountUsd || 0).toFixed(2)) + ' ' + esc(o.currency) + '</strong>' +
              '<span class="badge ' + (o.status === 'approval-required' ? 'warn' : 'danger') + '">' + esc(o.status) + '</span></div>' +
              '<div class="sub">' + esc(o.itemSummary) + ' — ' + esc(o.reason) + '</div></div>'
            ).join('');
        }
      }

      async function load() {
        try {
          const res = await fetch(base + '/api/overview');
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          renderOverview(data);
          renderSoul(data.persona);
          renderMesh(data.mesh);
          renderA2ATasks(data.a2aTasks);
          renderCortex(data);
          renderMemory(data.memory);
          renderSentinel(data.sentinel);
          renderVault(data.vaultStatus);
          renderMissions(data.missions);
          renderForge(data.forge);
          renderMcpAndDrafts(data.mcpServers, data.drafts);
          renderStudio(data);
          renderChannelsAndRouter(data.router, data.channels, data.routerRoles);
          renderFleet(data.routerFleet);
          renderSkydive(data.skydive);
        } catch (err) {
          notify('Refresh failed: ' + err.message, true);
        }
      }

      document.getElementById('refresh-btn').addEventListener('click', load);
      document.getElementById('flush-digest-btn').addEventListener('click', async () => {
        try { await postAction('pulse.flush', {}); notify('Flushed quiet-hours digest.'); await load(); }
        catch (err) { notify(err.message, true); }
      });

      document.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('button[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;
        try {
          if (action === 'commitment.done') await postAction(action, { id: btn.dataset.id });
          else if (action === 'memory.forget') await postAction(action, { idOrKey: btn.dataset.id });
          else if (action === 'sentinel.decide') await postAction(action, { code: btn.dataset.code, decision: btn.dataset.decision });
          else if (action === 'sentinel.clearTaint') await postAction(action, { sessionId: btn.dataset.id });
          else if (action === 'cortex.dream') await postAction(action, { notify: btn.dataset.notify === 'true' });
          else if (action === 'cortex.selfHeal') await postAction(action, {});
          else if (action === 'mission.autopilot') await postAction(action, { missionId: btn.dataset.id });
          else if (action === 'mission.complete') {
            await postAction(action, { missionId: btn.dataset.id, summary: 'Completed via Nyx OS Cockpit', force: true });
          } else if (action === 'forge.toggle') {
            await postAction(action, { name: btn.dataset.name, enabled: btn.dataset.enabled === 'true' });
          } else if (action === 'forge.delete') await postAction(action, { name: btn.dataset.name });
          else if (action === 'mcp.sync') await postAction(action, { name: btn.dataset.name });
          else if (action === 'mcp.remove') await postAction(action, { name: btn.dataset.name });
          else if (action === 'draft.decide') await postAction(action, { id: btn.dataset.id, decision: btn.dataset.decision });
          else if (action === 'teammate.delete') await postAction(action, { id: btn.dataset.id });
          else if (action === 'skill.decideDiff') await postAction(action, { diffId: btn.dataset.id, decision: btn.dataset.decision });
          else if (action === 'vault.delete') await postAction(action, { key: btn.dataset.key });
          else if (action === 'a2a.cancel') await postAction(action, { taskId: btn.dataset.id });
          else if (action === 'mesh.remove') await postAction(action, { id: btn.dataset.id });
          else if (action === 'router.clearCooldown') await postAction(action, { providerOrRoute: btn.dataset.id });
          else if (action === 'skydive.confirm') await postAction(action, { actionId: btn.dataset.id });
          else if (action === 'skydive.veto') await postAction(action, { actionId: btn.dataset.id, reason: 'Operator vetoed' });
          notify('Action succeeded: ' + action);
          await load();
        } catch (err) {
          notify(err.message, true);
        }
      });

      document.getElementById('role-matrix-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('router.setRole', {
            role: fd.get('role'),
            primaryRoute: fd.get('primaryRoute'),
            fallbackRoute: fd.get('fallbackRoute'),
            priority: fd.get('priority'),
          });
          notify('Model role route updated.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('reflect-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('mission.reflect', {
            triggerPattern: fd.get('triggerPattern'),
            failureSummary: fd.get('failureSummary'),
            rootCause: fd.get('rootCause'),
            preventiveRule: fd.get('preventiveRule'),
          });
          ev.target.reset();
          notify('Reflexion rule saved.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('soul-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('persona.update', {
            agentName: fd.get('agentName'),
            ownerTitle: fd.get('ownerTitle'),
            archetype: fd.get('archetype'),
            mood: fd.get('mood'),
            intimacyLevel: Number(fd.get('intimacyLevel') || 5),
            customCharter: String(fd.get('customCharter') || ''),
          });
          notify('Soul profile updated live.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('mesh-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const caps = String(fd.get('capabilities') || '').split(',').map(s => s.trim()).filter(Boolean);
        try {
          await postAction('mesh.register', {
            id: fd.get('id'),
            name: fd.get('name'),
            kind: fd.get('kind'),
            platform: fd.get('platform'),
            endpoint: fd.get('endpoint'),
            secretRef: fd.get('secretRef') || undefined,
            capabilities: caps,
          });
          ev.target.reset();
          notify('Device paired in mesh.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('iot-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          const data = await postAction('mesh.iot', {
            mode: fd.get('mode'),
            domain: fd.get('domain') || undefined,
            service: fd.get('service') || undefined,
            entityId: fd.get('entityId') || undefined,
          });
          document.getElementById('iot-output').textContent = JSON.stringify(data.result, null, 2);
          notify('IoT command executed.');
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('pulse-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('pulse.notify', { title: fd.get('title'), body: fd.get('body'), urgency: fd.get('urgency'), source: 'console' });
          ev.target.reset();
          notify('Pulse dispatched.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('memory-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('memory.add', { key: fd.get('key') || undefined, category: fd.get('category'), content: fd.get('content'), pinned: fd.get('pinned') === 'on' });
          ev.target.reset();
          notify('Memory saved.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('commitment-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('commitment.add', { title: fd.get('title'), note: fd.get('note') || '' });
          ev.target.reset();
          notify('Commitment tracked.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('mission-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const steps = String(fd.get('steps') || '').split('\\n').map(s => s.trim()).filter(Boolean).map(title => ({ title }));
        try {
          await postAction('mission.create', { title: fd.get('title'), objective: fd.get('objective'), priority: Number(fd.get('priority') || 3), steps });
          ev.target.reset();
          notify('Mission launched.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('forge-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          const parameters = JSON.parse(String(fd.get('parametersJson') || '{}'));
          const spec = JSON.parse(String(fd.get('specJson') || '{}'));
          await postAction('forge.create', { name: fd.get('name'), kind: fd.get('kind'), description: fd.get('description'), parameters, spec });
          ev.target.reset();
          notify('Tool forged & hot-mounted.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      const vaultForm = document.getElementById('vault-form');
      if (vaultForm) {
        vaultForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.target);
          try {
            await postAction('vault.set', { key: fd.get('key'), value: fd.get('value') });
            ev.target.reset();
            notify('Secret encrypted & saved.');
            await load();
          } catch (err) { notify(err.message, true); }
        });
      }

      const mcpForm = document.getElementById('mcp-form');
      if (mcpForm) {
        mcpForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.target);
          try {
            const config = JSON.parse(String(fd.get('configJson') || '{}'));
            await postAction('mcp.connect', { name: fd.get('name'), transport: fd.get('transport'), config });
            ev.target.reset();
            notify('MCP server connected & mounted.');
            await load();
          } catch (err) { notify(err.message, true); }
        });
      }

      const tmForm = document.getElementById('teammate-form');
      if (tmForm) {
        tmForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.target);
          const allowedTools = String(fd.get('allowedTools') || '').split(',').map(s => s.trim()).filter(Boolean);
          const handoffTargets = String(fd.get('handoffTargets') || '').split(',').map(s => s.trim()).filter(Boolean);
          try {
            await postAction('teammate.create', {
              name: fd.get('name'),
              role: fd.get('role'),
              personaPrompt: String(fd.get('personaPrompt') || ''),
              ...(allowedTools.length ? { allowedTools } : {}),
              ...(handoffTargets.length ? { handoffTargets } : {}),
            });
            ev.target.reset();
            notify('Teammate saved.');
            await load();
          } catch (err) { notify(err.message, true); }
        });
      }

      const grpForm = document.getElementById('group-chat-form');
      if (grpForm) {
        grpForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.target);
          const teammateIds = String(fd.get('teammateIds') || '').split(',').map(s => s.trim()).filter(Boolean);
          try {
            const out = await postAction('teammate.groupChat', {
              teammateIds,
              topic: fd.get('topic'),
              rounds: Number(fd.get('rounds') || 1),
            });
            const el = document.getElementById('group-chat-output');
            const tr = out.result && Array.isArray(out.result.transcript) ? out.result.transcript : [];
            if (el) {
              el.innerHTML = tr.map(m =>
                '<div class="item"><strong>' + esc(m.name) + '</strong><div class="sub">' + esc(m.message) + '</div></div>'
              ).join('') || '<div class="muted">No transcript emitted.</div>';
            }
            notify('Group chat finished.');
          } catch (err) { notify(err.message, true); }
        });
      }

      load();
      loadSessions();
      setInterval(load, 15000);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register(base + '/sw.js').catch(() => {});
      }
      if (typeof EventSource !== 'undefined') {
        try {
          const evs = new EventSource(base + '/api/events/stream');
          evs.addEventListener('sentinel:approval-requested', (e) => {
            try { const d = JSON.parse(e.data); notify('Approval required [' + d.code + ']: ' + d.toolName); load(); } catch {}
          });
          evs.addEventListener('forge:draft-staged', (e) => {
            try { const d = JSON.parse(e.data); notify('Draft staged [' + d.id + ']: ' + d.title); load(); } catch {}
          });
          evs.addEventListener('browser:takeover-requested', (e) => {
            try { const d = JSON.parse(e.data); notify('Browser login takeover needed: ' + d.reason); } catch {}
          });
          evs.addEventListener('commerce:checkout-staged', (e) => {
            try { const d = JSON.parse(e.data); notify('Checkout approval needed: $' + d.amountUsd + ' at ' + d.merchant); load(); } catch {}
          });
        } catch {}
      }
    })();
  </script>
</body>
</html>
`
}
