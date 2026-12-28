/** A simulated HTTP 502 after both outputs exist. Actual CLI services, ledger and workspace.
 * Set NYX_TEST_REAL_TIMER=1 to include the real 60s backoff and normal 30s scheduler. */
import { test } from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { fixture } from './post-write-fixture.mjs'

async function run(t,cap,automatic=false) {
  const dir=mkdtempSync(join(tmpdir(),'nyx-post-write-'))
  const trial=fixture(t.mock,dir,cap)
  t.after(async()=>{
    await trial.close()
    rmSync(dir,{force:true,recursive:true})
  })
  const point=await trial.begin()
  await trial.close()
  t.diagnostic(JSON.stringify(await trial.resume(point,automatic)))
}

for(const cap of [0.70,1]) {
  test('after 502 both files survive a restart, with original budget '+cap, t=>run(t,cap))
  if (process.env.NYX_TEST_REAL_TIMER==='1') test('normal polling following 502 with original budget '+cap,t=>run(t,cap,true))
}
