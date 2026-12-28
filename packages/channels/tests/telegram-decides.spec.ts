import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialsVault, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxChannelsService, TelegramBotBridge } from '../src/index.ts'
import { bootChannels } from './support/service.ts'

const QUESTION = { code: 'AB12CD', sessionId: 's', toolName: 'bash_exec', reason: 'Nyx wants to run a command.', expiresAt: 1, detail: 'rm -r build' }
const DRAFT = { id: 'drf_1', kind: 'mail:send', title: 'To Ada', target: 'ada@example.com', payloadJson: '{"text":"a private letter"}' }

describe('the owner\'s yes in Telegram', () => {
  let folder: string
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-decides-')) })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  function bridgeWith(isOn: boolean): { bridge: TelegramBotBridge, sent: Record<string, unknown>[], decided: string[] } {
    const sent: Record<string, unknown>[] = []
    const decided: string[] = []
    const bridge = new TelegramBotBridge({
      token: 't', allowedUserIds: ['7'], decides: () => ({ questions: isOn, drafts: isOn }), appLink: () => 'Decide it in the app: https://luna.example/activity',
      hooks: { onApprovalDecision: (code) => { decided.push(code); return true }, onDraftDecision: (id) => { decided.push(id); return true } },
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => { sent.push({ method: String(url).split('/').at(-1), ...JSON.parse(String(init?.body ?? '{}')) as object }); return Response.json({ ok: true, result: { message_id: 1 } }) }) as typeof fetch,
    })
    return { bridge, sent, decided }
  }
  const press = (data: string) => ({ update_id: 1, callback_query: { id: 'c', from: { id: 7 }, data, message: { message_id: 1, chat: { id: 7 } } } })
  const write = (text: string) => ({ update_id: 2, message: { message_id: 2, chat: { id: 7 }, from: { id: 7 }, text } })

  it('counts for nothing while it is off: she only brings a notice with a link', async () => {
    const { bridge, sent, decided } = bridgeWith(false)
    await bridge.sendApprovalRequest(QUESTION)
    await bridge.sendDraftApprovalRequest(DRAFT)
    expect(sent.map(({ text }) => text)).toEqual([
      'Nyx needs your yes. Nyx wants to run a command.\nDecide it in the app: https://luna.example/activity',
      'Nyx prepared something that waits for your yes.\nDecide it in the app: https://luna.example/activity',
    ])
    expect(JSON.stringify(sent)).not.toMatch(/reply_markup|rm -r build|private letter/)
    // Neither do old buttons, nor commands.
    for (const data of ['sentinel:approve:AB12CD', 'sentinel:trust:AB12CD', 'sentinel:deny:AB12CD', 'draft:approve:drf_1']) await bridge.handleUpdate(press(data))
    for (const text of ['/approve AB12CD', '/trust AB12CD', '/deny AB12CD']) await bridge.handleUpdate(write(text))
    expect(decided).toEqual([])
    expect(sent.at(-1)?.text).toContain('Decide it in the app')
  })

  it('counts while it is on', async () => {
    const { bridge, sent, decided } = bridgeWith(true)
    await bridge.sendApprovalRequest(QUESTION)
    expect(sent[0]).toHaveProperty('reply_markup')
    await bridge.handleUpdate(press('sentinel:approve:AB12CD'))
    await bridge.handleUpdate(press('draft:approve:drf_1'))
    expect(decided).toEqual(['AB12CD', 'drf_1'])
  })

  it('stays on where Telegram was connected before, and is off for every new connection', async () => {
    const env = { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_ALLOWED_USER_IDS: '7' }
    const start = async (): Promise<{ service: NyxChannelsService, kernel: NyxKernel }> => {
      const kernel = new NyxKernel()
      kernel.provide('vault', new CredentialsVault({ homeDir: folder, env }))
      kernel.provide('settings', new SettingsStore(join(folder, 'settings.json')))
      return { kernel, service: await kernel.mount(new NyxChannelsService({ dbPath: join(folder, 'channels.sqlite'), enableTelegramPolling: false })) }
    }
    const fresh = await start()
    expect(fresh.service.telegramDecides).toEqual({ questions: false, drafts: false })
    await fresh.kernel.shutdown()
    // As an earlier version left it: her messages are there, and nobody chose anything yet.
    expect(existsSync(join(folder, 'channels.sqlite'))).toBe(true)
    rmSync(join(folder, 'settings.json'))
    const older = await start()
    expect(older.service.telegramDecides).toEqual({ questions: true, drafts: true })
    older.service.setTelegramDecides({ drafts: false })
    await older.kernel.shutdown()
    const again = await start()
    expect(again.service.telegramDecides).toEqual({ questions: true, drafts: false })
    await again.kernel.shutdown()
    // Nobody knows any more what the owner chose, so the careful way counts.
    writeFileSync(join(folder, 'settings.json'), '{ broken')
    const damaged = await start()
    expect(damaged.service.telegramDecides).toEqual({ questions: false, drafts: false })
    await damaged.kernel.shutdown()
  })

  it('is off for another bot, and stays as it was when the new token doesn\'t work', async () => {
    const [first, second] = [`1:${'a'.repeat(30)}`, `2:${'b'.repeat(30)}`]
    const fetchFn = (async (url: string | URL | Request) => String(url).includes('/bot2:') ? Response.json({ ok: true, result: { id: 2, is_bot: true, username: 'luna_bot', url: '' } }) : Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 })) as typeof fetch
    const her = await bootChannels({ fetchFn, env: { TELEGRAM_BOT_TOKEN: first, TELEGRAM_ALLOWED_USER_IDS: '777' } })
    her.channels.setTelegramDecides({ questions: true, drafts: true })
    await expect(her.channels.connectApp('telegram', { token: `3:${'c'.repeat(30)}`, accounts: '777' })).rejects.toThrow()
    expect(her.channels.telegramDecides).toEqual({ questions: true, drafts: true })
    await her.channels.connectApp('telegram', { token: second, accounts: '777' })
    expect(her.channels.telegramDecides).toEqual({ questions: false, drafts: false })
    await her.close()
  })
})
