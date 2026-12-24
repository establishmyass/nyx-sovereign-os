/**
 * Builds the Windows app: a setup program for one user, without administrator rights, and a .zip to unpack anywhere.
 * It needs Inno Setup 6 (https://jrsoftware.org/isinfo.php) and the `tar` that Windows brings.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NtExecutable, NtExecutableResource, Data, Resource } from 'resedit'
import { DESCRIPTION, OUT, ROOT, VERSION, addNyx, unpackElectron } from './electron.js'

const app = join(OUT, 'Nyx')
unpackElectron(app)
addNyx(join(app, 'resources'))

// Give the program her name and face, for the taskbar, the task manager and the questions of Windows.
const program = NtExecutable.from(readFileSync(join(app, 'electron.exe')), { ignoreCert: true })
const resources = NtExecutableResource.from(program)
const [group] = Resource.IconGroupEntry.fromEntries(resources.entries)
const icon = Data.IconFile.from(readFileSync(join(ROOT, 'assets/icon.ico')))
Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group?.id ?? 1, group?.lang ?? 1033, icon.icons.map(item => item.data))
const [info] = Resource.VersionInfo.fromEntries(resources.entries)
if (info === undefined) throw new Error('Electron has no version information to change.')
const [language] = info.getAllLanguagesForStringValues()
if (language === undefined) throw new Error('Electron has no names to change.')
info.setFileVersion(VERSION)
info.setProductVersion(VERSION)
info.setStringValues(language, {
  ProductName: 'Nyx', FileDescription: 'Nyx', InternalName: 'Nyx', OriginalFilename: 'Nyx.exe', CompanyName: 'Nyx OS', LegalCopyright: '',
})
info.outputToResourceEntries(resources.entries)
resources.outputResource(program)
writeFileSync(join(app, 'Nyx.exe'), Buffer.from(program.generate()))
rmSync(join(app, 'electron.exe'))

const zip = join(OUT, `nyx-desktop-${VERSION}-windows-${process.arch}.zip`)
execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/tar.exe'), ['-a', '-c', '-f', zip, '-C', OUT, 'Nyx'])

const compiler = [process.env.INNO_SETUP, `${process.env['ProgramFiles(x86)']}\\Inno Setup 6\\ISCC.exe`, `${process.env.ProgramFiles}\\Inno Setup 6\\ISCC.exe`, `${process.env.LOCALAPPDATA}\\Programs\\Inno Setup 6\\ISCC.exe`]
  .find(path => path !== undefined && existsSync(path))
if (compiler === undefined) throw new Error('Install Inno Setup 6 first. It makes the setup program.')
const setup = `nyx-desktop-${VERSION}-windows-${process.arch}-setup`
execFileSync(compiler, ['/Qp', `/DVersion=${VERSION}`, `/DDescription=${DESCRIPTION}`, `/DAppFolder=${app}`, `/DOutput=${OUT}`, `/DSetupName=${setup}`,
  `/DArch=${process.arch === 'arm64' ? 'arm64' : 'x64compatible'}`, join(ROOT, 'scripts/windows.iss')], { stdio: 'inherit' })
rmSync(app, { recursive: true })
if (!existsSync(join(OUT, `${setup}.exe`)) || !existsSync(zip)) throw new Error('The packages are missing.')
console.log(`Built:\n${join(OUT, `${setup}.exe`)}\n${zip}`)
