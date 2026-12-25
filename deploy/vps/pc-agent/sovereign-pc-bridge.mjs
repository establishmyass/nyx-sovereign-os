#!/usr/bin/env node
/**
 * Lets Nyx use an AI model that runs on this computer. Start it on a Windows, macOS or Linux computer, not on the server.
 * 1) Asks the model server here (Ollama, LM Studio, vLLM, llama.cpp) which models it has.
 * 2) Keeps an SSH tunnel to the server open, if you want one (`--ssh-reverse`).
 * 3) Tells Nyx every half minute that this computer is on, signed with its own key.
 */

import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'

function readFlag(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined
}

const pairCachePath = join(process.env.NYX_HOME ?? process.env.SOVEREIGN_HOME ?? join(os.homedir(), '.nyx-os'), 'pc-pair.json')
let cachedPair = {}
if (existsSync(pairCachePath)) {
  try {
    cachedPair = JSON.parse(readFileSync(pairCachePath, 'utf8'))
  } catch {
    cachedPair = {}
  }
}

const pairCode = readFlag('--pair-code') ?? process.env.PC_PAIR_CODE
const vpsUrl = (readFlag('--vps-url') ?? process.env.SOVEREIGN_VPS_URL ?? cachedPair.vpsUrl ?? '').replace(/\/+$/, '')
let secret = readFlag('--secret') ?? process.env.SOVEREIGN_MESH_SECRET ?? process.env.SOVEREIGN_INBOUND_SECRET ?? cachedPair.meshSecret ?? ''
let nodeId = readFlag('--node-id') ?? process.env.PC_NODE_ID ?? cachedPair.nodeId ?? 'home-pc'
const nodeName = readFlag('--name') ?? process.env.PC_NODE_NAME ?? cachedPair.name ?? os.hostname()
const localLlmUrl = (readFlag('--llm-url') ?? process.env.PC_LLM_URL ?? 'http://127.0.0.1:11434/v1').replace(/\/+$/, '')
const sshReverseTarget = readFlag('--ssh-reverse') ?? process.env.PC_SSH_REVERSE
const tunnelPort = Number(readFlag('--tunnel-port') ?? process.env.PC_TUNNEL_PORT ?? '21434')
const intervalMs = Math.max(5000, Number(readFlag('--interval-ms') ?? process.env.PC_HEARTBEAT_MS ?? '30000'))
const advertisedLlmUrl = (
  readFlag('--advertise-url')
  ?? process.env.PC_ADVERTISED_LLM_URL
  ?? (sshReverseTarget ? `http://127.0.0.1:${tunnelPort}/v1` : localLlmUrl)
).replace(/\/+$/, '')

if (!vpsUrl || (!secret && !pairCode)) {
  console.error('Usage: node sovereign-pc-bridge.mjs --vps-url https://agent.example.com --pair-code 123456')
  process.exit(1)
}

function detectPlatform() {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
}

if (pairCode && !secret) {
  const pairRes = await fetch(`${vpsUrl}/nyx/mesh/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairCode.trim(), nodeId, name: nodeName, platform: detectPlatform() }),
    signal: AbortSignal.timeout(15_000),
  })
  const pairData = await pairRes.json().catch(() => ({}))
  if (!pairRes.ok || pairData.ok !== true || !pairData.meshSecret) {
    console.error(`[pc-bridge] Pair code exchange failed (HTTP ${pairRes.status}): ${pairData.error ?? 'unknown_error'}`)
    process.exit(1)
  }
  secret = pairData.meshSecret
  nodeId = pairData.nodeId ?? nodeId
  const cacheDir = join(process.env.NYX_HOME ?? process.env.SOVEREIGN_HOME ?? join(os.homedir(), '.nyx-os'))
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(pairCachePath, JSON.stringify({
    vpsUrl,
    nodeId,
    name: nodeName,
    platform: detectPlatform(),
    meshSecret: secret,
    pairedAt: Date.now(),
  }, null, 2), { mode: 0o600 })
  try { chmodSync(pairCachePath, 0o600) } catch {}
  console.log(`[pc-bridge] Paired node "${nodeId}" and cached credentials at ${pairCachePath} (0600).`)
}

function signPayload(payloadStr) {
  return `sha256=${createHmac('sha256', secret).update(Buffer.from(payloadStr, 'utf8')).digest('hex')}`
}

let tunnelChild
let shuttingDown = false

function startReverseTunnel() {
  if (!sshReverseTarget || shuttingDown) return
  const parsed = new URL(localLlmUrl)
  const localPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  const localHost = parsed.hostname || '127.0.0.1'
  const spec = `127.0.0.1:${tunnelPort}:${localHost}:${localPort}`
  console.log(`[pc-bridge] Opening reverse SSH tunnel ${spec} -> ${sshReverseTarget}`)
  tunnelChild = spawn('ssh', [
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-R', spec,
    sshReverseTarget,
  ], { stdio: 'inherit' })
  tunnelChild.on('exit', (code) => {
    tunnelChild = undefined
    if (!shuttingDown) {
      console.warn(`[pc-bridge] Reverse tunnel exited (${code ?? 'signal'}); retrying in 5s`)
      setTimeout(startReverseTunnel, 5000)
    }
  })
}

async function probeLocalModels() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  try {
    const res = await fetch(`${localLlmUrl}/models`, { signal: controller.signal })
    if (!res.ok) return { gpuAvailable: false, llmModels: [] }
    const data = await res.json()
    const items = Array.isArray(data?.data) ? data.data : []
    const llmModels = items
      .map(item => (typeof item?.id === 'string' ? item.id : ''))
      .filter(Boolean)
      .slice(0, 16)
    return { gpuAvailable: llmModels.length > 0, llmModels }
  } catch (error) {
    console.warn(`[pc-bridge] Local LLM probe unreachable (${error instanceof Error ? error.message : String(error)})`)
    return { gpuAvailable: false, llmModels: [] }
  } finally {
    clearTimeout(timer)
  }
}

async function sendHeartbeat() {
  const probe = await probeLocalModels()
  const payload = JSON.stringify({
    id: nodeId,
    name: nodeName,
    platform: detectPlatform(),
    status: 'online',
    telemetry: {
      gpuAvailable: probe.gpuAvailable,
      llmEndpoint: advertisedLlmUrl,
      llmModels: probe.llmModels,
      tunnelMode: sshReverseTarget ? 'ssh-reverse' : 'tailscale-or-direct',
    },
  })
  const sig = signPayload(payload)
  try {
    const res = await fetch(`${vpsUrl}/nyx/mesh/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-nyx-node': nodeId, 'x-nyx-signature': sig,
        'x-sovereign-signature': sig,
      },
      body: payload,
    })
    if (!res.ok) {
      console.warn(res.status === 401
        ? '[pc-bridge] Nyx doesn\'t know this computer any more. Pair it again under Connections, Your computers.'
        : `[pc-bridge] Heartbeat rejected: HTTP ${res.status}`)
      return
    }
    const label = probe.gpuAvailable ? probe.llmModels.join(', ') : 'no local GPU models loaded'
    console.log(`[pc-bridge] Heartbeat ok (${nodeId}) — ${label}`)
  } catch (error) {
    console.warn(`[pc-bridge] Heartbeat failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

process.on('SIGINT', () => {
  shuttingDown = true
  tunnelChild?.kill('SIGTERM')
  process.exit(0)
})
process.on('SIGTERM', () => {
  shuttingDown = true
  tunnelChild?.kill('SIGTERM')
  process.exit(0)
})

startReverseTunnel()
await sendHeartbeat()
setInterval(() => { void sendHeartbeat() }, intervalMs)
