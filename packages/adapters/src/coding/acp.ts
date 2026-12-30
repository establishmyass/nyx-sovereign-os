/**
 * Speaks with a coding agent over the Agent Client Protocol: JSON-RPC, one message in a line. She offers it nothing,
 * neither her files nor her terminal, so it works with what it has in its own place.
 * @module @nyx-os/adapters/coding/acp
 */

import { posix } from 'node:path'
import { NYX_VERSION, NotSignedInError, type AgentAtWork, type AgentEnd, type AgentPlace, type AgentStep, type ProgramCall, type ProgramLine } from '@nyx-os/slots'

const VERSION = 1
/** A line of an agent can hold a whole file. */
const MOST_IN_A_LINE = 8_000_000
/** What she says to it and it doesn't read. */
const MOST_UNREAD = 4_000_000
/** Steps that it told her about, and questions that it asks at the same time. */
const MOST_STEPS = 500
const MOST_QUESTIONS = 16
/** The first start fetches the program. */
const TO_START_MS = 300_000
const TO_ANSWER_MS = 60_000
/** Time to stop by itself, before the program is ended. */
const TO_STOP_MS = 10_000
const NOT_SIGNED_IN = -32_000

type Said = Readonly<Record<string, unknown>>
const isSaid = (value: unknown): value is Said => typeof value === 'object' && value !== null && !Array.isArray(value)
const part = (value: unknown, name: string): Said => { const found = isSaid(value) ? value[name] : undefined; return isSaid(found) ? found : {} }
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
const text = (value: unknown): string => typeof value === 'string' ? value : ''
/** The other side makes these up, and gets them back as they are. */
const isId = (value: unknown): value is string | number => typeof value === 'number' || (typeof value === 'string' && value.length <= 200)

interface Waiting {
  readonly done: (result: unknown) => void
  readonly failed: (error: Error) => void
}

/** The messages between her and one program. */
class Line {
  private readonly program: ProgramLine
  private readonly waiting = new Map<number, Waiting>()
  private count = 0
  private lastWords = ''
  private isOver = false

  constructor(program: ProgramLine, heard: { readonly note: (method: string, params: Said) => void, readonly asked: (method: string, params: Said) => Promise<unknown> }) {
    this.program = program
    program.stdin.on('error', () => undefined)
    program.stderr.on('data', (chunk: Buffer) => { this.lastWords = (this.lastWords + chunk.toString('utf8')).slice(-2000) })
    void program.ended.then(({ problem }) => { this.end(new Error(problem ?? (this.lastWords.trim().split('\n').at(-1)?.slice(0, 300) || 'It ended without a word.'))) })

    const read = (line: string): void => {
      let said: unknown
      try { said = JSON.parse(line) } catch { return }
      if (!isSaid(said)) return
      const { id, method } = said
      if (typeof method !== 'string') { if (typeof id === 'number') this.answer(id, said); return }
      if (id === undefined || id === null) { heard.note(method, part(said, 'params')); return }
      if (!isId(id)) return
      heard.asked(method, part(said, 'params')).then(
        result => { this.send({ id, result }) },
        (error: unknown) => { this.send({ id, error: { code: -32_601, message: error instanceof Error ? error.message : String(error) } }) },
      ).catch(() => { program.kill() })
    }
    let rest: Buffer[] = []
    let size = 0
    program.stdout.on('data', (chunk: Buffer) => {
      let from = 0
      for (let at = chunk.indexOf(10); at >= 0; from = at + 1, at = chunk.indexOf(10, from)) {
        read(Buffer.concat([...rest, chunk.subarray(from, at)]).toString('utf8'))
        rest = []
        size = 0
      }
      rest.push(chunk.subarray(from))
      size += chunk.length - from
      if (size > MOST_IN_A_LINE) { this.end(new Error('It said more at once than fits.')); program.kill() }
    })
  }

  private send(message: Said): void {
    const { stdin } = this.program
    if (this.isOver || stdin.destroyed) return
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    if (stdin.writableLength > MOST_UNREAD) { this.end(new Error('It doesn\'t read what it is told.')); this.program.kill() }
  }

