export const title = 'The first screen shows what she works on, and one press stops it or tells her more'

const use = (name, args) => ({ toolCalls: [{ name, arguments: args }] })

export default async function ({ page, api, answer, until }) {
  const goal = async () => (await api('/api/activity')).goals.find(item => item.title === 'Move to Hue')
  const strip = () => page.run('document.querySelector(".now-strip").innerText')
  const work = async () => (await api('/api/home')).now
  for (const { id } of (await api('/api/activity')).goals) await api('/api/activity/goal', { id, decision: 'drop' })
  answer(/Plan the move/, use('goal_start', { title: 'Move to Hue', wish: 'Plan the move to Hue' }), { content: 'I am on it.' })
  answer(/\[Goal\] "Move to Hue"/, use('goal_update', { state: 'working', text: 'Three offers are in', notes: '- [x] Offers from three movers\n- [x] List of what goes along\n- [ ] Book the truck' }), { content: 'Still at it.', delayMs: 60_000 })
  answer(/Count the boxes/, { content: 'Forty.', delayMs: 60_000 })
  answer(/How many rooms/, { content: 'Three.', delayMs: 1500 })
  for (const size of ['phone', 'desktop']) {
    await page.size(size)
    await page.open('/')
    if (await strip() !== '') throw new Error(`Nothing runs, but there is: ${await strip()}`)
    await api('/api/messages', { text: 'Plan the move', sessionId: 'app-move' })
    await api('/api/messages', { text: 'Count the boxes', sessionId: 'app-boxes' })
    await page.sees('At work now')
    await page.sees('2 of 3 done', 25)
    await page.sees('Count the boxes')
    if (await page.run('document.querySelector(".hero .face").dataset.state') !== 'working') throw new Error('Her face doesn\'t show it.')
    await page.shot('57b-at-work')

    await page.run('document.querySelector(".now-strip summary").focus()')
    await api('/api/messages', { text: 'How many rooms', sessionId: 'app-more-rooms' })
    await until('One more is in the strip', async () => (await strip()).includes('How many rooms'))
    if (!await page.run('document.activeElement.matches(".now-strip summary")')) throw new Error('The keyboard lost its place when the strip changed.')

    await page.press('At work now')
    await until('The strip is folded', () => page.run('!document.querySelector(".now-strip details").open'))
    await page.open('/')
    await page.sees('At work now')
    if (await page.run('document.querySelector(".now-strip details").open')) throw new Error('It is open again.')
    await page.shot('57c-folded')
    await page.press('At work now')

    const original = await goal()
    await page.press('Tell her something about "Move to Hue"')
    await page.fill('Your answer', 'The piano stays here')
    await page.press('Save', 'dialog')
    await until('She has it', async () => (await goal()).wish.includes('The piano stays here'))
    const amended = await goal()
    if (amended.limitUsd !== original.limitUsd || amended.limitTurns !== original.limitTurns || amended.id !== original.id) throw new Error('An amendment changed the limits or target.')
    await page.press('Stop "Move to Hue"')
    await until('The goal rests', async () => (await goal()).status === 'paused')
    await page.press('Stop "Count the boxes"')
    await until('Nothing runs', async () => (await work()).length === 0)
    await until('The strip is gone', async () => await strip() === '')
    await api('/api/activity/goal', { id: (await goal()).id, decision: 'drop' })

    // How it ended shows for a moment.
    await api('/api/messages', { text: 'How many rooms', sessionId: 'app-rooms' })
    await until('She is done', () => page.run('document.querySelector(".hero .face").dataset.end === "done"'))
    await until('She rests again', () => page.run('document.querySelector(".hero .face").dataset.end === undefined && document.querySelector(".hero .face").getAttribute("aria-label") === "Nyx is here"'))
  }
}
