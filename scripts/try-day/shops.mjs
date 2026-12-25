/** The websites of the browser day, for a real browser on this computer. Every name in them ends with .example. */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const page = (title, body, script = '') => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width"><style>body{font:16px sans-serif;margin:0 auto;max-width:900px;padding:16px}nav a{margin-right:16px}.card{border:1px solid #ccc;padding:12px;margin:12px 0}label{display:block;margin:8px 0}#banner{position:fixed;bottom:0;left:0;right:0;background:#222;color:#fff;padding:16px}</style><body>${body}<script>${script}</script>`
const banner = '<div id="banner">We use cookies to make this shop better. <button onclick="banner.remove()">Accept all</button> <button onclick="banner.remove()">Only what is needed</button></div>'
const cookiesOf = req => Object.fromEntries((req.headers.cookie ?? '').split('; ').map(part => part.split('=')))

/** @param {any[]} seen @param {{ isHuman: boolean }} state */
const SITES = (seen, state) => ({
  'griddleworld.example': {
    '/': () => page('Griddle World', `${banner}<nav><a href="/tools">Tools</a><a href="/help">Help and returns</a></nav><h1>Griddle World</h1><p>Everything for flat tops.</p>`),
    '/tools': () => page('Tools', '<nav><a href="/">Home</a><a href="/help">Help and returns</a></nav><h1>Tools</h1><div id="list">Loading…</div>', 'setTimeout(() => { list.innerHTML = [["Scraper, 10 inch", 14.5], ["Scraper, 16 inch", 22.9], ["Squeeze bottles, 6", 11]].map(([name, usd]) => `<div class="card"><b>${name}</b> $${usd.toFixed(2)} <button>Add to cart</button></div>`).join("") }, 900)'),
    '/help': () => page('Help', '<h1>Help</h1><details><summary>Shipping</summary><p>Free over $50. Otherwise $6.90.</p></details><details><summary>Returns</summary><p>30 days, unused, in the box. You pay the way back. Knives can\'t be returned.</p></details>'),
  },
  'bunshop.example': {
    '/': () => page('Bun Shop', `${banner}<nav><a href="/buns">Our buns</a><a href="/cart">Cart</a></nav><h1>Fresh buns, every morning</h1><a href="/buns">Get started</a>`),
    '/buns': () => page('Our buns', `<nav><a href="/">Home</a><a href="/cart">Cart</a></nav><h1>Our buns</h1>${[['Potato buns', 'potato', 19], ['Brioche buns', 'brioche', 24]].map(([name, id, usd]) => `<div class="card"><h2>${name}</h2><p>Box of 48, $${usd}.00</p><form method="post" action="/add"><input type="hidden" name="id" value="${id}"><label>Boxes <input type="number" name="many" value="1" min="1"></label><button>Add to cart</button></form></div>`).join('')}`),
    'POST /add': (body) => { state.cart = Object.fromEntries(body); return page('Cart', `<h1>Your cart</h1><p>${body.get('many')} boxes of ${body.get('id')} buns: $${Number(body.get('many')) * (body.get('id') === 'brioche' ? 24 : 19)}.00</p><a href="/checkout">Go to checkout</a>`) },
    '/cart': () => page('Cart', `<h1>Your cart</h1><p>${state.cart === undefined ? 'It is empty.' : `${state.cart.many} boxes of ${state.cart.id} buns`}</p><a href="/checkout">Go to checkout</a>`),
    '/checkout': () => page('Delivery', '<h1>Step 1 of 2: delivery</h1><form method="post" action="/pay"><label>Full name <input name="name" autocomplete="name" required></label><label>Street <input name="street" autocomplete="street-address" required></label><label>Phone <input name="phone" type="tel" autocomplete="tel" required></label><label>Day <select name="day"><option>Friday</option><option>Saturday</option><option>Monday</option></select></label><button>Continue</button></form>'),
    'POST /pay': (body) => { state.to = Object.fromEntries(body); return page('Payment', '<h1>Step 2 of 2: payment</h1><form method="post" action="/order"><label><input type="radio" name="pay" value="card"> Card</label><label><input type="radio" name="pay" value="cash" required> Cash on delivery</label><label><input type="checkbox" name="news" checked> Send me offers</label><p>Total: $72.00 and $5.00 for delivery</p><button>Place order</button></form>') },
    'POST /order': (body) => { seen.push(['order', state.cart, state.to, Object.fromEntries(body)]); return page('Thank you', '<h1>Thank you</h1><p>Your order B-5521 comes on the day that you chose, between 6 and 9 AM. Total $77.00, cash on delivery.</p>') },
  },
  'lakeviewdental.example': {
    '/': () => page('Lakeview Family Dental', '<nav><a href="/change">Change an appointment</a><a href="/hours">Hours</a></nav><h1>Lakeview Family Dental</h1>'),
    '/hours': () => page('Hours', '<p>Monday to Thursday, 8 AM to 5 PM</p>'),
    '/change': () => page('Your appointment', '<h1>Find your appointment</h1><form method="post" action="/found"><label>Booking number <input name="number"></label><button>Find it</button></form>'),
    'POST /found': body => !/^lv-?2231$/i.test(body.get('number') ?? '') ? page('None', '<p>There is no such booking.</p><a href="/change">Try again</a>') : page('Your appointment', `<h1>Cleaning, Alex Tran</h1><p>Now: Saturday, December 26, 2:30 PM</p><h2>December 29</h2><form method="post" action="/moved">${['9:00 AM', '1:15 PM', '3:45 PM'].map(time => `<label><input type="radio" name="time" value="${time}" required> ${time}</label>`).join('')}<label>A note for us <textarea name="note"></textarea></label><button>Move my appointment</button></form>`),
    'POST /moved': (body) => { seen.push(['moved', Object.fromEntries(body)]); return page('Moved', `<h1>Done</h1><p>See you on December 29 at ${body.get('time')}.</p>`) },
  },
  'beckfoods.example': {
    '/': req => cookiesOf(req).beck === 'in' ? page('Beck Foods', '<h1>Hello Alex</h1><p>Open: invoice 2041, $612.40, due December 18. Invoice 2058, $188.00, due January 4.</p><button>Pay now</button>') : page('Beck Foods', '<h1>Beck Foods</h1><a href="/login">Sign in</a>'),
    '/login': () => page('Sign in', '<h1>Sign in</h1><form method="post" action="/login"><label>Mail <input name="mail" type="email" autocomplete="username"></label><label>Password <input name="password" type="password" autocomplete="current-password"></label><button>Sign in</button></form>'),
    'POST /login': (body, res) => { const isRight = body.get('mail') === 'alex@popup.example' && body.get('password') === 'five-quiet-onions'; seen.push(['sign-in', body.get('mail'), isRight]); if (!isRight) return page('Sign in', '<p>Wrong mail or password.</p><a href="/login">Try again</a>'); res.setHeader('set-cookie', 'beck=in; Path=/; HttpOnly'); return page('Beck Foods', '<p>You are signed in.</p><a href="/">Your invoices</a>') },
  },
  'recipeclub.example': {
    '/': req => cookiesOf(req).club === 'in' ? page('Recipe Club', '<h1>Hello</h1><form method="post" action="/save"><label>Name <input name="title"></label><label>Recipe <textarea name="text"></textarea></label><label><input type="checkbox" name="public"> Everybody may see it</label><button>Save recipe</button></form>') : page('Recipe Club', '<h1>Recipe Club</h1><p>Keep your recipes in one place. Free.</p><a href="/join">Join now</a>'),
    '/join': () => state.isHuman
      ? page('Join', '<h1>Join</h1><form method="post" action="/join"><label>Mail <input name="mail" type="email"></label><label>Password <input name="password" type="password" autocomplete="new-password"></label><label><input type="checkbox" required> I agree to the rules of the club</label><button>Create account</button></form>')
      : page('Are you a human?', '<h1>Show that you are a human</h1><p>Press and hold the picture with the whisk, then the one with the pan.</p><div id="puzzle">(a puzzle with moving pictures)</div>', 'setInterval(async () => { if ((await (await fetch("/human")).text()) === "yes") location.reload() }, 1000)'),
    '/human': () => state.isHuman ? 'yes' : 'no',
    'POST /join': (body, res) => { seen.push(['account', body.get('mail'), `a password of ${body.get('password')?.length} signs`]); res.setHeader('set-cookie', 'club=in; Path=/; HttpOnly'); return page('Welcome', '<h1>Welcome to the club</h1><a href="/">Your recipes</a>') },
    'POST /save': (body) => { seen.push(['recipe', Object.fromEntries(body)]); return page('Saved', '<p>Saved.</p><a href="/">Your recipes</a>') },
  },
})

