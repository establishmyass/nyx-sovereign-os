/**
 * What the checks of the server setup share: a stand-in for the AI model, the front door with its sign-in, and the
 * containers. Each check runs on a fresh machine of GitHub's and never on a server that somebody uses.
 */

import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { totpCode, totpStep } from '../packages/auth/src/totp.ts'
import { startDeepSeekStandin } from '../packages/llm/tests/support/deepseek-standin.ts'
import { makeOwner } from './make-owner.mjs'

export const HOME = 'https://localhost'
export const PASSWORD = 'quiet moon over water'
export const VPS = resolve(import.meta.dirname, '../deploy/vps')
export const wait = ms => new Promise(done => setTimeout(done, ms))

export function check(isRight, what, seen) {
  if (!isRight) throw new Error(`${what}${seen === undefined ? '' : `\nInstead: ${typeof seen === 'string' ? seen : JSON.stringify(seen)}`}`)
  console.log(`ok  ${what}`)
}
export function sovereignctl(...args) {
  return execFileSync(join(VPS, 'sovereignctl'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}
export const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
export async function until(what, attempt, seconds = 90) {
  let problem
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(1000)) {
    try {
      const found = await attempt()
      if (found) return found
    } catch (error) {
      problem = error
    }
  }
  throw new Error(`${what} didn't happen within ${seconds} seconds.${problem === undefined ? '' : ` ${problem.cause ?? problem}`}`)
}

/** The sign-in of the owner's device. A check may take it away to be a stranger for a moment. */
export const device = { cookie: '' }
export async function call(path, body) {
  const response = await fetch(HOME + path, {
    headers: { cookie: device.cookie, origin: HOME, 'content-type': 'application/json' },
    redirect: 'manual',
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let data
  try { data = JSON.parse(text) } catch { data = {} }
  return { status: response.status, headers: response.headers, text, data }
}
export const sessionOf = response => /nyx_session=[^;]+/.exec(response.headers.get('set-cookie') ?? '')?.[0] ?? ''
/** An authenticator code works once, so wait for one that wasn't used yet. */
let usedStep = 0
export async function freshCode(secret) {
  while (totpStep() <= usedStep) await wait(500)
  usedStep = totpStep()
  return totpCode(secret, usedStep)
}
/** Choose a password on the server. She rests meanwhile, and is back afterwards. Gives back the secret of the authenticator app and what stood on the screen. */
export async function setUp() {
  const { secret, usedStep: step, said } = await makeOwner(join(VPS, 'sovereignctl'), ['setup', 'password'], PASSWORD)
  usedStep = step
  return { secret, said }
}
/** Sign this device in. */
export async function signIn(secret) {
  const answer = await call('/api/auth/sign-in', { password: PASSWORD, code: await freshCode(secret) })
  device.cookie = sessionOf(answer)
  return answer
}

const replies = []
export const model = await startDeepSeekStandin({ port: 4010, host: '0.0.0.0', replies: request => {
  // Planner turns must not consume scripted replies to desktop or MCP operations.
  if (String(request.messages[0]?.content).includes('You are the planner for one private conversation')) {
    const { stage, owner, proposedReply } = JSON.parse(String(request.messages.at(-1)?.content))
    return { content: JSON.stringify({
      states: owner.map(() => stage === 'plan' ? 'continue' : proposedReply ? 'done' : 'needs_review'),
      next: stage === 'plan' ? 'Complete the current task and verify the result.' : '',
    }) }
  }
  return replies.shift() ?? { content: 'Nothing to add.' }
} })
/** Write to her and wait for the end of her answer. */
export const sayIn = (sessionId, text, ...answers) => exchange(sessionId, text, answers)
async function exchange(sessionId, text, answers, review) {
  replies.push(...answers)
  const sent = await call('/api/messages', { text, sessionId })
  if (!sent.data.ok) throw new Error(`The message was refused: ${sent.text}`)
  return until('Her answer', async () => {
    const { data } = await call(`/api/conversation?sessionId=${sessionId}`)
    if (data.openRuns.length && review) await review(sent.data.runId)
    return data.openRuns.length === 0 ? data.messages : undefined
  }).catch(async (error) => { throw new Error(`${error.message}\nOpen: ${JSON.stringify((await call('/api/approvals')).data.pending)}`) })
}
export const say = (text, ...answers) => sayIn('check', text, ...answers)
/** Deployment checks exercise the connected workspace, unless explicitly checking the offline worker. */
export const runs = async (command, answer = 'Done.', timeoutMs = 120_000, network = true, requirePrompt = false) => {
  // A connected step in a mixed-context chat needs an explicit request from
  // the stand-in model, then a separate, single-use decision by the test owner.
  const args = { command, timeoutMs, network, ...(network ? { requestApproval: true } : {}) }
  const expected = Object.entries(args).map(([key, value]) => `${key}: ${value}`).join('\n')
  let reviewed = false
  const review = async runId => {
    if (!runId || reviewed) return
    const { pending } = (await call('/api/approvals')).data
    const item = pending.find(row => row.runId === runId && row.sessionId === 'check')
    if (!item) return
    check(item.toolName === 'bash_exec' && item.detail === expected && item.reason.includes('private data and outside content'),
      'the exact simulated network action waits for explicit permission')
    const choice = await call('/api/approvals/decide', { code: item.code, decision: 'approve' })
    check(choice.data.decided === true, 'only this request was confirmed')
    reviewed = true
  }
  const messages = await exchange('check', 'Go on.', [
    { toolCalls: [{ name: 'bash_exec', arguments: args }] }, { content: answer },
  ], network ? review : undefined)
  if (requirePrompt) check(reviewed, 'the workspace privacy confirmation was required')
  return messages.findLast(message => message.role === 'tool').content
}
/** A step in her browser, and what she reads afterwards. */
export const browses = async (args) => {
  // In a chat of its own, because the tries in her workspace wrote down addresses that nobody gave her.
  const messages = await sayIn('websites', 'Go on.', { toolCalls: [{ name: 'browser', arguments: args }] }, { content: 'Done.' })
  return messages.findLast(message => message.role === 'tool').content
}
export const VAULT = 'sovereign-browser-vault'
export const untilBrowser = () => until('Her browser', () => docker('inspect', '-f', '{{.State.Health.Status}}', VAULT).trim() === 'healthy')
  .catch((error) => { throw new Error(`${error.message}\n${docker('logs', VAULT)}`) })
export const untilWorkspace = () => until('Her workspace', () => docker('logs', 'sovereign-workspace').includes('Apart from the rest of the server.'), 90)
  .catch((error) => { throw new Error(`${error.message}\n${docker('logs', 'sovereign-workspace')}`) })
