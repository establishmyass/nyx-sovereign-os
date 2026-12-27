/**
 * A desktop that nobody sits at, such as one in a container beside Nyx. She comes to it through a socket in a folder
 * that only the two share, so it needs no key and no network. The owner sees it in the app and can use it there.
 *
 * - `GET /picture`: the screen as PNG, with its number in `x-mark`. With `?mark=` of the one from before it is 204 when nothing changed.
 * - `POST /hand`: what the owner does, as JSON.
 * - `/line` with an upgrade to the protocol: the same messages as from the owner's own computer.
 */

import { chmodSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { openDesk } from './desk.js'
import { openFrames } from './frames.js'
import { openTalk } from './link.js'
import { PROTOCOL, writeMessage } from './messages.js'
import { writePng } from './picture.js'

const MOST_INPUT = 65_536

/**
 * @param {object} options
 * @param {string} options.path of the socket
 * @param {import('./driver.js').Driver} options.driver
 * @param {{ picture: () => Promise<import('./picture.js').Picture>, hand: (input: any) => Promise<void> }} options.owner their eyes and hands there
 */
export async function openDoor({ path, driver, owner }) {
  /** The one line to Nyx. @type {{ send: (message: string | Buffer) => void, close: () => void } | undefined} */
  let line
  const desk = openDesk({ driver, tell: (event) => { line?.send(writeMessage(event)) } })

  /** @type {{ mark: string, pixels: Buffer, png: Buffer | undefined, width: number, height: number } | undefined} */
  let last
  let count = 0
  // A new start counts from the beginning, and an old picture must not pass for the same.
  const start = Date.now().toString(36)
  async function shoot() {
    const { pixels, width, height } = await owner.picture()
    if (last === undefined || !last.pixels.equals(pixels)) last = { mark: `${start}-${count += 1}`, pixels, png: undefined, width, height }
    return last
  }
  /** What the owner did, one after the other. */
  let done = Promise.resolve()

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async function answer(req, res) {
    const url = new URL(req.url ?? '/', 'http://desktop')
    if (req.method === 'GET' && url.pathname === '/picture') {
      const shot = await shoot()
      if (url.searchParams.get('mark') === shot.mark) { res.writeHead(204).end(); return }
      shot.png ??= writePng(shot)
      res.writeHead(200, { 'content-type': 'image/png', 'x-mark': shot.mark, 'x-size': `${shot.width}x${shot.height}` }).end(shot.png)
      return
    }
    if (req.method === 'POST' && url.pathname === '/hand') {
      let text = ''
      for await (const part of req.setEncoding('utf8')) { text += part; if (text.length > MOST_INPUT) throw new Error('That is too much at once.') }
      const input = JSON.parse(text)
      const mine = done.then(() => owner.hand(input))
      done = mine.catch(() => undefined)
      await mine
      res.writeHead(204).end()
      return
    }
    res.writeHead(404).end()
  }

  const server = createServer((req, res) => {
    answer(req, res).catch((error) => { if (!res.headersSent) res.writeHead(400); res.end(error instanceof Error ? error.message : String(error)) })
  })
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => undefined)
    if (req.url !== '/line' || req.headers.upgrade !== PROTOCOL) { socket.end('HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\n\r\n'); return }
    // There is one Nyx. A new line takes the place of an old one that nobody ended.
    line?.close()
    socket.write(`HTTP/1.1 101 Go on\r\nupgrade: ${PROTOCOL}\r\nconnection: Upgrade\r\n\r\n`)
    const mine = openFrames(socket, {
      heard: (message) => { talk.hear(message) },
      closed: () => { talk.end(); if (line === mine) { line = undefined; desk.end() } },
    })
    line = mine
    const talk = openTalk({ send: mine.send, silent: mine.close, missing: () => driver.missing(), answer: desk.answer })
    talk.begin()
  })
  rmSync(path, { force: true })
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(path, () => { ready(undefined) }) })
  chmodSync(path, 0o660)

  return {
    desk,
    async close() {
      line?.close()
      server.close()
      server.closeAllConnections()
      await driver.close()
    },
  }
}
