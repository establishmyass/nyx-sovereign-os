/**
 * Self-contained, zero-CDN Sovereign Couture Cockpit PWA renderer
 * featuring Obsidian & Champagne Gold (dark) / Porcelain & Burnished Brass (light) themes,
 * left sidebar navigation with Nyx Living Presence card, Magpie-aligned Models & Providers Hub,
 * searchable Model Picker (`⌘M`), Command Palette (`⌘K`), sandboxed Artifact inline preview,
 * upgraded `Nyx Chat`, `Skydive Live`, and all sovereign subsystem views.
 * @module @nyx-os/web/ui-html
 */

import { AVATAR_CSS, AVATAR_MODALS_HTML, AVATAR_SCRIPT } from './avatar-engine.ts'
import { NYX_CREST_SVG, PROVIDER_ICONS_SCRIPT } from './brand-icons.ts'
import { CHAT_CSS, CHAT_SCRIPT, CHAT_TAB_HTML } from './chat-ui.ts'
import { inEnglish } from './cockpit-english.ts'
import { MARKETPLACE_CSS, MARKETPLACE_SCRIPT, MARKETPLACE_TAB_HTML } from './marketplace-ui.ts'
import { MODELS_CSS, MODELS_SCRIPT, MODELS_TAB_HTML, MODEL_PICKER_MODAL_HTML, OAUTH_MODAL_HTML } from './models-ui.ts'
import { SKYDIVE_SCRIPT, SKYDIVE_TAB_HTML } from './skydive-ui.ts'

export const NYX_ICON_SVG = NYX_CREST_SVG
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
    background_color: '#121214',
    theme_color: '#121214',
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

export type CockpitLanguage = 'en' | 'zh'

export function renderCockpitHtml(options: CockpitOptions, language: CockpitLanguage = 'en'): string {
  const html = renderChineseCockpit(options)
  const page = (language === 'zh' ? html.replace('<html lang="en"', '<html lang="zh-CN"').replace(OTHER_LANGUAGE, '<a class="pill-link" href="?lang=en">English</a>') : inEnglish(html))
    .replace(OTHER_LANGUAGE, '<a class="pill-link" href="?lang=zh" lang="zh-CN">中文</a>')
  return page.replace(PICTURES, '')
}

/** The advanced view in the shapes of the app: rounded groups without borders, and buttons in the color of the text. */
const APP_LOOK_CSS = `
    :root { --sans: system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
    body { font-size: 14px; }
    aside.sidebar { border-right: 0; }
    header.topbar { background: var(--stage-bg); border-bottom: 0; height: 62px; }
    .topbar-left h1 { font-size: 18px; letter-spacing: -0.02em; }
    .topbar-left p, .presence-arch, .presence-meta, .sidebar-foot { font-size: 12px; }
    .presence-card { border: 0; border-radius: 20px; box-shadow: none; }
    .presence-crest { box-shadow: none; animation: none; }
    .presence-crest, .presence-crest svg, .presence-crest img { border-radius: 50%; }
    .nav-ico { display: none; }
    .nav-group-label { font-size: 12.5px; font-weight: 550; letter-spacing: 0; text-transform: none; }
    nav.tabs button { font-size: 14px; border-radius: 14px; padding: 9px 12px; border: 0; }
    nav.tabs button.active { background: var(--surface-3); font-weight: 550; }
    .pill-link, button { border-color: transparent; border-radius: 999px; padding: 7px 14px; font-weight: 500; }
    .pill-link:hover, button:hover { border-color: transparent; }
    button.primary, button.primary:hover { background: var(--text); border-color: transparent; color: var(--bg); font-weight: 600; }
    .card { border: 0; box-shadow: none; padding: 18px; }
    .card h2 { font-size: 15px; }
    .item { border: 0; border-radius: 16px; padding: 12px 14px; }
    input, textarea, select { border-color: transparent; border-radius: 14px; padding: 9px 12px; font-size: 14px; }
    .badge { border: 0; font-size: 11.5px; }
    .bar-fill { background: var(--ok); }
    .toast { border: 0; border-radius: 20px; background: var(--text); color: var(--bg); }
    dialog, .modal, .modal-card { border-radius: 26px; }
    @media (max-width: 960px) {
      header.topbar { height: auto; flex-wrap: wrap; gap: 10px; padding: 14px 16px; }
      .topbar-left { flex: 1 1 100%; }
      .header-links { flex-wrap: wrap; justify-content: flex-start; gap: 6px; }
      .shell { display: flex; flex-direction: column; }
      .stage-wrap { order: -1; overflow: visible; }
      .shell > aside.sidebar { display: contents; }
      aside.sidebar > :not(nav.tabs) { display: none; }
      nav.tabs { order: -2; flex-direction: row !important; overflow-x: auto; padding: 12px 16px 0; gap: 4px; scrollbar-width: none; }
      nav.tabs .nav-group, .pro-nav-drawer, .pro-nav-drawer[open] { display: flex; flex-direction: row; flex: none; border: 0; margin: 0 !important; padding: 0; gap: 4px; }
      nav.tabs .nav-group-label, .pro-nav-drawer > summary { display: none; }
      .pro-nav-drawer::details-content { display: contents; }
      nav.tabs button { width: auto; white-space: nowrap; flex: none; }
      .chat-layout, .chat-layout.with-computer { grid-template-columns: minmax(0, 1fr); height: auto; min-height: 0; }
      .chat-sessions { max-height: 190px; overflow-y: auto; }
      .chat-main { height: 80vh; }
    }
    @media (prefers-reduced-motion: reduce) { *, ::before, ::after { animation: none !important; transition: none !important; } }
`

/** Small pictures from a font look different on every computer. The words beside them say the same. */
const PICTURES = /(?![\u2605\u2606])[\u{1F300}-\u{1FAFF}\u2600-\u26FF\u2708-\u270D\u23F0]\uFE0F? ?/gu

/** Where the link to the other language goes. */
const OTHER_LANGUAGE = '<!-- other language -->'

interface CockpitOptions {
  readonly basePath: string
  readonly title: string
  readonly browserLivePath: string
}

