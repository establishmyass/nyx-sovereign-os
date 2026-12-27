import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import type { SocketEars } from '@nyx-os/kernel'
import type { ComputerNews } from '@nyx-os/slots'
import { COMPUTER_LIMITS, COMPUTER_PATH, COMPUTER_PROTOCOL, ConnectedComputers } from '../src/index.ts'
import { NEWER_LINE, REMOVED, readApps, readMessage, readResult, readScreen } from '../src/computer/messages.ts'

type Said = Record<string, unknown>
interface Example { readonly means: string, readonly why: string, readonly message: Said, readonly picture?: string }
/** What both sides keep to. The computer's test is apps/desktop/tests/computer-messages.test.js. */
const written = JSON.parse(readFileSync(new URL('../../slots/computer-protocol.json', import.meta.url), 'utf8')) as { path: string, protocol: string, limits: object, closes: object, fromServer: Example[], fromComputer: Example[], refusedByServer: Example[] }

const packed = (message: object, picture?: Buffer): string | Buffer => {
  if (picture === undefined) return JSON.stringify(message)
  const json = Buffer.from(JSON.stringify(message))
  const head = Buffer.alloc(4)
  head.writeUInt32BE(json.length)
  return Buffer.concat([head, json, picture])
}
const pause = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms) })
const soon = (): AbortSignal => AbortSignal.timeout(2000)

