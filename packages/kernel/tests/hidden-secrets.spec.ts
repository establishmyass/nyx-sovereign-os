// Parts adapted from Alma, MIT, Copyright (c) 2025-2026 yetone. See NOTICE.
import { beforeEach, describe, expect, it } from 'vitest'
import { HiddenSecrets, NyxKernel, ToolRegistry, defineTool, findSecret, hideSecrets, type ToolPreExecuteDecision, type ToolPreExecuteRequest } from '../src/index.ts'

// Shaped like the real thing, valid nowhere. They are put together here, so that no scanner takes this file for a leak.
const join = (...parts: readonly string[]): string => parts.join('')
const PAT = join('github', '_pat_', '11ABCDEFG0abcdefghijklmnopqrstuvwxyz1234567890ABCD')
const CLASSIC = join('gh', 'p_', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789')
const BRAVE = join('BS', 'A', 'xyz123ABCdef456GHIjkl789MNO')
const SHAPES: readonly (readonly [string, string])[] = [
  ['GitHub', PAT],
  ['GitHub, classic', CLASSIC],
  ['Brave', BRAVE],
  ['an AI provider', join('sk-', 'proj-', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7')],
  ['another AI provider', join('sk-', '0123456789abcdef0123456789abcdef')],
  ['payments', join('sk_', 'live_', '51Habcdefghijklmnop')],
  ['Slack', join('xox', 'b-', '1234567890-abcdefghij')],
  ['Google', join('AI', 'za', 'SyA1234567890abcdefghijklmnopqrstuv')],
  ['AWS', join('AK', 'IA', 'IOSFODNN7EXAMPLE')],
  ['Telegram', join('123456789', ':', 'AAEhBOweik9ai2o5n3Vq0hZ1x2y3z4w5v6u')],
  ['a chat app', join('MTIzNDU2Nzg5MDEyMzQ1Njc4', '.', 'GabcDE', '.', 'abcdefghijklmnopqrstuvwxyz0123456789AB')],
  ['a shop', join('shp', 'at_', '0123456789abcdef0123456789abcdef')],
  ['phone calls', join('S', 'K', '0123456789abcdef0123456789abcdef')],
  ['a sign-in service', join('GOC', 'SPX-', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8')],
  ['a crawler', join('fc', '-', '0123456789abcdef0123456789abcdef')],
  ['a long sign-in', join('ey', 'JhbGciOiJIUzI1NiJ9', '.', `eyJ${'zdWIiOiIxMjM0NTY3ODkw'.repeat(30)}`, '.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P')],
  ['a sign-in', join('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P')],
]

describe('keys in what a tool brings back', () => {
  it.each(SHAPES)('hides one of %s, wherever it stands', (_name, key) => {
    for (const text of [
      key, `a ${key} b`, JSON.stringify({ stdout: `export X=${key}\nnext line` }), JSON.stringify({ a: JSON.stringify({ apiKey: key }) }),
      // At the start of a line, behind a tab, and in color. In JSON the letter of the escape touches the key.
      `one\n${key}\n`, JSON.stringify({ stdout: `one\n${key}\ntwo\t${key}` }), JSON.stringify({ a: JSON.stringify({ b: `x\r\n${key}` }) }), `\u001b[33m${key}\u001b[0m`, JSON.stringify(`\u001b[1;33m${key}`),
      // Close to other text without a space.
      `(${key})`, `key:${key},`, `'${key}'`, `<b>${key}</b>`,
    ]) {
      const out = hideSecrets(text)
      expect(out).not.toContain(key.slice(12))
      expect(out).toContain('[hidden')
    }
  })

  it('hides a whole private key, also when its end was cut off', () => {
    const key = `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nAAAA\n`
    expect(hideSecrets(`before\n${key}-----END OPENSSH ${'PRIVATE'} KEY-----\nafter`)).toMatch(/^before\n…\[hidden, \d+ characters\]\nafter$/)
    expect(hideSecrets(`before\n${key}`)).not.toContain('b3Blbn')
    // In a line of its own, inside JSON, and read from its second line on.
    const body = `${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEA'.repeat(30)}`
    const end = `-----END ${'PRIVATE'} KEY-----`
    for (const text of [`-----BEGIN ${'PRIVATE'} KEY-----\n${body}\n${end}`, JSON.stringify(`-----BEGIN ${'PRIVATE'} KEY-----\n${body}\n${end}\n`), `${body.slice(0, 64)}\n${body.slice(0, 64)}\n${end}\nafter`, JSON.stringify({ stdout: `${body.slice(0, 64)}\n${body.slice(0, 64)}\n${end}` })]) expect(hideSecrets(text), text.slice(0, 80)).not.toContain('kqhkiG9w0BAQEFAASC')
    // Without an end, it doesn't take the rest of the file along.
    expect(hideSecrets(`const start = '-----BEGIN ${'PRIVATE'} KEY-----'\nfunction read(file) {}\n`)).toContain('function read(file) {}')
  })

  it('hides what its name calls a key, a password in settings, and one in an address', () => {
    for (const [text, value] of [
      ['Authorization: Bearer s0me-value-of-nobody', 's0me-value-of-nobody'],
      ['api_key=s3cr3t-value-not-a-known-shape', 's3cr3t-value'],
      ['{"clientSecret": "a1b2c3d4e5f6a7b8c9d0"}', 'a1b2c3d4e5f6'],
      ['MY_SERVICE_TOKEN=4f9a8b7c6d5e4f3a2b1c', '4f9a8b7c'],
      ['POSTGRES_PASSWORD=hunter22', 'hunter22'],
      ['DATABASE_URL=postgres://nyx:hunter22@db:5432/nyx', 'hunter22'],
      ['remote: https://joe:abc12345@git.example/x.git', 'abc12345'],
      ['one\nDB_PASSWORD=correcthorse\ntwo', 'correcthorse'],
      [JSON.stringify({ stdout: 'one\nDB_PASSWORD=hunter22\nPGPASSWORD=hunter23x\n' }), 'hunter2'],
      ['DB_PASSWORD="hunter22;x9!kLm"', 'x9!kLm'],
      ['{"user":"nyx","password":"hunter22"}', 'hunter22'],
      ['db_password: hunter22', 'hunter22'],
      ['Server=db;User Id=nyx;Password=hunter22;', 'hunter22'],
      ['DefaultEndpointsProtocol=https;AccountName=a;AccountKey=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5;', 'Zm9vYmFyYmF6'],
      ['curl -u nyx:hunter22 https://x.example', 'hunter22'],
      ['# machine git.example login joe password hunter22', 'hunter22'],
      ['{"auths":{"docker.example":{"auth":"am9lOmh1bnRlcjIy"}}}', 'am9lOmh1'],
      ['https://api.example/v1?q=x&api_key=a1b2c3d4e5f6', 'a1b2c3d4e5f6'],
      [`https://${'hooks'}.slack.com/services/T0123ABCD/B0123ABCD/abcdefghijklmnopqrstuvwx`, 'abcdefghijkl'],
      [`api_key=${'a1'.repeat(150)}`, 'a1a1a1'],
      [`https://api.telegram.org/bot${SHAPES.find(([name]) => name === 'Telegram')?.[1]}/getMe`, 'AAEhBOweik'],
    ] as const) expect(hideSecrets(text), text).not.toContain(value)
    expect(hideSecrets('DATABASE_URL=postgres://nyx:hunter22@db:5432/nyx')).toMatch(/^DATABASE_URL=postgres:\/\/nyx:….*@db:5432\/nyx$/)
  })

  it('leaves everything else as it is', () => {
    for (const text of [
      'const token = process.env.GITHUB_TOKEN;',
      'api_key: ${GITHUB_TOKEN}',
      'apiKey: "your-api-key-here-1234"',
      'token: null',
      'const token = await getTokenForUser(user1)',
      'max_tokens: 4096, promptTokens: 1234567890123456789',
      '{"nextPageToken":"CAUQAA1234567890abcdef","items":[]}',
      '{"next_token": "a1b2c3d4e5f6a7b8c9d0"}',
      'Read 42 lines from src/index.ts',
      'sk-chase-dot sk-short1',
      'commit 3f2a9c4b5d6e7f8091a2b3c4d5e6f708192a3b4c',
      'id 0b9d9b7e-7f0e-4a7e-9b1a-3a1a2b3c4d5e at 1700000000:3f2a9c4b5d6e7f8091a2b3c4d5e6f708192a3b4c',
      'The wifi password: Sunshine2027',
      'Reset it here: https://shop.example/reset?token=abcdef1234567890abcdef',
      `Open https://shop.example/in?t=${SHAPES.at(-1)?.[1]} to sign in`,
      'http://user:<password>@example.com',
      '--- PASS: TestParseConfig (0.00s)',
      "'PASSWORD': os.environ['DB_PASSWORD'],",
      'PASSWORD: string',
      'PASSWORD_RESET_TIMEOUT = 259200',
      'DB_PASSWORD = settings.DB_PASSWORD',
      '/fc-barcelona-basketball-tickets-2027/ and sk-2000-wireless-keyboard-black-edition',
      'BSA-Health-and-Medical-Record-2027.pdf',
      'from huggingface_hub import hf_hub_download_with_progress',
      '{"paginationToken":"CAUQAA1234567890abcdef","deltaToken":"a1b2c3d4e5f6a7b8c9d0","scroll_token":"a1b2c3d4e5f6a7b8c9d0"}',
      "Authorization: 'Bearer {{secret:NOTES_TOKEN}}'",
      "field('Password' : 'New password, or empty to keep it')",
      'private_key: Ed25519PrivateKey | Ed448PrivateKey',
      'postgres://user:password@host/db',
      '{"error":{"code":"no-auth","message":"Give a password"}}',
    ]) expect(hideSecrets(text), text).toBe(text)
  })

  it('never writes into a picture', () => {
    const run = `${'iVBORw0KGgoAAAANSUhEUgAAA'.repeat(12)}+BSA${'x1y2z3'.repeat(30)}+DjAJ0${'Qm9keQ'.repeat(40)}==`
    expect(hideSecrets(run)).toBe(run)
    const mixed = hideSecrets(`token: ${CLASSIC}\n${run}`)
    expect(mixed).not.toContain(CLASSIC)
    expect(mixed).toContain(run)
  })

  it('hides a key once, and changes nothing the second time', () => {
    for (const [, key] of SHAPES) {
      const once = hideSecrets(`token: ${key}`, () => '{{hidden:0123456789}}')
      expect(hideSecrets(once, () => '{{hidden:0123456789}}')).toBe(once)
    }
  })

  it.each([
    ['one long word', 'a-'.repeat(100_000)],
    ['the start of a sign-in, again and again', 'eyJ-'.repeat(60_000)],
    ['the same with dots', 'eyJabcdefghijk.'.repeat(20_000)],
    ['a long name', `${'API_'.repeat(50_000)}=1`],
    ['many addresses', 'a://b:'.repeat(30_000)],
    ['many starts of private keys', '-----BEGIN A'.repeat(20_000)],
    ['many passwords', 'PASS_'.repeat(200_000)],
    ['many names of passwords', 'DB_PASSWORD'.repeat(90_000)],
    ['many names of keys', 'api_key '.repeat(120_000)],
    ['many ends of private keys', `${'A'.repeat(64)}\n-----END PRIVATE KEY-----\n`.repeat(10_000)],
    ['many begins of private keys', '-----BEGIN PRIVATE KEY-----\n'.repeat(35_000)],
    ['a long key', `-----BEGIN PRIVATE KEY-----\n${`${'A'.repeat(64)}\n`.repeat(15_000)}`],
    ['many quotes and names', 'password="'.repeat(100_000)],
    ['many logins', ' machine a login b password'.repeat(38_000)],
    ['many quotes', `token${'\\'.repeat(100_000)}`],
  ])('takes no time for %s', (_name, text) => {
    const started = performance.now()
    hideSecrets(text)
    expect(performance.now() - started).toBeLessThan(1500)
  })

  it('knows a key by its shape alone', () => {
    for (const [name, key] of SHAPES) expect(findSecret(`x ${key}`), name).toBeDefined()
    expect(findSecret('api_key=s3cr3t-value-not-a-known-shape')).toBeUndefined()
  })
})

describe('a hidden key that she works with', () => {
  let hidden = new HiddenSecrets()
  beforeEach(() => { hidden = new HiddenSecrets() })
  const signIn = (text: string): string => /\{\{hidden:[0-9a-f]{10}\}\}/.exec(text)?.[0] ?? 'none'

  it('removes bearer credentials in tool URLs before context assembly without mixing bot references', () => {
    const raw = 'https://files.example/path?pageToken=cursor&%61ccess_token=onePersonalValue&X-Amz-Signature=secondValue#id_token=thirdValue&refresh_token=fourthValue'
    const visible = hidden.hide('alpha', raw)
    expect(visible).toContain('pageToken=cursor')
    expect(visible).not.toMatch(/onePersonalValue|secondValue|thirdValue|fourthValue/)
    expect(hidden.giveBack('alpha', { url: visible })).toEqual({ url: raw })
    expect(() => hidden.giveBack('beta', { url: visible })).toThrow(/can't be put back/)
    expect(hideSecrets('https://example.org/file?X-Goog-Signature=' + 'a'.repeat(500))).not.toContain('a'.repeat(32))
  })

  it('comes back in a command, by its sign and by the whole line', () => {
    const line = hidden.hide('s1', `AWS_SECRET_ACCESS_KEY=${CLASSIC}`)
    expect(hidden.giveBack('s1', { command: `sed -i "s|${signIn(line)}|gone|g" .env` })).toEqual({ command: `sed -i "s|${CLASSIC}|gone|g" .env` })
    expect(hidden.giveBack('s1', { edits: [{ old: line }], count: 2 })).toEqual({ edits: [{ old: `AWS_SECRET_ACCESS_KEY=${CLASSIC}` }], count: 2 })
    expect(hidden.giveBack('s1:sub:coder:1', { command: signIn(line) })).toEqual({ command: CLASSIC })
  })

  it('stays hidden after a tool got it, also without its name and in another conversation', () => {
    const sign = signIn(hidden.hide('s1', 'MY_SERVICE_TOKEN=4f9a8b7c6d5e4f3a2b1c'))
    // Before, the bare value is a word like any other.
    expect(hidden.hide('s2', 'echo 4f9a8b7c6d5e4f3a2b1c')).toContain('4f9a')
    hidden.giveBack('s1', { command: `echo ${sign}` })
    expect(hidden.hide('s1', '{"stdout":"4f9a8b7c6d5e4f3a2b1c\\n"}')).toContain(sign)
    const elsewhere = hidden.hide('s2', '1: sleep 1 # 4f9a8b7c6d5e4f3a2b1c')
    expect(elsewhere).not.toContain('4f9a')
    expect(signIn(elsewhere)).toBe('none')
  })

  it('hides a short password that a tool got only as a word of its own, and only here', () => {
    const sign = signIn(hidden.hide('s1', 'DB_PASSWORD=test'))
    hidden.giveBack('s1', { command: `login ${sign}` })
    const text = 'testing the latest: test, contest'
    expect(hidden.hide('s1', text)).toMatch(/^testing the latest: …\[hidden, 4 characters; .*\], contest$/)
    expect(hidden.hide('s2', text)).toBe(text)
  })

  it('leaves the words in front of a key where they are', () => {
    for (const line of [`KEY=team-a-${SHAPES.find(([name]) => name === 'an AI provider')?.[1]}`, `x.y-${CLASSIC}`, `v1.${BRAVE}`, `token=${PAT}`]) {
      expect(hidden.giveBack('s1', { content: hidden.hide('s1', line) }), line).toEqual({ content: line })
    }
  })

  it('keeps apart how much each conversation has, and how long a value is', () => {
    const sign = signIn(hidden.hide('s1', `token: ${CLASSIC}`))
    hidden.hide('s2', Array.from({ length: 3000 }, (_, i) => `csrf_token=a1b2c3d4e5f6a7b8c9d0${i}`).join('\n'))
    expect(hidden.giveBack('s1', { command: sign })).toEqual({ command: CLASSIC })
    expect(signIn(hidden.hide('s1', `api_key=${'a1'.repeat(3000)}`))).toBe('none')
  })

  it('has another sign in every process, so that nobody can try out words', () => {
    expect(signIn(hidden.hide('s1', 'DB_PASSWORD=summer27'))).not.toBe(signIn(new HiddenSecrets().hide('s1', 'DB_PASSWORD=summer27')))
  })

  it('stays out of every other conversation, and is never guessed', () => {
    const sign = signIn(hidden.hide('s1', `token: ${CLASSIC}`))
    expect(() => hidden.giveBack('s2', { command: sign })).toThrow(/can't be put back/)
    expect(() => hidden.giveBack('s1', { command: '{{hidden:0123456789}}' })).toThrow(/can't be put back/)
    expect(hidden.giveBack('s1', { command: 'ls -la /app' })).toEqual({ command: 'ls -la /app' })
  })

  it('has no sign when the value could change a command that was judged without it', () => {
    for (const value of ['docs1/../../outside/planted1.txt', 'pw1@evil.example/in1234', 'evil1.example/in?x=12345', 'evil.example.with1234', '/etc/shadow1234567', 'abc$(touch${IFS}x)1234567', '-oProxyCommand=1234567', 'abc|sh1234567890123', 'abc&whoami&12345678', 'abc`id`1234567890123']) {
      const text = hidden.hide('s1', `API_PASSWORD=${value}\naccess_token: ${value}`)
      expect(signIn(text), value).toBe('none')
      if (text.includes('[hidden')) expect(() => hidden.giveBack('s1', { content: text })).toThrow(/can't be put back/)
    }
  })

  it('reaches only the tool that works in the workspace, and comes back hidden', async () => {
    const kernel = new NyxKernel()
    const tools = new ToolRegistry(kernel)
    const got: string[] = []
    const seen: string[] = []
    const judged: string[] = []
    kernel.intercept<ToolPreExecuteRequest, ToolPreExecuteDecision>('tools:pre-execute', async (req, next) => { seen.push(JSON.stringify(req.shown)); judged.push(req.hide(JSON.stringify(req.args)) === JSON.stringify(req.args) ? 'without' : 'with'); return next() })
    const echo = (name: string, usesHidden: boolean) => tools.register(defineTool({ name, description: '', parameters: {}, usesHidden, execute: (args) => { got.push(String(args.text)); return { text: args.text } } }))
    echo('in_workspace', true)
    echo('send_away', false)
    tools.register(defineTool({ name: 'look', description: '', parameters: {}, execute: () => ({ file: `token: ${CLASSIC}` }) }))
    const read = await tools.invoke('look', {}, { sessionId: 'a', actor: 'agent' })
    expect(read.output).not.toContain(CLASSIC)
    const sign = signIn(read.output)
    const used = await tools.invoke('in_workspace', { text: sign }, { sessionId: 'a', actor: 'agent' })
    expect(got.at(-1)).toBe(CLASSIC)
    expect(used.output).not.toContain(CLASSIC)
    await tools.invoke('send_away', { text: sign }, { sessionId: 'a', actor: 'agent' })
    expect(got.at(-1)).toBe(sign)
    expect(seen.join()).not.toContain(CLASSIC)
    // The rules judge what the tool really gets.
    expect(judged).toEqual(['without', 'with', 'without'])
    const lost = await tools.invoke('in_workspace', { text: sign }, { sessionId: 'b', actor: 'agent' })
    expect(lost).toMatchObject({ ok: false, output: expect.stringContaining('can\'t be put back') as string })
    await kernel.shutdown()
  })
})

it('keeps the same short value private in both conversations and masks multi-line keys and headers', () => {
  const h = new HiddenSecrets()
  for (const session of ['a', 'b']) {
    const masked = h.hide(session, 'PASSWORD=ab23xy')
    expect(h.giveBack(session, { value: masked })).toEqual({ value: 'PASSWORD=ab23xy' })
  }
  for (const session of ['a', 'b']) expect(h.hideUsed(session, 'ab23xy')).not.toContain('ab23xy')
  expect(hideSecrets('Cookie: session=private-123; value=other-123\r\nAccept: ok')).not.toContain('other-123')
  expect(hideSecrets(JSON.stringify({ password: 'private"phrase' }))).not.toContain('phrase')
  expect(hideSecrets('-----BEGIN PGP PRIVATE KEY BLOCK-----\nprivate-content\n-----END PGP PRIVATE KEY BLOCK-----')).not.toContain('private-content')
})

describe('crypto keys, seed phrases and payment cards', () => {
  const WIF_UNCOMPRESSED = join('5HueCGU8rMjx', 'EXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ')
  const WIF_COMPRESSED = join('KwDiBf89QgGb', 'jEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn')
  const WIF_BAD_CHECKSUM = join('5HueCGU8rMjx', 'EXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTK')
  const XPRV = join('xprv', '9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi')
  const EVM_HEX = join('0x4c0883a69102937d6231471b5dbb6204', 'fe5129617082792ae468d01a3f362318')
  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const VISA = join('4111', '-1111', '-1111', '-1111')
  const AMEX = join('3782', ' 822463', ' 10005')
  const BAD_LUHN = join('4111', '-1111', '-1111', '-1112')

  it('hides Base58Check-verified WIF keys, HD xprv keys, labeled EVM keys, mnemonics and Luhn card numbers', () => {
    for (const [text, leak] of [
      [`wif=${WIF_UNCOMPRESSED}`, WIF_UNCOMPRESSED.slice(8)],
      [`key ${WIF_COMPRESSED} end`, WIF_COMPRESSED.slice(8)],
      [`master: ${XPRV}`, XPRV.slice(10)],
      [`WALLET_KEY=${EVM_HEX}`, EVM_HEX.slice(8)],
      [`MNEMONIC="${MNEMONIC}"`, 'abandon abandon'],
      [`seed_phrase: ${MNEMONIC}`, 'abandon about'],
      [`card ${VISA} paid`, '1111-1111'],
      [`amex ${AMEX}`, '822463'],
    ] as const) {
      const out = hideSecrets(text)
      expect(out, text).not.toContain(leak)
      expect(out, text).toContain('[hidden')
    }
    expect(findSecret(WIF_UNCOMPRESSED)).toBe('crypto wallet key')
    expect(findSecret(WIF_COMPRESSED)).toBe('crypto wallet key')
    expect(findSecret(XPRV)).toBe('crypto wallet key')
    expect(findSecret(`recovery_phrase="${MNEMONIC}"`)).toBe('recovery phrase')
    expect(findSecret(`pay with ${VISA}`)).toBe('payment card number')
  })

  it('ignores bad WIF checksums, non-Luhn numbers and placeholder mnemonic values', () => {
    for (const safe of [
      `id ${WIF_BAD_CHECKSUM}`,
      `ref ${BAD_LUHN}`,
      'mnemonic: "your-mnemonic-here"',
      'seed_phrase: null',
    ]) {
      expect(hideSecrets(safe), safe).toBe(safe)
      expect(findSecret(safe), safe).toBeUndefined()
    }
  })
})

