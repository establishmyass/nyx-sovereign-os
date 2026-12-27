/** The programs of this computer, by the names that the owner knows from the menu. */

import { spawn } from 'node:child_process'
import { access, readdir, readFile, readlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'

/** @typedef {{ id: string, name: string, command: string[], windowClass: string, isListed: boolean }} Entry */

/** The menu changes when the owner installs something, and hardly else. */
const KEEP_MS = 30_000
const INTERPRETERS = /^(?:python|perl|ruby|node|gjs|bash|sh|java|mono|electron)[\d.]*$/
/** What Electron and a desktop put into the surroundings of this app is wrong for another one. With NO_AT_BRIDGE it would even say nothing about itself. */
const OURS = /^(?:ELECTRON_|CHROME_|NO_AT_BRIDGE|EGL_PLATFORM|FC_FONTATIONS|GIO_LAUNCHED_|DESKTOP_STARTUP_ID|XDG_ACTIVATION_TOKEN|NODE_OPTIONS|INVOCATION_ID|JOURNAL_STREAM)/

/** The command in such a file, without the places for files. @param {string} text */
export function readCommand(text) {
  /** @type {string[]} */
  const parts = []
  for (const [, quoted, plain] of text.matchAll(/"((?:[^"\\]|\\.)*)"|([^\s"]+)/g)) {
    if (quoted !== undefined) parts.push(quoted.replace(/\\(.)/g, '$1'))
    else if (plain !== undefined && !/^%[a-zA-Z]$/.test(plain)) parts.push(plain.replace(/%(.)/g, (_, sign) => sign === '%' ? '%' : ''))
  }
  return parts
}

/** @param {string} text @param {string} id @param {{ languages?: string[], desktops?: string[] }} [here] @returns {Entry | undefined} */
export function readEntry(text, id, { languages = [], desktops = [] } = {}) {
  const part = /^\[Desktop Entry\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? ''
  /** @type {Map<string, string>} */
  const values = new Map()
  for (const [, name, value] of part.matchAll(/^([\w-]+(?:\[[^\]]+\])?)\s*=\s*(.*?)\s*$/gm)) values.set(String(name), String(value).replace(/\\([snrt\\])/g, (_, sign) => ({ s: ' ', n: '\n', r: '', t: ' ' })[/** @type {'s'} */ (sign)] ?? '\\'))
  const name = languages.map(language => values.get(`Name[${language}]`)).find(Boolean) ?? values.get('Name')
  const command = readCommand(values.get('Exec') ?? '')
  if (values.get('Type') !== 'Application' || name === undefined || command.length === 0 || values.get('Hidden') === 'true') return undefined
  const list = (/** @type {string} */ key) => values.get(key)?.toLowerCase().split(';').filter(Boolean)
  const isHere = list('OnlyShowIn')?.some(desktop => desktops.includes(desktop)) ?? !(list('NotShowIn')?.some(desktop => desktops.includes(desktop)) ?? false)
  // A program in a terminal has no window of its own to look at.
  return { id, name, command, windowClass: values.get('StartupWMClass') ?? '', isListed: isHere && values.get('NoDisplay') !== 'true' && values.get('Terminal') !== 'true' }
}

/** Two programs may have the same name, and the owner has to see which one is meant. @param {Entry[]} entries */
export function apart(entries) {
  const listed = entries.filter(({ isListed }) => isListed)
  return entries.map((entry) => {
    const isTwice = listed.some(({ id, name }) => id !== entry.id && name === entry.name)
    return isTwice ? { ...entry, name: `${entry.name} (${entry.id.split('.').at(-1)})` } : entry
  })
}

/** @param {string} folder @returns {Promise<string[]>} */
const filesIn = async folder => (await readdir(folder, { recursive: true }).catch(() => [])).filter(file => file.endsWith('.desktop'))

/** @param {NodeJS.ProcessEnv} env */
async function readAll(env) {
  const folders = [env['XDG_DATA_HOME'] || join(homedir(), '.local/share'), join(homedir(), '.local/share/flatpak/exports/share'), ...(env['XDG_DATA_DIRS'] || '/usr/local/share:/usr/share').split(delimiter), '/var/lib/flatpak/exports/share', '/var/lib/snapd/desktop'].map(folder => join(folder, 'applications'))
  const [language = ''] = (env['LC_ALL'] || env['LC_MESSAGES'] || env['LANG'] || '').split('.')
  const here = { languages: [language, language.split('_')[0] ?? ''].filter(Boolean), desktops: (env['XDG_CURRENT_DESKTOP'] ?? '').toLowerCase().split(':') }
  /** @type {Map<string, Entry | undefined>} */
  const all = new Map()
  for (const folder of new Set(folders)) {
    for (const file of await filesIn(folder)) {
      const id = file.replaceAll('/', '-').replace(/\.desktop$/, '')
      // The owner's own folder comes first, and hides what is installed for everybody.
      if (!all.has(id)) all.set(id, readEntry(await readFile(join(folder, file), 'utf8').catch(() => ''), id, here))
    }
  }
  return apart([...all.values()].filter(entry => entry !== undefined))
}

