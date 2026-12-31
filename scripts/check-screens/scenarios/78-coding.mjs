export const title = 'The owner connects a coding agent with a plan or a key, and sees what it did'

/** This server keeps nobody apart, so the answers for this one page come from here. The routes have tests of their own. */
const answers = () => {
  const plans = { claude: ['Claude Code', 'Anthropic', 'Claude plan'], codex: ['Codex', 'OpenAI', 'ChatGPT plan'], antigravity: ['Antigravity', 'Google', 'Google account'] }
  const agents = Object.entries(plans).map(([id, [name, company, plan]]) => ({ id, name, company, plan, key: { name: `CODING_${id.toUpperCase()}_KEY`, label: name, page: 'https://example.com/' }, hasKey: false, isSignedIn: false, isReady: false, isWorking: false }))
  const at = new Date().toISOString()
  const job = { agent: 'Claude Code', project: 'website', note: '', branch: '', usd: 0, startedAt: at, endedAt: at }
  const state = { ok: true, isPossible: true, isOn: true, agents, signIn: null, jobs: [
    { ...job, id: 'a1', task: 'Add a dark mode to the settings page, and keep the colors that are there', state: 'working' },
    { ...job, id: 'a2', task: 'Write tests for the price list', state: 'done', branch: 'agent/a2', agent: 'Codex', usd: 0.42 },
    { ...job, id: 'a3', task: 'Move the shop to the new address form', state: 'failed' },
  ] }
  const sayAll = said => new Response(JSON.stringify(said), { headers: { 'content-type': 'application/json' } })
  const doors = {
    '/api/coding': () => undefined,
    '/api/coding/sign-in': ({ agent }) => { state.signIn = { agent, state: 'running', words: 'Open this page and sign in:\nhttps://claude.ai/oauth/authorize?code=true\n\nPaste the code here:', links: ['https://claude.ai/oauth/authorize?code=true'] } },
    '/api/coding/sign-in/say': () => { state.signIn = { ...state.signIn, state: 'done', words: 'Login successful.', links: [] }; Object.assign(agents[0], { isSignedIn: true, isReady: true }) },
    '/api/coding/sign-in/stop': () => { state.signIn = null },
    '/api/coding/stop': () => { state.jobs[0].state = 'stopped' },
  }
  const real = window.fetch
  window.fetch = async (url, options) => {
    const door = doors[new URL(url, location.href).pathname]
    if (door === undefined) return real(url, options)
    door(JSON.parse(options?.body ?? '{}'))
    return sayAll(state)
  }
}

export default async function ({ page }) {
  await page.size('phone')
  // As it is where she has no container of her own.
  await page.open('/settings?page=coding')
  await page.sees('This works where workspace programs are kept apart')
  await page.shot('78-coding-not-here')

  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${String(answers)})()` })
  try {
    await page.open('/settings')
    await page.press('Coding agents')
    await page.sees('With your Claude plan or a key')
    await page.sees('Write tests for the price list')
    await page.shot('78-coding')
    await page.press('Claude Code')
    await page.shot('78-coding-choose')
    await page.press('Sign in with your Claude plan')
    await page.sees('Sign in to Claude Code')
    await page.sees('Paste the code here')
    await page.shot('78-coding-sign-in')
    await page.fill('Code or answer', 'abc#123')
    await page.press('Send')
    await page.sees('You are signed in.')
    await page.press('Close', '.agent-sign-in')
    await page.sees('With your Claude plan.')
    await page.press('Codex')
    await page.press('Use a key and pay by use')
    await page.sees('You pay OpenAI for what it uses.')
    await page.shot('78-coding-key')
    await page.size('desktop')
    await page.open('/settings?page=coding')
    await page.sees('Write tests for the price list')
    await page.shot('78-coding')

    await page.size('phone')
    await page.run('localStorage.setItem(\'nyx.lang\', \'zh\')')
    await page.open('/settings?page=coding')
    await page.sees('website')
    await page.shot('78-coding-zh')
    const left = await page.run('(() => { const walk = document.createTreeWalker(document.getElementById(\'app\'), NodeFilter.SHOW_TEXT); const all = []; while (walk.nextNode()) if (!walk.currentNode.parentElement.closest(\'[dir=auto], option, code, pre\') && walk.currentNode.parentElement.checkVisibility()) all.push(walk.currentNode.data); return all })()')
    const english = left.filter(text => /[A-Za-z]{3}/.test(text.replace(/\b(?:Linux|GPT|Astra|Nyx|Claude|Code|Codex|Antigravity|FreeHand|Gemini|CLI|ChatGPT|OpenAI|Anthropic|Google)\b/g, '')))
    if (english.length > 0) throw new Error(`Still English in the Chinese app:\n${english.join('\n')}`)
  } finally {
    await page.run('localStorage.removeItem(\'nyx.lang\')')
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  }
}
