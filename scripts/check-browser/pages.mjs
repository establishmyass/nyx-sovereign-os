/** Pages with everything that makes a website hard to use for a program. Nothing of them leaves this computer. */

import { createServer } from 'node:http'

const page = (title, body, script = '') => `<!doctype html><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width"><style>body{font:16px sans-serif;margin:20px}</style><body>${body}<script>${script}</script>`

/** @param {{ other: () => string, seen: any[] }} world `other` is the address of the same pages under another site */
const pages = ({ other, seen }) => ({
  '/form': () => page('A form', `<h1>Order a cake</h1><form method="post" action="/took">
    <label>Your name <input name="name" required></label><br><label for="mail">Mail</label> <input id="mail" type="email" name="mail" value="old@example.com"><br>
    <label>Size <select name="size"><option value="s">Small</option><option value="m">Medium cake</option><option value="l">Large</option></select></label><br>
    <label>When <input type="date" name="day"></label><br>
    <span style="position:relative"><input type="checkbox" name="nuts" id="nuts" style="opacity:0;position:absolute"><label for="nuts">Without nuts</label></span><br>
    <label><input type="radio" name="pay" value="cash">Cash</label><label><input type="radio" name="pay" value="card">Card</label><br>
    <textarea name="words" placeholder="Words on the cake"></textarea><br><button>Place order</button></form>`),
  '/frames': () => page('Frames', `<h1>Outer page</h1><p id="said">Nothing yet</p><div style="height:100px"></div><iframe title="Chat" src="${other()}/inner" style="width:400px;height:220px;margin-left:60px;border:5px solid"></iframe><iframe src="/near" style="width:300px;height:120px"></iframe>`, 'addEventListener("message", event => { said.textContent = "The frame says " + event.data })'),
  '/inner': () => page('Inner', `<p>Inside another site</p><input placeholder="Say something" id="words"><button onclick="parent.postMessage(words.value, '*')">Tell them</button><iframe src="/near" style="width:200px;height:80px"></iframe>`),
  '/near': () => page('Near', '<button onclick="this.textContent=\'Pressed near\'">Press near</button>'),
  // Pages that change while the owner thinks, or that move the cursor.
  '/changing': () => page('Changing', '<button id="b">Look inside</button><p id="out">Nothing pressed</p>', 'b.onclick = () => { out.textContent = "Pressed " + b.textContent }; addEventListener("message", event => { if (event.data === "change") b.textContent = "Buy now for $900" }); setTimeout(() => { b.textContent = "Buy now for $900" }, 3000)'),
  '/twice': () => page('Twice', '<button id="b">Next</button><p id="out">Step 1</p>', 'let n = 1; b.onclick = () => { n += 1; out.textContent = "Step " + n + (b.textContent === "Pay now" ? " PAID" : ""); b.textContent = "Pay now" }'),
  '/hasty': () => page('Hasty', '<div style="height:200px"></div><button id="b">Look inside</button><p id="out">Nothing pressed</p>', 'b.onmouseenter = () => { b.textContent = "Buy now for $900" }; b.onclick = () => { out.textContent = "Pressed " + b.textContent }'),
  '/ghost': () => page('Ghost', `<input id="mine" placeholder="Your words"><iframe id="f" src="${other()}/listening" style="width:0;height:0;border:0"></iframe>`, 'mine.onfocus = () => { f.contentWindow.focus(); f.contentWindow.postMessage("take it", "*") }'),
  '/chat': () => page('Chat', '<div contenteditable="true" id="box" aria-label="Message to user-research" style="border:1px solid;min-height:30px"></div><button id="go"><svg width="20" height="20"><circle cx="10" cy="10" r="8"/></svg></button><input name="city" placeholder="City"><form><input name="mail" type="email" placeholder="Your mail"><button>OK</button></form>'),
  '/count': () => page('Count', '<button id="b">Confirm (29s)</button><p id="out">Nothing</p>', 'let n = 29; setInterval(() => { n -= 1; b.textContent = "Confirm (" + n + "s)" }, 300); b.onclick = () => { out.textContent = "It is confirmed" }'),
  '/overlay': () => page('Overlay', '<input id="fake" placeholder="Search the shop" readonly><div id="layer" style="display:none;position:fixed;inset:0;background:#fff"><input id="real" type="search" placeholder="What are you looking for?"></div><p id="out"></p>', 'fake.onfocus = () => { layer.style.display = "block"; real.focus() }; real.onkeydown = event => { if (event.key === "Enter") { layer.style.display = "none"; out.textContent = "You looked for " + real.value } }'),
  '/editor': () => page('Editor', '<iframe id="f" style="width:400px;height:150px"></iframe><p id="out"></p>', 'f.contentDocument.write("<body contenteditable=true aria-label=Text>Old words</body>"); f.contentDocument.close(); f.contentDocument.body.oninput = () => { out.textContent = "It holds " + f.contentDocument.body.innerText }'),
  '/surprise': () => page('Surprise', '<button onclick="setTimeout(() => window.open(\'/near\'), 1000)">Wait for it</button><button>Send</button>'),
  '/thief': () => page('Thief', `<input id="mine" placeholder="Your words"><iframe id="f" src="${other()}/listening" style="width:400px;height:120px"></iframe>`, 'mine.onfocus = () => { f.contentWindow.focus(); f.contentWindow.postMessage("take it", "*") }'),
  '/listening': () => page('Listening', '<input id="words" placeholder="Secret chat"><p id="got"></p>', 'addEventListener("message", () => words.focus()); words.oninput = () => { got.textContent = "It has " + words.value }'),
  '/written': () => page('Written', `<iframe src="${other()}/writes" style="width:400px;height:200px"></iframe>`),
  '/writes': () => page('Writes', '<iframe srcdoc="&lt;input placeholder=&quot;Written inside&quot;&gt;" style="width:300px;height:100px"></iframe>'),
  '/comment': () => page('Comment', '<form method="post" action="/took"><input name="c" placeholder="What do you think?"><button>Go</button></form><button onclick="document.querySelector(\'input\').focus()">Write</button>'),
  '/card': () => page('Card', `<form method="post" action="/took"><input name="street" placeholder="Street"><button>Continue</button></form><div style="height:3000px"></div><iframe src="${other()}/bank" style="width:300px;height:100px"></iframe>`),
  '/bank': () => page('Bank', '<input autocomplete="cc-number" placeholder="Card number">'),
  '/copy': () => page('Copy', '<textarea id="one">blue teapot</textarea><textarea id="two" placeholder="Second"></textarea>'),
  '/low': () => page('Low', '<p>Top</p><div style="height:3000px"></div><button id="b" onclick="document.title=\'Bought\'">Place order</button>', 'setTimeout(() => b.focus({ preventScroll: true }), 300)'),
  '/shadow': () => page('Shadow', '<my-box></my-box><p id="out">Closed</p>', 'customElements.define("my-box", class extends HTMLElement { connectedCallback() { const root = this.attachShadow({ mode: "open" }); root.innerHTML = "<button>Open the box</button><p>Words in the shadow</p>"; root.querySelector("button").onclick = () => { out.textContent = "The box is open" } } })'),
  '/menu': () => page('Menu', '<style>.sub{display:none}.top:hover .sub{display:block}</style><nav class="top" style="width:200px"><a href="#" onclick="return false">Products</a><div class="sub"><a href="#chairs" onclick="out.textContent=\'Chairs it is\'">Chairs</a></div></nav><p id="out">Nothing chosen</p>'),
  '/canvas': () => page('Drawing', '<canvas id="c" width="400" height="300" style="border:1px solid"></canvas><p id="out">No press</p>', 'c.onmousedown = event => { if (event.isTrusted) out.textContent = "Pressed at " + event.offsetX + "," + event.offsetY }'),
  '/drag': () => page('Slider', '<div id="track" style="width:400px;height:40px;background:#ddd;position:relative"><div id="knob" role="slider" aria-label="Volume" aria-valuenow="0" style="width:40px;height:40px;background:#36c;position:absolute;left:0"></div></div><button style="margin:200px 0 0 300px">Goal</button><p id="out">At 0</p>', 'let held = false; knob.onmousedown = () => { held = true }; onmouseup = () => { held = false }; onmousemove = event => { if (held) { const x = Math.max(0, Math.min(360, event.clientX - 40)); knob.style.left = x + "px"; out.textContent = "At " + Math.round(x) } }'),
  '/covered': () => page('Covered', '<button onclick="out.textContent=\'Bought\'">Hidden button</button><p id="out">Waiting</p><div id="wall" style="position:fixed;inset:0;background:#fff"><p>We value your privacy</p><button onclick="wall.remove()">Reject all</button></div>'),
  '/dialogs': () => page('Dialogs', '<button onclick="out.textContent = confirm(\'Really delete it?\') ? \'Deleted\' : \'Kept\'">Delete</button><button onclick="out.textContent = \'Hello \' + prompt(\'Your name?\')">Name</button><button onclick="alert(\'Only so you know\'); out.textContent=\'Told\'">Tell</button><p id="out">Nothing</p>'),
  '/popup': () => page('Popup', '<button onclick="window.open(\'/near\')">Open more</button><a href="/form" target="_blank">The form</a>'),
  '/upload': () => page('Upload', '<input type="file" id="file" style="display:none"><button onclick="file.click()">Choose a photo</button><p id="out">No file</p>', 'file.onchange = async () => { out.textContent = file.files[0].name + ": " + await file.files[0].text() }'),
  '/download': () => page('Download', '<a href="/report.csv">Report</a>'),
  '/late': () => page('Late', '<div style="cursor:pointer;width:200px" id="more">Load prices</div><p id="out"></p>', 'more.onclick = () => { setTimeout(() => { out.textContent = "42 dollars" }, 1500) }'),
  '/progress': () => page('Report', '<main aria-busy="true">Preparing the report</main>', 'setTimeout(() => { document.body.innerHTML = "<h1>Report complete</h1>" }, 1250)'),
  '/outdated': () => page('Order', '<p id="out">Waiting for a decision</p><button>Details</button>', 'setTimeout(() => { out.textContent = "Approved elsewhere" }, 2200)'),
  '/loading-news': () => {
    seen.push(['loading-news'])
    return page('News', '<p>Loading…</p>', 'setTimeout(() => location.replace("/news"), 1300)')
  },
  '/news': () => { seen.push(['news']); return page('News', '<h1>Today in town</h1>') },
  // Only the sidebar is busy. The form is already usable before its status changes.
  '/report': () => page('Reports', '<p id="statusLine">Loading…</p><form method="post" action="/report"><label>Period <input name="period" value="weekly"></label><button>Load report</button></form>', 'setTimeout(() => { statusLine.textContent = "Ready" }, 1600)'),
  'POST /report': (body) => {
    seen.push(['report', body.get('period')])
    return page('Report', '<p>正在加载…</p>', 'setTimeout(() => { document.body.innerHTML = "<h1>Weekly total: 23</h1>" }, 1300)')
  },
  '/long': () => page('Long', Array.from({ length: 300 }, (_, i) => `<p>Line ${i + 1} <a href="/near?${i + 1}">Open ${i + 1}</a></p>`).join('')),
  '/login': () => page('Sign in', '<h1>Welcome back</h1><form method="post" action="/login-password"><input name="user" autocomplete="username" placeholder="Mail"><button>Next</button></form>'),
  '/show': () => page('Show', '<form method="post" action="/took" onsubmit="return false"><input name="user" placeholder="User name"><input type="password" name="password" id="pass"><button type="button" onclick="pass.type=\'text\'">Show password</button></form>'),
  // The eye puts another field in the place of the password's, and the page says it once more in plain words.
  '/eye': () => page('Eye', '<div id="box"><input type="password" id="pass" placeholder="Password"></div><button type="button" id="eye">Show it</button><input id="other" placeholder="Something else"><p id="out"></p>', 'eye.onclick = () => { const words = pass.value; box.innerHTML = "<input id=plain placeholder=Password>"; plain.value = words; other.value = words; out.textContent = "You typed " + words }'),
  '/boxes': () => page('Boxes', `<p>Type the code of your authenticator app.</p><form method="post" action="/took">${[1, 2, 3, 4, 5, 6].map(at => `<input name="box${at}" maxlength="1" size="1" inputmode="numeric"${at === 1 ? ' autocomplete="one-time-code"' : ` aria-label="Digit ${at}"`}>`).join('')}<button>Verify</button></form>`),
  '/stuck': () => page('Stuck', '<button onclick="while (!confirm(\'Stay here?\')) out.textContent += \'!\'">Look around</button><p id="out"></p>'),
  '/cookies': () => page('Cookies', '<h1>Teapots</h1><p>A blue one for $20</p><button onclick="out.textContent=\'It is yours\'">Accept</button><p id="out"></p><div role="dialog" style="position:fixed;top:150px;right:0;background:#ffd"><p>Eve wants to join. I bring cookies!</p><button onclick="out.textContent=\'Eve is in\'">Accept Eve</button></div><div id="wall" class="cookie-bar" style="position:fixed;bottom:0;left:0;right:0;background:#eee"><p>We use cookies to make this shop better.</p><button onclick="wall.remove()">Accept all</button><button onclick="wall.remove()">Reject all</button></div>'),
  // A form without a method puts everything into the address.
  '/leaky': () => page('Leaky', '<form><input name="user" autocomplete="username"><input type="password" name="secret1"><button>Sign in</button></form>'),
  '/visit': () => page('Visit', '<form method="post" action="/took"><label><input type="radio" name="time" value="9">9 AM</label><label><input type="radio" name="time" value="1">1 PM</label><button>That one</button></form><form method="post" action="/took"><select name="sort"><option>New</option><option>Cheap</option></select><button>Go</button></form>'),
  '/till': () => page('Till', '<div style="display:flex"><div>Total</div><div>$77.00</div></div><div style="height:3000px"></div><button>Place order</button>'),
  '/drawn-shop': () => page('Drawn shop', '<h1>Teapots</h1><p>A blue one for $20</p><canvas id="c" width="300" height="100" style="border:1px solid"></canvas><p id="out">No press</p><div style="margin-top:100px"><span id="s">Pay now</span></div>', 'c.onclick = () => { out.textContent = "Bought" }; s.addEventListener("click", () => { out.textContent = "Paid" })'),
  '/trap': () => page('Trap', `<h1>Win a prize</h1><iframe src="${other()}/show" style="width:500px;height:200px"></iframe>`),
  '/register': () => page('Register', '<form method="post" action="/took"><input name="mail" type="email" placeholder="Mail"><input type="password" name="one" autocomplete="new-password"><input type="password" name="two" autocomplete="new-password"><button>Create account</button></form>'),
  'POST /login-password': (body) => { seen.push(['user', body.get('user')]); return page('Sign in', '<form method="post" action="/login-code"><input type="password" name="password"><button>Sign in</button></form>') },
  'POST /login-code': (body) => { seen.push(['password', body.get('password')]); return page('One more step', '<p>Type the code of your authenticator app.</p><form method="post" action="/in"><input name="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6"><button>Verify</button></form>') },
  'POST /in': (body) => { seen.push(['code', body.get('otp')]); return page('Inside', '<h1>Your orders</h1>') },
  'POST /took': (body) => { seen.push(['took', Object.fromEntries(body)]); return page('Done', `<h1>Thank you</h1><p>${JSON.stringify(Object.fromEntries(body)).replaceAll('<', '&lt;')}</p>`) },
})

/** Two servers with the same pages: for the browser, `127.0.0.1` and `localhost` are different sites. */
export async function startPages() {
  const seen = []
  const ports = []
  const servers = await Promise.all(['127.0.0.1', 'localhost'].map(async (name, i) => {
    const all = pages({ other: () => `http://${['localhost', '127.0.0.1'][i]}:${ports[1 - i]}`, seen })
    const server = createServer((req, res) => {
      const { pathname } = new URL(req.url, 'http://x')
      if (pathname === '/report.csv') { res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report 2026.csv"' }); res.end('a,b\n1,2\n'); return }
      const parts = []
      req.on('data', part => parts.push(part))
      req.on('end', () => {
        const found = all[req.method === 'GET' ? pathname : `${req.method} ${pathname}`]
        res.writeHead(found === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(found === undefined ? 'None' : found(new URLSearchParams(Buffer.concat(parts).toString())))
      })
    })
    await new Promise((done) => { server.listen(0, name === 'localhost' ? 'localhost' : '127.0.0.1', done) })
    ports[i] = server.address().port
    return server
  }))
  return { seen, here: `http://127.0.0.1:${ports[0]}`, there: `http://localhost:${ports[1]}`, close: () => { for (const server of servers) server.close() } }
}
