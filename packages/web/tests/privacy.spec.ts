import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { offlineCopy } from '../app/js/privacy.js'

it('only keeps reading copies, including when upgrading an old cache', () => {
  const path = '/api/conversation?sessionId=app-main'
  const full = {
    helper: 'guest',
    learned: ['private memory'],
    questions: [{ code: 'private approval' }],
    openRuns: ['private progress'],
    messages: [
      { id: 1, role: 'user', content: 'Summarize\n\n[Attached Document: private.txt]\nprivate attachment', attachments: [{ kind: 'file', filename: 'private.txt' }] },
      { id: 2, role: 'tool', content: 'private response' },
      { id: 3, role: 'assistant', content: 'Summary', thoughts: 'private thoughts', toolCalls: ['private arguments'] },
    ],
  }
  const copy = offlineCopy(path, full)
  expect(copy).toMatchObject({ helper: 'guest', openRuns: [], messages: [{ content: 'Summarize', attachments: [{ kind: 'file' }] }, { content: 'Summary' }] })
  expect(JSON.stringify(copy)).not.toContain('private')
  expect(offlineCopy(path, copy)).toEqual(copy)
  expect(offlineCopy(path + '&before=3', full)).toBeUndefined()
  for (const url of ['/api/activity', '/api/auth/devices', '/api/settings', '/api/memory']) expect(offlineCopy(url, full)).toBeUndefined()
  const home = offlineCopy('/api/home', { chats: [{ title: 'Morning', description: 'private' }], helpers: [{ name: 'Guest', job: 'private' }], now: ['private'] })
  expect(home).toMatchObject({ chats: [{ title: 'Morning' }], helpers: [{ name: 'Guest' }] })
  expect(JSON.stringify(home)).not.toContain('private')
})

/** Exercise the shipped worker with a fake push service and a single app window. */
function worker() {
  const events = new Map<string, (event: object) => void>()
  const message = vi.fn()
  const notify = vi.fn()
  const fetch = vi.fn(async () => ({ status: 401, ok: false }))
  const wipe = vi.fn()
  runInNewContext(readFileSync(new URL('../app/sw.js', import.meta.url), 'utf8'), {
    VERSION: 'test', URL, location: { origin: 'https://nyx.example' },
    importScripts: () => undefined, fetch, NyxDb: { outbox: async () => [{ clientKey: 'pending' }], wipe },
    self: {
      addEventListener: (name: string, handle: (event: object) => void) => events.set(name, handle),
      registration: { showNotification: notify },
      clients: { matchAll: async () => [{ postMessage: message, focus: vi.fn() }] },
    },
  })
  const send = async (name: string, data: object) => {
    let work: Promise<void> | undefined
    events.get(name)?.({ ...data, waitUntil: (task: Promise<void>) => { work = task } })
    expect(work).toBeDefined()
    await work
  }
  return { send, message, notify, fetch, wipe }
}

it('strips legacy notification text and opens the authenticated app even for legacy lock screen actions', async () => {
  const { send, message, notify, fetch } = worker()
  const legacy = { title: 'private title', body: 'private text', tag: 'private tag', approvalCode: 'private code', url: '/activity' }
  await send('push', { data: { json: () => legacy } })
  expect(notify).toHaveBeenCalledWith('Nyx', expect.objectContaining({ data: { url: '/activity' } }))
  expect(JSON.stringify(notify.mock.calls)).not.toMatch(/private|approvalCode|actions/)
  for (const data of [legacy, { url: '/?call=1' }, { url: 'https://external.example/' }, { url: '/settings?page=browser' }]) {
    await send('notificationclick', { action: 'approve', notification: { data, close: vi.fn() } })
    expect(message).toHaveBeenLastCalledWith({ type: 'open', url: data.url === '/settings?page=browser' ? data.url : '/activity' })
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('forgets queued work and informs open windows on a revoked session during background sync', async () => {
  const { send, message, wipe } = worker()
  await send('sync', { tag: 'nyx-outbox' })
  expect(message).toHaveBeenCalledWith({ type: 'signed-out' })
  expect(wipe).toHaveBeenCalledOnce()
})