describe('the computers that the owner connected', () => {
  let computers: ConnectedComputers
  let changes: string[]
  beforeEach(() => { changes = []; computers = new ConnectedComputers((id) => { changes.push(id) }) })

  /** A computer at the other end of a line that exists only here. */
  function join(id = 'desk', name = 'Work laptop'): { asked: Said[], closes: number[], ears: SocketEars, say: (message: object, picture?: Buffer) => void, answers: Record<string, (question: Said) => object | undefined> } {
    const asked: Said[] = []
    const closes: number[] = []
    const answers: Record<string, (question: Said) => object | undefined> = {}
    const say = (message: object, picture?: Buffer): void => { ears.heard(packed(message, picture)) }
    const ears = computers.take({
      send: (text) => {
        const question = JSON.parse(String(text)) as Said
        asked.push(question)
        const answer = answers[String(question.do)]?.(question)
        if (answer !== undefined) queueMicrotask(() => { say({ id: question.id, ...answer }) })
      },
      close: (code = 1000) => { closes.push(code) },
    }, { id, name })
    return { asked, closes, ears, say, answers }
  }
  const ready = (id?: string, name?: string): ReturnType<typeof join> => { const computer = join(id, name); computer.answers.open = () => ({ ok: {} }); computer.say({ event: 'ready', missing: '' }); return computer }
  const begin = { target: 'desk', apps: ['Notes', 'Mail'], until: Date.now() + 900_000 }

  it('speaks the protocol that is written down, word by word', async () => {
    expect({ path: COMPUTER_PATH, protocol: COMPUTER_PROTOCOL, limits: COMPUTER_LIMITS, closes: [NEWER_LINE, REMOVED] }).toEqual({ path: written.path, protocol: written.protocol, limits: written.limits, closes: Object.keys(written.closes).map(Number) })
    const { asked, answers } = ready()
    Object.assign(answers, { apps: () => ({ ok: { apps: [] } }), look: () => ({ ok: written.fromComputer.find(({ means }) => means.startsWith('What stands'))?.message.ok }), act: () => ({ ok: { result: 'done' } }), give: () => ({ ok: {} }), close: () => ({ ok: {} }) })
    await computers.apps('desk')
    const session = await computers.open(begin)
    await session.look({ withPicture: false }, soon())
    await session.look({ withPicture: true }, soon())
    await session.look({ withPicture: true, whole: true }, soon())
    for (const { message } of written.fromServer.filter(({ message: { do: what } }) => what === 'act')) await session.act(message.act as Parameters<typeof session.act>[0], 's7', soon())
    await session.give('owner')
    await session.close()
    // Each question is one of those in the file, in the same order. Only the name of the session and the exact time differ.
    const examples = written.fromServer.map(({ message }) => message).filter(({ id }) => id !== undefined)
    expect(asked.map(question => ({ ...question, ...(question.session === undefined ? {} : { session: 'a1' }), ...(question.forMs === undefined ? {} : { forMs: 900_000 }) }))).toEqual(examples)
    expect(Number(asked[1]?.forMs)).toBeGreaterThan(800_000)
  })

  it('reads everything that a computer says, and nothing else', () => {
    for (const { means, message, picture } of written.fromComputer) {
      const read = readMessage(packed(message, picture === undefined ? undefined : Buffer.from(picture, 'base64')))
      if (read.kind !== 'answer') { expect(read.kind, means).toBe({ ready: 'ready', hands: 'hands', over: 'over', undefined: message.beat === true ? 'beat' : 'error' }[String(message.event)]); continue }
      if (read.ok.apps !== undefined) expect(readApps(read.ok), means).toEqual(['Notes', 'Mail'])
      if (read.ok.result !== undefined) expect(readResult(read.ok), means).toEqual(read.ok)
      if (read.ok.screen !== undefined) expect(readScreen(read.ok, read.picture), means).toEqual({ ...(read.ok.screen as object), ...(picture === undefined ? {} : { picture: { mimeType: 'image/png', isPart: true, bytes: Buffer.from(picture, 'base64') } }), ...(read.ok.isPictureSame === true ? { isPictureSame: true } : {}) })
    }
    for (const { why, message } of written.refusedByServer) expect(() => readMessage(JSON.stringify(message)), why).toThrow('makes no sense')
    for (const bytes of [Buffer.alloc(0), Buffer.from([0, 0, 0, 99, 123, 125])]) expect(() => readMessage(bytes)).toThrow('makes no sense')
  })

  it('believes a computer nothing that it can\'t be', () => {
    const screen = { state: 's', app: 'Notes', title: '', things: [] }
    // A password that it shows by mistake ends here.
    expect(readScreen({ screen: { ...screen, things: [{ id: 'p1', kind: 'text field', name: 'Password', value: 'hunter2', takesSecret: true }] } }, undefined).things).toEqual([{ id: 'p1', kind: 'text field', name: 'Password', takesSecret: true }])
    expect(readScreen({ screen: { ...screen, things: Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}`, kind: 'button', name: 'x'.repeat(1000) })) } }, undefined).things).toSatisfy((things: { name: string }[]) => things.length === 400 && things.every(({ name }) => name.length === 300))
    for (const ok of [{}, { screen: { ...screen, state: 7 } }, { screen: { ...screen, things: [{ id: 'b1 "Pay"]', kind: 'button', name: '' }] } }, { screen, picture: { mimeType: 'text/html' } }, { screen, picture: { mimeType: 'image/png' } }]) expect(() => readScreen(ok, undefined)).toThrow('makes no sense')
    expect(() => readResult({ result: 'sent' })).toThrow('makes no sense')
  })

  it('names the ones that are there now, and what one of them still needs', async () => {
    expect([await computers.targets(), computers.missing()]).toEqual([[], expect.stringContaining('No computer is connected now.')])
    const { say, ears } = join()
    say({ event: 'ready', missing: 'Allow Nyx under Privacy, Accessibility.' })
    expect(await computers.targets()).toEqual([{ id: 'desk', name: 'Work laptop', missing: 'Allow Nyx under Privacy, Accessibility.' }])
    expect(computers.missing()).toBe('Work laptop: Allow Nyx under Privacy, Accessibility.')
    await expect(computers.apps('desk')).rejects.toThrow('Allow Nyx under Privacy')
    ready('other', 'Old Mac')
    expect(computers.missing()).toBeUndefined()
    say({ event: 'ready', missing: '' })
    expect(await computers.targets()).toEqual([{ id: 'desk', name: 'Work laptop' }, { id: 'other', name: 'Old Mac' }])
    ears.closed()
    await expect(computers.open(begin)).rejects.toThrow('not connected now')
    expect(changes).toEqual(['desk', 'other', 'desk', 'desk'])
  })

  it('takes a question back when nobody waits any more, and forgets its late answer', async () => {
    const { asked, say, answers } = ready()
    const session = await computers.open(begin)
    const stop = new AbortController()
    const looks = session.look({ withPicture: false }, stop.signal)
    stop.abort(new Error('The owner stopped her.'))
    await expect(looks).rejects.toThrow('The owner stopped her.')
    expect(asked.at(-1)).toEqual({ cancel: 2 })
    say({ id: 2, ok: {} })
    answers.look = () => ({ error: 'The screen is locked.' })
    await expect(session.look({ withPicture: false }, soon())).rejects.toThrow('The screen is locked.')
  })

  it('ends what runs when the line breaks, and says so to whoever listens, also later', async () => {
    const { ears } = ready()
    const news: ComputerNews[] = []
    const session = await computers.open(begin)
    session.listen?.((what) => { news.push(what) })
    const looks = session.look({ withPicture: false }, soon())
    ears.closed()
    await expect(looks).rejects.toThrow('Work laptop is not connected any more.')
    expect(news).toEqual(['ended'])
    await session.close()

    const { say, asked } = ready()
    const next = await computers.open(begin)
    const id = asked[0]?.session
    say({ event: 'hands', session: id, to: 'owner' })
    say({ event: 'hands', session: 'another', to: 'her' })
    say({ event: 'over', session: id, why: 'stopped' })
    say({ event: 'hands', session: id, to: 'her' })
    news.length = 0
    next.listen?.((what) => { news.push(what) })
    expect(news).toEqual(['owner', 'stopped'])
  })

  it('has one line for each computer, and closes it for one that is removed, says nonsense or says nothing', async () => {
    const first = ready()
    const second = ready()
    expect([first.closes, second.closes, (await computers.targets()).length]).toEqual([[4000], [], 1])
    // The old line says goodbye only now. The new one stays.
    first.ears.closed()
    expect(await computers.targets()).toHaveLength(1)
    second.say({ id: 1 })
    expect([second.closes, await computers.targets()]).toEqual([[1007], []])
    const third = ready()
    computers.drop('desk')
    expect([third.closes, await computers.targets()]).toEqual([[4001], []])
    computers = new ConnectedComputers(undefined, 10, 60)
    const fourth = ready()
    for (let i = 0; i < 8; i += 1) { await pause(12); fourth.say({ beat: true }) }
    expect(fourth.closes).toEqual([])
    expect(fourth.asked).toContainEqual({ beat: true })
    await expect.poll(() => fourth.closes).toEqual([1001])
    expect(await computers.targets()).toEqual([])
  })
})
