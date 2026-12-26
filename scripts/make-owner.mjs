/**
 * Make the owner of a Nyx for a check, the only way there is: with `nyx setup password` on the computer where she runs. The
 * answers go through a pipe, and the code comes from the key that it shows.
 */

import { spawn } from 'node:child_process'
import { totpCode, totpStep } from '../packages/auth/src/totp.ts'

/**
 * @param {string} program @param {string[]} args the command that runs `nyx setup password` there @param {string} password @param {NodeJS.ProcessEnv} [env]
 * @returns the key of the authenticator app, the step whose code is used up now, and everything that stood on the screen
 */
export async function makeOwner(program, args, password, env = process.env) {
  const child = spawn(program, args, { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const ended = new Promise((done, fail) => { child.on('close', done); child.on('error', fail) })
  // When it ends too early, its exit code says so.
  child.stdin.on('error', () => undefined)
  child.stdin.write(`${password}\n${password}\n`)
  let said = ''
  let secret = ''
  let usedStep = 0
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (part) => {
    said += part
    const shown = /Secret : ([A-Z2-7]+)\n/.exec(said)?.[1]
    if (secret !== '' || shown === undefined) return
    secret = shown
    usedStep = totpStep()
    // The code, "I saved the recovery codes", and no name.
    child.stdin.end(`${totpCode(secret, usedStep)}\n\n\n`)
  })
  const code = await ended
  if (code !== 0 || secret === '') throw new Error(`The setup ended with ${code}:\n${said}`)
  return { secret, usedStep, said }
}
