/**
 * Inline zero-dependency brand iconography for Nyx OS Sovereign Couture Cockpit:
 * animated celestial crescent + compass-star crest and crisp provider SVG marks.
 * @module @nyx-os/web/brand-icons
 */

export const NYX_CREST_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48" fill="none">
  <defs>
    <linearGradient id="nyxGold" x1="10" y1="8" x2="38" y2="40" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#f6d58e"/>
      <stop offset="52%" stop-color="#e5a93c"/>
      <stop offset="100%" stop-color="#b97f1d"/>
    </linearGradient>
    <linearGradient id="nyxRim" x1="6" y1="6" x2="42" y2="42" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#3c4252"/>
      <stop offset="100%" stop-color="#1d2028"/>
    </linearGradient>
  </defs>
  <rect x="1" y="1" width="46" height="46" rx="14" fill="#111318" stroke="url(#nyxRim)" stroke-width="1.2"/>
  <circle cx="24" cy="24" r="15.5" stroke="#e5a93c" stroke-opacity="0.24" stroke-width="1"/>
  <path d="M27.8 11.7a12.8 12.8 0 1 0 9.6 18.8 10.6 10.6 0 1 1-9.6-18.8Z" fill="url(#nyxGold)"/>
  <path d="M31.5 14.2l1.45 4.05L37 19.7l-4.05 1.45-1.45 4.05-1.45-4.05L26 19.7l4.05-1.45 1.45-4.05Z" fill="#f5f6f8"/>
  <circle cx="17.2" cy="18.2" r="1" fill="#f6d58e" fill-opacity="0.85"/>
  <circle cx="34.2" cy="32.2" r="0.9" fill="#38bdf8" fill-opacity="0.9"/>
</svg>
`

export const NYX_MINI_AVATAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 48 48" fill="none" aria-hidden="true">
  <rect x="1" y="1" width="46" height="46" rx="14" fill="#151820" stroke="#e5a93c" stroke-opacity="0.38" stroke-width="1.6"/>
  <path d="M27.8 11.7a12.8 12.8 0 1 0 9.6 18.8 10.6 10.6 0 1 1-9.6-18.8Z" fill="#e5a93c"/>
  <path d="M31.5 14.2l1.45 4.05L37 19.7l-4.05 1.45-1.45 4.05-1.45-4.05L26 19.7l4.05-1.45 1.45-4.05Z" fill="#f5f6f8"/>
</svg>`

