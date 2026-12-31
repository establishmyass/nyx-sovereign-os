import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { checkPlan, stepsFor } from '../src/computer/project-checks.js'

const source = 'packages/agent/src/chat-search.ts'
const spec = 'packages/agent/tests/chat-search.spec.ts'
const steps = files => stepsFor(checkPlan(files), '.')

test('only chat search source or spec selects recall once immediately after build', () => {
  for (const files of [[source], [spec], [spec, source], [source, spec]]) {
    const names = steps(files).map(step => step.name)
    assert.deepEqual(names, ['build', 'recall', ...(files.includes(spec) ? ['types'] : []), 'vitest'])
  }
  assert.deepEqual(steps(['packages/agent/src/chat-search-extra.ts', 'packages/memory/src/chat-search.ts'])
    .map(step => step.name), ['build', 'vitest'])
})

test('worker recall runs against SQLite and rejects missing, duplicate or misranked hits', t => {
  const dir = mkdtempSync(join(process.cwd(), 'recall-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'fake.mjs')
  const { args } = steps([source])[1]
  assert.equal(args[0], '-e')
  const code = args[1].replace('/work/packages/agent/dist/chat-search.js', pathToFileURL(file).href)
  function run(result) {
    writeFileSync(file, `
      export function searchChats(db, query, limit, { exact = [], asked }) {
        const rows = db.prepare("SELECT message_id AS messageId, session_id AS sessionId, content " +
          "FROM messages_fts JOIN messages ON id = message_id " +
          "WHERE (session_id = 'app-main' OR session_id = ?) AND id <> ? AND tool_name IS NULL ORDER BY id DESC")
          .all(exact[0] ?? null, asked)
        const terms = query.toLowerCase().split(' ')
        const score = row => terms.filter(term => row.content.toLowerCase().includes(term)).length
        const hits = rows.slice().sort((a,b) => score(b) - score(a)).slice(0, limit)
        return ${result}
      }
    `)
    const child = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' })
    assert.doesNotMatch(child.stdout + child.stderr, /Astra|部署/i)
    return child.status
  }
  assert.equal(run('hits'), 0)
  assert.equal(run('[]'), 1)
  assert.equal(run('hits.concat(hits)'), 1)
  assert.equal(run("query === '部署 LINUX ASTRA' ? rows.slice(0, 1) : hits"), 1)
  assert.equal(run("limit === 1 && terms.length === 2 ? rows.slice(0, 1) : hits"), 1)
})
