/**
 * Builds the macOS app as a .dmg, one for Apple's own chips and one for Intel. It needs only tools that macOS brings.
 *
 * The app is signed without a name, because a real signature needs an Apple developer account. macOS therefore asks
 * the owner once whether to open it. The README says how.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { OUT, ROOT, VERSION, addNyx, unpackElectron } from './electron.js'

const run = (/** @type {string} */ program, /** @type {string[]} */ ...args) => execFileSync(program, args, { stdio: ['ignore', 'ignore', 'inherit'] })

const icons = join(OUT, 'nyx.iconset')
mkdirSync(icons, { recursive: true })
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    run('sips', '-z', String(size * scale), String(size * scale), join(ROOT, 'assets/icon-mac.png'), '--out', join(icons, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`))
  }
}
run('iconutil', '-c', 'icns', icons, '-o', join(OUT, 'nyx.icns'))

const built = []
for (const arch of ['x64', 'arm64']) {
  const disk = join(OUT, `disk-${arch}`)
  unpackElectron(disk, arch)
  for (const extra of ['LICENSE', 'LICENSES.chromium.html', 'version']) rmSync(join(disk, extra), { force: true })
  const app = join(disk, 'Nyx.app')
  renameSync(join(disk, 'Electron.app'), app)
  renameSync(join(app, 'Contents/MacOS/Electron'), join(app, 'Contents/MacOS/Nyx'))
  run('cp', join(OUT, 'nyx.icns'), join(app, 'Contents/Resources/electron.icns'))
  addNyx(join(app, 'Contents/Resources'))
  const words = {
    CFBundleName: 'Nyx',
    CFBundleDisplayName: 'Nyx',
    CFBundleExecutable: 'Nyx',
    CFBundleIdentifier: 'os.nyx.desktop',
    CFBundleShortVersionString: VERSION,
    CFBundleVersion: VERSION,
    NSMicrophoneUsageDescription: 'Nyx listens when you dictate or call her.',
  }
  for (const [name, value] of Object.entries(words)) run('plutil', '-replace', name, '-string', value, join(app, 'Contents/Info.plist'))
  // She never uses these, so macOS never needs to ask about them.
  for (const name of ['NSCameraUsageDescription', 'NSBluetoothAlwaysUsageDescription', 'NSBluetoothPeripheralUsageDescription']) {
    try { execFileSync('plutil', ['-remove', name, join(app, 'Contents/Info.plist')], { stdio: 'ignore' }) } catch { /* It wasn't there. */ }
  }
  run('codesign', '--force', '--deep', '--sign', '-', app)
  run('codesign', '--verify', '--deep', '--strict', app)
  symlinkSync('/Applications', join(disk, 'Applications'))
  const image = join(OUT, `nyx-desktop-${VERSION}-mac-${arch === 'arm64' ? 'apple-silicon' : 'intel'}.dmg`)
  run('hdiutil', 'create', '-volname', 'Nyx', '-srcfolder', disk, '-ov', '-format', 'UDZO', image)
  rmSync(disk, { recursive: true })
  built.push(image)
}
rmSync(icons, { recursive: true })
rmSync(join(OUT, 'nyx.icns'))
console.log(`Built:\n${built.join('\n')}`)
