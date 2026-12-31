import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isOnServer, isShortcut, mayOpenOutside, readServerAddress } from '../src/address.js'
import { connectionProblem } from '../src/connect-words.js'
import { quote } from '../src/autostart.js'
import { DEFAULTS, openSettings } from '../src/settings.js'

test('explains rejected connection addresses in both languages without showing the typed address', () => {
  for (const typed of ['', 'two words', 'https://user:private@example.com', 'http://remote.test', 'https://a\\\\b']) {
    assert.throws(() => readServerAddress(typed), error => {
      assert.equal(connectionProblem(error.message, false), error.message)
      const zh = connectionProblem(error.message, true)
      assert.match(zh, /[\u4e00-\u9fff]/)
      assert.doesNotMatch(zh, /private|无法连接服务器/)
      return true
    })
  }
})

test('reads the address as people type it', () => {
  assert.equal(readServerAddress(' nyx.example.com '), 'https://nyx.example.com')
  assert.equal(readServerAddress('https://nyx.example.com/activity?x=1'), 'https://nyx.example.com')
  assert.equal(readServerAddress('localhost:3080'), 'http://localhost:3080')
  assert.equal(readServerAddress('http://127.0.0.1:3080/'), 'http://127.0.0.1:3080')
})

test('rejects empty, zero and out-of-range server ports', () => {
  for (const typed of ['nyx.example:', 'https://[2001:db8::7]:/sign-in', 'nyx.example:?next=1',
    'nyx.example:#top', 'https://nyx.example:0', 'nyx.example:0000', 'localhost:0', '[::1]:65536']) {
    assert.throws(() => readServerAddress(typed), /^Error: That doesn't look like an address\./, typed)
  }
})

test('reads valid ports and ignores colons after the server', () => {
  assert.equal(readServerAddress('https://[2001:db8::7]/a:b?x=:0#:'), 'https://[2001:db8::7]')
  assert.equal(readServerAddress('[::1]:80'), 'http://[::1]')
  assert.equal(readServerAddress('münchen.example:443'), 'https://xn--mnchen-3ya.example')
  assert.equal(readServerAddress('nyx.example:0001'), 'https://nyx.example:1')
  assert.equal(readServerAddress('nyx.example:65535'), 'https://nyx.example:65535')
})

test('refuses addresses that would give the sign-in away', () => {
  for (const address of ['', 'http://nyx.example.com', 'http://192.168.1.5:3080', 'file:///etc/passwd', 'https://me:secret@nyx.example.com', 'two words']) {
    assert.throws(() => readServerAddress(address), Error, address)
  }
})

test('knows its own server from others', () => {
  const server = 'https://nyx.example.com'
  assert.ok(isOnServer('https://nyx.example.com/nyx', server))
  for (const url of ['https://nyx.example.com.evil.test/', 'http://nyx.example.com/', 'https://nyx.example.com:444/', 'https://nyx.example.com@evil.test/', 'blob:https://nyx.example.com/1234', 'about:blank', '']) {
    assert.ok(!isOnServer(url, server), url)
  }
  assert.ok(!isOnServer('https://nyx.example.com/', ''))
  assert.ok(!isOnServer('https://user@nyx.example.com/', server))
})

test('opens only web and mail links outside', () => {
  assert.ok(mayOpenOutside('https://example.com') && mayOpenOutside('mailto:me@example.com'))
  for (const url of ['file:///etc/passwd', 'smb://host/share', 'javascript:alert(1)', 'ssh://host', 'https://example.com/\r\nbad', 'x']) assert.ok(!mayOpenOutside(url), url)
})

test('a first sign-in fragment never becomes a server setting or an external link', () => {
  const link = 'https://nyx.example.com/#claim=sample'
  assert.equal(readServerAddress(link), 'https://nyx.example.com')
  assert.equal(mayOpenOutside(link), false)
  for (const url of ['https://nyx.example.com/#CLAIM=abc', 'https://example.org/%23claim%3Dabc',
    'mailto:me@example.org?subject=%0d%0aheader', 'https://name:password@example.org', 'https:host',
    'https:///host', 'https://example.org/\u202eexe', 'https://example.org\\@other.example']) {
    assert.equal(mayOpenOutside(url), false, url)
  }
})

test('takes only shortcuts that leave typing alone', () => {
  for (const shortcut of ['Control+Alt+N', 'Super+Space', 'Alt+F2', 'Control+Shift+1']) assert.ok(isShortcut(shortcut), shortcut)
  for (const shortcut of ['N', 'Shift+N', 'Control+', 'Control+Control+N', 'Hyper+N', 'Control+Alt+Enter', 5, undefined]) assert.ok(!isShortcut(shortcut), String(shortcut))
})

test('a failed settings write leaves the previous computer key in memory and on disk', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-settings-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const file = join(folder, 'settings.json')
  const settings = openSettings(file)
  const old = { id: 'computer-1', key: 'plain:test' }
  settings.set({ computer: old })
  renameSync(file, `${file}.backup`)
  mkdirSync(file)
  assert.throws(() => settings.set({ computer: { ...old, key: 'sealed:dGVzdA==' } }))
  assert.deepEqual(settings.get().computer, old)
  assert.deepEqual(openSettings(`${file}.backup`).get().computer, old)
})

test('a server change discards the pairing in the same write and leaves stale staging files untouched', t => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-switch-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const file = join(folder, 'settings.json')
  const settings = openSettings(file)
  settings.set({ server: 'https://nyx.example' })
  settings.set({ computer: { id: 'pc-1', key: 'sealed:old' } })
  writeFileSync(`${file}.new`, 'old temp')
  settings.set({ server: 'https://nyx.example:8443' })
  assert.deepEqual(openSettings(file).get().computer, DEFAULTS.computer)
  assert.equal(readFileSync(`${file}.new`, 'utf8'), 'old temp')
})

test('keeps good settings and forgets broken ones', () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-desktop-'))
  try {
    const file = join(folder, 'app', 'settings.json')
    assert.deepEqual(openSettings(file).get(), DEFAULTS)
    openSettings(file).set({ server: 'https://nyx.example.com', shortcut: '', window: { width: 900, height: 700, x: 5, y: 6 } })
    // Windows keeps other people out of the folder instead.
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    openSettings(file).set({ server: 'http://evil.test', shortcut: 'N', openAtLogin: 'yes', window: { width: 999999, height: 100.5 }, other: 1 })
    const after = openSettings(file).get()
    assert.deepEqual(after, { server: 'https://nyx.example.com', shortcut: '', openAtLogin: false, window: { width: 900, height: 700, x: 5, y: 6 }, computer: { id: '', key: '' } })
    openSettings(file).set({ computer: { id: 'computer-1', key: 'sealed' } })
    openSettings(file).set({ computer: { id: '../../etc', key: 'x' } })
    assert.deepEqual(openSettings(file).get().computer, { id: 'computer-1', key: 'sealed' })
    after.window.width = 1
    assert.equal(openSettings(file).get().window.width, 900)
    assert.ok(!readFileSync(file, 'utf8').includes('other'))
    writeFileSync(file, '{')
    assert.deepEqual(openSettings(file).get(), DEFAULTS)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('quotes the start command and rejects desktop-entry newline injection', () => {
  assert.equal(quote('/opt/My Nyx/100%'), '"/opt/My Nyx/100%%"')
  assert.throws(() => quote('/opt/nyx\nExec=evil'), Error)
  assert.throws(() => quote('/opt/nyx\0bad'), Error)
})
