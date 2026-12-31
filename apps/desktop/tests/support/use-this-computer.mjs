/**
 * From a message in the chat to a press on the screen of this very computer, in the installed app on Linux: connect it
 * with six digits, answer the app's own question with real keys, let her use a program, and take over by hand.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openX } from '../../src/computer/linux/x11.js'
import { writePng } from '../../src/computer/picture.js'

/** What a person does at this computer. */
const person = (...what) => { execFileSync('xdotool', what, { stdio: 'ignore' }) }

/** Put a small program into the menu, before the app starts. @param {string} folder @returns {Record<string, string>} what the app has to start with */
export function addProgram(folder) {
  mkdirSync(join(folder, 'applications'), { recursive: true })
  writeFileSync(join(folder, 'applications/Letters.desktop'), `[Desktop Entry]\nType=Application\nName=Letters\nExec=python3 "${fileURLToPath(new URL('form.py', import.meta.url))}" Letters\nStartupWMClass=Letters\n`)
  // Exercise Electron's desktop handoff without starting a browser or leaving the test machine.
  mkdirSync(join(folder, 'bin'), { recursive: true })
  writeFileSync(join(folder, 'bin/xdg-open'), '#!/bin/sh\nprintf "%s" "$1" > "$XDG_DATA_HOME/opened"\n', { mode: 0o700 })
  return { XDG_DATA_HOME: folder, PATH: `${join(folder, 'bin')}:${process.env.PATH}` }
}

/** @param {{ run: (code: string) => Promise<any> }} nyx @param {string} folder @param {(what: string, attempt: () => any, seconds?: number) => Promise<any>} until */
export async function checkExternalLink(nyx, folder, until) {
  const target = 'https://example.invalid/nyx-test'
  const before = await nyx.run('location.href')
  await nyx.run(`(() => { const a = document.createElement('a'); a.href = '${target}'; document.body.append(a); a.click(); a.remove() })()`)
  await until('The desktop handler receives an external link', () => readFileSync(join(folder, 'opened'), 'utf8') === target, 5)
  if (await nyx.run('location.href') !== before) throw new Error('The browser link replaced Nyx.')
}

/** She answers like this. @param {{ messages: readonly { role: string, content?: unknown }[] }} request */
export function answerOf({ messages }) {
  // The orchestrator sends its own plan/review turns and inserts progress reminders after tools.
  if (String(messages[0]?.content).includes('You are the planner for one private conversation')) {
    const { stage, proposedReply } = JSON.parse(String(messages.at(-1)?.content))
    return { content: JSON.stringify(stage === 'plan'
      ? { states: ['continue'], next: 'Finish writing the title and check the saved screen.' }
      : { states: [proposedReply === 'It is saved.' ? 'done' : 'blocked'] }) }
  }
  const asked = messages.findLastIndex(({ role, content }) => role === 'user' && String(JSON.stringify(content)).includes('Write a title'))
  if (asked < 0) return { content: 'Hello.' }
  const observations = messages.slice(asked).filter(({ role }) => role === 'tool')
  const now = String(observations.at(-1)?.content ?? '')
  const steps = observations.length
  const id = (kind, name) => new RegExp(`\\[(\\w+) ${kind} \\\\?"${name}`).exec(now)?.[1] ?? 'missing'
  const screen = Number(/"?screen"?\D{1,12}(\d+)/.exec(now)?.[1] ?? 0)
  const use = args => ({ toolCalls: [{ name: 'computer', arguments: args }] })
  if (steps === 0) return use({ op: 'list' })
  if (steps === 1) return use({ op: 'open', computer: /computer-[0-9a-f]{8}/.exec(now)?.[0] ?? '', apps: ['Letters'], minutes: 5, reason: 'Write a title' })
  if (steps === 2) return use({ op: 'open_app', app: 'Letters', screen })
  if (steps === 3) return use({ op: 'type', target: id('text field', 'Title'), text: 'From afar', screen })
  if (steps === 4) return use({ op: 'press', target: id('button', 'Save'), screen })
  return { content: now.includes('Saved From afar') ? 'It is saved.' : `It went wrong: ${now.slice(0, 1500)}` }
}

