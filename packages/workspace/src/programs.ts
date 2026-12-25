/**
 * Programs of others that run beside Nyx, with the rights of her user. In a container of her own it is door/programs.ts.
 * @module @nyx-os/workspace/programs
 */

import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import type { ProgramToStart, RunningProgram } from './types.ts'

/** What a program needs to run. Her keys and passwords are not among it: a plugin gets only what its settings name. */
const FOR_PROGRAMS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PATHEXT', 'ComSpec', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'NPM_CONFIG_CACHE', 'npm_config_cache']

export function startBesideHer({ command, args, env, folder }: ProgramToStart): RunningProgram {
  const own = Object.fromEntries(FOR_PROGRAMS.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]))
  if (folder !== undefined) mkdirSync(folder, { recursive: true, mode: 0o700 })
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...own, ...env }, ...(folder === undefined ? {} : { cwd: folder }) })
  const { stdin, stdout, stderr } = child
  return {
    stdin, stdout, stderr,
    kill: () => { child.kill('SIGTERM') },
    ended: new Promise((done) => {
      child.on('error', (error) => { done({ code: 127, problem: error.message }) })
      child.once('exit', (code) => { done({ code: code ?? 137 }) })
    }),
  }
}
