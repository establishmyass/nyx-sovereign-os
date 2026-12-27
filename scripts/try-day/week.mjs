#!/usr/bin/env node
/** No paid call without --live and a total cap. See WEEK.md. */
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { configs } from './week-provider.mjs'

const median = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length === 0 ? null : (sorted[mid] + sorted[sorted.length - mid - 1]) / 2
}
const sum = values => values.reduce((total, n) => total + n, 0)
const rounded = n => Number(n.toFixed(8))

function summarize(replays) {
  return [...new Set(replays.map(run => run.route))].map(route => {
    const series = ['baseline', 'fewer-tools'].flatMap(policy => {
      const runs = replays.filter(item => item.route === route && item.policy === policy)
      if (!runs.length) return []
      const qualified = runs.filter(item => item.ok).length
      const settled = runs.every(item => item.estimatedUsd !== null && item.heldUsd === 0)
      return [{
        policy, runs: runs.length, qualified,
        medianWeekMs: median(runs.map(item => item.elapsedMs)),
        medianFirstTextMs: median(runs.flatMap(item => item.turns.map(turn => turn.firstTextMs))),
        medianRequestBytes: median(runs.map(item => sum(item.turns.map(turn => turn.requestBytes)))),
        unexpectedCalls: sum(runs.map(item => item.unexpectedCalls)),
        estimatedUsdPerPassingWeek: qualified && settled ? rounded(sum(runs.map(item => item.estimatedUsd)) / qualified) : null,
      }]
    })
    if (series.length < 2) return { route, series, decision: 'no paired comparison' }
    const [baseline, smaller] = series
    const keepBaseline = smaller === undefined || smaller.runs !== baseline.runs || smaller.qualified !== smaller.runs || smaller.unexpectedCalls > baseline.unexpectedCalls
    return { route, series, decision: keepBaseline ? 'keep baseline' : 'review paired results' }
  })
}

async function main() {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, research: { type: 'boolean' }, ablate: { type: 'boolean' }, 'reduced-only': { type: 'boolean' },
    'limit-usd': { type: 'string' }, rounds: { type: 'string', default: '1' }, out: { type: 'string' },
  } })
  if (values.ablate && values['reduced-only']) {
    console.error('Choose either --ablate or --reduced-only.')
    return 2
  }
  const live = values.live === true
  const rounds = Number(values.rounds)
  const limit = Number(values['limit-usd'] ?? (live ? NaN : 6))
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 3 || !Number.isFinite(limit) || limit <= 0 || limit > 10) {
    console.error('Use --rounds=1 to 3. A live evaluation requires an explicit total --limit-usd above 0 and at most 10.')
    return 2
  }
  const models = configs(values.research)
  const keys = new Map()
  if (live) {
    for (const config of models) {
      const key = process.env[config.env]?.trim()
      if (!key) {
        console.error(`Live evaluation requires ${config.env}.`)
        return 2
      }
      keys.set(config, key)
    }
  }
  // This CLI owns its process. Never let the fixture import settings or credentials from another home.
  for (const name of Object.keys(process.env)) if (!['HOME', 'PATH', 'TMPDIR', 'SystemRoot', 'TEMP', 'TMP'].includes(name)) delete process.env[name]
  const { runWeek } = await import('./week-run.mjs')
  const output = values.out === undefined ? undefined : openSync(values.out, 'wx', 0o600)
  const reports = []
  const startedAt = new Date().toISOString()
  const policies = values.ablate ? [false, true] : [values['reduced-only'] === true]
  const expected = rounds * models.length * policies.length
  let spent = 0
  trials: for (let round = 1; round <= rounds; round += 1) {
    for (const config of models) {
      for (const reduced of policies) {
        if (live && limit - spent <= 0) break trials
        const run = await runWeek({ config, live, key: keys.get(config), limit: live ? limit - spent : limit, reduced })
        reports.push({ round, ...run })
        if (live) {
          if (run.estimatedUsd === null || run.heldUsd !== 0 || run.checks.some(item => item.failure)) break trials
          spent = rounded(spent + run.estimatedUsd)
        }
      }
    }
  }
  const ok = reports.length === expected && reports.every(run => run.ok)
  const result = {
    startedAt, mode: live ? 'live' : 'simulation', ok, expectedRuns: expected, limitUsd: limit,
    summary: summarize(reports), reports,
  }
  const json = JSON.stringify(result, null, 2) + '\n'
  if (output === undefined) process.stdout.write(json)
  else { writeFileSync(output, json); closeSync(output) }
  return ok ? 0 : 1
}

try { process.exitCode = await main() } catch {
  console.error('Replay could not finish. Check arguments, build output and whether the report file already exists.')
  process.exitCode = 2
}
