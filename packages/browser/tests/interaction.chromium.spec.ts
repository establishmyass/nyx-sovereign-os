import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialsVault, SettingsStore } from '@nyx-os/kernel'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { HerBrowser, LoginBook } from '../src/index.ts'

const binary = process.env.NYX_TEST_CHROMIUM
const target = (text: string, name: string): number => {
  const mark = new RegExp('\\[(\\d+) [^\\]]*?"' + name + '"').exec(text)
  if (mark === null) throw new Error('Missing ' + name + ' in ' + text)
  return Number(mark[1])
}

describe.skipIf(!binary)('interactions with a changing document in Chromium', { timeout: 20_000 }, () => {
  let root: string
  let processHandle: ChildProcess
  let browser: HerBrowser
  let html = ''
  let origin = ''
  const owner = 'local-test'
  const server = createServer((req, res) => {
    if (req.url !== '/') { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end('<!doctype html><meta charset="utf-8">' + html)
  })
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'nyx-interactions-'))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string' || binary === undefined) throw new Error('Missing test fixture')
    origin = 'http://127.0.0.1:' + address.port
    processHandle = spawn(binary, [
      '--headless=new', '--remote-debugging-port=0', '--disable-background-networking', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + join(root, 'profile'),
      '--no-first-run', '--no-sandbox', '--window-size=1280,900', 'about:blank',
    ], { stdio: 'ignore' })
    const port = (): string | undefined => readFileSync(join(root, 'profile', 'DevToolsActivePort'), 'utf8').split('\n')[0]
    await vi.waitFor(() => expect(port()).toMatch(/^\d+$/), { timeout: 20_000 })
    const vault = new CredentialsVault({ homeDir: root, env: {} })
    const settings = new SettingsStore()
    browser = new HerBrowser({
      address: { url: 'http://127.0.0.1:' + port() },
      workspace: () => { throw new Error('No files in the interaction fixture') },
      logins: new LoginBook(() => vault, () => settings),
    })
  }, 25_000)
  afterAll(async () => {
    browser?.close()
    server.close()
    server.closeAllConnections()
    if (processHandle?.exitCode === null && processHandle.signalCode === null) {
      const closed = once(processHandle, 'exit')
      processHandle.kill()
      await closed
    }
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  it('remeasures a target after scrolling triggers layout, clicking only once', async () => {
    html = `<div style="height:1800px"></div>
      <button id="moving" onclick="this.textContent='Clicks '+(++clicks)">Move</button>
      <script>let clicks=0; addEventListener('scroll',()=>moving.style.marginLeft='320px',{once:true})</script>`
    await browser.open(owner, origin)
    const page = await browser.readAll(owner, 0)
    const result = await browser.click(owner, target(page.text, 'Move'))
    expect(result.text).toContain('Clicks 1')
  })

  it('stops typing when a second field takes focus on the same site', async () => {
    html = `<input aria-label="Name" oninput="other.focus()">
      <input id="other" aria-label="Other" value="unchanged" onkeydown="if(event.key==='Enter') this.value='sent'">`
    const page = await browser.open(owner, origin)
    await expect(browser.type(owner, 'abc', { into: target(page.text, 'Name'), withEnter: true })).rejects.toThrow(/cursor/)
    const after = await browser.look(owner, false)
    expect(after.text).toContain('holds "a"')
    expect(after.text).toContain('holds "unchanged"')
  })

  it('does not press Enter elsewhere when focus changes on the final character', async () => {
    html = `<input aria-label="Name" oninput="other.focus()">
      <button id="other" onclick="this.textContent='sent'">Other</button>`
    const page = await browser.open(owner, origin)
    await expect(browser.type(owner, 'a', { into: target(page.text, 'Name'), withEnter: true })).rejects.toThrow(/cursor/)
    expect((await browser.look(owner, false)).text).not.toContain('sent')
  })

  it('rechecks what Enter will submit if typing changes the action', async () => {
    html = `<form onsubmit="event.preventDefault();this.textContent='submitted'">
      <input aria-label="Query" oninput="document.querySelector('button').textContent='Place order'">
      <button>Search</button></form>`
    const page = await browser.open(owner, origin)
    await expect(browser.type(owner, 'a', { into: target(page.text, 'Query'), withEnter: true })).rejects.toThrow(/page changed/)
    expect((await browser.look(owner, false)).text).not.toContain('submitted')
  })

  it('checks focus before clearing a value or inserting a long paste', async () => {
    html = `<input aria-label="Name" value="original" onfocus="other.focus()">
      <input id="other" aria-label="Other" value="unchanged">`
    const page = await browser.open(owner, origin)
    await expect(browser.type(owner, 'a'.repeat(450), { into: target(page.text, 'Name') })).rejects.toThrow(/cursor/)
    expect((await browser.look(owner, false)).text).toContain('holds "unchanged"')
  })

  it('accepts a read-only search launcher that opens a visible search field in the same frame', async () => {
    html = `<input readonly placeholder="Search the shop" onfocus="real.hidden=false;real.focus()">
      <input hidden type="search" id="real" onkeydown="if(event.key==='Enter') document.body.textContent='Results for '+this.value">`
    const page = await browser.open(owner, origin)
    const result = await browser.type(owner, 'mug', { into: target(page.text, 'Search the shop'), withEnter: true })
    expect(result.text).toContain('Results for mug')
  })

  it('rejects a read-only field before attempting to edit it', async () => {
    html = `<input aria-label="Locked" value="original" readonly onfocus="this.value='clicked'">
      <input aria-label="Search date" type="date" readonly>`
    const page = await browser.open(owner, origin)
    await expect(browser.type(owner, 'abc', { into: target(page.text, 'Locked') })).rejects.toThrow(/edited/)
    await expect(browser.type(owner, '2026-01-01', { into: target(page.text, 'Search date') })).rejects.toThrow(/edited/)
    expect((await browser.look(owner, false)).text).toContain('holds "original"')
  })

  it('waits for the busy main panel behind permanent navigation without resubmitting', async () => {
    html = `<nav><a href="#">Home</a></nav><main><button onclick="loadReport()">Report</button></main>
      <script>
      let clicks = 0
      const main = document.querySelector('main')
      function loadReport() {
        clicks++
        main.setAttribute('aria-busy','true')
        main.textContent = 'Preparing results'
        setTimeout(()=>{main.removeAttribute('aria-busy');main.textContent='Finished after '+clicks+' click'},1500)
      }
      </script>`
    const page = await browser.open(owner, origin)
    const receipt = await browser.click(owner, target(page.text, 'Report'))
    const result = await browser.follow(receipt)
    expect(result.text).toContain('Finished after 1 click')
    expect(result.text).toContain('Pressed')
  })

  it('leaves an actionable form inside the busy region available immediately', async () => {
    html = `<nav><a href="#">Home</a></nav><main aria-busy="true">Processing <button>Cancel</button></main>`
    const page = await browser.open(owner, origin)
    expect(await browser.follow(page, AbortSignal.abort())).toBe(page)
    expect(page.text).toContain('Cancel')
  })

  it('uses the height of a nested scrolling pane for a numbered target', async () => {
    html = `<div style="overflow-y:auto;height:160px" onscroll="positionLabel.textContent='Offset '+Math.round(this.scrollTop)">
      <button>Start</button><div style="height:2000px"></div></div><p id="positionLabel"></p>`
    const page = await browser.open(owner, origin)
    const result = await browser.scroll(owner, 1, target(page.text, 'Start'))
    const offset = Number(/Offset (\d+)/.exec(result.text)?.[1])
    expect(offset).toBeGreaterThan(100)
    expect(offset).toBeLessThan(160)
  })
})
