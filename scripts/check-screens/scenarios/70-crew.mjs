export const title = 'The owner writes a playbook, takes a change from her, and talks with a helper'

export default async function ({ page, api, answer }) {
  for (const size of ['phone', 'desktop']) {
    const { playbooks, helpers } = await api('/api/crew')
    for (const item of playbooks) await api('/api/crew/playbook/forget', { id: item.id })
    for (const item of helpers) await api('/api/crew/helper/forget', { id: item.id })
    await page.size(size)
    await page.open('/nyx?go=playbooks')
    await page.sees('Show her how you do something')
    await page.shot('70-nothing')
    await page.press('New playbook')
    await page.shot('71-new')
    await page.press('Write it yourself')
    await page.fill('Name', 'Packing for a trip')
    await page.fill('What it is for', 'Before every trip longer than a day')
    await page.fill('Words that call it', 'trip, packing')
    await page.fill('How it is done', '1. Look up the weather there.\n2. Start from my last packing list.\n3. Make a tracker that I can tick.')
    await page.shot('72-playbook')
    await page.press('Save')
    await page.sees('Before every trip longer than a day')

    answer(/Pack for Da Lat/,
      { toolCalls: [{ name: 'skill_crystallize', arguments: { name: 'Packing for a trip', description: 'Before every trip longer than a day', triggers: ['trip', 'packing'], stepsMarkdown: '1. Look up the weather there.\n2. Start from my last packing list, and leave out what stayed in the bag.\n3. Make a tracker that I can tick.' } }] },
      { content: 'I packed the way you showed me. I would like to change one step of the playbook; you find it under Nyx.' })
    await page.open('/?new=1')
    await page.write('Pack for Da Lat')
    await page.sees('change one step')
    await page.open('/nyx?go=playbooks')
    await page.sees('She wants to change')
    await page.shot('73-change')
    await page.press('Take it')
    await page.sees('Before every trip longer than a day')

    await page.press('New helper')
    await page.shot('74-helpers')
    await page.press('Coach')
    await page.shot('75-coach')
    await page.press('Save')
    await page.press('Talk with Coach')
    await page.sees('Hi, I\'m Coach')
    answer(/I skipped my run/, { content: 'One skipped run is no lost week. How about twenty easy minutes tomorrow before breakfast?' })
    await page.write('I skipped my run')
    await page.sees('no lost week')
    await page.shot('76-talk')
  }
}
