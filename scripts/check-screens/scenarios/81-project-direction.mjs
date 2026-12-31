import assert from 'node:assert/strict'
import { pair, connectComputer } from '../../../apps/desktop/src/computer/computer.js'
import { grantProject } from '../../../apps/desktop/src/computer/developer.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'

export const title = 'Direct Nyx from the phone, resume its draft, stop independently and keep the chat draft'

export default async function ({ page, home, until, api, answer }) {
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
    const goal='让搜索找到最相关的记录'
    answer(/让搜索找到最相关的记录/,{toolCalls:[{name:'project_task',arguments:{action:'list'}}]},
      {toolCalls:[{name:'project_task',arguments:{action:'start',prompt:goal}}]},{content:'已交给电脑。'})
    await page.write(goal)
    await page.press(await page.run(`document.documentElement.lang.startsWith('zh')`) ? '批准' : 'Approve', '.question:not(.answered)')
    await until('Automatic review',async()=> (await read())?.status==='reviewing',30)
    const {id,revision}=await read()
    const extra='也要覆盖混合中英文的情况'
    answer(/覆盖混合中英文/,{toolCalls:[{name:'project_task',arguments:{action:'guide',id,revision,prompt:extra}}]},{content:'已补充。'})
    await page.write(extra)
    await page.press(await page.run(`document.documentElement.lang.startsWith('zh')`) ? '批准' : 'Approve', '.question:not(.answered)')
    await until('Draft resumed',async()=> (await read())?.continued===true,30)
    assert.equal(runs[1].prior,'working draft')
    assert.equal(runs[1].what,goal+'\n\n'+extra)
    await page.sees('已补充。')
    answer(/搜索任务先停下/,{toolCalls:[{name:'project_task',arguments:{action:'stop',id,revision:revision+1}}]},{content:'已发出停止请求。'})
    await page.write('搜索任务先停下')
    await until('Stop from chat without approval',async()=> (await read())?.status==='stopped',20)
    await page.sees('已发出停止请求。')
    answer(/新建一个文档任务/,{toolCalls:[{name:'project_task',arguments:{action:'start',prompt:'Write the guide'}}]},{content:'开始了。'})
    await page.write('新建一个文档任务，编写上手指南')
    await page.press('批准', '.question:not(.answered)')
    await until('Second task',async()=> (await read())?.status==='reviewing',20)
    await page.sees('停止任务')
    await page.run(`(() => {const x=document.querySelector('.composer textarea');x.value='这条是我的聊天草稿';x.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await page.shot('81-stop')
    await page.press('停止任务')
    await until('Confirmed',async()=> (await read())?.status==='stopped',30)
    assert.equal(await page.run('document.querySelector(".composer textarea").value'),'这条是我的聊天草稿')
    await page.size('desktop')
    await page.open('/?lang=en')
    const prompt='Draft a search guide and show me the first draft.'
    answer(/Draft a search guide/,{toolCalls:[{name:'project_task',arguments:{action:'start',prompt,reviewTogether:true}}]},{content:'Drafting.'})
    await page.write(prompt)
    await page.press(await page.run(`document.documentElement.lang.startsWith('zh')`) ? '批准' : 'Approve', '.question:not(.answered)')
    await until('Collaborative review',async()=> (await read())?.status==='done',30)
    assert.deepEqual(runs.map(r=>r.mode),['auto','auto','auto','together'])
    await page.open('/?lang=en')
    await page.press('nyx-dev ·')
    assert.equal(await page.run('!!document.querySelector("dialog[open] form, .task-mode")'),false)
    await page.sees('Review patch')
    await page.shot('81-results')
    await page.press('Close')
    const draft=await read()
    const change='Add the keyboard shortcuts.'
    answer(/Add the keyboard shortcuts/,{toolCalls:[{name:'project_task',arguments:{action:'feedback',id:draft.id,revision:draft.revision,prompt:change}}]},{content:'Updating.'})
    await page.write(change)
    await page.press('Approve', '.question:not(.answered)')
    await until('Follow-up defaults to automatic review',async()=> (await read())?.status==='reviewing',30)
    assert.deepEqual(runs.at(-1),{what:change,mode:'auto',prior:'review this draft'})
  } finally {
    grant.revoke()
    await computer.close()
    await api('/api/computers/remove',{id:identity.id})
    for(const {id,isOn} of switches)await api('/api/abilities',{id,isOn})
    await page.open('/?lang=en')
  }
}
