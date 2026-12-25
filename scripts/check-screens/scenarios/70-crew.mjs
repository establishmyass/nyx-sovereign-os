export const title = 'The owner writes a skill, takes a change from her, and talks with a helper'

export default async function ({ page, api, answer }) {
  for (const size of ['phone', 'desktop']) {
    const { playbooks, helpers } = await api('/api/crew')
    for (const item of playbooks) await api('/api/crew/playbook/forget', { id: item.id })
    for (const item of helpers) await api('/api/crew/helper/forget', { id: item.id })
    await page.size(size)
    await page.open('/connections?part=skills')
    await page.sees('Show her how you do something')
    await page.shot('70-nothing')
    await page.press('New skill')
    await page.shot('71-new')
    await page.press('Write it yourself')
    await page.fill('Name', 'Packing for a trip')
    await page.fill('What it is for', 'Before every trip longer than a day')
    await page.fill('Use it when I mention', 'trip, packing')
    await page.fill('How it is done', '1. Look up the weather there.\n2. Start from my last packing list.\n3. Make a tracker that I can tick.')
    await page.shot('72-skill')
    await page.press('Save')
    await page.sees('Before every trip longer than a day')

    answer(/Pack for Da Lat/,
      { toolCalls: [{ name: 'skill_crystallize', arguments: { name: 'Packing for a trip', description: 'Before every trip longer than a day', triggers: ['trip', 'packing'], stepsMarkdown: '1. Look up the weather there.\n2. Start from my last packing list, and leave out what stayed in the bag.\n3. Make a tracker that I can tick.' } }] },
      { content: 'I packed the way you showed me. I would like to change one step of the skill; you find it under Skills.' })
    await page.open('/?new=1')
    await page.write('Pack for Da Lat')
    await page.sees('change one step')
    await page.open('/connections?part=skills')
    await page.sees('She wants to change')
    await page.shot('73-change')
    await page.press('Take it')
    await page.sees('Before every trip longer than a day')

    await page.open('/helpers')
    await page.sees('Nobody here yet')
    await page.press('New helper', 'main')
    await page.press('Coach')
    await page.press('Frog')
    await page.press('Teal')
    await page.shot('74-coach')
    await page.press('Create')
    await page.sees('Hi, I\'m Coach')
    answer(/I skipped my run/, { content: 'One skipped run is no lost week. How about twenty easy minutes tomorrow before breakfast?' })
    await page.write('I skipped my run')
    await page.sees('no lost week')
    await page.shot('75-talk')
    const [helper] = (await api('/api/crew')).helpers
    if (helper.look.shape !== 'hexagon' || helper.look.color !== 'mint') throw new Error(`Another face: ${JSON.stringify(helper.look)}`)
    await page.open(`/helpers?id=${helper.id}`)
    await page.sees('Used today')
    await page.shot('76-helper')
    await page.press('Talk with Coach')
    await page.sees('no lost week')
  }
}
