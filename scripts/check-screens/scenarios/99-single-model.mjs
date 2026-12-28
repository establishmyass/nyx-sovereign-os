import assert from 'node:assert/strict'

export const title = 'Choose one model from Settings and verify all roles across phone and desktop'

export default async function ({ page, api, model, until }) {
  const before = model.requests.length
  await page.size('phone')
  await page.open('/settings?page=providers')
  await page.press('One model for everything')
  await page.press('DeepSeek', 'dialog[open]')
  await page.sees('No chats or memories are sent.')
  await page.fill('other', 'deepseek-flash')
  assert.equal(model.requests.length, before)
  await page.press('Use it', 'dialog[open]')
  const allFixed = () => page.run("document.querySelector('main').innerText.split('No fallback').length === 7")
  await until('All six visible roles show the fixed model', async () =>
    model.requests.length === before + 1 && await page.run("!document.querySelector('dialog[open]')") && await allFixed())
  assert.equal(model.requests.length, before + 1)
  const probe = model.requests.at(-1)
  assert.equal(probe.messages.length, 1)
  assert.equal(probe.model, 'deepseek-flash')
  assert.equal(probe.reasoning_effort, 'max')
  const status = await api('/api/nyx')
  assert.deepEqual(status.models.pinned, { route: 'deepseek/deepseek-flash', effort: 'max' })
  await page.shot('99-fixed-model')
  await page.size('desktop')
  await page.open('/settings?page=providers')
  await until('Desktop shows the same assignments', allFixed)
  await page.press('One model for everything')
  await page.press('The usual one', 'dialog[open]')
  await until('Reset restores automatic routing', async () => {
    const { work } = await api('/api/models')
    return work.length === 6 && work.every(row => !row.fixed)
  })
  assert.equal(model.requests.length, before + 1)
}
