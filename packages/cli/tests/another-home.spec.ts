import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const BIN = resolve(import.meta.dirname, '../dist/bin.js')
const folders: string[] = []
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }) })

/** Run her program for somebody whose own Nyx would be in ~/.nyx-os, until it ends or says the words. */
async function run(args: readonly string[], until?: string, isWhole = true): Promise<{ readonly said: string, readonly owner: string, readonly other: string }> {
  const owner = mkdtempSync(join(tmpdir(), 'nyx-owner-'))
  folders.push(owner)
  const other = join(owner, 'other')
  const program = spawn(process.execPath, [BIN, ...args, '--home', isWhole ? other : 'other'], { ...(isWhole ? {} : { cwd: owner }), env: { PATH: process.env.PATH, HOME: owner }, stdio: ['ignore', 'pipe', 'pipe'] })
  let said = ''
  for (const from of [program.stdout, program.stderr]) from.on('data', (part: Buffer) => { said += part.toString(); if (until !== undefined && said.includes(until)) program.kill('SIGTERM') })
  await once(program, 'close')
  return { said, owner, other }
}

it('says after the setup how to start her here, where nobody has the command nyx', async () => {
  const { said, other } = await run(['setup', 'domain', 'nyx.example.com'])
  expect(said).toContain(`Start her with: node ${relative(process.cwd(), BIN)} up --home ${other}\n`)
  expect((await run(['setup', 'domain', 'nyx.example.com', '--no-hint'])).said).not.toContain('Start her')
})

describe('a second Nyx on the same computer', { timeout: 20_000 }, () => {
  it.each([['up', ['up', '--port', '0'], 'Healthcheck'], ['doctor', ['doctor'], undefined], ['ask', ['ask', 'Who are you?'], undefined]] as const)('"nyx %s" leaves the owner\'s own alone when --home names another folder', async (_name, args, until) => {
    const { said, owner, other } = await run(args, until)
    expect(existsSync(join(other, 'state')), said).toBe(true)
    expect(existsSync(join(owner, '.nyx-os')), said).toBe(false)
  })

  it('keeps the history of her memory also when --home names a folder from where the owner stands', async () => {
    const { said, other } = await run(['memory', 'status'], undefined, false)
    expect(said).toContain(`Her memory is in ${join(other, 'memory')}: `)
    expect(existsSync(join(other, 'memory', '.git')), said).toBe(true)
  })
})
