export const title = 'The owner takes a preset, keeps a choice of their own, and is asked before full access'

export default async function ({ page, api, until }) {
  const now = () => api('/api/autonomy/presets')
  const groupOf = async id => (await now()).groups.find(group => group.id === id)
  try {
    for (const size of ['phone', 'desktop']) {
      await page.size(size)
      await api('/api/autonomy/preset', { id: 'ask-first' })
      await page.open('/settings?page=permissions')
      await page.sees('Review every change and outgoing message')
      await page.shot('48-ask-first')
      await page.fill('Send mail, messages and posts in your name', 'deny')
      await until('The own choice counts', async () => (await groupOf('messages')).choice === 'deny')
      await page.press('Turbo', 'main')
      await until('Turbo counts', async () => (await now()).active === 'turbo')
      if ((await groupOf('messages')).choice !== 'deny' || (await groupOf('sharing')).choice !== 'allow') throw new Error(`Turbo took the own choice away: ${JSON.stringify(await now())}`)
      // Nothing keeps her programs apart in this check, so no preset lets commands go without a question.
      if ((await groupOf('commands')).choice !== 'ask') throw new Error('Commands go without a question where nothing keeps them apart.')
      await page.sees('Workspace isolation is off')
      await until('Choices distinguish a preset from a manual block', () => page.run(`(() => {
        const current = label => document.querySelector('select[aria-label="' + label + '"]')?.selectedOptions[0]?.textContent
        return current('Run commands on the server') === 'Preset · Ask first' &&
          current('Send mail, messages and posts in your name') === 'Block'
      })()`))
      await page.press('Full access', 'main')
      await page.sees('Allow full access?')
      await page.shot('49-full-access')
      await page.press('Cancel')
      if ((await now()).active !== 'turbo') throw new Error('It counted without a yes.')
      await page.press('Full access', 'main')
      await page.press('Full access')
      await until('Full access counts', async () => (await now()).active === 'full-access')
      await page.fill('Send mail, messages and posts in your name', '')
      await until('The preset counts again', async () => (await groupOf('messages')).choice === 'allow')
      await page.shot('49-own-choices')
      await page.open('/settings')
      await page.sees('Full access')
    }
  } finally {
    await api('/api/autonomy/preset', { id: 'ask-first' })
    await api('/api/nyx/policy', { id: 'messages', choice: '' })
  }
}
