export const title = 'Start separate work and keep talking to the same bot'

export default async function ({ page, api, answer, until, model }) {
  const job = '查询明早去上海的车次'
  answer(/\[Goal\] "查询明早去上海的车次", turn 1\./,
    { toolCalls: [{ name: 'goal_update', arguments: { state: 'waiting', text: '铁路公司明早公布余票，届时我会再查一次。', waitMinutes: 600 } }] },
    { content: '等待更新。' })
  const find = async () => (await api('/api/activity')).goals.find(goal => goal.title === job)
  try {
    await page.size('phone')
    await page.open('/')
    await page.clearTestMain()
    await page.open('/')
    await until('Ready to type', () => page.run('!!document.querySelector(".composer textarea:not(:disabled)")'))
    if (await page.run('!!document.querySelector(".task-mode")')) throw new Error('Unexpected mode picker.')
    answer(/查一下明早的车次/, {content:'去哪座城市？'})
    await page.write('查一下明早的车次')
    await page.sees('去哪座城市？')
    if (await find()) throw new Error('Started before the destination was clear.')
    answer(/上海，虹桥站/, {toolCalls:[{name:'goal_start', arguments:{title:job,wish:job}}]}, {content:'我来查。'})
    await page.write('上海，虹桥站')
    await until('Independent work started', async () => (await find())?.status === 'waiting', 40)
    const request = model.requests.findLast(r=>!String(r.messages[0]?.content).includes('You are the planner') && r.messages.some(m=>m.role==='user' && String(m.content).includes('上海，虹桥站')))
    const system = request?.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n')
    if (!system?.includes('act by default within permissions') || !system.includes('goal_answer')) throw new Error('Missing working instructions in the model request.')
    if ((await find())?.limitUsd !== 0) throw new Error('Unexpected spending limit.')
    await page.sees(job)
    answer(/哈姆雷特的作者是谁/, { content: '《哈姆雷特》的作者是威廉·莎士比亚。' })
    await page.write('哈姆雷特的作者是谁?')
    await page.sees('《哈姆雷特》的作者是威廉·莎士比亚。')
    if ((await find())?.status !== 'waiting') throw new Error('The new question changed the task.')
    await page.shot('56-working')
    await page.size('desktop')
    await page.open('/')
    await page.sees(job)
    await page.sees('《哈姆雷特》的作者是威廉·莎士比亚。')
    await page.shot('56-desktop')
    const id = (await find()).id
    answer(/查车次的事停一下/, {toolCalls:[{name:'goal_answer',arguments:{id,decision:'pause'}}]}, {content:'已暂停查询。'})
    await page.write('查车次的事停一下')
    await until('Paused by chat', async () => (await find())?.status === 'paused')
    const correction = '目的地改为杭州，先不要继续'
    answer(/目的地改为杭州/,{toolCalls:[{name:'goal_answer',arguments:{id,decision:'add',answer:correction}}]},{content:'已改为杭州，等你说继续。'})
    await page.write(correction)
    await page.sees('已改为杭州，等你说继续。')
    const paused = (await api('/api/goals?chat=app-main')).goals.find(g => g.id === id)
    if (paused.id !== id || paused.status !== 'paused' || !paused.wish.includes(correction)) throw new Error('Lost or resumed a paused task.')

  } finally {
    const goal = await find()
    if (goal) {
      const { revision } = await api('/api/activity/goal', { id: goal.id, decision: 'drop' })
      await api('/api/activity/goal', { id: goal.id, revision, decision: 'archive' })
    }
    await page.clearTestMain()
    await page.open('/?lang=en')
  }
}