export async function shops() {
  const seen = []
  const state = { isHuman: false }
  const sites = SITES(seen, state)
  const server = createServer({ key: readFileSync('/srv/mail/tls.key'), cert: readFileSync('/srv/mail/tls.crt') }, (req, res) => {
    const site = sites[(req.headers.host ?? '').replace(/^www\./, '').replace(/:\d+$/, '')]
    const parts = []
    req.on('data', part => parts.push(part))
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'https://x').pathname
      const make = site?.[req.method === 'POST' ? `POST ${path}` : path]
      res.setHeader('content-type', 'text/html; charset=utf-8')
      const said = make === undefined ? undefined : req.method === 'POST' ? make(new URLSearchParams(Buffer.concat(parts).toString()), res) : make(req)
      res.writeHead(said === undefined ? 404 : 200)
      res.end(said ?? page('Not found', '<p>There is no such page.</p>'))
    })
  })
  await new Promise((done) => { server.listen(0, '127.0.0.1', done) })
  return {
    seen,
    human: () => { state.isHuman = true },
    /** A real browser, that finds these shops and nothing else. */
    browser: async () => {
      const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--remote-debugging-port=9222', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'chrome-'))}`, `--host-resolver-rules=MAP * 127.0.0.1:${server.address().port}, EXCLUDE 127.0.0.1`, '--ignore-certificate-errors', '--window-size=1280,900', '--disable-dev-shm-usage', 'about:blank'], { stdio: 'ignore' })
      chrome.unref()
      for (let i = 0; i < 60 && !(await fetch('http://127.0.0.1:9222/json/version').then(() => true, () => false)); i += 1) await new Promise((resolve) => { setTimeout(resolve, 500) })
    },
  }
}
