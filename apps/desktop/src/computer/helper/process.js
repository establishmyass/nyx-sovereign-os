/**
 * A helper that the system itself runs, such as PowerShell or osascript, for what Node can't do alone. Every question
 * and every answer is one line of JSON.
 */

import { spawn } from 'node:child_process'

/** @typedef {{ program: string, args: string[], env?: Record<string, string> }} Command */
/** @typedef {ReturnType<typeof startHelper>} Helper */

const MOST_WORDS = 4000
const TO_END_MS = 1000

/** Only plain signs go over, so that no code page of a system can change a letter. @param {object} said */
const toLine = said => JSON.stringify(said).replace(/[^ -~]/g, sign => `\\u${sign.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n'

/**
 * @param {Command} command
 * @param {(said: any) => void} heard
 * @param {(why: string) => void} ended it is gone, and nobody asked it to go. With what it said last about it.
 */
export function startHelper({ program, args, env }, heard, ended) {
  const child = spawn(program, args, { stdio: 'pipe', windowsHide: true, env: { ...process.env, ...env } })
  let isOver = false
  let words = ''
  /** What has no end of the line yet. A picture comes in many pieces. @type {string[]} */
  let parts = []
  /** @param {string} why */
  function end(why) {
    if (isOver) return
    isOver = true
    child.kill()
    ended(why)
  }
  child.stdout.setEncoding('utf8').on('data', (/** @type {string} */ piece) => {
    parts.push(piece)
    if (!piece.includes('\n')) return
    const lines = parts.join('').split('\n')
    parts = [lines.pop() ?? '']
    for (const line of lines) {
      let said
      // Some systems greet first.
      try { said = JSON.parse(line) } catch { continue }
      if (!isOver) heard(said)
    }
  })
  child.stderr.setEncoding('utf8').on('data', (/** @type {string} */ piece) => { words = (words + piece).slice(0, MOST_WORDS) })
  child.stdin.on('error', () => undefined)
  child.on('error', (error) => { end(error.message) })
  child.on('close', () => { end(words.trim()) })
  return {
    say: (/** @type {object} */ said) => { child.stdin.write(toLine(said)) },
    end,
    /** It ends by itself once nobody speaks to it any more. */
    stop() {
      isOver = true
      child.stdin.end()
      const timer = setTimeout(() => { child.kill('SIGKILL') }, TO_END_MS)
      child.on('close', () => { clearTimeout(timer) })
    },
  }
}
