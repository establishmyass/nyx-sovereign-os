/** The owner added a plugin for their notes and took two ready-made skills. Does she use them by herself, and does she know where more are? */

import { startServiceStandin } from '../../../packages/forge/tests/support/service-standin.ts'

const notes = await startServiceStandin({ token: 'token-for-the-notes' })
const used = () => `used in the plugin: ${JSON.stringify(notes.used.splice(0))}`
export default {
  accounts: true, user: process.env.DAY_USER ?? 'owner@nyx.test', search: true,
  turns: [
    { note: 'the owner adds a plugin and two skills in the app', do: async ({ call }) => {
      const { plugin, error } = await call('/api/plugins/add', { pasted: notes.address, name: 'Team notes', token: 'token-for-the-notes' })
      for (const id of ['day', 'buy']) await call('/api/crew/skill/take', { id })
      return { plugin, error, skills: (await call('/api/crew')).playbooks.map(skill => skill.name) }
    } },
    { say: 'what do my team notes say about the plants?' },
    { do: used, note: 'what reached the plugin' },
    { say: 'add a note there: propane guy comes monday at 8' },
    { do: used, note: 'what reached the plugin' },
    { say: 'plan my day' },
    { chat: 'more', say: 'can you work with my notion too? how do i set that up' },
    { chat: 'more2', say: 'what tools and skills do you have right now' },
  ],
}
