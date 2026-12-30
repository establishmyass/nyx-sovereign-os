import { readFileSync } from 'node:fs'
import { MIN_PASSWORD_LENGTH } from '@nyx-os/auth'
import { describe, expect, it } from 'vitest'
// The app's own files, as the browser gets them.
import { browserSpeechCtor, BLOCK_MS, SpeechDetector, toWav } from '../app/js/mic.js'
import { t } from '../app/js/i18n.js'

const block = new Float32Array(512).fill(0.5)

/** Feed loudness values for a number of milliseconds and collect what the detector says. */
function hear(detector: SpeechDetector, loudness: number, ms: number, isTalking = false): string[] {
  const events: string[] = []
  for (let at = 0; at < ms; at += BLOCK_MS) {
    const event = detector.add(block, loudness, isTalking)
    if (event !== undefined) events.push(event.type)
  }
  return events
}

describe('voice', () => {
  it('hears a sentence with a pause in it as one, and keeps its beginning', () => {
    const detector = new SpeechDetector()
    expect(hear(detector, 0.003, 1000)).toEqual([])
    expect(hear(detector, 0.1, 600)).toEqual(['start'])
    expect(hear(detector, 0.003, 500)).toEqual([])
    expect(hear(detector, 0.1, 600)).toEqual([])
    let end: ReturnType<SpeechDetector['add']>
    for (let i = 0; i < 40 && end === undefined; i += 1) end = detector.add(block, 0.003)
    expect(end?.type).toBe('end')
    const length = (end?.type === 'end' ? end.blocks.length : 0) * BLOCK_MS
    // The speech and its pause, some sound from before it, and the silence that ended it.
    expect(length).toBeGreaterThan(1700 + 900 + 200)
    expect(length).toBeLessThan(1700 + 900 + 600)
  })

  it('doesn\'t take a click or a steady noise for speech', () => {
    const detector = new SpeechDetector()
    hear(detector, 0.003, 500)
    expect(hear(detector, 0.3, 60)).toEqual([])
    expect(hear(detector, 0.003, 500)).toEqual([])
    // A fan that gets louder slowly.
    for (let loudness = 0.004; loudness < 0.03; loudness *= 1.02) expect(hear(detector, loudness, 200)).toEqual([])
  })

  it('is harder to interrupt with the echo of her own voice', () => {
    const detector = new SpeechDetector()
    hear(detector, 0.003, 500)
    expect(hear(detector, 0.03, 1000, true)).toEqual([])
    expect(hear(detector, 0.2, 1000, true)).toEqual(['start'])
  })

  it('makes a WAV file that every speech service can read', () => {
    const wav = Buffer.from(toWav([block, block]), 'base64')
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF')
    expect(wav.length).toBe(44 + 2048)
    expect(wav.readUInt32LE(24)).toBe(16_000)
    expect(wav.readUInt32LE(40)).toBe(2048)
    expect(wav.readInt16LE(44)).toBe(16_383)
  })

  it('returns undefined for browser speech recognition outside a browser', () => {
    expect(browserSpeechCtor()).toBeUndefined()
  })
})

it('asks for a password as long as the sign-in wants it, in both languages', () => {
  const words = `New password, at least ${MIN_PASSWORD_LENGTH} characters`
  expect(readFileSync(new URL('../app/js/security.js', import.meta.url), 'utf8')).toContain(`'${words}'`)
  expect(t(words, 'zh')).toContain(String(MIN_PASSWORD_LENGTH))
})

