export const title = 'Start separate work and keep talking to the same bot'

export default async function ({ page, api, answer, until }) {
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
    await page.run(`(() => { const area = document.querySelector('.composer textarea'); area.value = ${JSON.stringify(job)}; area.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await page.press('Background task', '.composer')
    if (!await page.run('document.querySelector(".task-note")?.hidden')) throw new Error('Budget should be opt-in.')
    await page.shot('56-choose')
    await page.press('Task options', '.composer')
    await page.fill('Task spending limit (USD)', '0.45')
    await page.open('/?lang=zh')
    await until('The independent draft keeps its limit', () => page.run('document.querySelector(".task-note input")?.value === "0.45" && !!document.querySelector(`button[aria-label="开始后台任务"]`)'))
    await page.sees('后台任务')
    await page.press('取消任务预算', '.composer')
    await page.open('/?lang=zh')
    await until('Restored background draft without a budget', () => page.run('document.querySelector(".task-note")?.hidden && !!document.querySelector(`button[aria-label="开始后台任务"]`)'))
    await page.shot('56-choose-zh')
    await page.press('开始后台任务', '.composer')
    await until('Independent work started', async () => (await find())?.status === 'waiting', 40)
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
