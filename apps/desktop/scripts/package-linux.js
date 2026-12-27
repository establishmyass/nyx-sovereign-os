/**
 * Builds the Linux app: a .deb for Debian and Ubuntu, and a .tar.gz for the others.
 * It needs only `dpkg-deb` and `tar`, and no further packages.
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DESCRIPTION, OUT, ROOT, VERSION, addNyx, unpackElectron } from './electron.js'

// Public install files must also work for non-root users when built under umask 077.
process.umask(0o022)
const arch = /** @type {Record<string, string>} */ ({ x64: 'amd64', arm64: 'arm64' })[process.arch]
if (arch === undefined) throw new Error('This builds the Linux app on a computer with x64 or arm64.')

const tree = join(OUT, 'deb')
const app = join(tree, 'opt/Nyx')
unpackElectron(app)
renameSync(join(app, 'electron'), join(app, 'nyx-desktop'))
addNyx(join(app, 'resources'))
const resources = join(app, 'resources', 'app')
for (const entry of readdirSync(resources, { recursive: true, withFileTypes: true })) {
  if (entry.isFile() || entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644)
}

const desktopEntry = (/** @type {string} */ command) => `[Desktop Entry]
Type=Application
Name=Nyx
Comment=${DESCRIPTION}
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
const archive = join(OUT, `nyx-desktop-${VERSION}-linux-${arch}.tar.gz`)
execFileSync('tar', ['--owner=0', '--group=0', '-C', join(tree, 'opt'), '-czf', archive, 'Nyx'])

const file = (/** @type {string} */ path, /** @type {string | Uint8Array} */ content, mode = 0o644) => {
  mkdirSync(join(tree, path, '..'), { recursive: true })
  writeFileSync(join(tree, path), content, { mode })
}
file('usr/share/applications/nyx-desktop.desktop', desktopEntry('/usr/bin/nyx-desktop'))
file('usr/bin/nyx-desktop', '#!/bin/sh\nexec /opt/Nyx/nyx-desktop "$@"\n', 0o755)
mkdirSync(join(tree, 'usr/share/icons/hicolor/512x512/apps'), { recursive: true })
file('usr/share/icons/hicolor/512x512/apps/nyx-desktop.png', readFileSync(join(ROOT, 'assets/icon.png')))
file('usr/share/doc/nyx-desktop/copyright', readFileSync(join(ROOT, '../../LICENSE'), 'utf8'))
const size = Number(execFileSync('du', ['-sk', tree], { encoding: 'utf8' }).split('\t')[0])
file('DEBIAN/control', `Package: nyx-desktop
Version: ${VERSION}
Architecture: ${arch}
Maintainer: Nyx OS <noreply@nyx-os.invalid>
Installed-Size: ${size}
Depends: libgtk-3-0t64 | libgtk-3-0, libnss3, libnotify4, libxss1, libxtst6, libatspi2.0-0t64 | libatspi2.0-0, libasound2t64 | libasound2, libsecret-1-0, libuuid1, xdg-utils
Recommends: at-spi2-core, libayatana-appindicator3-1, speech-dispatcher
Section: utils
Priority: optional
Description: ${DESCRIPTION}
`)
// Chromium keeps web pages away from the computer with this helper, which has to belong to root. dpkg-deb sets the owner.
chmodSync(join(app, 'chrome-sandbox'), 0o4755)
const deb = join(OUT, `nyx-desktop-${VERSION}-linux-${arch}.deb`)
execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '-z1', '--build', tree, deb], { stdio: 'inherit' })
rmSync(tree, { recursive: true })
if (!existsSync(deb) || !existsSync(archive)) throw new Error('The packages are missing.')
console.log(`Built:\n${deb}\n${archive}`)