  private answer(id: number, said: Said): void {
    const waiting = this.waiting.get(id)
    this.waiting.delete(id)
    if (!isSaid(said.error)) { waiting?.done(said.result); return }
    const why = text(said.error.message).slice(0, 500) || 'It refused this.'
    waiting?.failed(said.error.code === NOT_SIGNED_IN ? new NotSignedInError(why) : said.error.code === -32_002 ? new MissingSession(why) : new Error(why))
  }

  private end(error: Error): void {
    this.isOver = true
    for (const { failed } of this.waiting.values()) failed(error)
    this.waiting.clear()
    this.ending = error
  }
  private ending: Error | undefined

  note(method: string, params: Said): void { this.send({ method, params }) }

  /** @param ms how long the answer may take. 0 for as long as it takes. */
  ask(method: string, params: Said, ms: number): Promise<unknown> {
    if (this.ending !== undefined) return Promise.reject(this.ending)
    const id = ++this.count
    return new Promise((resolve, reject) => {
      const timer = ms === 0 ? undefined : setTimeout(() => { this.waiting.delete(id); reject(new Error(`It gave no answer within ${ms / 1000} seconds. ${this.lastWords.trim().split('\n').at(-1)?.slice(0, 300) ?? ''}`.trim())) }, ms)
      this.waiting.set(id, {
        done: (result) => { clearTimeout(timer); resolve(result) },
        failed: (error) => { clearTimeout(timer); reject(error) },
      })
      this.send({ id, method, params })
    })
  }

  close(): void { this.program.kill() }
}

/** What the agent asks for, in the few kinds that make a difference for her. Nothing is cut here, so that nothing hides behind a cut. */
export function stepOf(call: Said): AgentStep {
  const input = part(call, 'rawInput')
  const [asked, kind, title] = [input.command ?? input.cmd, text(call.kind), text(call.title)]
  const command = Array.isArray(asked) ? asked.map(String).join(' ') : text(asked)
  if (command !== '') return { what: 'command', title: title || command, command }
  // Some say what they run only in the title.
  if (kind === 'execute' && title !== '') return { what: 'command', title, command: title }
  // ACP path claims cannot prove that a symlink resolves inside the copy. Leave file actions for approval.
  if (kind === 'think' && !Object.keys(input).length && !list(call.locations).length) return { what: 'inside', title: title || kind, command: '' }
  if (kind === 'fetch' && /^https?:\/\//.test(text(input.url))) return { what: 'command', title: title || text(input.url), command: `curl ${text(input.url)}` }
  const more = Object.keys(input).length === 0 ? '' : `\n${JSON.stringify(input)}`
  return { what: 'other', title: `${title || kind || 'something that it doesn\'t name'}${more}`, command: '' }
}

const PATHS = new Set(['path', 'file_path', 'filePath', 'source', 'destination', 'oldPath', 'newPath', 'from', 'to', 'cwd'])
function outside(call: Said, folder: string): boolean {
  const paths = Object.entries(part(call, 'rawInput')).filter(([name]) => PATHS.has(name)).map(([, path]) => path)
  for (const location of list(call.locations)) paths.push(isSaid(location) ? location.path : undefined)
  return paths.some(path => {
    if (typeof path !== 'string' || !path || path.includes('\\') || path.includes('\0') || /^(?:~|[a-z]+:)/i.test(path)) return true
    const relative = posix.relative(folder, posix.resolve(folder, path))
    return relative === '..' || relative.startsWith('../')
  })
}

/** Yes is always for this one time: what the agent may do every time, she decides and not the agent. */
function choose(options: readonly unknown[], isYes: boolean): Said {
  const kinds = isYes ? ['allow_once'] : ['reject_once', 'reject_always']
  const found = kinds.flatMap(kind => options.filter(isSaid).filter(option => option.kind === kind))[0]
  return { outcome: found === undefined || !isId(found.optionId) ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: found.optionId } }
}

