// Starts the workflow "Mac app" for this commit and passes its result on.
//
// GitHub ends a job as failed when no Mac was free for 15 minutes. That says nothing about the app, so it only gives a
// warning here. When a Mac came and a step failed on it, this fails too.

import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const { BRANCH = '', BEFORE = '', COMMIT = '', GH_REPO = '' } = process.env
const FILES = ['apps/desktop', '.github/workflows/mac.yml', 'scripts/check-on-a-mac.mjs']

const run = (program, ...args) => execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const github = (path, ...args) => {
  const answer = run('gh', 'api', `repos/${GH_REPO}/${path}`, ...args)
  return answer === '' ? undefined : JSON.parse(answer)
}
const end = (message, isWarning = true) => {
  console.log(isWarning ? `::warning title=Not tried on a Mac::${message}` : message)
  process.exit(0)
}

const isHere = (commit) => {
  try {
    run('git', 'cat-file', '-e', `${commit}^{commit}`)
    return true
  } catch {
    return false
  }
}

// A new branch has nothing before it, and after a forced push the commit from before is gone. Then the app is tried.
const isNew = !/^[0-9a-f]{40}$/.test(BEFORE) || !isHere(BEFORE)
if (!isNew && run('git', 'diff', '--name-only', `${BEFORE}...${COMMIT}`, '--', ...FILES) === '') end('The desktop app did not change.', false)

const startedAt = new Date(Date.now() - 5000).toISOString()
try {
  github('actions/workflows/mac.yml/dispatches', '-X', 'POST', '-f', `ref=${BRANCH}`)
} catch (error) {
  // GitHub only knows the workflow once it is on main. A copy of the repository by someone else may not start it.
  const said = String(error.stderr)
  if (/HTTP 40[34]/.test(said)) end(`GitHub did not start it: ${said.split('\n')[0]}`)
  throw error
}

let mac
for (let i = 0; i < 30 && mac === undefined; i += 1) {
  await sleep(4000)
  mac = github(`actions/workflows/mac.yml/runs?event=workflow_dispatch&branch=${encodeURIComponent(BRANCH)}&created=%3E%3D${encodeURIComponent(startedAt)}&per_page=20`)
    .workflow_runs.find(item => item.head_sha === COMMIT)
}
if (mac === undefined) end('The run did not appear. The branch may have moved on.')
console.log(`Waiting for ${mac.html_url}`)

while (mac.status !== 'completed') {
  await sleep(20_000)
  mac = github(`actions/runs/${mac.id}`)
}
if (mac.conclusion === 'success') end('The app works on a Mac.', false)

const failed = github(`actions/runs/${mac.id}/jobs`).jobs.flatMap(job => job.steps ?? []).filter(step => step.conclusion === 'failure' || step.conclusion === 'cancelled')
if (failed.length === 0) end('No Mac was free. Start "Mac app" under Actions later.')
console.log(`::error title=The app fails on a Mac::${failed.map(step => step.name).join(', ')}. See ${mac.html_url}`)
process.exit(1)
