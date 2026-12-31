/**
 * What a program behind the walls sees, as the words that Bubblewrap understands. Whatever isn't named here isn't there:
 * not the owner's files, not the folder where Nyx stores memory and keys, no other program and no network.
 * @module @nyx-os/workspace/walls/bwrap
 */

import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BuiltIn, Wrapped } from '../door/programs.ts'
import { isOutsideRoot } from '../sandbox.ts'
import type { AllowedFolder } from '../types.ts'
import { NET_PORT } from './ports.ts'

/** Where the sockets are, as a program in there sees it. */
export const SOCKETS = '/run/nyx'
/** Her own program, of which only the part for the workspace is needed. */
const PACKAGES = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')
export const fileOf = (name: string): string => fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? `${name}.ts` : `${name}.js`, import.meta.url))

/** Of the settings of this computer, only what programs need to run and to trust a site. Accounts and names stay out. */
const FROM_ETC = ['alternatives', 'ca-certificates', 'ca-certificates.conf', 'crypto-policies', 'fonts', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'localtime', 'mime.types', 'pki', 'ssl']

/** Node may lie in the owner's own folder. Then all of its version goes along, or else only itself. */
function ofNode(): string[] {
  const node = realpathSync(process.execPath)
  if (node.startsWith('/usr/')) return []
  const whole = dirname(dirname(node))
  return [basename(dirname(node)) === 'bin' && existsSync(join(whole, 'lib/node_modules')) && isOutsideRoot(whole, homedir()) ? whole : node]
}

export interface Sight {
  /** The folder where it starts. */
  readonly folder: string
  /** Folders that it can change, besides the ones of the owner. */
  readonly own: readonly string[]
  readonly folders?: readonly AllowedFolder[]
  /** The sockets of the app, and the folder where the worker puts its own. */
  readonly run: string
  readonly hasWorker?: boolean
  readonly offline?: boolean
}

/** What a program in there needs to know. The way out stands where programs look for a proxy. */
export function envFor(home: string): Record<string, string> {
  const [proxy, around] = [`http://127.0.0.1:${NET_PORT}`, 'localhost,127.0.0.1,::1']
  const { LANG = 'C.UTF-8', TZ } = process.env
  return {
    HOME: home, USER: 'nyx', LOGNAME: 'nyx', SHELL: '/bin/bash', LANG, TERM: 'dumb', ...(TZ === undefined ? {} : { TZ }),
    PATH: [`${home}/.local/bin`, dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/sbin'].join(':'),
    PIP_USER: '1', PIP_BREAK_SYSTEM_PACKAGES: '1', NPM_CONFIG_PREFIX: `${home}/.local`, PYTHONUNBUFFERED: '1',
    NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: around, http_proxy: proxy, https_proxy: proxy, no_proxy: around,
  }
}

/** Build the walls around a program. */
export function wallsAround(bwrap: string, { folder, own, folders = [], run, hasWorker = false, offline = false }: Sight, { command, args, env }: Wrapped): BuiltIn {
  const words = [
    '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts', '--unshare-cgroup-try', '--disable-userns',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--hostname', 'nyx', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--ro-bind', '/usr', '/usr',
  ]
  for (const path of ['/bin', '/sbin', '/lib', '/lib32', '/lib64']) {
    const about = lstatSync(path, { throwIfNoEntry: false })
    if (about !== undefined) words.push(...about.isSymbolicLink() ? ['--symlink', readlinkSync(path), path] : ['--ro-bind', path, path])
  }
  for (const name of FROM_ETC) words.push('--ro-bind-try', `/etc/${name}`, `/etc/${name}`)
  for (const name of ['passwd', 'group', 'hosts', 'gitconfig']) words.push('--ro-bind', join(run, 'etc', name), `/etc/${name}`)
  for (const path of [...ofNode(), PACKAGES]) words.push('--ro-bind', path, path)
  for (const { path, mayChange } of folders) words.push(mayChange ? '--bind' : '--ro-bind', path, path)
  for (const path of own) words.push('--bind', path, path)
  if (offline && (hasWorker || folders.length)) throw new Error('Offline commands cannot mount other folders or the worker.')
  if (!offline) for (const name of ['net.sock', 'inward.sock']) words.push('--ro-bind', join(run, name), `${SOCKETS}/${name}`)
  if (hasWorker) words.push('--bind', join(run, 'worker'), `${SOCKETS}/worker`)
  for (const [name, value] of Object.entries(env)) words.push('--setenv', name, value)
  words.push('--remount-ro', '/', '--chdir', folder)
  const bridge = offline ? [] : [process.execPath, fileOf('./inside'), SOCKETS]
  return { file: bwrap, args: ['--args', '3', '--', ...bridge, command, ...args], input: `${words.join('\0')}\0` }
}

/** Why this folder can't be given to her programs. What stands in there runs or counts later, outside of the walls. */
export function whyNotFolder(asked: string, homeDir: string, { isWorkspace = false, mayChange = true }: { readonly isWorkspace?: boolean, readonly mayChange?: boolean } = {}): string | undefined {
  if (!asked.startsWith('/')) return 'Write the whole path, such as /home/you/Documents.'
  const path = existsSync(asked) ? realpathSync(asked) : undefined
  if (path === undefined || lstatSync(path).isDirectory() !== true) return 'There is no such folder on this computer.'
  const holds = (inner: string): boolean => !isOutsideRoot(path, existsSync(inner) ? realpathSync(inner) : resolve(inner))
  if (path === '/' || holds(homedir())) return isWorkspace ? 'Choose a workspace inside your home folder to keep personal files private.' : 'This is your whole home folder, with the keys of your other programs in it. Choose a folder in it.'
  if (holds(homeDir)) return 'Nyx stores memory and keys in this folder.'
  if (mayChange && (holds(PACKAGES) || holds(process.execPath))) return 'This folder contains the Nyx program.'
  if (/^\/(?:etc|proc|sys|dev|run|boot|root|usr|bin|sbin|lib\w*|opt|var|srv)(?:\/|$)/.test(path) && isOutsideRoot(realpathSync(homeDir), path)) return 'Choose a personal folder outside system and service directories.'
  if (isWorkspace) return undefined
  if (!isOutsideRoot(realpathSync(homeDir), path)) return 'Nyx stores memory and keys in this folder.'
  if (path.split('/').some(part => part.startsWith('.')) || /^\/(?:home|tmp|mnt|media)$/.test(path)) return 'Settings and keys of other programs lie in such folders, so access is blocked.'
  return undefined
}