const ENDS: Readonly<Record<string, AgentEnd>> = { end_turn: 'done', cancelled: 'stopped', refusal: 'refused', max_tokens: 'ran-out', max_turn_requests: 'ran-out' }

// ACP now prefers configOptions. Older agents still use modes and session/set_mode.
const modeOption = (result: unknown): Said | undefined => list(isSaid(result) ? result.configOptions : undefined)
  .filter(isSaid).find(option => option.type === 'select' && (option.category === 'mode' || option.id === 'mode'))

async function setMode(line: Line, sessionId: string, session: unknown, mode: string): Promise<void> {
  const option = modeOption(session)
  if (option === undefined) {
    const now = part(session, 'modes').currentModeId
    if (now === undefined) throw new Error('It doesn\'t say in which mode it works.')
    if (now !== mode) await line.ask('session/set_mode', { sessionId, modeId: mode }, TO_ANSWER_MS)
    return
  }
  if (option.currentValue === mode) return
  const configId = text(option.id)
  const hasMode = (value: unknown): boolean => isSaid(value) && value.value === mode
  const available = list(option.options).some(item => hasMode(item) || (isSaid(item) && list(item.options).some(hasMode)))
  if (!configId || !available) throw new Error('The agent does not offer the required permission mode.')
  const confirmed = modeOption(await line.ask('session/set_config_option', { sessionId, configId, value: mode }, TO_ANSWER_MS))
  if (confirmed?.id !== configId || confirmed.currentValue !== mode) throw new Error('The agent did not confirm the required permission mode.')
}

export interface AcpOptions extends ProgramCall {
  /** How the key is handed over, for an agent that doesn't take it from its settings by itself. */
  readonly keyMethod?: string
  /** The mode in which it asks before each step, where it has several. */
  readonly mode?: string
  /** What this agent alone understands when its session begins. */
  readonly more?: Said
}

// Session references are memory-only and consumed once. No process, messages,
// approvals or provider keys are retained between delegated tasks.
const sessions = new WeakMap<object, { id: string, scope: string, expires: number }>()
class MissingSession extends Error {}

