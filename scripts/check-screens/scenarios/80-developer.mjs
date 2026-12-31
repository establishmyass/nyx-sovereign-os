import assert from 'node:assert/strict'
import { pair, connectComputer } from '../../../apps/desktop/src/computer/computer.js'
import { grantProject } from '../../../apps/desktop/src/computer/developer.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'

export const title = 'Project jobs keep one ID across phone, conversation, replacement and server restart'

export default async function ({ page, home, until, api, answer, restart }) {
  const switches = (await api('/api/abilities')).abilities.filter(a => ['coding-agents','computer-use'].includes(a.id))
  for (const {id} of switches) await api('/api/abilities',{id,isOn:true})
  const {code} = await api('/api/computers/pair',{})
  const identity = await pair(home,code,'developer-80')
  const calls = []
  const grant = grantProject({name:'nyx-core',base:'a'.repeat(40)},5,async (_p,what,signal,report,prior)=>{
    calls.push(what)
    report({review:{draft:'passed',failed:[],outcome:'unchanged'}})
    if (calls.length===3) assert.equal(prior.patch.toString(),'Android test fixture')
    if (calls.length===4) {
      report({areas:['server','web'],checks:{build:{before:'passed',after:'passed'},web:{before:'passed',after:'passed'},
        vitest:{before:'passed',after:'passed',beforeCount:22,afterCount:23}},before:'passed',after:'passed',diff:'server.ts | +8 -2'})
      return {patch:Buffer.from('Server and Web test fixture')}
    }
    report({state:'editing',before:'failed'})
    if (calls.length===1) await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    report({areas:['android'],checks:{android:{before:'failed',after:'passed'}},after:'passed',note:'1 file changed',diff:'Address.java | +2 -1'})
    return {apk:Buffer.alloc(650000,1),patch:Buffer.from('Android test fixture')}
  })
  const computer=connectComputer({driver:new StandinDriver(),server:home,platform:'linux',...identity,developer:grant.answer})
  const read=async()=> (await api('/api/developer')).jobs.find(j=>j.project.node===identity.id)
  try {
    await until('Linux grant available',async()=> (await api('/api/developer?projects=1')).projects.some(p=>p.grant===grant.grant))
    await page.size('phone')
    await page.open('/?lang=zh')
    await page.press('项目任务')
    await page.sees('选择电脑和项目')
    await page.fill('工作位置',grant.grant)
    await page.fill('项目指令','修复 Android 下载页链接')
    await page.shot('80-project')
    await page.press('开始任务')
    await until('Worker started', async()=> (await read())?.status==='editing',30)
    const {id}=await read()
    answer(/构建期间能聊天吗/,{content:'当然，开发任务会继续。'})
    await page.write('构建期间能聊天吗？')
    await page.sees('当然，开发任务会继续。',30)
    await page.shot('80-conversation')
    await page.send('Page.navigate', {url:'about:blank'})
    await until('Phone app closed before server restart',()=>page.run("location.href === 'about:blank'"))
    await restart()
    await until('Returned to project',async()=> (await api('/api/developer?projects=1')).projects.length>0,30)
    await page.size('desktop')
    await page.open('/?lang=en')
    await page.press('nyx-core ·')
    await page.press('Edit instructions')
    await page.fill('Project instructions','Handle download anchors and test the change')
    await page.press('Stop and restart')
    await until('Revised APK received', async()=> (await read())?.status==='done',30)
    assert.equal((await read()).id,id)
    assert.equal((await read()).revision,2)
    assert.deepEqual(calls,['修复 Android 下载页链接','Handle download anchors and test the change'])
    await page.press('nyx-core ·')
    await page.sees('last 4 patches')
    await page.sees('Test APK')
    await page.sees('Receipt')
    await page.shot('80-receipt')
    await page.press('Review patch')
    await page.sees('Android test fixture')
    await page.press('Close')
    await page.press('Request changes')
    await page.fill('Project instructions','Keep this patch and add another address test')
    await page.press('Send feedback')
    await until('Feedback is a new receipt with the first as parent',async()=>{
      const next=await read()
      return next?.status==='done' && next.parent?.id===id && next.id!==id
    },30)
    await page.open('/?lang=zh')
    await page.press('nyx-core ·')
    await page.sees('选择电脑和项目')
    await page.fill('工作位置',grant.grant)
    await page.fill('项目指令','在 Web 端显示服务器版本')
    await page.press('开始任务')
    await until('Only a patch for web changes',async()=>{
      const next=await read()
      return next?.status==='done' && next.files.length===1 && next.files[0].kind==='patch'
    },30)
    await page.open('/?lang=zh')
    await page.press('nyx-core ·')
    await page.sees('检查详情')
    await page.sees('验收回执')
    const job=await read()
    const downloaded=await page.run(`(async()=>{
      const link=document.querySelector('dialog[open] a[download="Nyx-Developer-receipt.json"]')
      const response=await fetch(link.href,{cache:'no-store'})
      return {receipt:await response.json(),type:response.headers.get('Content-Type'),
        cache:response.headers.get('Cache-Control'),disposition:response.headers.get('Content-Disposition')}
    })()`)
    assert.equal(downloaded.type,'application/json')
    assert.equal(downloaded.cache,'no-store')
    assert.match(downloaded.disposition,/Nyx-Developer-receipt\.json/)
    assert.equal(downloaded.receipt.id,job.id)
    assert.deepEqual(downloaded.receipt.files,job.files)
    assert.equal(downloaded.receipt.checks.vitest.afterCount,23)
    for(const k of ['prompt','note','diff','owner','project','grant','node','key']) assert(!(k in downloaded.receipt))
    await page.sees('最近 4 份补丁')
    await page.shot('80-workspace')
    await page.press('继续修改')
    await page.fill('项目指令','保留这条尚未发送的意见')
    assert.equal(await page.run(`document.querySelector('dialog[open] button[type=submit]').disabled`),false)
    grant.revoke()
    await page.press('刷新')
    await page.sees('暂时无法确认原授权')
    const card = await page.run(`(() => {
      const article = document.querySelector('dialog[open] article')
      return {
        text:article.textContent,
        buttons:[...article.querySelectorAll('button')].map(b=>b.textContent),
        downloads:[...article.querySelectorAll('a')].map(a=>a.download),
        disabled:document.querySelector('dialog[open] button[type=submit]').disabled,
        draft:document.querySelector('dialog[open] textarea').value
      }
    })()`)
    assert.match(card.text,/重新授权无法恢复旧缓存/)
    assert.match(card.text,/下载并审阅补丁/)
    assert(!card.buttons.includes('继续修改'))
    assert(card.buttons.includes('审阅补丁'))
    assert(card.downloads.includes('Nyx-Developer.patch'))
    assert(card.downloads.includes('Nyx-Developer-receipt.json'))
    assert(card.disabled)
    assert.equal(card.draft,'保留这条尚未发送的意见')
    await page.press('关闭')
  } finally {
    grant.revoke()
    await computer.close()
    await api('/api/computers/remove',{id:identity.id})
    for (const {id,isOn} of switches) await api('/api/abilities',{id,isOn})
    await page.open('/?lang=en')
  }
}
