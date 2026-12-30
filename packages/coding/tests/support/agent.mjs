/**
 * Stands in for a coding agent: it speaks the Agent Client Protocol and does what stands in its task as a list, after "DO:".
 * What Nyx answers is written to stderr, line by line.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'

const options = JSON.parse(process.env.STANDIN ?? '{}')
const write = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const sessionId = 'session-1'
const update = what => write({ method: 'session/update', params: { sessionId, update: what } })
const waiting = new Map()
let count = 100
let cwd = '.'
let isCancelled = false
let isKnown = options.needs === undefined
const ask = (method, params) => new Promise((done) => { count += 1; waiting.set(count, done); write({ id: count, method, params }) })
const permission = (toolCall, kinds = ['allow_always', 'allow_once', 'reject_once']) => ask('session/request_permission', { sessionId, toolCall: { toolCallId: `step-${count}`, ...toolCall }, options: kinds.map(kind => ({ optionId: `id-${kind}`, name: kind, kind })) })

const acts = {
  write: ([path, text]) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text) },
  remove: (path) => { rmSync(join(cwd, path)) },
  say: (text) => { for (const part of text.match(/[\s\S]{1,7}/g) ?? []) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } }) },
  update,
  // Questions without an end, and no look at the answers.
  flood: async ([times, length]) => { if (times > 1000) process.stdin.pause(); for (let i = 0; i < times; i += 1) { write({ id: `${i}-${'i'.repeat(length - 10)}`, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: `f${i}`, kind: 'execute', title: 'x', rawInput: { command: 'x' } }, options: [{ optionId: 'no', kind: 'reject_once', name: 'no' }] } }); if (i % 1000 === 0) await wait(1) } },
  step: title => update({ sessionUpdate: 'tool_call', toolCallId: 'y', title }),
  cost: amount => update({ sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount, currency: 'USD' } }),
  ask: async (toolCall) => { const { result } = await permission(toolCall, toolCall.kinds); acts.say(`${toolCall.title}: ${JSON.stringify(result.outcome)}. `) },
  // Asks, and doesn't wait for the answer.
  wonder: (toolCall) => { void permission(toolCall) },
  many: async (times) => { for (let i = 0; i < times; i += 1) await permission({ kind: 'execute', title: `Look ${i}`, rawInput: { command: 'ls' } }) },
  call: async ([method, params]) => { const { error, result } = await ask(method, params); acts.say(`${method}: ${JSON.stringify(error ?? result)}. `) },
  read: path => acts.say(readFileSync(join(cwd, path), 'utf8')),
  files: () => acts.say(`[${readdirSync(cwd, { recursive: true }).filter(name => !name.startsWith('.git/') && name !== '.git').sort().join(' ')}]`),
  env: () => acts.say(JSON.stringify(process.env)),
  // Asks its AI, as a real agent does, with what it was given for that.
  think: async (path) => { const answer = await fetch(`${process.env.BASE}${path}`, { method: 'POST', headers: { 'x-api-key': process.env.KEY, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', messages: [{ role: 'user', content: 'Hello.' }], max_tokens: 64 }) }); acts.say(`${answer.status}: ${await answer.text()}. `) },
  run: command => acts.say(execFileSync('bash', ['-c', command], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })),
  wait: async (ms) => { for (let i = 0; i < ms && !isCancelled; i += 20) await wait(20) },
  deaf: ms => wait(ms),
  raw: line => process.stdout.write(`${line}\n`),
  crash: (words) => { process.stderr.write(`${words}\n`); process.exit(3) },
}

const config = mode => ({ configOptions: [{ id: 'agent-mode', category: 'mode', type: 'select', currentValue: mode, options: options.config }] })
const answers = {
  initialize: async () => { if (options.starts === false) { writeFileSync(join(process.env.HOME, 'started'), ''); await wait(60_000) } return ({ protocolVersion: options.version ?? 1, agentCapabilities: options.resume ? { sessionCapabilities: { resume: {} } } : {}, agentInfo: { name: 'standin', version: options.build ?? '1' }, authMethods: options.needs === undefined ? [] : [{ id: options.needs, name: 'A key' }] }) },
  authenticate: ({ methodId }) => { if (methodId !== options.needs || !process.env.KEY) throw { code: -32000, message: 'No such key' }; isKnown = true; return {} },
  'session/resume': params => {
    if (!options.resume || params.sessionId !== sessionId) throw { code: -32601, message: 'unsupported' }
    if (options.failedResume) throw { code: options.failedResume, message: 'resume failed' }
    if (options.wrongSession) return { sessionId: 'another' }
    acts.say('never deliver this replay')
    const { sessionId: _ignored, ...resume } = answers['session/new'](params)
    return resume
  },
  'session/new': (params) => { if (!isKnown) throw { code: -32000, message: 'Please log in first' }; ({ cwd } = params); return { sessionId, ...(options.config ? config('auto') : {}), ...(options.hasNoModes ? {} : { modes: { currentModeId: 'auto', availableModes: [] } }) } },
  'session/set_config_option': ({ value }) => { acts.mode = options.ignoreSwitch ? 'auto' : value; return config(acts.mode) },
  'session/set_mode': ({ modeId }) => { update({ sessionUpdate: 'current_mode_update', currentModeId: modeId }); acts.mode = modeId; return {} },
  'session/prompt': async ({ prompt }) => {
    isCancelled = false
    const task = prompt[0].text
    if (options.echo) acts.say(`${acts.mode} ${task}`)
    let end = 'end_turn'
    for (const act of JSON.parse(/.*DO:(\[.*\])/s.exec(task)?.[1] ?? '[]')) {
      if (isCancelled) break
      const [[name, value]] = Object.entries(act)
      if (name === 'end') end = value
      else await acts[name](value)
    }
    return { stopReason: isCancelled ? 'cancelled' : end }
  },
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line)
  if (message.method === undefined) { waiting.get(message.id)?.(message); return }
  if (message.method === 'session/cancel') { isCancelled = true; return }
  try { write({ id: message.id, result: await answers[message.method](message.params) }) } catch (error) { write({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }) }
})