export async function openAcp({ keyMethod, mode, more, ...call }: AcpOptions, { folder, key, start, heard, mayI, continuity }: AgentPlace): Promise<AgentAtWork> {
  const prior = continuity && sessions.get(continuity)
  if (continuity) sessions.delete(continuity)
  let resumed = false
  let scope = ''
  const program = await start(call)
  let sessionId = ''
  /** The steps that wait for an answer. */
  const open = new Set<() => void>()
  let isStopping = false
  let active = false
  /** What it said about each step so far. When it asks, it may name only the step. */
  const steps = new Map<string, Said>()
  const learn = (update: Said): Said => {
    const id = text(update.toolCallId)
    if (!id || id.length > 200) return {}
    if (update.sessionUpdate === 'tool_call') steps.delete(id)
    const known = { ...steps.get(id), ...Object.fromEntries(['title', 'kind', 'rawInput', 'locations'].filter(name => update[name] !== undefined && update[name] !== null).map(name => [name, update[name]])) }
    steps.delete(id)
    steps.set(id, known)
    if (steps.size > MOST_STEPS) steps.delete(steps.keys().next().value ?? '')
    return known
  }

  const hear = (update: Said): void => {
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk') { const said = text(part(update, 'content').text); if (said !== '') heard({ is: 'says', text: said }) }
    else if (kind === 'tool_call_update') learn(update)
    else if (kind === 'tool_call') { learn(update); heard({ is: 'step', title: text(update.title).slice(0, 500) }) }
    else if (kind === 'usage_update') {
      const { amount, currency } = part(update, 'cost')
      if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && currency === 'USD') heard({ is: 'cost', usd: amount })
    }
  }
  const line = new Line(program, {
    note: (method, params) => { if (active && !isStopping && method === 'session/update' && params.sessionId === sessionId) hear(part(params, 'update')) },
    asked: async (method, params) => {
      if (method !== 'session/request_permission') throw new Error('Nyx offers nothing like this.')
      const options = list(params.options)
      if (!active || isStopping || params.sessionId !== sessionId || open.size >= MOST_QUESTIONS) return { outcome: { outcome: 'cancelled' } }
      const call = part(params, 'toolCall')
      const id = text(call.toolCallId)
      if (!id || id.length > 200) return choose(options, false)
      const step = learn(call)
      if (outside(step, folder)) return choose(options, false)
      return new Promise((resolve) => {
        const callOff = (): void => { open.delete(callOff); resolve({ outcome: { outcome: 'cancelled' } }) }
        open.add(callOff)
        mayI(stepOf(step)).catch(() => false).then((isYes) => { if (open.delete(callOff)) resolve(choose(options, isYes)) }, callOff)
      })
    },
  })

  try {
    const hello = await line.ask('initialize', { protocolVersion: VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'nyx-os', title: 'Nyx', version: NYX_VERSION } }, TO_START_MS)
    if (!isSaid(hello) || hello.protocolVersion !== VERSION) throw new Error('It speaks another version of the protocol.')
    if (keyMethod !== undefined && key !== '' && list(hello.authMethods).some(method => isSaid(method) && method.id === keyMethod)) await line.ask('authenticate', { methodId: keyMethod }, TO_ANSWER_MS)
    const options = { cwd: folder, mcpServers: [], ...(more === undefined ? {} : { _meta: more }) }
    const canResume = isSaid(part(part(hello, 'agentCapabilities'), 'sessionCapabilities').resume)
    const info = part(hello, 'agentInfo')
    if (continuity && canResume && text(info.name) && text(info.version)) {
      scope = JSON.stringify([folder, info.name, info.version, mode, more])
    }
    let session: unknown
    if (scope && prior?.scope === scope && Date.now() < prior.expires) {
      try {
        session = await line.ask('session/resume', { ...options, sessionId: prior.id }, TO_START_MS)
        if (!isSaid(session) || (session.sessionId !== undefined && session.sessionId !== prior.id)) throw new Error('The agent did not confirm the same session.')
        sessionId = prior.id
        resumed = true
      } catch (error) {
        // Only a definitive "resource not found" permits a fresh session.
        // Authentication, mode, timeout and transport errors stop the round.
        if (!(error instanceof MissingSession)) throw error
      }
    }
    if (!resumed) {
      session = await line.ask('session/new', options, TO_START_MS)
      sessionId = text(isSaid(session) ? session.sessionId : '')
    }
    if (sessionId === '') throw new Error('It opened no session.')
    if (mode !== undefined) await setMode(line, sessionId, session, mode)
  } catch (error) {
    line.close()
    throw error
  }

  return {
    resumed,
    async work(task, signal) {
      const stop = (): void => {
        isStopping = true
        // After a stop every open question has to be called off, or the agent waits for it.
        for (const callOff of open) callOff()
        line.note('session/cancel', { sessionId })
        killer = setTimeout(() => { line.close() }, TO_STOP_MS)
      }
      let killer: NodeJS.Timeout | undefined
      if (signal.aborted || isStopping) return 'stopped'
      if (active) throw new Error('An ACP prompt is already active.')
      if (continuity) sessions.delete(continuity)
      active = true
      signal.addEventListener('abort', stop, { once: true })
      try {
        const end = await line.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: task }] }, 0)
        if (signal.aborted) return 'stopped'
        const reason = text(isSaid(end) ? end.stopReason : '')
        const result = Object.hasOwn(ENDS, reason) ? ENDS[reason] : undefined
        if (!result) throw new Error('The agent did not confirm how the turn ended.')
        if (result === 'done' && continuity && scope && /^[a-zA-Z0-9_:-]{1,160}$/.test(sessionId)) {
          sessions.set(continuity, { id: sessionId, scope, expires: Date.now() + 15 * 60_000 })
        }
        return result
      } catch (error) {
        if (signal.aborted) return 'stopped'
        throw error
      } finally {
        active = false
        steps.clear()
        for (const callOff of open) callOff()
        clearTimeout(killer)
        signal.removeEventListener('abort', stop)
      }
    },
    async close() {
      line.close()
      await program.ended
    },
  }
}