function renderChineseCockpit(options: CockpitOptions): string {
  const normalizedBase = options.basePath.replace(/\/+$/, '')
  const safeBase = escapeHtmlAttr(normalizedBase)
  const safeTitle = escapeHtmlAttr(options.title)
  const safeVnc = escapeHtmlAttr(options.browserLivePath)

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#121214" />
  <title>${safeTitle}</title>
  <link rel="manifest" href="${safeBase}/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="${safeBase}/icon.svg" />
  <style>
    :root, :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #121214;
      --stage-bg: #121214;
      --sidebar-bg: #17171a;
      --surface: #1d1d20;
      --surface-2: #29292d;
      --surface-3: #343439;
      --surface-elev: #242428;
      --code-bg: #17171a;
      --border: rgba(255, 255, 255, 0.075);
      --border-strong: rgba(255, 255, 255, 0.1);
      --text: #f4f3f1;
      --text-soft: #d5d4d8;
      --muted: #a5a4ab;
      --accent: #e9bd62;
      --accent-ink: #f0d08a;
      --accent-soft: rgba(255, 255, 255, 0.09);
      --accent-line: rgba(255, 255, 255, 0.2);
      --signal: #8cc6f0;
      --ok: #75cf9f;
      --warn: #e9bd62;
      --danger: #ff9686;
      --user-bubble: #2a2a2e;
      --user-bubble-border: transparent;
      --shadow-lg: 0 12px 40px rgba(0, 0, 0, 0.45);
      --radius: 22px;
      --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", system-ui, sans-serif;
    }
    :root[data-theme="light"] {
      color-scheme: light;
      --bg: #f4f3f0;
      --stage-bg: #f4f3f0;
      --sidebar-bg: #ecebe7;
      --surface: #ffffff;
      --surface-2: #f1efeb;
      --surface-3: #e5e3dd;
      --surface-elev: #ffffff;
      --code-bg: #f4f3f0;
      --border: rgba(30, 25, 15, 0.1);
      --border-strong: rgba(30, 25, 15, 0.13);
      --text: #1a1a1d;
      --text-soft: #3a393f;
      --muted: #5f5e65;
      --accent: #86590c;
      --accent-ink: #7a500a;
      --accent-soft: rgba(30, 25, 15, 0.08);
      --accent-line: rgba(30, 25, 15, 0.22);
      --signal: #1f6fa3;
      --ok: #18754a;
      --warn: #86590c;
      --danger: #b3261e;
      --user-bubble: #e9e7e2;
      --user-bubble-border: transparent;
      --shadow-lg: 0 12px 40px rgba(50, 40, 15, 0.18);
    }

    @keyframes nyxBreathe {
      0%, 100% { transform: translateY(0); box-shadow: 0 0 0 1px var(--accent-line), 0 8px 24px rgba(229, 169, 60, 0.12); }
      50% { transform: translateY(-2px); box-shadow: 0 0 0 1px var(--accent), 0 14px 34px rgba(229, 169, 60, 0.22); }
    }

    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
      font-size: 13.5px;
    }

    /* App Shell: Fixed Left Sidebar + Scrollable Main Stage */
    .shell {
      display: grid;
      grid-template-columns: 248px minmax(0, 1fr);
      height: 100vh;
      overflow: hidden;
    }
    @media (max-width: 960px) {
      .shell { grid-template-columns: 1fr; height: auto; overflow: visible; }
      aside.sidebar { border-right: 0 !important; border-bottom: 1px solid var(--border); height: auto !important; }
    }

    aside.sidebar {
      background: var(--sidebar-bg);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      height: 100vh;
      padding: 14px 12px;
      gap: 14px;
      overflow-y: auto;
    }
    .presence-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 9px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    }
    .presence-top { display: flex; align-items: center; gap: 10px; }
    .presence-crest {
      width: 42px;
      height: 42px;
      border-radius: 12px;
      flex: none;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 0 0 1px var(--accent-line);
    }
    .presence-crest svg, .presence-crest img { width: 42px; height: 42px; border-radius: 12px; display: block; }
    .presence-name { font-size: 14.5px; font-weight: 660; letter-spacing: -0.015em; color: var(--text); display: flex; align-items: center; gap: 6px; }
    .presence-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); display: inline-block; }
    .presence-arch { font-size: 11px; color: var(--muted); }
    .presence-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      color: var(--text-soft);
      padding-top: 7px;
      border-top: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
    }
    .intimacy-pips { color: var(--accent); letter-spacing: 1px; font-size: 10.5px; }

    nav.tabs {
      display: flex;
      flex-direction: column;
      gap: 12px;
      flex: 1;
    }
    .nav-group { display: flex; flex-direction: column; gap: 2px; }
    .nav-group-label {
      font-size: 10px;
      font-weight: 650;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      padding: 0 10px 4px;
    }
    nav.tabs button {
      width: 100%;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-soft);
      border-radius: 9px;
      padding: 7px 10px;
      font-size: 12.8px;
      font-weight: 480;
      text-align: left;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      cursor: pointer;
      transition: background 0.14s, color 0.14s, border-color 0.14s;
    }
    nav.tabs button:hover {
      background: var(--surface-2);
      color: var(--text);
    }
    nav.tabs button.active {
      background: var(--accent-soft);
      border-color: var(--accent-line);
      color: var(--text);
      font-weight: 600;
    }
    .nav-btn-left { display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav-ico { width: 15px; text-align: center; opacity: 0.85; font-size: 12.5px; color: var(--accent-ink); }
    nav.tabs button:not(.active) .nav-ico { color: var(--muted); }

    .sidebar-foot {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      font-size: 11px;
      color: var(--muted);
    }
    .sidebar-stat-row {
      display: flex;
      justify-content: space-between;
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      padding: 0 2px;
    }

    /* Main Stage */
    .stage-wrap {
      display: flex;
      flex-direction: column;
      height: 100vh;
      min-width: 0;
      background: var(--stage-bg);
    }
    @media (max-width: 960px) { .stage-wrap { height: auto; } }

    header.topbar {
      height: 54px;
      flex: none;
      padding: 0 20px;
      border-bottom: 1px solid var(--border);
      background: var(--sidebar-bg);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .topbar-left { display: flex; flex-direction: column; min-width: 0; }
    .topbar-left h1 {
      margin: 0;
      font-size: 14.5px;
      font-weight: 640;
      letter-spacing: -0.012em;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .topbar-left p {
      margin: 0;
      font-size: 11px;
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-variant-numeric: tabular-nums;
    }
    .header-links { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }

    main.content-stage {
      flex: 1;
      overflow-y: auto;
      padding: 18px 20px 28px;
      min-width: 0;
    }
    .panel { display: none; max-width: 1280px; margin: 0 auto; }
    .panel.active { display: block; }
    #tab-chat.panel.active { max-width: none; }

    /* Shared Controls & Cards */
    .pill-link, button {
      font: inherit;
      font-size: 12.5px;
      color: var(--text);
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      border-radius: 9px;
      padding: 6px 11px;
      cursor: pointer;
      text-decoration: none;
      transition: border-color 0.14s, background 0.14s, transform 0.1s;
    }
    .pill-link:hover, button:hover { border-color: var(--accent-line); background: var(--surface-3); }
    button:active { transform: translateY(1px); }
    button.primary {
      background: var(--accent-soft);
      border-color: var(--accent-line);
      color: var(--accent-ink);
      font-weight: 560;
    }
    button.primary:hover { border-color: var(--accent); }
    button.ok { background: rgba(16, 185, 129, 0.14); border-color: rgba(52, 211, 153, 0.42); color: var(--ok); }
    button.warn { background: rgba(240, 180, 41, 0.14); border-color: rgba(240, 180, 41, 0.42); color: var(--warn); }
    button.danger { background: rgba(239, 68, 68, 0.13); border-color: rgba(248, 113, 113, 0.42); color: var(--danger); }
    button.ghost-del {
      border: 0;
      background: transparent;
      color: var(--muted);
      padding: 2px 6px;
      font-size: 13px;
      border-radius: 6px;
    }
    button.ghost-del:hover { color: var(--danger); background: rgba(239, 68, 68, 0.12); }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
      gap: 13px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
    }
    .card h2 {
      margin: 0 0 10px;
      font-size: 13.5px;
      font-weight: 630;
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      letter-spacing: -0.01em;
    }
    .kpi { font-size: 25px; font-weight: 680; letter-spacing: -0.025em; font-variant-numeric: tabular-nums; color: var(--text); }
    .sub { font-size: 12px; color: var(--muted); margin-top: 3px; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 580;
      border: 1px solid var(--border-strong);
      background: var(--surface-2);
      color: var(--muted);
      white-space: nowrap;
    }
    .badge.ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.36); background: rgba(16, 185, 129, 0.11); }
    .badge.warn { color: var(--warn); border-color: rgba(240, 180, 41, 0.36); background: rgba(240, 180, 41, 0.11); }
    .badge.danger { color: var(--danger); border-color: rgba(248, 113, 113, 0.38); background: rgba(239, 68, 68, 0.11); }
    .badge.gold { color: var(--accent-ink); border-color: var(--accent-line); background: var(--accent-soft); }

    .list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
    .item {
      border: 1px solid var(--border);
      background: var(--surface-2);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .mono { font-family: var(--mono); font-size: 11.8px; }
    .muted { color: var(--muted); }
    .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
    form.stack { display: flex; flex-direction: column; gap: 8px; }
    input, textarea, select {
      width: 100%;
      font: inherit;
      font-size: 12.8px;
      color: var(--text);
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      border-radius: 9px;
      padding: 7px 10px;
    }
    input:focus, textarea:focus, select:focus { outline: none; border-color: var(--accent); }
    textarea { min-height: 70px; resize: vertical; }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .row4 { display: grid; grid-template-columns: 150px 1fr 1fr 130px auto; gap: 8px; align-items: center; }
    @media (max-width: 900px) { .row4 { grid-template-columns: 1fr; } }
    @media (max-width: 640px) { .row2 { grid-template-columns: 1fr; } }

    .toast {
      position: fixed;
      right: 18px;
      bottom: 18px;
      background: var(--surface-elev);
      border: 1px solid var(--accent-line);
      color: var(--text);
      padding: 10px 14px;
      border-radius: 11px;
      font-size: 12.5px;
      box-shadow: var(--shadow-lg);
      opacity: 0;
      pointer-events: none;
      transform: translateY(8px);
      transition: opacity 0.18s, transform 0.18s;
      max-width: 360px;
      z-index: 80;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    .bar-bg { height: 6px; border-radius: 999px; background: var(--surface-3); overflow: hidden; margin-top: 8px; }
    .bar-fill { height: 100%; background: var(--accent); border-radius: 999px; }
    /* Bot Roster & Collapsible Pro Drawer */
    .roster-section { display: flex; flex-direction: column; gap: 5px; }
    .roster-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 6px;
    }
    .roster-add-btn {
      font: inherit;
      font-size: 10.5px;
      padding: 2px 7px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--accent-ink);
      cursor: pointer;
    }
    .roster-add-btn:hover { border-color: var(--accent-line); background: var(--accent-soft); }
    .roster-list { display: flex; flex-direction: column; gap: 3px; max-height: 152px; overflow-y: auto; }
    .roster-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 7px;
      border-radius: 10px;
      border: 1px solid transparent;
      cursor: pointer;
      transition: background 0.14s, border-color 0.14s;
    }
    .roster-row:hover { background: var(--surface-2); border-color: var(--border); }
    .roster-row.active { background: var(--accent-soft); border-color: var(--accent-line); }
    .roster-meta { min-width: 0; flex: 1; display: flex; flex-direction: column; }
    .roster-meta strong { font-size: 12.2px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .roster-meta span { font-size: 10.6px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .roster-edit-btn {
      border: 0;
      background: transparent;
      font-size: 12px;
      opacity: 0;
      cursor: pointer;
      padding: 2px 4px;
      border-radius: 6px;
      transition: opacity 0.14s, background 0.14s;
    }
    .roster-row:hover .roster-edit-btn, .roster-row.active .roster-edit-btn { opacity: 0.8; }
    .roster-edit-btn:hover { opacity: 1 !important; background: var(--surface-3); }
    details.pro-nav-drawer {
      border-top: 1px solid var(--border);
      padding-top: 8px;
      margin-top: 4px;
    }
    details.pro-nav-drawer summary {
      cursor: pointer;
      font-size: 11px;
      font-weight: 600;
      color: var(--muted);
      padding: 4px 10px 6px;
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      user-select: none;
    }
    details.pro-nav-drawer summary::-webkit-details-marker { display: none; }
    details.pro-nav-drawer summary:hover { color: var(--text); }
    details.pro-nav-drawer[open] .drawer-chev { transform: rotate(90deg); }
    .drawer-chev { display: inline-block; transition: transform 0.16s ease; }
    .routine-tpl-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 13px;
    }
    @media (max-width: 900px) { .routine-tpl-grid { grid-template-columns: 1fr; } }
    .routine-tpl-card {
      text-align: left;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 13px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      cursor: pointer;
      transition: border-color 0.14s, background 0.14s;
    }
    .routine-tpl-card:hover { border-color: var(--accent-line); background: var(--surface-2); }
    .routine-tpl-card strong { font-size: 13px; color: var(--text); }
    .routine-tpl-card span { font-size: 11.5px; color: var(--muted); line-height: 1.4; }
${AVATAR_CSS}
${CHAT_CSS}
${MODELS_CSS}
${MARKETPLACE_CSS}
${APP_LOOK_CSS}
      .approval-detail { margin: 8px 0; padding: 8px 10px; max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: rgba(0,0,0,.28); border-radius: 8px; }
  </style>
</head>
<body>
  <div class="shell" data-base="${safeBase}">
    <aside class="sidebar">
      <div class="presence-card">
        <div class="presence-top">
          <div class="nyx-face-wrap nyx-face-interactive state-idle" id="sidebar-nyx-face" style="width:52px;height:52px;" title="点击定制脸面">${NYX_CREST_SVG}</div>
          <div style="min-width:0;flex:1;">
            <div class="presence-name"><span class="presence-dot"></span><span id="sidebar-persona-name">Nyx</span></div>
            <div class="presence-arch" id="sidebar-persona-arch">私人主权搭档 · 在线待命</div>
          </div>
        </div>
        <div class="presence-meta">
          <span class="intimacy-pips" id="sidebar-intimacy-pips" title="默契度">★★★★★</span>
          <button type="button" id="open-avatar-studio-btn" style="padding:2px 8px;font-size:11px;border-radius:999px;">🎨 换脸</button>
        </div>
      </div>

      <div class="roster-section" id="sidebar-bot-roster-wrap">
        <div class="roster-head">
          <span class="nav-group-label" style="padding:0;">我的搭档 · Bots</span>
          <button type="button" class="roster-add-btn" id="open-quick-bot-btn">+ 招募分身</button>
        </div>
        <div class="roster-list" id="sidebar-bot-roster"></div>
      </div>

      <nav class="tabs" role="tablist" aria-label="Nyx OS Navigation">
        <div class="nav-group">
          <div class="nav-group-label">常用空间</div>
          <button type="button" class="active" data-tab="chat"><span class="nav-btn-left"><span class="nav-ico">💬</span>对话与委托</span></button>
          <button type="button" data-tab="missions"><span class="nav-btn-left"><span class="nav-ico">⏰</span>日常与自驱</span></button>
          <button type="button" data-tab="models" title="Models &amp; Providers"><span class="nav-btn-left"><span class="nav-ico">🔑</span>模型与订阅</span></button>
          <button type="button" data-tab="memory"><span class="nav-btn-left"><span class="nav-ico">🧠</span>记忆与承诺</span></button>
          <button type="button" data-tab="marketplace"><span class="nav-btn-left"><span class="nav-ico">🧩</span>插件与工坊</span></button>
        </div>

        <details class="pro-nav-drawer" id="pro-nav-drawer">
          <summary><span>⚙️ 专业全控舱 · Pro (9)</span><span class="drawer-chev">▸</span></summary>
          <div class="nav-group" style="margin-top:4px;">
            <button type="button" data-tab="skydive"><span class="nav-btn-left"><span class="nav-ico">◈</span>Skydive Live</span></button>
            <button type="button" data-tab="soul"><span class="nav-btn-left"><span class="nav-ico">♡</span>Soul &amp; Tuning</span></button>
            <button type="button" data-tab="studio"><span class="nav-btn-left"><span class="nav-ico">▣</span>Studio &amp; Team</span></button>
            <button type="button" data-tab="cortex"><span class="nav-btn-left"><span class="nav-ico">◎</span>Cortex &amp; Research</span></button>
            <button type="button" data-tab="forge"><span class="nav-btn-left"><span class="nav-ico">⚒</span>Sovereign Forge</span></button>
            <button type="button" data-tab="sentinel"><span class="nav-btn-left"><span class="nav-ico">⬡</span>Sentinel Security</span></button>
            <button type="button" data-tab="overview"><span class="nav-btn-left"><span class="nav-ico">▤</span>Overview &amp; Pulse</span></button>
            <button type="button" data-tab="mesh"><span class="nav-btn-left"><span class="nav-ico">⌘</span>Mesh &amp; IoT</span></button>
            <button type="button" data-tab="channels"><span class="nav-btn-left"><span class="nav-ico">⇄</span>Router &amp; Omnichannel</span></button>
          </div>
        </details>
      </nav>

      <div class="sidebar-foot">
        <div class="sidebar-stat-row"><span>今日花费</span><strong id="sidebar-spend">$0.0000</strong></div>
        <div class="sidebar-stat-row"><span>已接厂商</span><span id="sidebar-provider-count">0/29 providers</span></div>
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:10.5px;padding:0 2px;">
          <span class="muted" id="sidebar-weapon-count">102 tools</span>
          <span class="muted">⌘K 命令 · ⌘M 模型</span>
        </div>
        <div style="display:flex;gap:6px;margin-top:2px;">
          <button type="button" id="theme-toggle-btn" style="flex:1;padding:5px 8px;font-size:11.5px;">☀ Light</button>
        </div>
      </div>
    </aside>

    <div class="stage-wrap">
      <header class="topbar">
        <div class="topbar-left">
          <h1>${safeTitle}</h1>
          <p id="status-line">Connecting to @nyx-os/kernel...</p>
        </div>
        <div class="header-links">
          <a class="pill-link" href="/">返回应用</a>
          <button type="button" id="push-toggle-btn" title="开启浏览器原生 Web Push 推送">🔔 开启推送</button>
          <button type="button" id="cmd-palette-btn" title="Command Palette (⌘K)">⌘K Commands</button>
          <a class="pill-link" href="${safeVnc}" target="_blank" rel="noopener">Live Browser</a>
          <button id="refresh-btn" type="button">Refresh</button>
          ${OTHER_LANGUAGE}
        </div>
      </header>

      <main class="content-stage">
${CHAT_TAB_HTML}
${MODELS_TAB_HTML}
${MARKETPLACE_TAB_HTML}

        <section id="tab-overview" class="panel">
          <div class="grid" id="kpi-grid"></div>
          <div class="grid" style="margin-top:13px;">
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
          <div class="grid" style="margin-top:13px;">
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
          <div class="card" style="margin-top:13px;">
            <h2>SHA-256 Hash-Chained Audit Ledger</h2>
            <div class="list" id="audit-list"></div>
          </div>
          <div class="card" style="margin-top:13px;">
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
                <option value="MAGPIE_API_KEY"></option>
                <option value="COPILOT_GITHUB_TOKEN"></option>
                <option value="OPENROUTER_API_KEY"></option>
                <option value="MOONSHOT_API_KEY"></option>
                <option value="KIMI_CODE_API_KEY"></option>
                <option value="ZAI_API_KEY"></option>
                <option value="GLM_CODING_API_KEY"></option>
                <option value="MINIMAX_API_KEY"></option>
                <option value="DASHSCOPE_API_KEY"></option>
                <option value="ARK_API_KEY"></option>
                <option value="TENCENT_TOKENHUB_API_KEY"></option>
                <option value="SILICONFLOW_API_KEY"></option>
                <option value="MISTRAL_API_KEY"></option>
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
          <div class="routine-tpl-grid" id="routine-tpl-grid">
            <button type="button" class="routine-tpl-card" data-rtpl-title="每日 9:00 服务器与待办早报" data-rtpl-obj="检查 VPS 健康指标、Pulse 队列、未完成承诺与今日模型开销，生成一份简明早报。" data-rtpl-steps="检查内存、磁盘与负载状态|汇总未完成待办承诺|整理昨日开销并发送早报">
              <strong>☀️ 每日 9:00 服务器与待办早报</strong>
              <span>一键建立晨间巡检任务，自动汇总健康状态与待办</span>
            </button>
            <button type="button" class="routine-tpl-card" data-rtpl-title="每日关注领域情报速递" data-rtpl-obj="联网搜集我最关注的 AI / 技术领域最新动态，去重后输出带来源链接的精简摘要。" data-rtpl-steps="检索最新权威动态|筛选去重并提炼 3 条核心结论|附上可点击来源链接存档">
              <strong>🌐 每日关注领域情报速递</strong>
              <span>一键建立自动调研任务，定时追踪并总结关键消息</span>
            </button>
            <button type="button" class="routine-tpl-card" data-rtpl-title="夜间记忆巩固与系统自愈" data-rtpl-obj="运行 Cortex 梦境整理，归并重复记忆、排查异常告警并检查工具健康度。" data-rtpl-steps="执行记忆去重与关联巩固|运行自愈巡检并清理失效状态|记录简短复盘日志">
              <strong>🧹 夜间记忆巩固与系统自愈</strong>
              <span>一键让她在夜里整理长期记忆、保持状态清爽</span>
            </button>
          </div>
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
          <div class="grid" style="margin-top:13px;">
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
          <div class="grid" style="margin-top:13px;">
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
          <div class="card" style="margin-top:13px;">
            <h2>Declarative Model Role Matrix · 模型角色矩阵</h2>
            <div class="sub">Map each cognitive role to primary &amp; fallback routes persisted in SQLite. Use Pick… to choose from all 29+ Magpie-aligned presets.</div>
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
              <div style="display:flex;gap:5px;">
                <input name="primaryRoute" placeholder="Primary (e.g. anthropic/claude-opus-5-5)" required />
                <button type="button" id="role-pick-primary-btn" style="padding:5px 8px;white-space:nowrap;">Pick…</button>
              </div>
              <div style="display:flex;gap:5px;">
                <input name="fallbackRoute" placeholder="Fallback (e.g. google/gemini-4-neon)" required />
                <button type="button" id="role-pick-fallback-btn" style="padding:5px 8px;white-space:nowrap;">Pick…</button>
              </div>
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
          <div class="card" style="margin-top:13px;">
            <h2>Subscription Fleet &amp; Tunneled PC GPU <span class="badge ok" id="fleet-pc-badge">checking</span></h2>
            <div id="fleet-summary" class="sub">Loading fleet readiness...</div>
            <div class="list" id="fleet-crown-list"></div>
            <div class="list" id="fleet-cooldown-list" style="margin-top:8px;"></div>
          </div>
          <div class="card" style="margin-top:13px;">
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
          <div class="card" style="margin-top:13px;">
            <h2>Paired Device Mesh</h2>
            <div class="list" id="mesh-list"></div>
          </div>
          <div class="card" style="margin-top:13px;">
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
          <div class="grid" style="margin-top:13px;">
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
          <div class="grid" style="margin-top:13px;">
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
      </main>
    </div>
  </div>

${MODEL_PICKER_MODAL_HTML}
${OAUTH_MODAL_HTML}
${AVATAR_MODALS_HTML}

  <div class="modal-backdrop" id="cmd-palette-modal" role="dialog" aria-modal="true" aria-label="Command Palette">
    <div class="modal-box">
      <div class="modal-head">
        <span style="color:var(--accent);font-family:var(--mono);font-size:13px;">⌘K</span>
        <input id="cmd-palette-search" placeholder="Jump to view, pick a model, switch theme, or run action..." autocomplete="off" />
        <button type="button" id="cmd-palette-close" style="padding:4px 9px;font-size:12px;">Esc</button>
      </div>
      <div class="modal-list" id="cmd-palette-list"></div>
    </div>
  </div>

  <div class="modal-backdrop" id="artifact-preview-modal" role="dialog" aria-modal="true" aria-label="Signed Artifact Preview">
    <div class="modal-box wide">
      <div class="modal-head" style="justify-content:space-between;">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
          <span style="color:var(--accent);">✦</span>
          <strong id="artifact-preview-title" style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Artifact Preview</strong>
        </div>
        <div style="display:flex;align-items:center;gap:7px;">
          <a class="pill-link" id="artifact-preview-open" href="#" target="_blank" rel="noopener" style="padding:4px 10px;font-size:12px;">Open Tab ↗</a>
          <button type="button" id="artifact-preview-close" style="padding:4px 9px;font-size:12px;">Esc</button>
        </div>
      </div>
      <iframe id="artifact-preview-iframe" sandbox="allow-scripts" title="Artifact Preview" style="flex:1;width:100%;border:0;background:#ffffff;"></iframe>
    </div>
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

      // Theme Engine (Dark Obsidian / Light Porcelain)
      function applyTheme(theme) {
        const next = theme === 'light' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
        try { localStorage.setItem('nyx.theme', next); } catch {}
        const btn = document.getElementById('theme-toggle-btn');
        if (btn) btn.textContent = next === 'dark' ? '☀ Light' : '☾ Dark';
      }
      const savedTheme = (() => { try { return localStorage.getItem('nyx.theme'); } catch { return null; } })();
      applyTheme(savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
      document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme') || 'dark';
        applyTheme(cur === 'dark' ? 'light' : 'dark');
      });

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
        toastEl.style.borderColor = isErr ? 'rgba(248,113,113,0.75)' : 'var(--accent-line)';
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

      const PRO_TABS = new Set(['skydive', 'soul', 'studio', 'cortex', 'forge', 'sentinel', 'overview', 'mesh', 'channels']);
      const proDrawerEl = document.getElementById('pro-nav-drawer');
      // On a phone the tabs are one line that scrolls, with everything in it.
      if (proDrawerEl && matchMedia('(max-width: 960px)').matches) proDrawerEl.open = true;
      if (proDrawerEl) {
        try {
          if (localStorage.getItem('nyx-pro-nav') === 'open') proDrawerEl.open = true;
        } catch {}
        proDrawerEl.addEventListener('toggle', () => {
          try { localStorage.setItem('nyx-pro-nav', proDrawerEl.open ? 'open' : 'closed'); } catch {}
        });
      }

      function setTab(name) {
        if (proDrawerEl && PRO_TABS.has(name)) proDrawerEl.open = true;
        document.querySelectorAll('nav.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
        document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
      }

      document.getElementById('routine-tpl-grid')?.addEventListener('click', (ev) => {
        const card = ev.target.closest('button[data-rtpl-title]');
        if (!card) return;
        const form = document.getElementById('mission-form');
        if (!form) return;
        form.title.value = card.dataset.rtplTitle || '';
        form.objective.value = card.dataset.rtplObj || '';
        form.steps.value = String(card.dataset.rtplSteps || '').split('|').join('\\n');
        form.title.focus();
        notify('已填入任务模板，点击“Create Mission”即可生效');
      });

      document.querySelectorAll('nav.tabs button').forEach(btn => {
        btn.addEventListener('click', () => setTab(btn.dataset.tab));
      });

      // Artifact Inline Sandboxed Preview Modal
      window.__nyxOpenArtifactPreview = function(sharePath, title) {
        const modal = document.getElementById('artifact-preview-modal');
        const iframe = document.getElementById('artifact-preview-iframe');
        const openA = document.getElementById('artifact-preview-open');
        const titleEl = document.getElementById('artifact-preview-title');
        if (!modal || !iframe) return;
        const safeUrl = sharePath && sharePath.startsWith('/share/') ? (base + sharePath) : sharePath;
        if (titleEl) titleEl.textContent = title || 'Signed Artifact Preview';
        if (openA) openA.href = safeUrl;
        iframe.src = safeUrl;
        modal.classList.add('open');
      };
      function closeArtifactPreview() {
        const modal = document.getElementById('artifact-preview-modal');
        const iframe = document.getElementById('artifact-preview-iframe');
        if (modal) modal.classList.remove('open');
        if (iframe) iframe.src = 'about:blank';
      }
      document.getElementById('artifact-preview-close')?.addEventListener('click', closeArtifactPreview);
      document.getElementById('artifact-preview-modal')?.addEventListener('click', (ev) => {
        if (ev.target.id === 'artifact-preview-modal') closeArtifactPreview();
      });

${PROVIDER_ICONS_SCRIPT}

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
        if (r && r.daily) {
          const sp = document.getElementById('sidebar-spend');
          if (sp) sp.textContent = '$' + r.daily.totalCostUsd.toFixed(4);
        }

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
            badge: 'gold',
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
        if (persona) {
          const sn = document.getElementById('sidebar-persona-name');
          const sp = document.getElementById('sidebar-intimacy-pips');
          if (sn) sn.textContent = persona.agentName || 'Nyx';
          if (sp) {
            const lvl = Math.max(1, Math.min(5, Number(persona.intimacyLevel || 5)));
            sp.textContent = '★'.repeat(lvl) + '☆'.repeat(5 - lvl);
          }
        }
        if (!persona) {
          el.innerHTML = '<div class="muted">Memory/persona service not mounted.</div>';
          return;
        }
        el.innerHTML =
          '<div class="item"><div class="item-head"><strong>' + esc(persona.agentName) + '</strong>' +
          '<span class="badge gold">' + esc(persona.archetype) + '</span></div>' +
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
            '<span class="badge ' + (r.pinned ? 'gold' : '') + '">' + esc(r.category) + (r.pinned ? ' · pinned' : '') + '</span></div>' +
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
            (p.detail ? '<pre class="approval-detail">' + esc(p.detail) + '</pre>' : '') +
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
            '<span class="badge gold">' + esc(item.priority) + '</span></div>' +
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
          ).join('') + (ch.access || []).filter(a => a.connected && a.allowedCount === 0).map(a =>
            '<div class="item"><div class="sub">' + esc(a.channel) + ' answers nobody yet. Add your own account id to ' + esc(a.setting) + '.</div></div>'
          ).join('') + (ch.blocked || []).map(b =>
            '<div class="item"><div class="sub">Turned away on ' + esc(b.channel) + ': ' + esc(b.senderName || b.senderId) + ' <span class="mono">' + esc(b.senderId) + '</span></div></div>'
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

${AVATAR_SCRIPT}
${MODELS_SCRIPT}
${CHAT_SCRIPT}
${SKYDIVE_SCRIPT}
${MARKETPLACE_SCRIPT}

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
              (s.lastError ? '<div class="sub" style="color:var(--danger);">' + esc(s.lastError) + '</div>' : '') +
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
              '<span class="badge gold">' + esc(a.kind) + '</span></div>' +
              (a.sharePath ? '<div class="actions">' +
                '<button type="button" class="primary" data-preview-art="' + esc(a.sharePath) + '" data-title="' + esc(a.title) + '">Preview Inline</button>' +
                '<a class="pill-link" href="' + esc(a.sharePath) + '" target="_blank" rel="noopener">Open Signed Share ↗</a>' +
              '</div>' : '') +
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

      document.getElementById('artifact-list')?.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-preview-art]');
        if (btn && window.__nyxOpenArtifactPreview) {
          window.__nyxOpenArtifactPreview(btn.dataset.previewArt, btn.dataset.title);
        }
      });

      // Role Matrix Pick... buttons wired to Magpie-style searchable picker
      document.getElementById('role-pick-primary-btn')?.addEventListener('click', () => {
        window.__nyxOpenModelPicker({
          filter: 'all',
          onSelect: (route) => {
            const form = document.getElementById('role-matrix-form');
            if (form) form.primaryRoute.value = route;
          },
        });
      });
      document.getElementById('role-pick-fallback-btn')?.addEventListener('click', () => {
        window.__nyxOpenModelPicker({
          filter: 'all',
          onSelect: (route) => {
            const form = document.getElementById('role-matrix-form');
            if (form) form.fallbackRoute.value = route;
          },
        });
      });

      // Command Palette (Cmd+K / Ctrl+K)
      const CMD_ITEMS = [
        { label: 'Go to Nyx Chat', hint: 'chat', run: () => setTab('chat') },
        { label: 'Open Face & Identity Studio (换脸 / 定制形象)', hint: 'avatar face studio', run: () => window.__nyxOpenAvatarStudio('primary') },
        { label: 'Create New Bot Teammate (招募专职分身)', hint: 'new bot roster', run: () => window.__nyxOpenQuickBotModal() },
        { label: 'Go to Models & Providers (29+ Presets)', hint: 'models magpie', run: () => setTab('models') },
        { label: 'Go to Plugins & Marketplace (插件与工坊)', hint: 'mcp skills kb bot import', run: () => setTab('marketplace') },
        { label: 'Open Searchable Model Picker (⌘M)', hint: 'pick model override', run: () => window.__nyxOpenModelPicker({ onSelect: (r) => { window.__nyxSetChatRoute(r); setTab('chat'); } }) },
        { label: 'Go to Skydive Live', hint: 'skydive screen voice', run: () => setTab('skydive') },
        { label: 'Go to Soul & Tuning', hint: 'persona mood intimacy', run: () => setTab('soul') },
        { label: 'Go to Overview & Pulse', hint: 'health kpi', run: () => setTab('overview') },
        { label: 'Go to Cortex & Research', hint: 'dream bandit', run: () => setTab('cortex') },
        { label: 'Go to Memory & Commitments', hint: 'sqlite vec', run: () => setTab('memory') },
        { label: 'Go to Sentinel Security & Vault', hint: 'api key secret audit', run: () => setTab('sentinel') },
        { label: 'Go to Autonomous Missions', hint: 'autopilot', run: () => setTab('missions') },
        { label: 'Go to Studio & Team', hint: 'artifacts teammates skills', run: () => setTab('studio') },
        { label: 'Go to Sovereign Forge & MCP', hint: 'tools mcp drafts', run: () => setTab('forge') },
        { label: 'Go to Mesh & IoT', hint: 'pc gpu a2a', run: () => setTab('mesh') },
        { label: 'Go to Router & Omnichannel', hint: 'role matrix spend', run: () => setTab('channels') },
        { label: 'Toggle Theme (Dark Obsidian / Light Porcelain)', hint: 'theme appearance', run: () => {
          const cur = document.documentElement.getAttribute('data-theme') || 'dark';
          applyTheme(cur === 'dark' ? 'light' : 'dark');
        }},
        { label: 'Refresh Overview Telemetry', hint: 'reload sync', run: () => load() },
      ];
      function renderCmdList() {
        const listEl = document.getElementById('cmd-palette-list');
        if (!listEl) return;
        const q = (document.getElementById('cmd-palette-search')?.value || '').trim().toLowerCase();
        const matches = CMD_ITEMS.filter(it => !q || (it.label + ' ' + it.hint).toLowerCase().includes(q));
        listEl.innerHTML = matches.map((it, idx) =>
          '<button type="button" class="picker-row" data-cmd-idx="' + CMD_ITEMS.indexOf(it) + '">' +
            '<span class="picker-title">' + esc(it.label) + '</span>' +
            '<span class="picker-id">' + esc(it.hint) + '</span>' +
          '</button>'
        ).join('') || '<div class="muted sub" style="padding:14px;text-align:center;">No matching commands.</div>';
      }
      function openCmdPalette() {
        const modal = document.getElementById('cmd-palette-modal');
        const input = document.getElementById('cmd-palette-search');
        if (modal) modal.classList.add('open');
        if (input) { input.value = ''; setTimeout(() => input.focus(), 20); }
        renderCmdList();
      }
      function closeCmdPalette() {
        document.getElementById('cmd-palette-modal')?.classList.remove('open');
      }
      document.getElementById('cmd-palette-btn')?.addEventListener('click', openCmdPalette);
      document.getElementById('cmd-palette-close')?.addEventListener('click', closeCmdPalette);
      document.getElementById('cmd-palette-modal')?.addEventListener('click', (ev) => {
        if (ev.target.id === 'cmd-palette-modal') closeCmdPalette();
      });
      document.getElementById('cmd-palette-search')?.addEventListener('input', renderCmdList);
      document.getElementById('cmd-palette-list')?.addEventListener('click', (ev) => {
        const row = ev.target.closest('button[data-cmd-idx]');
        if (!row) return;
        const item = CMD_ITEMS[Number(row.dataset.cmdIdx)];
        closeCmdPalette();
        if (item) item.run();
      });

      document.addEventListener('keydown', (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
          ev.preventDefault();
          openCmdPalette();
        } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'm') {
          ev.preventDefault();
          window.__nyxOpenModelPicker({ onSelect: (r) => { window.__nyxSetChatRoute(r); setTab('chat'); } });
        } else if (ev.key === 'Escape') {
          closeModelPicker();
          if (typeof closeOAuthModal === 'function') closeOAuthModal();
          closeCmdPalette();
          closeArtifactPreview();
          closeAvatarStudio();
          closeQuickBotModal();
        }
      });

      async function load() {
        try {
          const res = await fetch(base + '/api/overview');
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          renderOverview(data);
          renderSoul(data.persona);
          if (window.__nyxUpdateAvatarsAndRoster) {
            window.__nyxUpdateAvatarsAndRoster(data.persona, data.botAvatars, data.teammates);
          }
          if (window.__nyxSyncOnboarding) {
            const cfgCount = Array.isArray(data.modelCatalog) ? data.modelCatalog.filter(p => p.configured).length : 0;
            window.__nyxSyncOnboarding(cfgCount, data.artifacts);
          }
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
          renderProfilesStrip(data.routingProfiles);
          window.__nyxPlanSignIn = data.planSignIn === true;
          if (window.__nyxUpdateOAuthStatuses) window.__nyxUpdateOAuthStatuses(data.oauthStatuses);
          if (window.__nyxUpdatePairingCodes) window.__nyxUpdatePairingCodes(data.pairingCodes);
          const pushBtn = document.getElementById('push-toggle-btn');
          if (pushBtn && data.pushStatus) {
            pushBtn.textContent = data.pushStatus.subscriberCount > 0 ? '🔔 推送已开' : '🔔 开启推送';
          }
          renderProviderCatalog(data.modelCatalog);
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
          else if (action === 'router.applyProfile') await postAction(action, { profileId: btn.dataset.id });
          else if (action === 'router.deleteProfile') await postAction(action, { profileId: btn.dataset.id });
          else if (action === 'router.removeProvider') await postAction(action, { id: btn.dataset.id });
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

      function urlBase64ToUint8Array(base64String) {
        const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
        const b64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
        const raw = atob(b64);
        const out = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
        return out;
      }

      document.getElementById('push-toggle-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('push-toggle-btn');
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
          notify('当前浏览器不支持 Web Push 推送（需 HTTPS 或 localhost）。', true);
          return;
        }
        try {
          const reg = await navigator.serviceWorker.ready;
          const existing = await reg.pushManager.getSubscription();
          if (existing) {
            await fetch(base + '/api/push/subscribe', {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ endpoint: existing.endpoint }),
            });
            await existing.unsubscribe();
            if (btn) btn.textContent = '🔔 开启推送';
            notify('已关闭浏览器推送通知');
            return;
          }
          const perm = await Notification.requestPermission();
          if (perm !== 'granted') {
            notify('通知权限未授予，请在浏览器地址栏允许通知。', true);
            return;
          }
          const keyRes = await fetch(base + '/api/push/vapid-public-key');
          const keyData = await keyRes.json();
          if (!keyRes.ok || !keyData.publicKey) throw new Error('VAPID 公钥获取失败');
          const sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
          });
          await fetch(base + '/api/push/subscribe', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(sub.toJSON()),
          });
          await fetch(base + '/api/push/test', { method: 'POST' });
          if (btn) btn.textContent = '🔔 推送已开';
          notify('已开启 Web Push 推送并发送测试通知');
        } catch (err) {
          notify('推送设置失败: ' + err.message, true);
        }
      });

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
            try {
              const d = JSON.parse(e.data);
              notify('Approval required [' + d.code + ']: ' + d.toolName);
              if (window.__nyxAppendInlineCard) window.__nyxAppendInlineCard('approval', d);
              load();
            } catch {}
          });
          evs.addEventListener('forge:draft-staged', (e) => {
            try {
              const d = JSON.parse(e.data);
              notify('Draft staged [' + d.id + ']: ' + d.title);
              if (window.__nyxAppendInlineCard) window.__nyxAppendInlineCard('draft', d);
              load();
            } catch {}
          });
          evs.addEventListener('browser:takeover-requested', (e) => {
            try {
              const d = JSON.parse(e.data);
              notify('Browser login takeover needed: ' + d.reason);
              if (window.__nyxAppendInlineCard) window.__nyxAppendInlineCard('takeover', d);
            } catch {}
          });
          evs.addEventListener('commerce:checkout-staged', (e) => {
            try {
              const d = JSON.parse(e.data);
              notify('Checkout approval needed: $' + d.amountUsd + ' at ' + d.merchant);
              if (window.__nyxAppendInlineCard) window.__nyxAppendInlineCard('commerce', d);
              load();
            } catch {}
          });
          evs.addEventListener('pulse:notify', (e) => {
            try { const d = JSON.parse(e.data); notify('[Pulse] ' + (d.title || 'Update')); load(); } catch {}
          });
        } catch {}
      }
    })();
  </script>
</body>
</html>
`
}
