export const title = 'She works on a goal by herself, asks the owner in Activity, and goes on with the answer'

const use = (name, args) => ({ toolCalls: [{ name, arguments: args }] })

export default async function ({ page, api, answer, until }) {
  await api('/api/autonomy/preset', { id: 'ask-first' })
  const goals = async () => (await api('/api/activity')).goals
  const isNow = (title, status) => until(`"${title}" is ${status}`, async () => (await goals()).some(goal => goal.title === title && goal.status === status))
  for (const size of ['phone', 'desktop']) {
    for (const goal of await goals()) await api('/api/activity/goal', { id: goal.id, decision: 'drop' })
    await page.size(size)
    answer(/get the popup ready/, use('goal_start', { title: 'Popup on January 21', wish: 'Get the popup ready: permit, menu, shopping list for 85 people', doneWhen: 'Menu, list and permit are there' }), { content: 'I work on it, and tell you when it is ready or when I need you.' })
    answer(/\[Goal\] "Popup on January 21", turn 1\./, use('fs_write', { path: 'popup/menu.md', content: '# Menu\n\n- Pulled pork\n- Black bean tacos\n' }), use('goal_update', { state: 'stuck', text: 'The permit costs $75 and needs your signature. Should it be for one day or for the whole weekend?', notes: '- [x] Menu in popup/menu.md\n- [x] Shopping list for 85 in popup/list.csv\n- [ ] Permit: the form is filled in, only the days are missing' }), { content: 'I need the days.' })
    await page.openArchive('goals')
    await page.write('Can you get the popup ready?')
    await page.sees('Start a goal')
    // The owner's answer about the permit is separate from permission to write the menu.
    const menu = await until('One-time menu write', async () => {
      const goal = (await goals()).find(row => row.title === 'Popup on January 21')
      return goal && (await api('/api/approvals')).pending.find(item =>
        item.sessionId === 'goal:' + goal.id + ':turn:1' && item.toolName === 'fs_write' &&
        item.detail === 'path: popup/menu.md\ncontent: # Menu\n\n- Pulled pork\n- Black bean tacos\n')
    })
    if (!(await api('/api/approvals/decide', { code: menu.code, decision: 'approve' })).decided) throw new Error('Menu approval failed.')
    await isNow('Popup on January 21', 'asking')
    await page.open('/settings?page=log')
    await page.sees('Popup on January 21')
    if ((await page.text()).includes('[Goal]')) throw new Error('The log shows the words that begin her turn for a goal.')
    await page.open('/')
    await page.sees(/waits? for your answer/)
    await page.open('/activity')
    await page.sees('for the whole weekend?')
    await page.sees('Shopping list for 85')
    await page.shot('57-goal')
    await page.press('Limit')
    await page.fill('Dollars for this goal', '5')
    await page.shot('58-limit')
    await page.press('Save')
    await page.sees('of $5.00 used')
    await page.press('Limit')
    await page.fill('Dollars for this goal', '')
    await page.press('Save')
    await until('Removing an explicit cap', async () => (await goals()).some(goal => goal.title === 'Popup on January 21' && goal.limitUsd === 0))
    await until('Limit dialog closed', () => page.run('!document.querySelector("dialog[open]")'))
    if ((await page.text()).includes('of $5.00 used')) throw new Error('Activity still has the old revision.')
    await isNow('Popup on January 21', 'asking')

    answer(/\[Goal\] "Popup on January 21", turn 2\./, use('goal_update', { state: 'waiting', text: 'the city to confirm the permit', waitMinutes: 600 }), { content: 'I wait.' })
    await page.press('Answer')
    await page.fill('Your answer', 'Only the Thursday')
    await page.shot('59-answer')
    await page.press('Go on', 'dialog')
    await isNow('Popup on January 21', 'waiting')
    await page.sees('the city to confirm the permit')
    await page.sees('Only the Thursday')
    await page.shot('59b-waits')
    await page.press('I wait.')
    await page.sees('This automated task is read-only')
    await page.shot('59c-her-own-work')
    await page.open('/activity')
    await page.press('Popup on January 21', 'main')
    await page.press('Put aside')
    await isNow('Popup on January 21', 'paused')
    // A dropped goal still has a result card in its chat until it is archived.
    const { id } = (await goals()).find(goal => goal.title === 'Popup on January 21')
    const { revision } = await api('/api/activity/goal', { id, decision: 'drop' })
    await api('/api/activity/goal', { id, revision, decision: 'archive' })
  }
}
