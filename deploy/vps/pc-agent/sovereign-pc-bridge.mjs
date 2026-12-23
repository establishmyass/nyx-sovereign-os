#!/usr/bin/env node
/**
 * Sovereign Local PC GPU Bridge & Skydive Heartbeat Daemon.
 * Runs on your local Windows/macOS/Linux PC (NOT on the GPU-less VPS).
 * 1) Probes your local OpenAI-compatible GPU server (Ollama / LM Studio / vLLM / llama.cpp).
 * 2) Optionally keeps an encrypted SSH reverse tunnel (`ssh -R`) alive to the VPS.
 * 3) Sends HMAC-SHA256 signed presence heartbeats to `/sovereign/mesh/heartbeat` every 30s
 *    so `model-router` routes `pc-gpu-preferred` / `sovereign-local` traffic to your PC
 *    when awake and falls back to cloud subscriptions/DeepSeek automatically when asleep.
 */

import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import os from 'node:os'

function readFlag(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined
}

const vpsUrl = (readFlag('--vps-url') ?? process.env.SOVEREIGN_VPS_URL ?? '').replace(/\/+$/, '')
const secret = readFlag('--secret') ?? process.env.SOVEREIGN_MESH_SECRET ?? process.env.SOVEREIGN_INBOUND_SECRET ?? ''
const nodeId = readFlag('--node-id') ?? process.env.PC_NODE_ID ?? 'home-pc'
const nodeName = readFlag('--name') ?? process.env.PC_NODE_NAME ?? os.hostname()
const localLlmUrl = (readFlag('--llm-url') ?? process.env.PC_LLM_URL ?? 'http://127.0.0.1:11434/v1').replace(/\/+$/, '')
const sshReverseTarget = readFlag('--ssh-reverse') ?? process.env.PC_SSH_REVERSE
const tunnelPort = Number(readFlag('--tunnel-port') ?? process.env.PC_TUNNEL_PORT ?? '21434')
const intervalMs = Math.max(5000, Number(readFlag('--interval-ms') ?? process.env.PC_HEARTBEAT_MS ?? '30000'))
const advertisedLlmUrl = (
  readFlag('--advertise-url')
  ?? process.env.PC_ADVERTISED_LLM_URL
  ?? (sshReverseTarget ? `http://127.0.0.1:${tunnelPort}/v1` : localLlmUrl)
).replace(/\/+$/, '')

if (!vpsUrl || !secret) {
  console.error('Usage: SOVEREIGN_VPS_URL=https://agent.example.com SOVEREIGN_MESH_SECRET=... node sovereign-pc-bridge.mjs')
  process.exit(1)
}

function detectPlatform() {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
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
      skydiveReady: true,
      tunnelMode: sshReverseTarget ? 'ssh-reverse' : 'tailscale-or-direct',
    },
  })
  const sig = createHmac('sha256', secret).update(Buffer.from(payload, 'utf8')).digest('hex')
  try {
    const res = await fetch(`${vpsUrl}/nyx/mesh/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-nyx-signature': `sha256=${sig}`,
        'x-sovereign-signature': `sha256=${sig}`,
      },
      body: payload,
    })
    if (!res.ok) {
      console.warn(`[pc-bridge] Heartbeat rejected: HTTP ${res.status}`)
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