/** Which program a process is, as far as it can be told. @param {number} pid */
async function lookAt(pid) {
  if (pid === 0) return { files: [], id: '' }
  const read = (/** @type {string} */ file) => readFile(`/proc/${pid}/${file}`, 'utf8').catch(() => '')
  const [flatpak, group, surroundings, line, program] = await Promise.all([read('root/.flatpak-info'), read('cgroup'), read('environ'), read('cmdline'), readlink(`/proc/${pid}/exe`).catch(() => '')])
  const started = Object.fromEntries(surroundings.split('\0').filter(part => part.startsWith('GIO_LAUNCHED_')).map(part => part.split('=', 2)))
  // The desktop gives each program that it starts a group with its name, and what that program starts is in it too. So the number has to fit.
  const unit = group.replaceAll('\\x2d', '-')
  const id = /^name=(.+)$/m.exec(flatpak)?.[1]
    ?? (started['GIO_LAUNCHED_DESKTOP_FILE_PID'] === String(pid) ? basename(started['GIO_LAUNCHED_DESKTOP_FILE'] ?? '', '.desktop') : undefined)
    ?? new RegExp(`/app-(?:[a-z]+-)?([\\w.-]+?)-${pid}\\.scope`).exec(unit)?.[1] ?? ''
  const [first = '', second = ''] = line.split('\0')
  return { files: (INTERPRETERS.test(basename(first)) ? [basename(second)] : [basename(first), basename(program)]).filter(Boolean), id }
}

/** @param {NodeJS.ProcessEnv} [env] */
export function openApps(env = process.env) {
  /** @type {{ entries: Promise<Entry[]>, at: number } | undefined} */
  let kept
  /** @type {Map<string, string>} */
  const names = new Map()
  function entries() {
    if (kept === undefined || Date.now() - kept.at > KEEP_MS) { kept = { entries: readAll(env), at: Date.now() }; names.clear() }
    return kept.entries
  }
  return {
    /** What can be opened. @returns {Promise<string[]>} */
    listed: async () => (await entries()).filter(({ isListed }) => isListed).map(({ name }) => name),
    /**
     * The one name of a program, the same for its window and for what it says about itself.
     * @param {{ pid: number, windowClass?: string[], said?: string }} what
     */
    async nameOf({ pid, windowClass = [], said = '' }) {
      const all = await entries()
      const key = JSON.stringify([pid, windowClass, said])
      const old = names.get(key)
      if (old !== undefined) return old
      const { files, id } = await lookAt(pid)
      const same = (/** @type {string} */ a, /** @type {string} */ b) => a !== '' && a.toLowerCase() === b.toLowerCase()
      // One program may stand in the menu several times, such as once more for its settings. The plainest command is the program itself.
      const find = (/** @type {(entry: Entry) => boolean} */ fits) => all.filter(fits).sort((a, b) => Number(b.isListed) - Number(a.isListed) || a.command.length - b.command.length || a.id.length - b.id.length)[0]
      const commandOf = (/** @type {Entry} */ { command: [first = '', second = ''] }) => INTERPRETERS.test(basename(first)) ? basename(second) : basename(first)
      const entry = find(one => same(id, one.id))
        ?? find(one => windowClass.some(name => same(name, one.windowClass) || same(name, one.id)))
        ?? find(one => files.some(file => same(file, commandOf(one))))
        ?? find(one => [...windowClass, said].some(name => same(name, one.id) || same(name, one.id.split('.').at(-1) ?? '')))
      const name = entry?.name ?? (windowClass.at(-1) || said || files[0] || 'An unknown app')
      names.set(key, name)
      return name
    },
    /** @param {string} name */
    async start(name) {
      const entry = (await entries()).find(one => one.isListed && one.name === name)
      if (entry === undefined) throw new Error(`${name} isn't among the programs of this computer.`)
      const [program = '', ...args] = entry.command
      const child = spawn(program, args, { detached: true, stdio: 'ignore', cwd: homedir(), env: Object.fromEntries(Object.entries(env).filter(([key]) => !OURS.test(key))) })
      await new Promise((done, fail) => { child.once('spawn', done); child.once('error', () => { fail(new Error(`${name} can't be started.`)) }) })
      child.unref()
    },
  }
}
/** @typedef {ReturnType<typeof openApps>} Apps */

/** @param {string} program @param {NodeJS.ProcessEnv} [env] */
export const isInstalled = async (program, env = process.env) => (await Promise.all((env['PATH'] ?? '').split(delimiter).map(folder => access(join(folder, program)).then(() => true, () => false)))).includes(true)
