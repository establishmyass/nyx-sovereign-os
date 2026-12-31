export const title = 'The owner writes a skill, takes a change from her, and talks with a helper'

export default async function ({ page, api, answer, until }) {
  for (const size of ['phone', 'desktop']) {
    const { playbooks, helpers } = await api('/api/crew')
    for (const item of playbooks) await api('/api/crew/playbook/forget', { id: item.id })
    for (const item of helpers) await api('/api/crew/helper/forget', { id: item.id })
    await page.size(size)
    await page.open('/connections?part=skills')
    await page.sees('Show Nyx how you do something')
    await page.shot('70-nothing')
    await page.press('New skill')
    await page.shot('71-new')
    await page.press('Write it yourself')
    await page.fill('Name', 'Packing for a trip')
    await page.fill('What it is for', 'Before every trip longer than a day')
    await page.fill('How it is done', '1. Look up the weather there.\n2. Start from my last packing list.\n3. Make a tracker that I can tick.')
    await page.shot('72-skill')
    await page.press('Save')
    await page.sees('Before every trip longer than a day')

    const early = size === 'desktop'
    answer(/Pack for Da Lat/,
      { delayMs: early ? 1800 : 0, toolCalls: [{ name: 'skill_crystallize', arguments: { name: 'Packing for a trip', description: 'Before every trip longer than a day', stepsMarkdown: '1. Look up the weather there.\n2. Start from my last packing list, and leave out what stayed in the bag.\n3. Make a tracker that I can tick.' } }] },
      { content: 'I packed the way you showed me. I would like to change one step of the skill; you find it under Skills.' })
    // The old ?new=1 shortcut now resumes the same bot. Never match the
    // previous screen size's completed answer while this one is pending.
    const session = await page.openArchive('packing')
    await page.write('Pack for Da Lat')
    if (early) {
      await until('The new packing task reached Nyx', async () => (await api(`/api/runs?sessionId=${session}`)).runs.length > 0)
      await page.run('dispatchEvent(new CustomEvent("nyx:go", { detail: "/connections?part=skills" }))')
    } else {
      // This round trip includes a tool call and a second model request.
      await page.sees('change one step', 40)
      await page.open('/connections?part=skills')
    }
    await page.sees('Update skill', 40)
    await page.sees('stayed in the bag')
    const steps = async () => (await api('/api/crew')).playbooks.map(item => item.steps).join()
    if ((await steps()).includes('stayed in the bag')) throw new Error('The change was applied before approval.')
    await page.shot('73-change')
    await page.press('Take it')
    await until('Only the approved skill changes', async () => (await steps()).includes('stayed in the bag') && !(await page.text()).includes('Update skill'))
    if (early) {
      await page.open(`/?chat=${session}`)
      await page.sees('change one step')
      await page.open('/connections?part=skills')
    }
    await page.sees('Before every trip longer than a day')

    // Both ways of taking something back: an earlier version, and a deleted one.
    await page.press('Packing for a trip')
    await page.press('Earlier versions')
    await page.sees('Start from my last packing list.')
    await page.shot('77-earlier-versions')
    await page.press('Bring it back')
    await page.sees('It is like that again.')
    if ((await steps()).includes('stayed in the bag')) throw new Error('The change still counts.')
    await page.press('Packing for a trip')
    await page.press('Delete this skill')
    await page.press('Delete')
    await until('The deletion has been recorded', async () => !(await api('/api/crew')).playbooks.some(item => item.name === 'Packing for a trip'))
    await page.press('Recently deleted')
    await page.sees('You deleted it')
    await page.shot('78-recently-deleted')
    // Other skills from previous scenarios can also be restored.
    await page.run(`[...document.querySelectorAll('.versions .row')].find(row => row.innerText.includes('Packing for a trip')).querySelector('button').click()`)
    await page.sees('It is there again.')
    await page.press('Close')
    await page.press('Packing for a trip')
    await page.press('Cancel')

    await page.open('/helpers')
    await page.sees('Nobody here yet')
    await page.press('Set up manually', 'main')
    await page.press('Coach')
    await page.press('Hex')
    await page.press('Slate Cyan')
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
    await page.press('Daily spending limit')
    await page.sees('Used today')
    await page.sees('0 means no limit of its own.')
    await page.press('Cancel')
    await page.shot('76-helper')
    await page.press('Talk with Coach')
    await page.sees('no lost week')
  }
}
