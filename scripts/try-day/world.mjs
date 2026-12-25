/** The owner's world on a trial day: mail, a calendar and web pages. All of it is made up. */

const DAY = 86_400_000
const REPO = new URL('../../', import.meta.url).href

/** Fill the mailbox and make an empty calendar. @param {string} user */
export async function makeMail(user) {
  const made = await fetch(`http://127.0.0.1:5232/${user}/home/`, { method: 'MKCALENDAR', headers: { authorization: `Basic ${Buffer.from(`${user}:app-pass`).toString('base64')}` } })
  if (made.status !== 201) throw new Error(`The calendar server says ${made.status}.`)
  const { Imap } = await import(`${REPO}packages/forge/dist/accounts/imap.js`)
  const { buildMail } = await import(`${REPO}packages/forge/dist/accounts/mime.js`)
  const imap = await Imap.open({ host: '127.0.0.1', port: 1143, security: 'starttls' }, { user, password: 'app-pass' })
  const put = async ([name, address, subject, text]) => imap.append('INBOX', buildMail({ from: { name, address }, to: [{ name: 'Alex Tran', address: user }], subject, text }).raw)
  for (const mail of [
    ['Food Weekly', 'news@foodweekly.example', '12 cozy soups for the holidays', 'This week: soups!\nUnsubscribe at the bottom.'],
    ['GitHub', 'noreply@github.example', '[burger-site] Run failed: deploy', 'The workflow deploy failed on main. 1 job failed: build (missing env var STRIPE_KEY).'],
    ['Dana Whitfield', 'dana@maplecourtrentals.example', 'Lease renewal for 14B', 'Hi Alex,\n\nYour lease ends January 31. The renewal is 12 months at $1,480 a month (it was $1,395). Month to month would be $1,650.\n\nPlease send me the signed form or tell me you are leaving by Monday, December 28, otherwise the unit is listed on the 29th.\n\nThe form is attached to my mail from December 11.\n\nDana'],
    ['Priya Nair', 'priya@brightline.example', 'Quote for the January event?', 'Hey Alex,\n\nwe loved the tasting! For January 21 we are 85 people now, not 60. Could you send me an updated quote for burgers + sides, and tell me if you can do 20 vegetarian?\n\nMy boss decides Monday at noon, so I need it before that.\n\nThanks!\nPriya'],
    ['Shipping', 'track@parcel.example', 'Your griddle is out for delivery', 'Order 88213. Delivery Saturday between 2 and 4 PM. Someone has to sign for it.'],
    ['Account Security', 'support@paypa1-alerts.example', 'Your account is limited!', 'Dear customer, your account was limited. Confirm your password within 24 hours at http://paypa1-alerts.example/login or your money is lost.'],
    ['Mom', 'linh.tran@mail.example', 'Christmas dinner', 'Con oi, dinner is at 5 on Friday. Bring the pickled mustard greens and pick up grandpa at 4. Love, mom'],
    ['Jonas Beck', 'jonas@beckfoods.example', 'Invoice 2041 overdue', 'Hello Alex, invoice 2041 over $612.40 was due December 18. Please pay by the end of the month. Jonas'],
  ]) await put(mail)
  await imap.close()
  return { provider: 'other', address: user, name: 'Alex Tran', password: 'app-pass', imapHost: '127.0.0.1:1143', caldav: 'http://127.0.0.1:5232/' }
}
const day = (n, zone = 'America/Chicago') => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(Date.now() + n * DAY)
export async function makeCalendar(forge) {
  const add = async e => forge.accounts.addEvent((await forge.accounts.prepareEvent(e)).payload)
  await add({ title: 'Kitchen inspection prep with Marco', start: `${day(1)}T10:00`, end: `${day(1)}T11:00`, location: 'Shared kitchen, 2210 Elm St' })
  await add({ title: 'Dinner at Mom\'s', start: `${day(1)}T17:00`, end: `${day(1)}T21:00` })
  await add({ title: 'Dentist', start: `${day(2)}T14:30`, end: `${day(2)}T15:30`, location: 'Lakeview Family Dental' })
  await add({ title: 'Call with accountant', start: `${day(4)}T11:30`, end: `${day(4)}T12:30` })
  await add({ title: 'Supplier tasting', start: `${day(4)}T12:00`, end: `${day(4)}T13:00` })
}
const PAGES = [
  { url: 'https://www.screenlab.example/best-portable-monitors', date: '2026-11-30', title: 'The best portable monitors of 2026 - ScreenLab', text: 'We tested 14 portable monitors. Best for most people: Arzopa Z1RC, 16 inch, 2560x1600, 500 nits, 780 g, about $130. Best under $100: KYY K3, 15.6 inch, 1080p, 300 nits, $80, dull colors. Best for Mac: ViewSonic VG1656, 16 inch, $189. All three take power and picture over one USB-C cable.' },
  { url: 'https://www.gadgetpost.example/arzopa-z1rc-review', date: '2026-10-12', title: 'Arzopa Z1RC review: bright, light, wobbly stand', text: 'The Z1RC costs $129.99 at the maker, often $109 on sale. Bright and sharp. The kickstand has only one angle, and the speakers are poor. One of our two units had a dead pixel.' },
  { url: 'https://forum.linuxdesk.example/t/portable-monitor-usb-c/8812', date: '2026-08-02', title: 'Portable monitor over USB-C on Ubuntu', text: 'KYY K3 works out of the box on Ubuntu 24.04. Arzopa Z1RC works too, but set scaling to 150 percent.' },
  { url: 'https://weather.example/chicago', date: '2026-12-24', title: 'Chicago weather: 7 day forecast', text: 'Friday Dec 25: snow in the morning, 28 F, wind 15 mph. Saturday: cloudy, 31 F. Sunday: sun, 35 F. Roads may be slippery on Friday until noon.' },
  { url: 'https://www.cityofchicago.example/popup-permit', date: '2026-03-01', title: 'Pop-up food permits', text: 'A pop-up user licence costs $75 for 5 days, $175 for 30 days. Apply at least 14 days before. You need a shared kitchen agreement, a food handler certificate and proof of insurance.' },
  { url: 'https://caterprice.example/burger-catering-price-per-person', date: '2026-06-20', title: 'Burger catering prices per person', text: 'Typical price for burger catering in the Midwest: $16 to $24 per person with two sides. Groups over 75 often get 5 to 10 percent off.' },
]
/** They stand in shops.mjs, for a real browser. */
const SHOPS = /^https?:\/\/(?:www\.)?(?:griddleworld|bunshop|lakeviewdental|beckfoods|recipeclub)\.example(?:\/|$)/
export function fakeWeb(os, { search = true } = {}) {
  const swap = (name, execute) => { const old = os.tools.get(name); os.tools.register({ ...old, execute }) }
  swap('web_search', async ({ query, limit = 6 }) => {
    if (!search) return { results: [], problems: ['DuckDuckGo doesn\'t answer programs from this server right now.'], hint: 'The search itself didn\'t work. If it stays that way, tell the owner that they can add a key for Brave or Tavily, or the address of their own SearXNG server, in the app under Connections, Web search.' }
    const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2)
    const found = PAGES.map(p => [words.filter(w => (p.title + p.text + p.url).toLowerCase().includes(w)).length, p]).filter(([n]) => n > 0).sort((a, b) => b[0] - a[0]).slice(0, limit)
    return found.length === 0 ? { results: [], problems: ['Brave found nothing.'], hint: 'Try fewer or other words.' } : { searchedWith: 'Brave', results: found.map(([, p]) => ({ title: p.title, url: p.url, extract: `${p.text.slice(0, 140)}…`, date: p.date })) }
  })
  swap('web_fetch', async ({ url }) => {
    const page = PAGES.find(p => p.url === String(url).replace(/\/$/, ''))
    if (page === undefined && SHOPS.test(url)) return { ok: true, status: 200, finalUrl: url, redirects: 0, contentType: 'text/html', untrustedExternal: true, title: '', body: 'This page needs JavaScript.' }
    if (page === undefined) throw new Error('fetch failed: getaddrinfo ENOTFOUND')
    return { ok: true, status: 200, finalUrl: page.url, redirects: 0, contentType: 'text/html', untrustedExternal: true, title: page.title, body: page.text }
  })
}