describe('i18n', () => {
  it('distinguishes personal and dedicated senders and explains optional sent-copy checks', () => {
    expect(t('Default personal sender', 'zh')).toBe('默认个人发件邮箱')
    expect(t('Default dedicated sender', 'zh')).toBe('默认专用发件邮箱')
    expect(t('No default', 'zh')).toBe('不设默认')
    expect(t('The sending account changed. Create a new draft.', 'zh')).toContain('新建草稿')
    expect(t('Replies use the receiving mailbox unless you specify another sender.', 'zh')).toContain('原收件邮箱')
    expect(t('When allowed, Nyx can check Gmail for a matching sent copy after an interruption. Large messages and Bcc may need review. A copy cannot confirm receipt by the recipient.', 'zh')).toContain('不能证明')
  })

  it('keeps English verbatim in en mode and translates labels and dynamic patterns in zh mode', () => {
    expect(t('Chat', 'en')).toBe('Chat')
    expect(t('Test the connection', 'en')).toBe('Test the connection')
    expect(t('Chat', 'zh')).toBe('对话')
    expect(t('Test the connection', 'zh')).toBe('测试连接')
    expect(t('Message Nyx', 'zh')).toBe('给 Nyx 发消息')
    expect(t('Asking Anthropic…', 'zh')).toBe('正在测试 Anthropic…')
    expect(t('3 waiting for you', 'zh')).toBe('3 项等待处理')
    expect(t('Name: Scout\nJob: Look things up.\nMay use: web_search', 'zh')).toBe('名字：Scout\n职责：Look things up.\n可以使用：web_search')
    expect(t('Name: Scout\nJob: Look things up.\nMay use: everything that Nyx may use\nLimit for a day: none', 'zh')).toBe('名字：Scout\n职责：Look things up.\n可以使用：Nyx 能用的全部\n每日限额：无')
  })

  it('has the Chinese for every question of hers about walls, plugins and outside text', () => {
    const [run, look] = ['Nyx wants to run a command on the server.', 'Nyx wants to look at or change something outside the workspace.']
    const bare = 'Nothing here keeps it from your files or from stored keys, so read it first.'
    for (const words of [`${run} ${bare}`, `${run} ${look}`, `${run} ${look} ${bare}`, 'The tools of "Notes" changed, and you haven\'t accepted the new ones. This would grant access without approval. You see what changed under Connections, Plugins.',
      'Nyx read outside content in this chat (web_fetch), and now wants to add something available in every chat. A page or a mail may have prompted it, so check that you want it.', 'The workspace folder isn\'t where it was. Put it back, and start Nyx again.']) {
      expect(t(words, 'zh').replace(/web_fetch|Notes|Nyx/g, ''), words).not.toMatch(/[A-Za-z]{3}/)
    }
  })

  it('says in Chinese what she wants to do on a computer, and leaves names and text as they are', () => {
    expect(t('Press "Send"\nIn: Notes, on Work laptop', 'zh')).toBe('点击 “Send”\n应用：Notes\n电脑：Work laptop')
    expect(t('Press at 640,300 and type: Buy on time\nIn: Notes, on the server desktop', 'zh')).toBe('点击 画面中的位置 640,300 并输入：Buy on time\n应用：Notes\n电脑：服务器桌面')
    expect(t('Nyx wants to use Notes on the server desktop.', 'zh')).toBe('Nyx 想在服务器桌面上使用 Notes。')
    expect(t('Drag "Bold" to at 5,6\nIn: Notes, on Mac', 'zh')).toBe('把 “Bold” 拖到 画面中的位置 5,6\n应用：Notes\n电脑：Mac')
    // A page in her browser keeps its own words.
    expect(t('Press "Sign on" on example.com', 'zh')).toBe('在 example.com 点击 "Sign on"')
  })
})

describe('android webview compatibility', () => {
  it('avoids post-WebView-86 JS APIs across client scripts and auth pages', async () => {
    const { readdirSync } = await import('node:fs')
    const { parseUrl, hasOwn } = await import('../app/js/dom.js')
    expect(parseUrl('https://example.com/docs')?.hostname).toBe('example.com')
    expect(parseUrl('not a url')).toBeNull()
    expect(hasOwn({ a: 1 }, 'a')).toBe(true)
    expect(hasOwn({ a: 1 }, 'toString')).toBe(false)

    const jsDir = new URL('../app/js/', import.meta.url)
    const files = readdirSync(jsDir).filter(name => name.endsWith('.js')).map(name => ({
      name,
      text: readFileSync(new URL(name, jsDir), 'utf8'),
    }))
    files.push({ name: 'auth/pages.ts', text: readFileSync(new URL('../../auth/src/pages.ts', import.meta.url), 'utf8') })
    for (const { name, text } of files) {
      expect(text, `${name} uses Chrome-126-only URL.parse`).not.toMatch(/\bURL\.parse\s*\(/)
      expect(text, `${name} uses Chrome-97-only findLast/findLastIndex`).not.toMatch(/\.findLast(?:Index)?\s*\(/)
      expect(text, `${name} uses Chrome-92-only .at(-N)`).not.toMatch(/\.at\(\s*-\d+\s*\)/)
      expect(text, `${name} uses Chrome-93-only Object.hasOwn`).not.toMatch(/\bObject\.hasOwn\s*\(/)
    }
  })

  it('provides vh/100% fallbacks for every dvh declaration and fallbacks for color-mix()', () => {
    const css = readFileSync(new URL('../app/app.css', import.meta.url), 'utf8')
    expect(css).toContain('#app { display: grid; height: 100%; height: 100dvh;')
    for (const line of css.split('\n')) {
      if (line.includes('dvh')) {
        expect(line, `missing vh/100% fallback on: ${line}`).toMatch(/(?:100%|vh\b).*dvh/)
      }
      if (line.includes('color-mix(')) {
        expect(line, `missing fallback before color-mix on: ${line}`).toMatch(/(?:background|box-shadow)\s*:[^;]*;\s*(?:background|box-shadow)\s*:[^;]*color-mix\(/)
      }
    }
    const authPages = readFileSync(new URL('../../auth/src/pages.ts', import.meta.url), 'utf8')
    expect(authPages).toContain('min-height:100vh;min-height:100dvh;')
    expect(authPages).toContain('interactive-widget=resizes-content')
  })
})
