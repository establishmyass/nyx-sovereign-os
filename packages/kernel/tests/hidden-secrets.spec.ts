// Parts adapted from Alma, MIT, Copyright (c) 2025-2026 yetone. See NOTICE.
import { describe, expect, it } from 'vitest'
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
  ['a sign-in', join('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P')],
]

describe('keys in what a tool brings back', () => {
  it.each(SHAPES)('hides one of %s, wherever it stands', (_name, key) => {
    for (const text of [key, `a ${key} b`, JSON.stringify({ stdout: `export X=${key}\nnext line` }), JSON.stringify({ a: JSON.stringify({ apiKey: key }) })]) {
      const out = hideSecrets(text)
      expect(out).not.toContain(key.slice(12))
      expect(out).toContain('[hidden')
    }
  })

  it('hides a whole private key, also when its end was cut off', () => {
    const key = `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nAAAA\n`
    expect(hideSecrets(`before\n${key}-----END OPENSSH ${'PRIVATE'} KEY-----\nafter`)).toMatch(/^before\n…\[hidden, \d+ characters\]\nafter$/)
    expect(hideSecrets(`before\n${key}`)).not.toContain('b3Blbn')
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
      const once = hideSecrets(`token: ${key}`, () => '{{secret:0123456789}}')
      expect(hideSecrets(once, () => '{{secret:0123456789}}')).toBe(once)
    }
  })

  it.each([
    ['one long word', 'a-'.repeat(100_000)],
    ['the start of a sign-in, again and again', 'eyJ-'.repeat(60_000)],
    ['the same with dots', 'eyJabcdefghijk.'.repeat(20_000)],
    ['a long name', `${'API_'.repeat(50_000)}=1`],
    ['many addresses', 'a://b:'.repeat(30_000)],
    ['many starts of private keys', '-----BEGIN A'.repeat(20_000)],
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
  const hidden = new HiddenSecrets()
  const signIn = (text: string): string => /\{\{secret:[0-9a-f]{10}\}\}/.exec(text)?.[0] ?? 'none'

  it('comes back in a command, by its sign and by the whole line', () => {
    const line = hidden.hide('s1', `AWS_SECRET_ACCESS_KEY=${CLASSIC}`)
    expect(hidden.giveBack('s1', { command: `sed -i "s|${signIn(line)}|gone|g" .env` })).toEqual({ command: `sed -i "s|${CLASSIC}|gone|g" .env` })
    expect(hidden.giveBack('s1', { edits: [{ old: line }], count: 2 })).toEqual({ edits: [{ old: `AWS_SECRET_ACCESS_KEY=${CLASSIC}` }], count: 2 })
    expect(hidden.giveBack('s1:sub:coder:1', { command: signIn(line) })).toEqual({ command: CLASSIC })
  })

  it('stays out of every other conversation, and is never guessed', () => {
    const sign = signIn(hidden.hide('s1', `token: ${CLASSIC}`))
    expect(() => hidden.giveBack('s2', { command: sign })).toThrow(/can't be put back/)
    expect(() => hidden.giveBack('s1', { command: '{{secret:0123456789}}' })).toThrow(/can't be put back/)
    expect(hidden.giveBack('s1', { command: 'ls -la /app' })).toEqual({ command: 'ls -la /app' })
  })

  it('has no sign when the value could change a command that was judged without it', () => {
    for (const value of ['abc$(touch${IFS}x)1234567', '-oProxyCommand=1234567', 'abc|sh1234567890123', 'abc&whoami&12345678', 'abc`id`1234567890123']) {
      const text = hidden.hide('s1', `API_PASSWORD=${value}`)
      expect(signIn(text), value).toBe('none')
      if (text.includes('[hidden')) expect(() => hidden.giveBack('s1', { content: text })).toThrow(/can't be put back/)
    }
  })

  it('reaches only the tool that works in her workspace, and comes back hidden', async () => {
    const kernel = new NyxKernel()
    const tools = new ToolRegistry(kernel)
    const got: string[] = []
    const seen: string[] = []
    kernel.intercept<ToolPreExecuteRequest, ToolPreExecuteDecision>('tools:pre-execute', async (req, next) => { seen.push(JSON.stringify(req.args)); return next() })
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
    const lost = await tools.invoke('in_workspace', { text: sign }, { sessionId: 'b', actor: 'agent' })
    expect(lost).toMatchObject({ ok: false, output: expect.stringContaining('can\'t be put back') as string })
    await kernel.shutdown()
  })
})
