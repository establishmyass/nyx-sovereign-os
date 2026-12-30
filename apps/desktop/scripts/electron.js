/** What the packages for all systems share. */

import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const OUT = join(ROOT, 'out')
const { version, description: DESCRIPTION } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const build = process.env.NYX_BUILD_ID
if (build && !/^[a-z0-9]{1,40}$/.test(build)) throw Error('Invalid build id')
export const VERSION = build ? version + '-developer.' + build : version
export { DESCRIPTION }

/**
 * Put Electron into `folder`. Its own step fetches it from its GitHub releases, if it isn't here yet, and checks it
 * against the package's checksums.
 * @param {string} folder @param {string} arch
 */
export function unpackElectron(folder, arch = process.arch) {
  const electron = join(ROOT, 'node_modules/electron')
  if (arch !== process.arch) rmSync(join(electron, 'dist'), { recursive: true, force: true })
  execFileSync(process.execPath, [join(electron, 'install.js')], { stdio: 'inherit', env: { ...process.env, npm_config_arch: arch } })
  mkdirSync(folder, { recursive: true })
  cpSync(join(electron, 'dist'), folder, { recursive: true, verbatimSymlinks: true })
  // The next one to ask gets the one for this computer again.
  if (arch !== process.arch) rmSync(join(electron, 'dist'), { recursive: true, force: true })
}

/** Put Nyx's own files into Electron's `resources` folder. @param {string} resources */
export function addNyx(resources) {
  rmSync(join(resources, 'default_app.asar'), { force: true })
  for (const path of ['package.json', 'src', 'assets']) cpSync(join(ROOT, path), join(resources, 'app', path), { recursive: true })
  if (build) {
    const file = join(resources, 'app', 'package.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), name: 'nyx-developer', productName: 'Nyx Developer', version: VERSION }))
  }
}