export const PROVIDER_ICONS_SCRIPT = `
      const PROVIDER_META_MARKS = {
        magpie: { bg: '#202636', fg: '#f6d58e', d: 'M3 12l4-5 5 2 5-5 4 2-6 5-3 6-4-4-5-1z' },
        anthropic: { bg: '#2b2019', fg: '#e8a27a', d: 'M12 3l6.5 18h-2.8l-1.4-4H9.7l-1.4 4H5.5L12 3zm0 5.5L10.4 14h3.2L12 8.5z' },
        openai: { bg: '#162420', fg: '#6fd9b2', d: 'M12 3.5a4.5 4.5 0 0 1 4.1 2.6 4.5 4.5 0 0 1 3.3 5.2 4.5 4.5 0 0 1-1.9 5.9 4.5 4.5 0 0 1-5.5 3.2 4.5 4.5 0 0 1-5.7-2.6 4.5 4.5 0 0 1-1.6-6A4.5 4.5 0 0 1 8 6.1 4.5 4.5 0 0 1 12 3.5zm0 5.6L9.5 10.5v2.9L12 14.8l2.5-1.4v-2.9L12 9.1z' },
        google: { bg: '#172330', fg: '#60b8fa', d: 'M12 3c.6 5.1 3.9 8.4 9 9-5.1.6-8.4 3.9-9 9-.6-5.1-3.9-8.4-9-9 5.1-.6 8.4-3.9 9-9z' },
        deepseek: { bg: '#142233', fg: '#4da3ff', d: 'M4.5 14.5C6.8 9.2 11.4 6 16.5 6.8c2 .3 3.4 1.6 3.5 2.7-.9-.1-1.7.2-2.3.8.5 3.3-1.4 6.6-5.1 7.6-3.1.8-6.3-.3-8.1-3.4zm10.8-4.1a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2z' },
        xai: { bg: '#1f2025', fg: '#f1f3f5', d: 'M5 4h3.2l4.4 6.2L17.4 4H20l-6 7.9L20.5 20h-3.2l-4.7-6.6L7.5 20H4.9l6.3-8.3L5 4z' },
        moonshot: { bg: '#1a2030', fg: '#c8d6f0', d: 'M15.8 4.4A8.2 8.2 0 1 0 19.6 15 6.5 6.5 0 1 1 15.8 4.4z' },
        zai: { bg: '#16252c', fg: '#5ad1e6', d: 'M5 6h14v2.6L9.4 16H19v2.5H5v-2.6L14.6 8.5H5V6z' },
        minimax: { bg: '#2b1e21', fg: '#f28b82', d: 'M4 17V7h2.8l2.7 5.2L12.2 7H15v10h-2.5v-5.7l-2.1 4H8.6l-2.1-4V17H4zm13.5 0V7H20v10h-2.5z' },
        qwen: { bg: '#19262f', fg: '#68d3c8', d: 'M12 3.5l7.4 4.25v8.5L12 20.5l-7.4-4.25v-8.5L12 3.5zm0 3.2L7.5 9.3v5.4l4.5 2.6 4.5-2.6V9.3L12 6.7z' },
        copilot: { bg: '#1a232e', fg: '#9ec5fe', d: 'M12 5c3.5 0 6 1.7 6.8 4.5H20a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1.1A7.4 7.4 0 0 1 12 19a7.4 7.4 0 0 1-6.9-4.5H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1h1.2C6 6.7 8.5 5 12 5zm-2.6 6a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8zm5.2 0a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8z' },
        volcengine: { bg: '#281f1a', fg: '#f6b26b', d: 'M12 3l8 16h-4.4L12 11.4 8.4 19H4L12 3z' },
        meta: { bg: '#142433', fg: '#60a5fa', d: 'M6.8 16.5c-2 0-3.3-1.6-3.3-4.2 0-3 1.7-5.3 3.9-5.3 1.7 0 3.1 1.4 4.6 3.7 1.5-2.3 2.9-3.7 4.6-3.7 2.2 0 3.9 2.3 3.9 5.3 0 2.6-1.3 4.2-3.3 4.2-1.7 0-3-1.2-4.6-3.5l-.6-.9-.6.9c-1.6 2.3-2.9 3.5-4.6 3.5z' },
        mistral: { bg: '#292116', fg: '#f5b041', d: 'M4 5h4v3.5h8V5h4v14h-4v-3.5h-2.5V19h-3v-3.5H8V19H4V5zm4 6.5h8V10H8v1.5z' },
        openrouter: { bg: '#1f232c', fg: '#e2e8f0', d: 'M4 12h7l4-5h5v3h-3.6l-3.2 4 3.2 4H20v3h-5l-4-5H4v-4z' },
        local: { bg: '#162620', fg: '#34d399', d: 'M6 5h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zm2 4v6h8V9H8zm2 2h4v2h-4v-2z' },
        relay: { bg: '#22242c', fg: '#d4d8e2', d: 'M7 7h10v2H7V7zm0 4h10v2H7v-2zm0 4h6v2H7v-2z' },
      };

      function resolveMarkKey(providerId) {
        const p = String(providerId || '').toLowerCase();
        if (p.includes('magpie')) return 'magpie';
        if (p.includes('copilot')) return 'copilot';
        if (p.includes('anthropic') || p.includes('claude')) return 'anthropic';
        if (p.includes('openai') || p.includes('codex') || p.includes('chatgpt')) return 'openai';
        if (p.includes('google') || p.includes('gemini')) return 'google';
        if (p.includes('deepseek')) return 'deepseek';
        if (p.includes('xai') || p.includes('grok')) return 'xai';
        if (p.includes('moonshot') || p.includes('kimi')) return 'moonshot';
        if (p.includes('zai') || p.includes('zhipu') || p.includes('glm')) return 'zai';
        if (p.includes('minimax')) return 'minimax';
        if (p.includes('qwen') || p.includes('bailian') || p.includes('alibaba')) return 'qwen';
        if (p.includes('volcengine') || p.includes('ark')) return 'volcengine';
        if (p.includes('meta') || p.includes('muse')) return 'meta';
        if (p.includes('mistral')) return 'mistral';
        if (p.includes('openrouter')) return 'openrouter';
        if (p.includes('pc-gpu') || p.includes('ollama') || p.includes('lmstudio') || p.includes('local')) return 'local';
        return 'relay';
      }

      function providerIconSvg(providerId, size) {
        const sz = size || 18;
        const key = resolveMarkKey(providerId);
        const mark = PROVIDER_META_MARKS[key] || PROVIDER_META_MARKS.relay;
        return '<span class="prov-ic" style="width:' + sz + 'px;height:' + sz + 'px;background:' + mark.bg + ';color:' + mark.fg + ';" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" width="' + Math.round(sz * 0.68) + '" height="' + Math.round(sz * 0.68) + '" fill="currentColor">' +
          '<path d="' + mark.d + '"/></svg></span>';
      }
`
