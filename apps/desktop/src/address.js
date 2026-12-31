/** Which addresses the app may open. Kept free of Electron, so that it can be tested alone. */

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])
const UNSAFE = /[\p{Cc}\p{Cf}\\]/u
const WEB = /^https?:\/\/[^/?#]/i

/**
 * Turn what the owner typed into the address of their server.
 * @param {string} typed
 * @returns {string} the origin, such as `https://nyx.example.com`
 */
export function readServerAddress(typed) {
  const words = typed.trim()
  if (words === '') throw new Error('Type the address of your server.')
  if (UNSAFE.test(words)) throw new Error('Remove hidden characters and backslashes from the server address.')
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(words)
  let url
  try {
    const input = hasScheme ? words : `https://${words}`
    url = new URL(input)
    // URL drops an empty port and normalizes all-zero ports to "0".
    const server = input.slice(input.indexOf('://') + 3).replace(/^\/+/, '').split(/[/?#]/, 1)[0]
    if (server.endsWith(':') || url.port === '0') throw new Error('Invalid port')
    // Nyx on this same computer usually has no certificate.
    if (!hasScheme && LOCAL.has(url.hostname)) url = new URL(`http://${words}`)
  } catch {
    throw new Error('That doesn\'t look like an address. It is what you open in your browser, such as nyx.example.com.')
  }
  if (url.username !== '' || url.password !== '') throw new Error('Leave the name and password out of the address.')
  if (url.protocol === 'http:' && !LOCAL.has(url.hostname)) {
    throw new Error('This address isn\'t encrypted, so others in the network could read along. Use one that starts with https://.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('An address starts with https://.')
  return url.origin
}

/** @param {string} url @param {string} server Is this a page of the owner's server? */
export function isOnServer(url, server) {
  if (!WEB.test(url) || UNSAFE.test(url)) return false
  try {
    const parsed = new URL(url)
    return server !== '' && parsed.username === '' && parsed.password === '' && parsed.origin === server
  } catch {
    return false
  }
}

/** @param {string} url May this open in the owner's browser or mail program? Anything else could start a program. */
export function mayOpenOutside(url) {
  if (typeof url !== 'string' || UNSAFE.test(url)) return false
  try {
    const decoded = decodeURIComponent(url)
    if (UNSAFE.test(decoded) || /[#?&]claim=/i.test(decoded)) return false
    const parsed = new URL(url)
    if (parsed.protocol === 'mailto:') return /^mailto:[^/]/i.test(url)
    return WEB.test(url) && parsed.username === '' && parsed.password === '' && parsed.port !== '0'
  } catch {
    return false
  }
}

const MODIFIERS = ['Control', 'Alt', 'Shift', 'Super']

/** @param {unknown} shortcut Accept only keys together with Control, Alt or Super, so that typing keeps working. */
export function isShortcut(shortcut) {
  if (typeof shortcut !== 'string') return false
  const keys = shortcut.split('+')
  const key = keys.pop() ?? ''
  return keys.length > 0
    && new Set(keys).size === keys.length
    && keys.every(name => MODIFIERS.includes(name))
    && keys.some(name => name !== 'Shift')
    && /^([A-Z0-9]|F([1-9]|1\d|2[0-4])|Space|Insert|Home|End|PageUp|PageDown)$/.test(key)
}
