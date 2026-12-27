/**
 * The first program behind the walls. No network leads in there, so it opens two addresses on this inner computer, and
 * gives on what comes there to a socket of the app: one leads to the internet, the other one to the door for keys. Then
 * it starts what was asked for, and ends with it.
 *
 *   node inside.js <folder with the sockets> <command> [words...]
 *
 * @module @nyx-os/workspace/walls/inside
 */

import { spawn } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { INWARD_PORT, NET_PORT } from './ports.ts'

const [, , folder = '', command = '', ...words] = process.argv

const open = (port: number, name: string): Promise<void> => new Promise((done, failed) => {
  createServer({ allowHalfOpen: true }, (near) => {
    const far = connect({ path: join(folder, name), allowHalfOpen: true })
    near.on('error', () => { far.destroy() })
    far.on('error', () => { near.destroy() })
    near.on('close', () => { far.destroy() })
    far.on('close', () => { near.destroy() })
    near.pipe(far).pipe(near)
  }).once('error', failed).listen(port, '127.0.0.1', done)
})

await Promise.all([open(NET_PORT, 'net.sock'), open(INWARD_PORT, 'inward.sock')])
const child = spawn(command, words, { stdio: 'inherit' })
child.once('error', (error) => { console.error(error.message); process.exit(127) })
child.once('exit', (code) => { process.exit(code ?? 137) })
