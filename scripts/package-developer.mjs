/** Package the tracked Developer server, Web app and Linux worker. No home data or installed dependency trees. */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..',import.meta.url))
const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
const build = git('rev-parse','--short','HEAD')
const out = resolve(process.argv[2]||'Nyx-Developer-Server.zip')
if (existsSync(out)) throw Error('Use a new output file.')
if (git('status','--porcelain','--untracked-files=normal')) throw Error('Package a clean local commit.')
execFileSync(process.execPath,['node_modules/typescript/bin/tsc','-b','tsconfig.build.json'],{cwd:root,stdio:'inherit'})
const temp = mkdtempSync(join(tmpdir(),'nyx-developer-package-'))
const name = 'Nyx-Developer-Server'
const dest = join(temp,name)
function include(from,to=from) {
  const file=join(root,from)
  if (!lstatSync(file).isFile()) throw Error('Expected a regular file in the bundle.')
  mkdirSync(dirname(join(dest,to)),{recursive:true})
  copyFileSync(file,join(dest,to))
}
try {
  for (const file of ['LICENSE','NOTICE','deploy/vps/entrypoint.sh','apps/desktop/scripts/developer.mjs']) include(file)
  include('docs/nyx-developer.md','QUICKSTART.md')
  for (const file of ['computer','desk','developer','project-checks','project-review','keys','link','messages','picture']) include('apps/desktop/src/computer/'+file+'.js')
  // Never depend on Electron or install anything when the headless worker starts.
  writeFileSync(join(dest,'apps/desktop/package.json'),JSON.stringify({type:'module',private:true}))
  for (const file of git('ls-files','-z','packages').split('\0').filter(Boolean)) {
    if (file.startsWith('packages/web/app/')) include(file)
    if (/^packages\/[^/]+\/src\/.+\.ts$/.test(file) && !file.endsWith('.d.ts')) {
      include(file.replace('/src/','/dist/').replace(/\.ts$/,'.js'))
    }
    if (!/^packages\/[^/]+\/package\.json$/.test(file)) continue
    include(file)
    const pkg = JSON.parse(readFileSync(join(root,file),'utf8'))
    for (const dep of Object.keys(pkg.dependencies||{})) {
      if (!/^@nyx-os\/[a-z-]+$/.test(dep)) throw Error('Unpackaged dependency '+dep)
      const path=join(dest,dirname(file),'node_modules',dep)
      mkdirSync(dirname(path),{recursive:true})
      symlinkSync('../../../'+dep.split('/')[1],path)
    }
  }
  writeFileSync(join(dest,'REVISION'),git('rev-parse','HEAD')+'\n')
  writeFileSync(join(dest,'packages/cli/DEVELOPER_BUILD'),build+'\n')
  mkdirSync(dirname(out),{recursive:true})
  execFileSync('zip',['-qry',out,name],{cwd:temp})
  console.log('Developer',build,out)
} finally { rmSync(temp,{recursive:true,force:true}) }
