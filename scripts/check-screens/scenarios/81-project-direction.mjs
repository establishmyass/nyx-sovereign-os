import assert from 'node:assert/strict'
import { pair, connectComputer } from '../../../apps/desktop/src/computer/computer.js'
import { grantProject } from '../../../apps/desktop/src/computer/developer.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'

export const title = 'Direct Nyx from the phone, resume its draft, stop independently and keep the chat draft'

export default async function ({ page, home, until, api }) {
  const switches = (await api('/api/abilities')).abilities.filter(a => ['coding-agents','computer-use'].includes(a.id))
  for(const {id} of switches) await api('/api/abilities',{id,isOn:true})
  const {code}=await api('/api/computers/pair',{})
  const identity=await pair(home,code,'developer-81')
  const runs=[]
  const grant=grantProject({name:'nyx-dev',base:'b'.repeat(40)},5,async (_p,what,signal,report,prior,{mode,remember})=>{
    runs.push({what,mode,prior:prior?.patch.toString()})
    remember(Buffer.from('working draft'))
    if (mode==='auto') {
      report({state:'reviewing',review:{draft:'passed',failed:[],outcome:'running'},areas:['core'],
        checks:{recall:{before:'failed',after:'passed',beforeMs:1200,afterMs:800}}})
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    }
    report({before:'passed',after:'passed',areas:['docs'],checks:{syntax:{before:'passed',after:'passed'}}})
    return {patch:Buffer.from('review this draft')}
  })
  const computer=connectComputer({driver:new StandinDriver(),server:home,platform:'linux',...identity,developer:grant.answer})
  const read=async()=>(await api('/api/developer')).jobs.find(j=>j.project.node===identity.id)
  try {
    await until('New grant',async()=> (await api('/api/developer?projects=1')).projects.some(p=>p.grant===grant.grant))
    await page.size('phone')
    await page.open('/?lang=zh')
    const draft='这条是我的聊天草稿'
    await page.run(`(()=>{const x=document.querySelector('.composer textarea');x.value='${draft}';x.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await until('Project launcher',()=>page.run("!!document.querySelector('.dev-launch:not([hidden])')"))
    await page.run("document.querySelector('.dev-launch').click()")
    await page.fill('工作位置',grant.grant)
    await page.fill('项目指令','让搜索找到最相关的记录')
    await page.sees('最多调用两次')
    await page.shot('81-mode')
    await page.press('开始任务')
    await until('Review running',async()=> (await read())?.status==='reviewing',30)
    await page.sees('Nyx 正在独立复查',30)
    await page.press('nyx-dev ·')
    await page.sees('任务正在后台进行')
    assert.equal(await page.run("document.querySelector('dialog[open] form').hidden"),true)
    await page.press('补充要求')
    await page.fill('项目指令','也要覆盖混合中英文的情况')
    await page.shot('81-guide')
    await page.press('补充并继续')
    await until('Revised draft resumed',async()=> (await read())?.continued===true,30)
    assert.equal(runs[1].prior,'working draft')
    assert.equal(runs[1].what,'让搜索找到最相关的记录\n\n也要覆盖混合中英文的情况')
    await page.sees('停止任务')
    await page.shot('81-stop')
    await page.press('停止任务')
    await until('Stop acknowledged',async()=> (await read())?.status==='stopped',30)
    assert.equal(await page.run('document.querySelector(".composer textarea").value'),draft)
    await page.size('desktop')
    await page.open('/?lang=en')
    await page.press('nyx-dev ·')
    await page.fill('Work in',grant.grant)
    await page.fill('How to work','together')
    await page.fill('Project instructions','Make the search guide easier to understand')
    await page.sees('One Codex call')
    await page.shot('81-together')
    await page.press('Start task')
    await until('Collaborative review',async()=> (await read())?.status==='done',30)
    assert.deepEqual(runs.map(r=>r.mode),['auto','auto','together'])
    await page.open('/?lang=en')
    await page.press('nyx-dev ·')
    await page.sees('Working together')
    await page.sees('Request changes')
    await page.shot('81-results')
    await page.press('Request changes')
    assert.equal(await page.run("document.querySelector('dialog[open] select[aria-label=\"How to work\"]').value"),'together')
    await page.press('Close')
  } finally {
    grant.revoke()
    await computer.close()
    await api('/api/computers/remove',{id:identity.id})
    for(const {id,isOn} of switches)await api('/api/abilities',{id,isOn})
    await page.open('/?lang=en')
  }
}
