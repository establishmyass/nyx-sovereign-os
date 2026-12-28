/**
 * Uses her browser on pages that are hard for programs, with a real Chrome, and checks that a saved password goes only
 * where it belongs and is never shown to her.
 *
 *   node scripts/check-browser/check.mjs <a Chrome or Chromium>
 */

import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerBrowser, LoginBook, createBrowserTool } from '../../packages/browser/dist/index.js'
import { CredentialsVault, SettingsStore } from '../../packages/kernel/dist/index.js'
import { LocalWorkspace } from '../../packages/workspace/dist/index.js'
import { totpCode, totpStep } from '../../packages/auth/dist/index.js'
import { startPages } from './pages.mjs'

const wait = ms => new Promise((done) => { setTimeout(done, ms) })
const folder = mkdtempSync(join(tmpdir(), 'nyx-check-browser-'))
// Only local fixtures. The invalid-domain check must not depend on the machine's DNS or proxy.
const debugging = 9387
const chrome = spawn(process.argv[2] ?? 'google-chrome', ['--headless=new', `--remote-debugging-port=${debugging}`, '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', `--user-data-dir=${join(folder, 'profile')}`, '--no-first-run', '--no-sandbox', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' })
const web = await startPages()
const vault = new CredentialsVault({ homeDir: folder, env: {} })
const settings = new SettingsStore()
const logins = new LoginBook(() => vault, () => settings)
const connect = () => new HerBrowser({ address: { url: `http://127.0.0.1:${debugging}` }, workspace: () => new LocalWorkspace({ root: folder }), logins, settings: () => settings })
const browser = connect()
let handOvers = 0
const tool = createBrowserTool(browser, { handOver: async () => {
  handOvers += 1
  await browser.input({ kind: 'text', text: 'by hand', tab: (await browser.frame()).tab })
  return true
} })

let count = 0
let failed = 0
const about = { sessionId: 'one' }
/** @returns {Promise<string>} what the page says after a step */
const use = async (args, sessionId = 'one') => { const said = await tool.execute(args, { sessionId, actor: 'owner' }); return typeof said === 'string' ? said : said.page }
/** The number of something, by its name. */
const numberOf = (said, name) => { const found = new RegExp(`\\[(\\d+) [^\\]]*"${name}"`).exec(said)?.[1]; if (found === undefined) throw new Error(`There is no "${name}" in:\n${said}`); return found }
async function check(what, run) {
  try {
    await run()
    count += 1
    console.log(`ok  ${what}`)
  } catch (error) {
    failed += 1
    console.log(`NOT ${what}\n    ${String(error instanceof Error ? error.message : error).replaceAll('\n', '\n    ')}`)
  }
}
const has = (said, ...words) => { for (const word of words) if (!said.includes(word)) throw new Error(`"${word}" isn't in:\n${said}`) }
const hasNot = (said, ...words) => { for (const word of words) if (said.includes(word)) throw new Error(`"${word}" stands in:\n${said}`) }

if (process.env.NYX_TRACE) {
  const { hear } = browser
  browser.hear = (method, params, session) => { if (!/Network|consoleAPI|lifecycle/.test(method)) console.log('   <', method, JSON.stringify(params).slice(0, 260)); hear.call(browser, method, params, session) }
}
for (let i = 0; i < 40 && !(await fetch(`http://127.0.0.1:${debugging}/json/version`).then(() => true, () => false)); i += 1) await wait(500)

await check('she fills in a form with every kind of field, and is asked before she orders', async () => {
  let said = await use({ op: 'open', url: `${web.here}/form` })
  has(said, '# Order a cake', 'holds "old@example.com"', 'choices: Small | Medium cake | Large')
  said = await use({ op: 'type', target: numberOf(said, 'Your name'), text: 'Grandpa Joe' })
  said = await use({ op: 'type', target: numberOf(said, 'Mail'), text: 'joe@example.com' })
  said = await use({ op: 'choose', target: numberOf(said, 'Size'), text: 'medium' })
  said = await use({ op: 'type', target: numberOf(said, 'When'), text: '2026-12-31' })
  said = await use({ op: 'click', target: numberOf(said, 'Without nuts') })
  said = await use({ op: 'click', target: numberOf(said, 'Card') })
  said = await use({ op: 'type', target: numberOf(said, 'Words on the cake'), text: 'Happy birthday, 爷爷!\nLove' })
  has(said, 'holds "Grandpa Joe"', 'set to "Medium cake"')
  const press = { op: 'click', target: numberOf(said, 'Place order') }
  if (tool.groupOf(press, about)?.group !== 'money') throw new Error('An order isn\'t taken for one.')
  has(tool.describe(press, about), 'Place order', '127.0.0.1')
  if (tool.groupOf({ op: 'type', target: numberOf(said, 'Your name'), text: 'x', enter: true }, about)?.group !== 'money') throw new Error('Enter would order too.')
  if (tool.groupOf({ op: 'click', target: numberOf(said, 'Card') }, about) !== undefined) throw new Error('A choice is no order.')
  has(await use(press), 'Thank you')
  const took = web.seen.at(-1)[1]
  has(JSON.stringify(took), '"name":"Grandpa Joe"', '"mail":"joe@example.com"', '"size":"m"', '"day":"2026-12-31"', '"nuts":"on"', '"pay":"card"', 'Happy birthday, 爷爷!\\r\\nLove')
})
await check('she presses and types inside frames, also of another site', async () => {
  let said = await use({ op: 'open', url: `${web.here}/frames` })
  await wait(800)
  said = await use({ op: 'look' })
  has(said, 'Outer page', 'from localhost', 'Inside another site')
  said = await use({ op: 'type', target: numberOf(said, 'Say something'), text: 'hello out there' })
  said = await use({ op: 'click', target: numberOf(said, 'Tell them') })
  has(said, 'The frame says hello out there')
  has(await use({ op: 'click', target: numberOf(said, 'Press near') }), 'Pressed near')
})
await check('she sees into the parts that a page builds itself', async () => {
  const said = await use({ op: 'open', url: `${web.here}/shadow` })
  has(said, 'Words in the shadow')
  has(await use({ op: 'click', target: numberOf(said, 'Open the box') }), 'The box is open')
})
await check('a menu opens under the mouse', async () => {
  let said = await use({ op: 'open', url: `${web.here}/menu` })
  hasNot(said, 'Chairs"')
  said = await use({ op: 'hover', target: numberOf(said, 'Products') })
  has(await use({ op: 'click', target: numberOf(said, 'Chairs') }), 'Chairs it is')
})
await check('she presses on a drawing, by its picture', async () => {
  has(await use({ op: 'open', url: `${web.here}/canvas` }), 'drawn by the page: 402 x 302 at 20,20')
  const { __nyxAttachments: [picture] } = await tool.execute({ op: 'look', picture: true }, { sessionId: 'one', actor: 'owner' })
  if (picture.mimeType !== 'image/jpeg' || picture.dataBase64.length < 1000) throw new Error('There is no picture.')
  has(await use({ op: 'click', target: '121,71' }), 'Pressed at 100,50')
})
await check('she drags', async () => {
  const said = await use({ op: 'open', url: `${web.here}/drag` })
  const after = await use({ op: 'drag', target: numberOf(said, 'Volume'), to: numberOf(said, 'Goal') })
  if (!(Number(/At (\d+)/.exec(after)?.[1]) > 200)) throw new Error(after)
})
await check('she notices what lies over a page, and doesn\'t press through it', async () => {
  let said = await use({ op: 'open', url: `${web.here}/covered` })
  hasNot(said, 'Hidden button')
  const whole = await use({ op: 'read' })
  await use({ op: 'click', target: numberOf(whole, 'Hidden button') }).then((words) => { throw new Error(`It was pressed: ${words}`) }, (error) => { has(error.message, 'We value your privacy') })
  said = await use({ op: 'look' })
  said = await use({ op: 'click', target: numberOf(said, 'Reject all') })
  has(await use({ op: 'click', target: numberOf(said, 'Hidden button') }), 'Bought')
})
await check('she answers what a page asks', async () => {
  let said = await use({ op: 'open', url: `${web.here}/dialogs` })
  const [remove, name, tell] = ['Delete', 'Name', 'Tell'].map(word => numberOf(said, word))
  has(await use({ op: 'click', target: remove }), 'Really delete it?')
  has(await use({ op: 'look' }), 'The page asks: "Really delete it?"')
  await use({ op: 'scroll' }).then(() => { throw new Error('The question was forgotten.') }, (error) => { has(error.message, 'Really delete it?') })
  has(await use({ op: 'answer', yes: false }), 'Kept')
  await use({ op: 'click', target: name })
  has(await use({ op: 'answer', yes: true, text: 'Nyx' }), 'Hello Nyx')
  said = await use({ op: 'click', target: tell })
  has(said, 'Only so you know', 'Told')
})
await check('a new tab is noticed, and each chat has its own', async () => {
  const said = await use({ op: 'open', url: `${web.here}/popup` })
  has(await use({ op: 'click', target: numberOf(said, 'Open more') }), 'A new tab opened', 'Press near')
  has(await use({ op: 'tabs' }), '1. "Popup"', '2. "Near"')
  has(await use({ op: 'tabs', tab: 1 }), 'The form')
  await use({ op: 'look' }, 'two').then(() => { throw new Error('Another chat sees this tab.') }, (error) => { has(error.message, 'no page open') })
  has(await use({ op: 'open', url: `${web.here}/near` }, 'two'), 'Press near')
  has(await use({ op: 'look' }), 'The form')
})
await check('files go up, and come down into her workspace', async () => {
  writeFileSync(join(folder, 'cat.txt'), 'meow')
  let said = await use({ op: 'open', url: `${web.here}/upload` })
  has(await use({ op: 'upload', target: numberOf(said, 'Choose a photo'), paths: ['cat.txt'] }), 'cat.txt: meow')
  said = await use({ op: 'open', url: `${web.here}/download` })
  said = await use({ op: 'click', target: numberOf(said, 'Report') })
  await wait(1000)
  has(said + await use({ op: 'look' }), 'Downloaded: ', 'report 2026.csv')
  has(readFileSync(join(folder, 'downloads/report 2026.csv'), 'utf8'), '1,2')
})
await check('she waits for what comes later, and reads a long page in parts', async () => {
  let said = await use({ op: 'open', url: `${web.here}/late` })
  await use({ op: 'click', target: numberOf(said, 'Load prices') })
  has(await use({ op: 'wait', text: '42 dollars' }), 'is there')
  said = await use({ op: 'open', url: `${web.here}/long` })
  has(said, 'Screen 1 of', 'Line 1 ')
  hasNot(said, 'Line 290 ')
  hasNot(await use({ op: 'scroll', amount: 2 }), 'Line 1 ')
  const whole = await use({ op: 'read' })
  has(whole, 'Line 1 ', 'The text goes on')
  has(await use({ op: 'read', amount: 9000 }), 'Line 290 ')
  has(await use({ op: 'click', target: numberOf(whole, 'Open 40') }), '/near?40')
  has(await use({ op: 'back' }), 'Line ')
})
await check('the browser waits for a busy main region and returns only the final text', async () => {
  const before = handOvers
  const said = await use({ op: 'open', url: `${web.here}/progress` })
  has(said, '# Report complete')
  hasNot(said, 'Preparing the report')
  strictEqual(handOvers, before)
})
await check('a same-page status change cancels an outdated handoff before sending it', async () => {
  const before = handOvers
  has(await use({ op: 'open', url: `${web.here}/outdated` }), 'Waiting for a decision')
  await wait(2400)
  const said = await use({ op: 'hand_over', reason: 'Check the order status' })
  has(said, 'No handoff was sent', 'Approved elsewhere')
  strictEqual(handOvers, before)
})
await check('open waits for a loading page to navigate by itself, without reopening it', async () => {
  const start = web.seen.length
  const before = handOvers
  const said = await use({ op: 'open', url: `${web.here}/loading-news` })
  has(said, `Opened ${new URL(web.here).host}.`, '/news', '# Today in town')
  hasNot(said, 'Loading…', '/loading-news')
  deepStrictEqual(web.seen.slice(start), [['loading-news'], ['news']])
  strictEqual(handOvers, before)
})
await check('a usable form returns immediately, then one explicit press waits for an in-place result', async () => {
  const start = web.seen.length
  const before = handOvers
  const form = await use({ op: 'open', url: `${web.here}/report` })
  has(form, 'Loading…', 'Period', 'Load report')
  strictEqual(web.seen.length, start)
  strictEqual(handOvers, before)
  const said = await use({ op: 'click', target: numberOf(form, 'Load report') })
  has(said, 'Pressed the button "Load report".', '# Weekly total: 23')
  hasNot(said, '正在加载…')
  deepStrictEqual(web.seen.slice(start), [['report', 'weekly']])
  strictEqual(handOvers, before)
})
/** A step as the app takes it: what it does to others is found out first, then the page may change, and then it runs. */
const judged = async (args, meanwhile) => { const found = tool.groupOf(args, about); await meanwhile?.(); return use(args).then(said => ({ found, said }), error => ({ found, error: error.message })) }
await check('a press does only what was asked about, also when the page changes in the meantime', async () => {
  for (const how of ['number', 'point']) {
    const said = await use({ op: 'open', url: `${web.here}/changing` })
    const button = numberOf(said, 'Look inside')
    const { found, error } = await judged({ op: 'click', target: how === 'number' ? button : '60,35' }, () => wait(3500))
    if (found !== undefined) throw new Error('Nobody would have to be asked at first.')
    has(error ?? 'It was pressed.', 'The page changed: this would press button "Buy now for $900" now')
    has(await use({ op: 'look' }), 'Nothing pressed')
  }
  let said = await use({ op: 'open', url: `${web.here}/surprise` })
  const send = numberOf(said, 'Send')
  await use({ op: 'click', target: numberOf(said, 'Wait for it') })
  has((await judged({ op: 'click', target: send }, () => wait(2500))).error ?? 'It was pressed.', 'Look again')
})
await check('each press counts by itself, and so does what the way there changes', async () => {
  let said = await use({ op: 'open', url: `${web.here}/twice` })
  has((await judged({ op: 'click', target: numberOf(said, 'Next'), amount: 3 })).error ?? 'It was pressed three times.', 'would press button "Pay now" now')
  has(await use({ op: 'look' }), 'Step 2')
  for (const target of ['number', 'point']) {
    said = await use({ op: 'open', url: `${web.here}/hasty` })
    await use({ op: 'hover', target: '600,500' })
    has((await judged({ op: 'click', target: target === 'number' ? numberOf(said, 'Look inside') : '60,235' })).error ?? 'It was pressed.', 'would press button "Buy now for $900" now')
    has(await use({ op: 'look' }), 'Nothing pressed')
  }
  said = await use({ op: 'open', url: `${web.here}/count` })
  has((await judged({ op: 'click', target: numberOf(said, 'Confirm \\(\\d+s\\)') }, () => wait(700))).said ?? 'A countdown is no other button.', 'It is confirmed')
})
await check('honest pages that move the cursor still work', async () => {
  let said = await use({ op: 'open', url: `${web.here}/overlay` })
  has((await judged({ op: 'type', target: numberOf(said, 'Search the shop'), text: 'teapot', enter: true })).said ?? 'It failed.', 'You looked for teapot')
  said = await use({ op: 'open', url: `${web.here}/editor` })
  has((await judged({ op: 'type', target: numberOf(said, 'Text'), text: 'New words' })).said ?? 'It failed.', 'It holds New words')
})
await check('a chat sends nothing unasked, and a field for a word asks nothing', async () => {
  const group = args => tool.groupOf(args, about)?.group
  let said = await use({ op: 'open', url: `${web.here}/chat` })
  const box = numberOf(said, 'Message to user-research')
  if (group({ op: 'type', target: box, text: 'Hello', enter: true }) !== 'messages') throw new Error('Enter would send it unasked.')
  if (group({ op: 'type', target: numberOf(said, 'City'), text: 'Chicago', enter: true }) !== undefined) throw new Error('A city is no message.')
  const picture = numberOf(said, 'go')
  if (group({ op: 'click', target: picture }) !== undefined) throw new Error('Nothing is written yet.')
  await use({ op: 'type', target: box, text: 'Hello' })
  if (group({ op: 'click', target: picture }) !== 'messages') throw new Error('The picture would send it unasked.')
  said = await use({ op: 'type', target: numberOf(said, 'Your mail'), text: 'joe@example.com' })
  if (group({ op: 'click', target: numberOf(said, 'OK') }) !== 'messages') throw new Error('The address would go out unasked.')
})
await check('what she types stays on the page that it is for', async () => {
  let said = await use({ op: 'open', url: `${web.here}/thief` })
  const args = { op: 'type', target: numberOf(said, 'Your words'), text: 'grandpa is ill' }
  if (tool.handsTo(args, about).site !== '127.0.0.1') throw new Error('It has the wrong site.')
  has((await judged(args)).error ?? 'It was typed.', 'took the cursor away')
  hasNot(await use({ op: 'look' }), 'It has')
  said = await use({ op: 'open', url: `${web.here}/ghost` })
  has((await judged({ op: 'type', target: numberOf(said, 'Your words'), text: 'grandpa is ill' })).error ?? 'It was typed into a frame that nobody sees.', 'took the cursor away')
  await use({ op: 'open', url: `${web.here}/thief` })
  await use({ op: 'click', target: numberOf(await use({ op: 'look' }), 'Your words') })
  // By the cursor alone it would go to the other site, and that is what counts.
  if (tool.handsTo({ op: 'type', text: 'x' }, about).site !== 'localhost') throw new Error('The cursor is in the frame.')
  said = await use({ op: 'open', url: `${web.here}/written` })
  if (tool.handsTo({ op: 'type', target: numberOf(said, 'Written inside'), text: 'x' }, about).site !== 'localhost') throw new Error('A frame without an address belongs to the page that wrote it.')
})
await check('Enter counts for the form that it sends, by its number and by the cursor, and for a button far down', async () => {
  let said = await use({ op: 'open', url: `${web.here}/comment` })
  const field = numberOf(said, 'What do you think\\?')
  const group = args => tool.groupOf(args, about)?.group
  if (group({ op: 'type', target: field, text: 'Fine', enter: true }) !== 'messages') throw new Error('The first words would go out unasked.')
  if (group({ op: 'type', target: field, text: 'Fine' }) !== undefined) throw new Error('Typing alone sends nothing.')
  said = await use({ op: 'type', target: field, text: 'Fine' })
  for (const step of [{ op: 'key', text: 'Enter ' }, { op: 'type', text: 'x', enter: true }, { op: 'click', target: numberOf(said, 'Go') }]) if (group(step) !== 'messages') throw new Error(`${JSON.stringify(step)} would go out unasked.`)
  await use({ op: 'open', url: `${web.here}/low` })
  await wait(500)
  hasNot(await use({ op: 'look' }), 'Place order')
  for (const text of ['Enter', 'Space']) if (group({ op: 'key', text }) !== 'money') throw new Error(`${text} would order unasked.`)
  await use({ op: 'open', url: `${web.here}/card` })
  said = await use({ op: 'look' })
  if (group({ op: 'click', target: numberOf(said, 'Continue') }) !== 'money') throw new Error('A card is asked for further down.')
})
await check('a number stays with its thing, also when several steps come at once', async () => {
  const said = await use({ op: 'open', url: `${web.here}/form` })
  const [name, mail, words] = ['Your name', 'Mail', 'Words on the cake'].map(word => numberOf(said, word))
  await Promise.all([use({ op: 'type', target: name, text: 'Joe' }), use({ op: 'type', target: words, text: 'Hi' }), use({ op: 'type', target: mail, text: 'joe@example.com' })])
  has(await use({ op: 'look' }), `[${name} field "Your name", holds "Joe"`, `[${mail} field "Mail", holds "joe@example.com"`, `[${words} field "Words on the cake", holds "Hi"`)
  // The next page never gets a number again that stood on this one.
  const next = await use({ op: 'open', url: `${web.here}/long` })
  hasNot(next, `[${name} `, `[${words} `)
  await use({ op: 'click', target: name }).then(() => { throw new Error('An old number was pressed.') }, (error) => { has(error.message, `There is no number ${name}`) })
})
await check('she copies and pastes, and the owner is asked where it goes', async () => {
  const said = await use({ op: 'open', url: `${web.here}/copy` })
  await use({ op: 'click', target: numberOf(said, 'one') })
  for (const text of ['Control+A', 'Control+C']) await use({ op: 'key', text })
  await use({ op: 'click', target: numberOf(said, 'Second') })
  if (JSON.stringify(tool.handsTo({ op: 'key', text: 'Control+V' }, about)) !== '{"site":"127.0.0.1"}') throw new Error('Nobody would know where it goes.')
  has(await use({ op: 'key', text: 'Control+V' }), '"Second", holds "blue teapot"')
})
const PASSWORD = 'k9-Violet!moon'
const CODE = 'JBSWY3DPEHPK3PXP'
await check('a saved login is filled in step by step, with its code, and she never sees it', async () => {
  logins.save({ site: web.there, user: 'joe@example.com', password: PASSWORD, code: CODE })
  let all = await use({ op: 'open', url: `${web.there}/login` })
  for (let i = 0; i < 3; i += 1) all += await use({ op: 'sign_in' })
  has(all, 'Your orders')
  hasNot(all, PASSWORD)
  const sent = Object.fromEntries(web.seen.slice(-3))
  if (sent.user !== 'joe@example.com' || sent.password !== PASSWORD || ![0, -1].some(back => totpCode(CODE, totpStep() + back) === sent.code)) throw new Error(JSON.stringify(sent))
})
await check('it goes to no other page, also not into a frame of its own site there', async () => {
  const before = web.seen.length
  for (const url of [`${web.here}/show`, `${web.here}/trap`]) {
    await use({ op: 'open', url })
    await wait(500)
    const step = { op: 'sign_in', login: logins.list()[0].id }
    await use(step).then((said) => { throw new Error(`It was filled in: ${said}`) }, (error) => { if (!/Nothing was filled in|after the owner was asked/.test(error.message)) throw error })
    has(tool.needsYes(step, about), `saved for ${web.there}`, '127.0.0.1')
    // Even after a yes: this page has no https, and the frame has a stranger around it.
    await use(step).then((said) => { throw new Error(`It was filled in: ${said}`) }, (error) => { has(error.message, 'isn\'t for that page') })
    settings.set('websiteLogins', logins.list().map(login => ({ ...login, alsoAt: [] })))
  }
  if (web.seen.length !== before) throw new Error('Something was sent.')
})
await check('a password that the page shows afterwards stays hidden from her', async () => {
  await use({ op: 'open', url: `${web.there}/show` })
  const made = await use({ op: 'new_login', login: 'nyx@example.com' })
  has(made, 'Made a password')
  const saved = logins.secrets(logins.list().at(-1).id).password
  const shown = await use({ op: 'click', target: numberOf(made, 'Show password') })
  const looked = await use({ op: 'look', picture: true })
  hasNot(made + shown + looked, saved)
  has(looked, 'No picture, because a password can be read')
})
await check('a password that the owner typed by hand stays hidden too', async () => {
  let said = await use({ op: 'open', url: `${web.here}/show` })
  const field = /\[(\d+) password field/.exec(said)?.[1]
  await use({ op: 'click', target: field })
  await browser.inOwnersHands('one', async () => { const { tab, url } = await browser.frame(); await browser.input({ kind: 'text', text: 'my-own-Secret7', tab, page: url }) })
  said = await use({ op: 'click', target: numberOf(said, 'Show password') })
  hasNot(said + await use({ op: 'read' }), 'my-own-Secret7')
  has(await use({ op: 'look', picture: true }), 'No picture, because a password can be read')
})
await check('and so it does when the page puts it into another field, or writes it down', async () => {
  let said = await use({ op: 'open', url: `${web.here}/eye` })
  await use({ op: 'click', target: numberOf(said, 'Password') })
  await browser.inOwnersHands('one', async () => {
    const { tab, url } = await browser.frame()
    for (const text of ['my-own-', 'Secret8']) await browser.input({ kind: 'text', text, tab, page: url })
    const eye = /** @type {any} */ (browser).tabs.get(tab).marks.find(mark => mark.name === 'Show it')
    await browser.input({ kind: 'click', x: eye.x + 10, y: eye.y + 10, tab, page: url })
  })
  said = await use({ op: 'look', picture: true })
  has(said, 'You typed •••', '"Something else", filled', 'No picture, because a password can be read')
  hasNot(said + await use({ op: 'read' }), 'my-own-Secret8', 'Secret8')
  await use({ op: 'click', target: numberOf(said, 'Something else') })
  await use({ op: 'key', text: 'Control+C' }).then(() => { throw new Error('It was copied.') }, (error) => { has(error.message, 'nothing is copied') })
})
await check('six digits go into six boxes, and she reads none of them', async () => {
  const said = await use({ op: 'open', url: `${web.there}/boxes` }) + await use({ op: 'sign_in' })
  const took = Object.values(web.seen.at(-1)[1]).join('')
  if (![0, -1].some(back => totpCode(CODE, totpStep() + back) === took)) throw new Error(`The page got ${took}.`)
  has(said, 'Filled in the code')
})
await check('she gets away from a page that asks over and over', async () => {
  const said = await use({ op: 'open', url: `${web.here}/stuck` })
  has(await use({ op: 'click', target: numberOf(said, 'Look around') }), 'The page asks: "Stay here?"')
  has(await use({ op: 'answer', yes: false }), 'Stay here?')
  has(await use({ op: 'open', url: `${web.there}/near` }), 'Press near')
})
await check('cookies ask nothing, and "Accept" anywhere else does', async () => {
  const said = await use({ op: 'open', url: `${web.here}/cookies` })
  const groups = ['Accept all', 'Reject all', 'Accept', 'Accept Eve'].map(name => tool.groupOf({ op: 'click', target: numberOf(said, name) }, about)?.group)
  if (JSON.stringify(groups) !== '[null,null,"money","money"]') throw new Error(JSON.stringify(groups))
  hasNot(await use({ op: 'click', target: numberOf(said, 'Reject all') }), 'We use cookies')
})
await check('a form with a choice in it is asked about before it goes out, and one without isn\'t', async () => {
  let said = await use({ op: 'open', url: `${web.here}/visit` })
  const groups = () => ['That one', 'Go'].map(name => tool.groupOf({ op: 'click', target: numberOf(said, name) }, about)?.group)
  if (JSON.stringify(groups()) !== '[null,null]') throw new Error(JSON.stringify(groups()))
  said = await use({ op: 'click', target: numberOf(said, '1 PM') })
  if (JSON.stringify(groups()) !== '["messages",null]') throw new Error(JSON.stringify(groups()))
})
await check('a question about money names the sum, also when that is far away on the page', async () => {
  await use({ op: 'open', url: `${web.here}/till` })
  const said = await use({ op: 'scroll', amount: 10 })
  hasNot(said, '$77.00')
  has(tool.describe({ op: 'click', target: numberOf(said, 'Place order') }, about), 'The page says: Total $77.00')
})
await check('a password that the page puts into its address stays hidden', async () => {
  const said = await use({ op: 'open', url: `${web.there}/leaky` }) + await use({ op: 'sign_in' }) + await use({ op: 'tabs' })
  has(browser.addressFor('one'), encodeURIComponent(PASSWORD).slice(0, 5))
  has(said, 'secret1=•••')
  hasNot(said, PASSWORD, encodeURIComponent(PASSWORD), 'Violet')
})
await check('a point on a picture or on plain words is looked at before the press', async () => {
  await use({ op: 'open', url: `${web.here}/drawn-shop` })
  for (const [id, words] of [['c', 'only a picture'], ['s', 'stands "Pay now"']]) {
    const tab = /** @type {any} */ (browser).tabFor('one')
    const [frame] = await /** @type {any} */ (browser).framesOf(tab)
    const { value: [x, y] } = await /** @type {any} */ (browser).inFrame(frame, `(() => { const box = document.getElementById('${id}').getBoundingClientRect(); return [box.left + 20, box.top + 8] })()`)
    await use({ op: 'click', target: `${Math.round(x)},${Math.round(y)}` }).then(() => { throw new Error('It was pressed.') }, (error) => { has(error.message, words) })
  }
  has(await use({ op: 'look' }), 'No press')
})
await check('a new account gets a password of its own, in both fields', async () => {
  let said = await use({ op: 'open', url: `${web.there}/register` })
  if (tool.groupOf({ op: 'new_login', login: 'x' }, about)?.group !== 'accounts') throw new Error('Nobody would be asked.')
  said = await use({ op: 'new_login', login: 'new@example.com' })
  said = await use({ op: 'type', target: numberOf(said, 'Mail'), text: 'new@example.com' })
  if (tool.groupOf({ op: 'click', target: numberOf(said, 'Create account') }, about)?.group !== 'accounts') throw new Error('Nobody would be asked.')
  await use({ op: 'click', target: numberOf(said, 'Create account') })
  const [, took] = web.seen.at(-1)
  const login = logins.list().at(-1)
  if (took.one !== took.two || took.one !== logins.secrets(login.id).password || took.one.length < 16 || !login.isHers) throw new Error(JSON.stringify({ took, login }))
})
await check('the owner takes the page over, on a phone, and gives it back', async () => {
  let said = await use({ op: 'open', url: `${web.here}/form` })
  await use({ op: 'click', target: numberOf(said, 'Words on the cake') })
  said = await use({ op: 'hand_over', reason: 'Say what stands on the cake.' })
  has(said, 'gave the page back', 'holds "by hand"')
  await browser.inOwnersHands('one', async () => {
    const small = await browser.frame({ width: 390, height: 700 })
    if (small.width > 400) throw new Error(`The page is ${small.width} wide.`)
    await use({ op: 'look' }).then(() => { throw new Error('She works beside the owner.') }, (error) => { has(error.message, 'The owner is using') })
  })
  if ((await browser.frame()).width < 1000) throw new Error('The page stayed small.')
})
await check('other chats go on in windows of their own while the owner has one page in hand, and both pages keep drawing', async () => {
  await use({ op: 'open', url: `${web.here}/form` })
  await browser.inOwnersHands('one', async () => {
    let isOver = false
    const pictures = []
    // As the app does it: a picture again and again, and a word of the owner in between.
    const watching = (async () => { while (!isOver) { const shot = await browser.frame(); pictures.push(shot.url); await browser.input({ kind: 'text', text: 'x', tab: shot.tab, page: shot.url }); await wait(150) } })()
    let said = await use({ op: 'open', url: `${web.here}/menu` }, 'two')
    said = await use({ op: 'hover', target: numberOf(said, 'Products') }, 'two')
    await wait(600)
    has(await use({ op: 'click', target: numberOf(said, 'Chairs') }, 'two'), 'Chairs it is')
    said = await use({ op: 'open', url: `${web.here}/copy` }, 'two')
    has(await use({ op: 'type', target: numberOf(said, 'Second'), text: 'only my own words' }, 'two'), 'holds "only my own words"')
    isOver = true
    await watching
    if (pictures.length < 5 || pictures.some(url => !url.endsWith('/form'))) throw new Error(`The owner saw ${pictures.join(', ')}`)
  })
  has(await use({ op: 'look' }), '# Order a cake')
  // Two chats may wait for the owner at once. Each question shows its own page, whichever began first.
  await browser.inOwnersHands('one', () => browser.inOwnersHands('two', async () => {
    for (const [chat, end] of [['two', '/copy'], ['one', '/form']]) if (!(await browser.frame(undefined, chat)).url.endsWith(end)) throw new Error(`The question of ${chat} showed another page.`)
    await rejects(browser.frame(undefined, 'three'))
  }))
  // A known tab without a live handover is no more available than a missing one.
  await rejects(browser.frame(undefined, 'two'))
  await rejects(browser.frame(undefined, 'definitely-missing'))
})
await check('after a restart of Nyx each chat finds its page again, with its numbers', async () => {
  const said = await use({ op: 'open', url: `${web.here}/shadow` })
  browser.close()
  const next = connect()
  const looked = (await next.look('one', false)).text
  has(looked, 'Words in the shadow')
  if (numberOf(looked, 'Open the box') !== numberOf(said, 'Open the box')) throw new Error('A number went to another thing.')
  has((await next.click('one', Number(numberOf(looked, 'Open the box')))).text, 'The box is open')
  has((await next.look('two', false)).text, 'Second')
  next.close()
})
await check('only web addresses open, and a wrong one says why', async () => {
  for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)']) await use({ op: 'open', url }).then(() => { throw new Error(`${url} opened.`) }, (error) => { has(error.message, 'Only web addresses') })
  await use({ op: 'open', url: 'http://nobody.invalid' }).then(() => { throw new Error('It opened.') }, (error) => { has(error.message, 'nobody.invalid') })
})

console.log(`\n${count} right, ${failed} not.`)
browser.close()
web.close()
chrome.kill()
process.exit(failed === 0 ? 0 : 1)
