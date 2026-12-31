import { join } from 'node:path'
import { startBrowserStandin } from '../../../packages/browser/tests/support/browser-standin.ts'

export const title = 'Every screen fits on a phone and on a desktop, in both languages and with large letters'

const SCREENS = [['/', 'Nyx'], ['/?history=1', 'History'], ['/activity', 'Activity'], ['/plans', 'Scheduled tasks'], ['/memory', 'Saved memories'], ['/connections?part=plugins', 'Another plugin'], ['/connections?part=skills', 'How you want things done'], ['/library', 'Library'], ['/bots', 'Bots'],
  ['/helpers?new=1', 'Its job'], ['/connections', 'Chat apps'], ['/what-works', 'What works'], ...['you', 'model', 'search', 'accounts', 'first'].map(id => [`/what-works?step=${id}`, ' ']), ['/connections?part=telegram', 'BotFather'], ['/what-works?step=telegram', 'BotFather'], ['/settings', 'Sign out'], ...[['her', 'Your name'], ['look', 'Avatar'], ['model', 'Reasoning'], ['can', 'Only when you want it'], ['permissions', 'Run commands'], ['voice', 'Speed'], ['quiet', 'Time zone'],
    ['browser', 'No page is open yet'], ['logins', 'shop.example'], ['devices', 'This device'], ['sign-in', 'Recovery codes'], ['backups', 'Nightly on the server'], ['address', 'Server address'], ['server', 'nyx server-care on'],
    ['providers', 'A model for each kind of work'], ['custom', 'Base URL'], ['keys', 'Add a key'], ['coding', 'Claude Code'], ['log', 'Action history']].map(([id, words]) => [`/settings?page=${id}`, words])]
/** Names that are the same in every language. */
const NAMES = /\b(?:Linux|GPT|Astra|Nyx|Sam|AI|Meta|Token|Notion|Todoist|Google Drive|Git|Linear|Zapier|English|CalDAV|Nextcloud|Telegram|Discord|Slack|WhatsApp|Gmail|Outlook|iCloud|Yahoo|Fastmail|SearXNG|Keenable|Brave(?: Search)?|Tavily|Exa|Firecrawl|DuckDuckGo|OpenRouter|Anthropic|Google|Grok|DNS|HTTPS|Weber|nyx|json|Telegram|Discord|Slack|BotFather|newbot|Start|Billing|Top up|API|DeepSeek|OpenAI|Gemini|Claude(?: Code)?|Codex|Antigravity|FreeHand|CLI|Max|Ultra|ChatGPT|Pro|GitHub|Copilot|OAuth|MCP|iPhone|IMAP|GB|MIT|America|Chicago|Etc|UTC|App|SKILL|md|The check|SQL|SSH|Esc|Tab|Mistral|Kimi|GLM|Qwen|Groq|Home Assistant|NYX_WALLS=off|Bubblewrap|Linux)\b/g

export default async function ({ page, api, answer, until, folder }) {
  await page.clearTestMain()
  const set = (name, value) => page.run(`localStorage.setItem('nyx.${name}', '${value}')`)
  const browser = await startBrowserStandin(join(folder, 'browser'))
  await api('/api/logins/save', { site: 'shop.example', user: 'sam@example.com', password: 'only for this check', code: 'JBSWY3DPEHPK3PXP' })
  // One goal in each state that the owner can see.
  const goals = async () => (await api('/api/activity')).goals
  const states = { asking: 'Taxes', waiting: 'Popup', paused: 'Garage' }
  for (const [state, title] of Object.entries(states)) {
    answer(new RegExp(`Work on ${title}`), { toolCalls: [{ name: 'goal_start', arguments: { title, wish: title } }] }, { content: title })
    answer(new RegExp(`\\[Goal\\] "${title}"`), { toolCalls: [{ name: 'goal_update', arguments: { state: state === 'waiting' ? 'waiting' : 'stuck', text: title, notes: title } }] }, { content: title })
    await api('/api/messages', { text: `Work on ${title}`, sessionId: 'every-screen' })
    await until(`${title} is there`, async () => (await goals()).some(goal => goal.title === title && goal.status !== 'active'))
  }
  await api('/api/activity/goal', { id: (await goals()).find(goal => goal.title === states.paused).id, decision: 'pause' })
  try {
    for (const size of ['phone', 'desktop']) {
      await page.size(size)
      for (const [path, words] of SCREENS) {
        await page.open(path)
        await page.sees(words)
        await page.shot(`90${path.replace(/[^a-z]+/g, '-')}`)
      }
    }
    await page.size('phone')
    await set('lang', 'zh')
    await set('theme', 'light')
    const left = new Set()
    for (const [path] of SCREENS) {
      await page.open(path)
      await page.shot(`91-zh${path.replace(/[^a-z]+/g, '-')}`)
      // What the owner wrote is marked, and stays in its own language.
      for (const text of await page.run(`(() => { const walk = document.createTreeWalker(document.getElementById('app'), NodeFilter.SHOW_TEXT); const all = []; while (walk.nextNode()) if (!walk.currentNode.parentElement.closest('[dir=auto], option, code') && walk.currentNode.parentElement.checkVisibility()) all.push(walk.currentNode.data); return all })()`)) {
        if (/[A-Za-z]{3}/.test(text.replace(NAMES, '')) && !/^\w+\/\w+$|https?:|^\d/.test(text)) left.add(text)
      }
    }
    if (left.size > 0) throw new Error(`Still English in the Chinese app:\n${[...left].join('\n')}`)
    await set('lang', 'en')
    await set('theme', 'dark')
    await set('size', 'huge')
    for (const [path] of SCREENS) {
      await page.open(path)
      await page.shot(`92-large${path.replace(/[^a-z]+/g, '-')}`)
    }
  } finally {
    for (const name of ['lang', 'theme', 'size']) await page.run(`localStorage.removeItem('nyx.${name}')`)
    for (const { id } of await goals()) await api('/api/activity/goal', { id, decision: 'drop' })
    for (const { id } of (await api('/api/logins')).logins) await api('/api/logins/remove', { id })
    await browser.close()
  }
}
