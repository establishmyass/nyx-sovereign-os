// Build a fresh production tree. Keep only local workspace links and the files Node actually loads.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

const out = process.argv[2]
if (!out || existsSync(out)) throw new Error('Use a new directory for the runtime tree.')
// Only public runtime assets go here. Directories must be traversable by the service user
// even when root built the tree with umask 077. This process exits immediately after staging.
process.umask(0o022)
const copy = file => {
  const target = join(out, file)
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(file, target)
  // Build contexts may use umask 077. The runtime UID needs read access to these public assets.
  chmodSync(target, file.endsWith('.sh') ? 0o755 : 0o644)
}
for (const file of ['LICENSE', 'NOTICE', 'deploy/vps/entrypoint.sh']) copy(file)
if (existsSync('deploy/vps/.release')) copy('deploy/vps/.release')
for (const name of readdirSync('packages')) {
  const pkg = join('packages', name)
  const manifest = join(pkg, 'package.json')
  copy(manifest)
  const { dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'))
  for (const dep of Object.keys(dependencies)) {
    if (!/^@nyx-os\/[a-z-]+$/.test(dep)) throw new Error('Unexpected dependency ' + dep)
    const scope = join(out, pkg, 'node_modules/@nyx-os')
    mkdirSync(scope, { recursive: true })
    const target = dep.slice('@nyx-os/'.length)
    symlinkSync('../../../' + target, join(scope, target), 'dir')
  }
  const dist = join(pkg, 'dist')
  for (const file of readdirSync(dist, { recursive: true })) if (file.endsWith('.js')) copy(join(dist, file))
}
const web = 'packages/web/app'
for (const entry of readdirSync(web, { recursive: true, withFileTypes: true })) {
  if (entry.isFile()) copy(join(entry.parentPath, entry.name))
}
