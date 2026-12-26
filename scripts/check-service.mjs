/**
 * Check the setup with systemd, after `deploy/vps/install.sh --mode systemd`: the owner is made in the terminal, signs in,
 * and is still signed in after a restart. GitHub's checks run it on a fresh machine. Never run it on a server that you use.
 */

import { execFileSync } from 'node:child_process'
import { totpCode } from '../packages/auth/src/totp.ts'
import { makeOwner } from './make-owner.mjs'

const HOME = 'http://127.0.0.1:3080'
const PASSWORD = 'quiet moon over water'
const PROGRAM = ['sudo', ['-u', 'sovereign', 'NYX_HOME=/var/lib/sovereign', 'node', '/opt/sovereign/packages/cli/dist/bin.js']]
const systemctl = what => execFileSync('sudo', ['systemctl', what, 'sovereign'], { stdio: 'inherit' })

async function untilShe(what, isSo) {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise(done => setTimeout(done, 500))) {
    if (await isSo().catch(() => false)) { console.log(`ok  she ${what}`); return }
  }
  throw new Error(`She never ${what}.`)
}
const answers = async () => (await fetch(`${HOME}/api/health`)).ok

await untilShe('answers', answers)
systemctl('stop')
const { secret, usedStep } = await makeOwner(PROGRAM[0], [...PROGRAM[1], 'setup', 'password'], PASSWORD)
systemctl('start')
await untilShe('answers after the setup', answers)
// The next code counts already, and the last one is used up.
const signedIn = await fetch(`${HOME}/api/auth/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD, code: totpCode(secret, usedStep + 1) }) })
const cookie = /nyx_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')?.[0] ?? ''
if (cookie === '') throw new Error(`The owner can't sign in: ${await signedIn.text()}`)
console.log('ok  the owner signs in')
systemctl('restart')
await untilShe('knows the device after a restart', async () => (await fetch(`${HOME}/api/nyx`, { headers: { cookie } })).status === 200)
