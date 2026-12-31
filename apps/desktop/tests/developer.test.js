import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { setImmediate as settle } from 'node:timers/promises'
import { grantProject, projectOf } from '../src/computer/developer.js'
import { checkPlan, resumablePaths, stepsFor, testCount } from '../src/computer/project-checks.js'
import { execFileSync } from 'node:child_process'

test('opening and closing Developer at login leaves the release startup item untouched', async t => {
  const old = process.env.XDG_CONFIG_HOME
  const dir = mkdtempSync(join(tmpdir(),'nyx-autostart-'))
  t.after(()=>{
    if (old === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = old
    rmSync(dir,{recursive:true,force:true})
  })
  process.env.XDG_CONFIG_HOME = dir
  const { setAutostart } = await import('../src/autostart.js?isolation')
  setAutostart(true,['/apps/nyx'])
  const release = join(dir,'autostart','nyx-desktop.desktop')
  const before = readFileSync(release,'utf8')
  setAutostart(true,['/apps/nyx-developer'],true)
  const dev = join(dir,'autostart','nyx-developer.desktop')
  assert.match(readFileSync(dev,'utf8'),/Name=Nyx Developer/)
  setAutostart(false,[],true)
  assert.equal(existsSync(dev),false)
  assert.equal(readFileSync(release,'utf8'),before)
})

const project={name:'nyx',base:'a'.repeat(40)}
const output={apk:Buffer.from('apk'),patch:Buffer.from('patch')}
test('a grant accepts one committed project, one job at a time and no replay',async t=>{
  let starts=0
  const link=grantProject(project,1,async p=>{assert.equal(p,project);starts++;return output})
  t.after(link.revoke)
  const start={op:'start',id:randomUUID(),revision:1,prompt:'edit',grant:link.grant}
  assert.equal((await link.answer({...start,grant:randomUUID()})).state,'unknown')
  assert.equal(starts,0)
  await link.answer(start)
  await settle()
  assert.equal((await link.answer(start)).state,'done')
  assert.equal((await link.answer({...start,op:'read',kind:'patch',offset:0})).data,output.patch.toString('base64'))
  assert.equal(starts,1)
  await link.answer({...start,op:'stop'})
  await link.answer(start)
  assert.equal(starts,1)
  link.revoke()
  assert.equal((await link.answer({op:'list'})).state,'unknown')
})
test('replacement and local revocation abort the current worker and invalidate downloads',async t=>{
  const signals=[]
  const link=grantProject(project,1,async (_p,_q,signal)=>{
    signals.push(signal)
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    return output
  })
  t.after(link.revoke)
  const start={op:'start',id:randomUUID(),revision:1,prompt:'edit',grant:link.grant}
  await link.answer(start)
  await settle()
  assert.equal((await link.answer({...start,id:randomUUID()})).state,'unknown')
  await link.answer({...start,revision:2,prompt:'instead'})
  await settle()
  assert.deepEqual(signals.map(s=>s.aborted),[true,false])
  assert.equal((await link.answer(start)).state,'unknown')
  await link.answer({...start,op:'stop'})
  assert.equal(signals[1].aborted,false)
  link.revoke()
  assert.equal(signals[1].aborted,true)
  assert.equal((await link.answer({...start,revision:2,op:'poll'})).state,'unknown')
})
test('a stop reaching the computer before dispatch also prevents execution',async t=>{
  let started=false
  const link=grantProject(project,1,async()=>{started=true;return output})
  t.after(link.revoke)
  const q={id:randomUUID(),revision:1,prompt:'edit',grant:link.grant}
  await link.answer({...q,op:'stop'})
  await link.answer({...q,op:'start'})
  await settle()
  assert.equal(started,false)
  assert.throws(()=>grantProject(project,0))
  assert.throws(()=>grantProject(project,61))
})

test('scope follows edited paths, including a task touching several components',()=>{
  const plan=checkPlan(['packages/cli/src/bin.ts','packages/agent/src/turn/index.ts',
    'packages/web/app/js/chat.js','apps/desktop/src/address.js','apps/android/src/test/x/FilesTest.java',
    'sidecars/egress/settings.go','docs/nyx-developer.md'])
  assert.deepEqual(plan.areas,['android','core','desktop','docs','go','server','web'])
  const checks=stepsFor(plan,'.')
  assert.deepEqual(checks.map(s=>s.name),['syntax','build','web','vitest','desktop-types','desktop-tests','go','android'])
  assert.equal(checks.find(s=>s.name==='vitest').args.includes('packages/agent/tests/'),true)
  assert.deepEqual(stepsFor(checkPlan(['packages/web/src/developer.ts']),'.').map(c=>c.name),['build','web','vitest'])
  const ui=checkPlan(['apps/android/src/androidTest/java/os/nyx/android/UpgradeTest.java','apps/android/src/main/res/raw/bridge.js'])
  assert.deepEqual(stepsFor(ui,'.').map(c=>c.name),['syntax','android'])
  assert.deepEqual(stepsFor(ui,'.').at(-1).args,['assembleReleaseAndroidTest'])
  assert.deepEqual(checkPlan(['packages/web/app-files.d.ts','apps/desktop/assets/trayTemplate@2x.png']).areas,['desktop','web'])
  assert.equal(testCount('desktop-tests','\n# pass 28\n'),28)
  assert.equal(testCount('vitest','Tests  145 passed (145)'),145)
})
test('a grant never accepts instructions to edit dependency manifests, release keys or paths outside source',()=>{
  for (const path of ['.github/workflows/ci.yml','packages/web/package.json','apps/android/build.gradle',
    'scripts/release.sh','apps/desktop/src/.env','apps/desktop/src/../../config.js','apps/android/src/main/token.p12',
    'packages/new/src/.git/config.ts','packages/web/src/node_modules/plugin.ts','apps/desktop/tests/invalid\nname.js','deploy/vps/.env']) {
    assert.throws(()=>checkPlan([path]),path)
  }
})
test('a Nyx commit without Android can use a workspace grant on Linux',{skip:process.platform!=='linux'},t=>{
  const dir=mkdtempSync(join(tmpdir(),'nyx-root-'))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  const git=(...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{cwd:dir})
  git('init','-q')
  for(const name of ['web','agent']){
    mkdirSync(join(dir,'packages',name),{recursive:true})
    writeFileSync(join(dir,'packages',name,'package.json'),'{}')
  }
  writeFileSync(join(dir,'tsconfig.build.json'),'{}')
  git('add','.')
  git('-c','user.name=Test','-c','user.email=test@localhost','commit','-qm','snapshot')
  assert.deepEqual(projectOf(dir).packages,['agent','web'])
})
test('a fifth patch evicts the oldest parent but keeps the latest available',async t=>{
  const seen=[]
  const link=grantProject(project,1,async (_p,prompt,_signal,_report,prior)=>{
    seen.push(prior?.patch.toString())
    return {patch:Buffer.from(prompt)}
  })
  t.after(link.revoke)
  const run=async (prompt,parent)=>{
    const q={op:'start',grant:link.grant,id:randomUUID(),revision:1,prompt,parent}
    await link.answer(q)
    await settle()
    return {id:q.id,revision:q.revision,result:await link.answer({...q,op:'poll'})}
  }
  const parents=[]
  for(let i=1;i<=5;i++){
    const {id,revision,result}=await run('change '+i)
    assert.equal(result.state,'done')
    parents.push({id,revision,sha256:result.files[0].sha256})
  }
  assert.equal(seen.length,5)
  assert.equal((await run('evicted',parents[0])).result.state,'failed')
  assert.equal(seen.length,5)
  assert.deepEqual((await link.answer({op:'list'})).reviews,parents.slice(1).map(p=>p.id))
  assert.equal((await run('revise',parents[4])).result.state,'done')
  assert.equal(seen.at(-1),'change 5')
})

test('the original worker reuses a reviewed patch only by exact receipt on the same grant',async t=>{
  const seen=[]
  const link=grantProject(project,1,async (_p,_prompt,_signal,_report,prior)=>{
    seen.push(prior?.patch.toString())
    return {patch:Buffer.from('change '+seen.length)}
  })
  t.after(link.revoke)
  const q={op:'start',grant:link.grant,id:randomUUID(),revision:1,prompt:'first'}
  await link.answer(q)
  await settle()
  const parent={id:q.id,revision:1,sha256:createHash('sha256').update('change 1').digest('hex')}
  const second={...q,id:randomUUID(),parent}
  assert.deepEqual((await link.answer({op:'list'})).reviews,[q.id])
  for(const bad of [{id:randomUUID()},{revision:5},{sha256:'a'.repeat(64)}]){
    const incorrect={...second,id:randomUUID(),parent:{...parent,...bad}}
    await link.answer(incorrect)
    await settle()
    assert.equal((await link.answer({...incorrect,op:'poll'})).state,'failed')
  }
  await link.answer(second)
  await settle()
  assert.deepEqual(seen,[undefined,'change 1'])
  assert.deepEqual((await link.answer({...second,op:'poll'})).files.map(f=>f.kind),['patch'])
  assert.equal((await link.answer({...second,op:'read',kind:'apk',offset:0})).data,undefined)
  link.revoke()
  assert.equal((await link.answer({op:'list'})).state,'unknown')
})

test('offline tool patches check inline JavaScript without executing the document', t=>{
  const folder=mkdtempSync(join(tmpdir(),'nyx-utility-'))
  t.after(()=>rmSync(folder,{recursive:true,force:true}))
  const file='tools/forecast/index.html'
  mkdirSync(join(folder,'tools/forecast'),{recursive:true})
  const plan=checkPlan([file,'tools/forecast/view.css'])
  const step=stepsFor(plan,folder)[0]
  assert.deepEqual(plan.areas,['tools'])
  assert.equal(step.name,'syntax')
  writeFileSync(join(folder,file),'<script>throw new Error("do not execute")</script>')
  const run=()=>execFileSync(process.execPath,step.args,{cwd:folder,stdio:'pipe'})
  run()
  writeFileSync(join(folder,file),'<script type="module">const x=</script>')
  assert.throws(run)
  assert.throws(()=>checkPlan(['tools/new/secret.cmd']),/Review scope: tools\/new\/secret\.cmd/)
  assert.throws(()=>checkPlan(['tools/new/credentials.json']),/Protected/)
})
test('a mixed scope rejection retains only eligible source for review under the same grant', () => {
  const source=['scripts/report/report.test.mjs','tools/report/example.spec.js','docs/choice.md','packages/agent/src/item.ts']
  const files=['package.json','reports/rendered.html',...source,'packages/unknown/src/index.ts','tools/.env','scripts/credentials.mjs']
  assert.throws(()=>checkPlan(files),/Unsupported path.*package.json/)
  assert.deepEqual(resumablePaths(files,['agent']),source)
  assert.deepEqual(resumablePaths(Array(501).fill('docs/choice.md'),[]),[])
  assert.throws(()=>checkPlan(['tools/report/a.test.json']),/Unsupported path/)
})
test('read-only investigation produces a report, never a review base or a fake patch',async t=>{
  const link=grantProject({name:'example',base:'b'.repeat(40)},1,async()=>({report:'Evidence: docs/intro.md line 3.'}))
  t.after(link.revoke)
  const q={op:'start',id:randomUUID(),revision:1,prompt:'investigate',grant:link.grant,mode:'inspect'}
  await link.answer(q)
  await settle()
  assert.equal((await link.answer({...q,op:'poll'})).state,'report')
  assert.deepEqual((await link.answer({op:'list'})).reviews,[])
  assert.equal((await link.answer({...q,op:'read',kind:'patch',offset:0})).data,undefined)
})
