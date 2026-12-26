/**
 * Bilingual Chinese / English support for the Nyx everyday app.
 * English stays verbatim when active language is `en`, so CI and English browsers see zero change.
 */

import { translate } from './zh.js'

/** @typedef {'auto' | 'zh' | 'en'} LangMode */
/** @typedef {'zh' | 'en'} AppLang */

const LANG_KEY = 'nyx.lang'

/** Sync `?lang=zh|en` from the URL into localStorage and cookie once on startup. */
if (typeof window !== 'undefined' && typeof location !== 'undefined') {
  try {
    const wanted = new URLSearchParams(location.search).get('lang')
    if (wanted === 'zh' || wanted === 'en') {
      localStorage.setItem(LANG_KEY, wanted)
      document.cookie = `nyx_lang=${wanted}; Path=/; Max-Age=31536000; SameSite=Lax`
    }
  } catch {
    // Storage/cookie may be disabled in strict privacy modes.
  }
}

/** @returns {LangMode} */
export function getLangMode() {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(LANG_KEY)
      if (saved === 'zh' || saved === 'en') return saved
    }
    if (typeof document !== 'undefined') {
      const match = /(?:^|;\s*)nyx_lang=(zh|en)\b/.exec(document.cookie ?? '')
      if (match?.[1] === 'zh' || match?.[1] === 'en') return match[1]
    }
  } catch {
    // Ignore storage access errors.
  }
  return 'auto'
}

/** @returns {AppLang} */
export function currentLang() {
  const mode = getLangMode()
  if (mode === 'zh' || mode === 'en') return mode
  if (typeof navigator !== 'undefined' && String(navigator.language ?? '').toLowerCase().startsWith('zh')) {
    return 'zh'
  }
  return 'en'
}

export const isZh = () => currentLang() === 'zh'

/** For dates and numbers, so that they stand in the app's language and not in the browser's. */
export const locale = () => isZh() ? 'zh-CN' : /^en\b/.test(typeof navigator === 'undefined' ? '' : navigator.language) ? navigator.language : 'en-US'

if (typeof document !== 'undefined') {
  document.documentElement.lang = isZh() ? 'zh-CN' : 'en'
}

/** @param {LangMode} mode */
export function setLangMode(mode) {
  try {
    if (mode === 'auto') {
      localStorage.removeItem(LANG_KEY)
      document.cookie = 'nyx_lang=; Path=/; Max-Age=0; SameSite=Lax'
    } else {
      localStorage.setItem(LANG_KEY, mode)
      document.cookie = `nyx_lang=${mode}; Path=/; Max-Age=31536000; SameSite=Lax`
    }
  } catch {
    // Ignore storage errors.
  }
  if (typeof document !== 'undefined') document.documentElement.lang = currentLang() === 'zh' ? 'zh-CN' : 'en'
  if (typeof location !== 'undefined') location.reload()
}

/**
 * Translate a UI label or message into Chinese when active language is `zh`.
 * Always returns the exact input untouched in English mode.
 * @param {string} input
 * @param {AppLang} [lang]
 * @returns {string}
 */
/** @type {Record<string, string>} */
const EXTRA_ZH = {
  Geometry: '几何构型',
  'Motion, accents and pictures': '动效、配件和图片',
  Motion: '动效',
  Accent: '配件',
  Keenable: 'Keenable',
  'Keyless public default; optional free key unlocks 100,000 searches/month.': '默认免密钥公开可用；可选免费密钥解锁每月 100,000 次搜索。',
}

export function t(input, lang) {
  const active = lang ?? currentLang()
  return active !== 'zh' || typeof input !== 'string' || input === '' ? input : (EXTRA_ZH[input] ?? translate(input))
}
