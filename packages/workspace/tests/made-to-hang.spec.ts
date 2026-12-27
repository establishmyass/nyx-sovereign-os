import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { askData } from '../src/data-query.ts'
import { LocalWorkspace, extractDocumentText } from '../src/index.ts'

/** One packed file for each name, as Office writes them. */
function pack(files: Readonly<Record<string, string>>): Buffer {
  const [parts, list]: [Buffer[], Buffer[]] = [[], []]
  let at = 0
  for (const [name, text] of Object.entries(files)) {
    const [packed, title] = [deflateRawSync(text), Buffer.from(name)]
    const [head, entry] = [Buffer.alloc(30), Buffer.alloc(46)]
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(8, 8); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(text.length, 22); head.writeUInt16LE(title.length, 26)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(text.length, 24); entry.writeUInt16LE(title.length, 28); entry.writeUInt32LE(at, 42)
    parts.push(head, title, packed)
    list.push(entry, title)
    at += 30 + title.length + packed.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(list.length / 2, 10); end.writeUInt32LE(at, 16)
  return Buffer.concat([...parts, ...list, end])
}
const pdf = (...streams: string[]): Buffer => Buffer.concat([Buffer.from('%PDF-1.4\n'), ...streams.flatMap(text => [Buffer.from('stream\n'), deflateSync(Buffer.from(text, 'latin1')), Buffer.from('\nendstream\n')])])
const quick = (work: () => unknown): void => {
  const start = performance.now()
  work()
  expect(performance.now() - start).toBeLessThan(3000)
}

describe('files that are made to keep her busy', () => {
  const many = (sign: string): string => sign.repeat(3_000_000 / sign.length)

  it.each([
    ['a table without an end', 'a.xlsx', pack({ 'xl/workbook.xml': 'x', 'xl/sharedStrings.xml': many('<si>') })],
    ['rows without an end', 'a.xlsx', pack({ 'xl/worksheets/sheet1.xml': many('<row>') })],
    ['signs that begin no tag', 'a.docx', pack({ 'word/document.xml': many('<') })],
    ['tags that never close', 'a.docx', pack({ 'word/document.xml': many('<w:tab ') })],
    ['slides without an end', 'a.pptx', pack({ 'ppt/slides/slide1.xml': many('<a:p>') })],
    ['a page without an end', 'a.pdf', pdf(many('BT '))],
    ['lists without an end', 'a.pdf', pdf(`BT ${many('[')} ET`)],
  ])('reads %s at once', (_what, name, content) => {
    expect(content.length).toBeLessThan(50_000)
    quick(() => extractDocumentText(content, name))
  })

  it('takes a text that stands in every cell only as often as somebody can read it', () => {
    const cell = '<c t="s"><v>0</v></c>'
    const content = pack({ 'xl/sharedStrings.xml': `<si><t>${'long '.repeat(200_000)}</t></si>`, 'xl/worksheets/sheet1.xml': `<row>${cell.repeat(3000)}</row>`.repeat(20) })
    quick(() => { expect(extractDocumentText(content, 'a.xlsx').text.length).toBeLessThan(6_000_000) })
  })

  it('still reads what stands in such files when nobody plays tricks', () => {
    const sheet = '<row r="1"><c r="A1" t="s"><v>1</v></c><c r="B1"/><c r="C1" t="inlineStr"><is><t>in &amp; out</t></is></c></row><row r="2"><c r="A2"><v>4.5</v></c></row>'
    expect(extractDocumentText(pack({ 'xl/sharedStrings.xml': '<sst><si><t>no</t></si><si><r><t>Ri</t></r><r><t xml:space="preserve">ce</t></r></si></sst>', 'xl/worksheets/sheet1.xml': sheet }), 'a.xlsx').text).toBe('### sheet1\n| Rice |  | in & out |\n| 4.5 |')
    expect(extractDocumentText(pack({ 'word/document.xml': '<w:p><w:r><w:t>One</w:t><w:tab/><w:t>two</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p>a</w:p></w:tc></w:tr></w:tbl><w:t>3 &lt; 4&#x110000;</w:t>' }), 'a.docx').text).toBe('One | two\na\n|\n3 < 4')
    expect(extractDocumentText(pdf('BT /F1 12 Tf (Hello \\(you\\)) Tj [(W) -20 (orld)] TJ <4869> Tj (one (inner)) \' ET q BT (Next) Tj ET'), 'a.pdf').text).toBe('Hello (you) World Hi one (inner)\nNext')
  })
})

describe('questions and files without an end', () => {
  let folder: string
  let workspace: LocalWorkspace
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-hang-')); workspace = new LocalWorkspace({ root: folder }) })
  afterEach(async () => { await workspace.close(); rmSync(folder, { recursive: true, force: true }) })
  const endless = 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n'

  it('stops a question in SQL that never ends, and does other things meanwhile', async () => {
    let ticks = 0
    const clock = setInterval(() => { ticks += 1 }, 20)
    await expect(askData({ sql: endless }, undefined, 700)).rejects.toThrow('took longer than')
    clearInterval(clock)
    expect(ticks).toBeGreaterThan(10)
    const stop = new AbortController()
    setTimeout(() => { stop.abort() }, 200)
    await expect(workspace.run('data_query', { sql: endless }, stop.signal)).rejects.toThrow('It was stopped.')
  })

  it('answers the others as before', async () => {
    writeFileSync(join(folder, 'a.csv'), 'What,Sum\nRice,3\nTea,4\n')
    expect(await workspace.run('data_query', { sql: 'SELECT What FROM a WHERE Sum > 3', filePath: 'a.csv' })).toMatchObject({ ok: true, source: join(folder, 'a.csv'), rows: [{ What: 'Tea' }] })
    await expect(workspace.run('data_query', { sql: 'SELECT Nobody FROM a', filePath: 'a.csv' })).rejects.toThrow('no such column')
    await expect(workspace.run('data_query', { sql: 'DROP TABLE a' })).rejects.toThrow('only permits SELECT')
  })

  it('opens no pipe and no device, also behind a link', async () => {
    execFileSync('mkfifo', [join(folder, 'pipe')])
    symlinkSync('/dev/zero', join(folder, 'zero.csv'))
    for (const path of ['pipe', 'zero.csv']) {
      await expect(workspace.run('fs_read', { path })).rejects.toThrow('no file')
      await expect(workspace.run('data_query', { sql: 'SELECT 1', filePath: path })).rejects.toThrow('no file')
      await expect(workspace.run('fs_write', { path, content: 'x' })).rejects.toThrow('no file')
    }
  })
})