/** @param {{ nyx: { run: (code: string) => Promise<any> }, until: (what: string, attempt: () => any, seconds?: number) => Promise<any>, wait: (ms: number) => Promise<unknown>, pictures: string }} parts */
export async function useThisComputer({ nyx, until, wait, pictures }) {
  const call = (path, body) => nyx.run(`fetch(${JSON.stringify(path)}, ${body === undefined ? '{}' : `{ method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }`}).then(answer => answer.json())`)
  const mine = async () => (await call('/api/computers')).computers[0]
  const { code } = await call('/api/computers/pair', {})
  await nyx.run('dispatchEvent(new CustomEvent("nyx:go", { detail: "/settings?page=computers" }))')
  await until('Enter pairing code on this computer', () => nyx.run(`(() => {
    const enter = [...document.querySelectorAll('main button.row')].find(item => /Enter pairing code|输入配对码/.test(item.textContent))
    if (enter) enter.click()
    return !!enter
  })()`))
  await nyx.run(`(() => {
    const input = document.querySelector('dialog[open] input[name=code]')
    input.value = '${code}'
    input.form.requestSubmit()
  })()`)
  // The question stands in a window of the app itself, and "Cancel" is chosen there. A page can't press it.
  // The native GTK prompt on Linux can have no title. The main window uses a different class.
  await until('The question of the app', () => { person('search', '--onlyvisible', '--class', '^nyx-desktop$', 'windowactivate'); return true })
  await wait(800)
  person('key', 'Tab')
  person('key', 'Return')
  await until('The line of the computer', async () => { const row = await mine(); if (row?.missing) throw new Error(row.missing); return row?.isOnline })
  await until('Connected in Settings', () => nyx.run('/Connected. App access requires approval|已连接。使用应用前需要你的许可/.test(document.body.innerText)'))
  console.log('ok  this computer connects with six digits, after a yes in a window of the app')

  const sessionId = 'app-main'
  await call('/api/messages', { text: 'Write a title, please', sessionId })
  let answer = ''
  await until('Her work on this computer', async () => {
    for (const { code: question } of (await call('/api/approvals')).pending) await call('/api/approvals/decide', { code: question, decision: 'approve' })
    answer = (await call(`/api/conversation?sessionId=${sessionId}`)).messages.findLast(({ role }) => role === 'assistant')?.content ?? ''
    return answer.includes('It is saved.') || answer.includes('It went wrong')
  }, 90)
  if (!answer.includes('It is saved.')) throw new Error(answer)
  const x = await openX(process.env.DISPLAY ?? '')
  const { area: { width, height } } = /** @type {any} */ (await x.size(x.root))
  const pixels = Buffer.from(await x.pixels(x.root, { x: 0, y: 0, width, height }))
  for (let i = 0; i < pixels.length; i += 4) [pixels[i], pixels[i + 2]] = [pixels[i + 2], pixels[i]]
  x.close()
  writeFileSync(join(pictures, 'linux-3-she-uses-it.png'), writePng({ width, height, pixels }))
  console.log('ok  she opens a program here, writes into it and presses a button')

  if ((await mine()).use?.isWithOwner !== false) throw new Error('The session is over already.')
  // Right after she begins, a mouse that only moves is still the hand that said yes.
  await wait(1600)
  person('mousemove_relative', '80', '40')
  await until('Taking over', async () => (await mine()).use?.isWithOwner === true, 5)
  person('key', 'Escape')
  person('key', 'Escape')
  await until('The end after Escape twice', async () => (await mine()).use === null, 5)
  console.log('ok  the owner takes over with the mouse, and ends it with Escape twice')

  await nyx.run('dispatchEvent(new CustomEvent("nyx:go", { detail: "/" }))')
  await until('The main bot retains the result of the computer task', () => nyx.run('location.pathname === "/" && location.search === "" && document.body.innerText.includes("It is saved.")'))
  console.log('ok  reopening the main bot shows the same conversation')
}
