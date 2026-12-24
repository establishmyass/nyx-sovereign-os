/**
 * Builds the Linux app: a .deb for Debian and Ubuntu, and a .tar.gz for the others.
 * It needs only `dpkg-deb` and `tar`, and no further packages. Usage: pnpm package
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const out = join(root, 'out')
const { version, description } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const arch = /** @type {Record<string, string>} */ ({ x64: 'amd64', arm64: 'arm64' })[process.arch]
if (process.platform !== 'linux' || arch === undefined) throw new Error('This builds the Linux app, on Linux with x64 or arm64.')

const electron = join(root, 'node_modules/electron')
// Fetches Electron from its GitHub releases, if it isn't here yet, and checks it against the package's checksums.
execFileSync(process.execPath, [join(electron, 'install.js')], { stdio: 'inherit' })

rmSync(out, { recursive: true, force: true })
const tree = join(out, 'deb')
const app = join(tree, 'opt/Nyx')
mkdirSync(app, { recursive: true })
cpSync(join(electron, 'dist'), app, { recursive: true, verbatimSymlinks: true })
renameSync(join(app, 'electron'), join(app, 'nyx-desktop'))
rmSync(join(app, 'resources/default_app.asar'), { force: true })
for (const path of ['package.json', 'src', 'assets']) cpSync(join(root, path), join(app, 'resources/app', path), { recursive: true })

const desktopEntry = (/** @type {string} */ command) => `[Desktop Entry]
Type=Application
Name=Nyx
Comment=${description}
Exec=${command} %U
Icon=nyx-desktop
Terminal=false
Categories=Utility;Network;Chat;
StartupWMClass=Nyx
Actions=new;

[Desktop Action new]
Name=Show or hide Nyx
Exec=${command} --toggle
`

// For the other distributions: unpack it anywhere and start nyx-desktop.
const archive = join(out, `nyx-desktop-${version}-linux-${arch}.tar.gz`)
execFileSync('tar', ['--owner=0', '--group=0', '-C', join(tree, 'opt'), '-czf', archive, 'Nyx'])

const file = (/** @type {string} */ path, /** @type {string} */ content, mode = 0o644) => {
  mkdirSync(join(tree, path, '..'), { recursive: true })
  writeFileSync(join(tree, path), content, { mode })
}
file('usr/share/applications/nyx-desktop.desktop', desktopEntry('/usr/bin/nyx-desktop'))
file('usr/bin/nyx-desktop', '#!/bin/sh\nexec /opt/Nyx/nyx-desktop "$@"\n', 0o755)
mkdirSync(join(tree, 'usr/share/icons/hicolor/512x512/apps'), { recursive: true })
cpSync(join(root, 'assets/icon.png'), join(tree, 'usr/share/icons/hicolor/512x512/apps/nyx-desktop.png'))
file('usr/share/doc/nyx-desktop/copyright', readFileSync(join(root, '../../LICENSE'), 'utf8'))
const size = Number(execFileSync('du', ['-sk', tree], { encoding: 'utf8' }).split('\t')[0])
file('DEBIAN/control', `Package: nyx-desktop
Version: ${version}
Architecture: ${arch}
Maintainer: Nyx OS <noreply@nyx-os.invalid>
Installed-Size: ${size}
Depends: libgtk-3-0t64 | libgtk-3-0, libnss3, libnotify4, libxss1, libxtst6, libatspi2.0-0t64 | libatspi2.0-0, libasound2t64 | libasound2, libsecret-1-0, libuuid1, xdg-utils
Recommends: libayatana-appindicator3-1, speech-dispatcher
Section: utils
Priority: optional
Description: ${description}
`)
// Chromium keeps web pages away from the computer with this helper, which has to belong to root. dpkg-deb sets the owner.
chmodSync(join(app, 'chrome-sandbox'), 0o4755)
const deb = join(out, `nyx-desktop-${version}-linux-${arch}.deb`)
execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '-z1', '--build', tree, deb], { stdio: 'inherit' })
rmSync(tree, { recursive: true })
if (!existsSync(deb) || !existsSync(archive)) throw new Error('The packages are missing.')
console.log(`Built:\n${deb}\n${archive}`)
