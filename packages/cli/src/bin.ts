#!/usr/bin/env node
/**
 * Standalone Nyx OS v1.0 CLI binary (`nyx up|ask|doctor|version`).
 * @module @nyx-os/cli/bin
 */

import { NYX_OS_VERSION, createNyxOs } from './index.ts'
import type { ModelRoleId } from '@nyx-os/router'

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const cmd = argv[0] ?? 'up'

  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    console.log(`Nyx OS v${NYX_OS_VERSION}`)
    return
  }

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      `Nyx OS v${NYX_OS_VERSION} — Sovereign Personal AI Agent OS`,
      '',
      'Usage:',
      '  nyx up [--host 127.0.0.1] [--port 3080]   Start Cockpit PWA, APIs, webhooks & Telegram bridge',
      '  nyx ask [--role R] [--route M] "<prompt>" Run one autonomous ReAct turn and print the answer',
      '  nyx doctor                                Check Node version, vault keys, PC GPU, and weapons',
      '  nyx version                               Print Nyx OS version',
    ].join('\n'))
    return
  }

  if (cmd === 'doctor') {
    const os = await createNyxOs({
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      dreamIntervalMs: 0,
    })
    try {
      const checks: [string, boolean, string][] = [
        ['Node.js >= 24', Number(process.versions.node.split('.')[0]) >= 24, `v${process.versions.node}`],
        ['Anthropic (Claude Max)', Boolean(os.vault.resolve('ANTHROPIC_OAUTH_TOKEN') || os.vault.resolve('ANTHROPIC_API_KEY')), 'ANTHROPIC_*'],
        ['OpenAI (ChatGPT Pro)', Boolean(os.vault.resolve('OPENAI_OAUTH_TOKEN') || os.vault.resolve('OPENAI_API_KEY')), 'OPENAI_*'],
        ['Gemini Ultra (5x)', Boolean(os.vault.resolve('GOOGLE_OAUTH_ACCESS_TOKEN') || os.vault.resolve('GEMINI_API_KEY')), 'GEMINI_API_KEY'],
        ['xAI (X Premium)', Boolean(os.vault.resolve('XAI_OAUTH_TOKEN') || os.vault.resolve('XAI_API_KEY')), 'XAI_*'],
        ['DeepSeek API', Boolean(os.vault.resolve('DEEPSEEK_API_KEY')), 'DEEPSEEK_API_KEY'],
        ['Telegram Bridge', Boolean(os.vault.resolve('TELEGRAM_BOT_TOKEN') && os.vault.resolve('TELEGRAM_ALLOWED_USER_IDS')), 'TELEGRAM_*'],
        ['Mesh Secret', Boolean(os.vault.resolve('SOVEREIGN_MESH_SECRET')), 'SOVEREIGN_MESH_SECRET'],
      ]
      console.log(`=== Nyx OS v${NYX_OS_VERSION} Doctor ===`)
      console.log(`Home:     ${os.homeDir}`)
      console.log(`Services: ${os.kernel.listServices().length}`)
      console.log(`Weapons:  ${os.tools.list().length}`)
      for (const [label, ok, detail] of checks) {
        console.log(`  ${ok ? '[ok]  ' : '[miss]'} ${label} (${detail})`)
      }
    } finally {
      await os.shutdown()
    }
    return
  }

  if (cmd === 'ask') {
    const role = readFlag(argv, '--role') as ModelRoleId | undefined
    const routeOverride = readFlag(argv, '--route')
    const promptParts: string[] = []
    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i] ?? ''
      if (tok === '--role' || tok === '--route') { i += 1; continue }
      promptParts.push(tok)
    }
    const prompt = promptParts.join(' ').trim()
    if (prompt.length === 0) {
      console.error('Usage: nyx ask [--role R] [--route M] "<prompt>"')
      process.exit(1)
    }
    const os = await createNyxOs({
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      dreamIntervalMs: 0,
    })
    try {
      const res = await os.agent.chat({
        message: prompt,
        ...(role === undefined ? {} : { role }),
        ...(routeOverride === undefined ? {} : { routeOverride }),
        onEvent: (ev) => {
          if (ev.type === 'text-delta') process.stdout.write(ev.delta)
        },
      })
      if (!res.text.endsWith('\n')) process.stdout.write('\n')
    } finally {
      await os.shutdown()
    }
    return
  }

  if (cmd === 'up') {
    const host = readFlag(argv, '--host')
    const portStr = readFlag(argv, '--port')
    const port = portStr !== undefined ? Number(portStr) : undefined
    const os = await createNyxOs({
      ...(host === undefined ? {} : { host }),
      ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
    })
    await os.listen()
    const displayHost = (host ?? process.env.NYX_HOST ?? '127.0.0.1') === '0.0.0.0'
      ? '127.0.0.1'
      : (host ?? process.env.NYX_HOST ?? '127.0.0.1')
    const actualPort = os.http.port ?? 3080
    console.log(`Nyx OS v${NYX_OS_VERSION} online — ${os.tools.list().length} native weapons mounted across ${os.kernel.listServices().length} services.`)
    console.log(`Cockpit URL: http://${displayHost}:${actualPort}/?token=${os.http.authToken}`)
    console.log(`Healthcheck: http://${displayHost}:${actualPort}/api/health`)

    const stop = async (): Promise<void> => {
      await os.shutdown()
      process.exit(0)
    }
    process.once('SIGINT', () => { void stop() })
    process.once('SIGTERM', () => { void stop() })
    return
  }

  console.error(`Unknown command "${cmd}". Run "nyx help".`)
  process.exit(1)
}

main().catch((err) => {
  console.error('[nyx fatal]', err instanceof Error ? err.stack ?? err.message : String(err))
  process.exit(1)
})
