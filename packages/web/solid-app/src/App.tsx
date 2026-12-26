import { createEffect, createSignal, For, Show } from 'solid-js'
import { LivingAvatar, type AvatarSpec, type RuntimeAvatarState } from './LivingAvatar'

type NavView = 'home' | 'family' | 'memory' | 'connections' | 'settings'

interface ChatMessage {
  readonly role: string
  readonly content: string
  readonly createdAt?: number
}

interface WorkerCard {
  readonly workerId: string
  readonly botId: string
  readonly goal: string
  readonly status: 'queued' | 'running' | 'paused_for_human' | 'completed' | 'failed' | 'cancelled'
  readonly progressNote?: string
  readonly steeringQueue?: readonly string[]
}

interface SubBotCard {
  readonly botId: string
  readonly name: string
  readonly role: string
  readonly mission?: string
  readonly sharedHome?: {
    readonly memoryNamespace?: string
    readonly workspaceRoot?: string
    readonly browserPoolId?: string
  }
}

interface MemoryNode {
  readonly uri: string
  readonly scope: string
  readonly l0Abstract: string
  readonly l1Overview?: string
}

interface MemoryCommit {
  readonly hash: string
  readonly message: string
  readonly date?: string
}

interface ChannelAdapterInfo {
  readonly platform: string
  readonly layer: string
  readonly configured: boolean
}

interface AutonomyPresetInfo {
  readonly id: string
  readonly label: string
  readonly summary: string
  readonly warning?: string
}

interface CompanionSnapshot {
  readonly state: string
  readonly os?: string
  readonly lastYieldReason?: string
}

const NAV_ITEMS: readonly { readonly id: NavView; readonly label: string; readonly code: string }[] = [
  { id: 'home', label: '对话 & 工作台', code: '01' },
  { id: 'family', label: '家庭成员', code: '02' },
  { id: 'memory', label: '记忆树 (Git)', code: '03' },
  { id: 'connections', label: '通道 & 电脑', code: '04' },
  { id: 'settings', label: '安全 & 设置', code: '05' },
]

interface JsonFetchResult<T> {
  readonly ok: boolean
  readonly status: number
  readonly data: T | null
  readonly error?: string
}

async function safeJson<T>(url: string, init?: RequestInit): Promise<JsonFetchResult<T>> {
  try {
    const res = await fetch(url, { credentials: 'same-origin', ...init })
    const parsed = await res.json().catch(() => null) as (T & { error?: string }) | null
    if (!res.ok) {
      return { ok: false, status: res.status, data: parsed, error: parsed?.error ?? `HTTP ${res.status}` }
    }
    return { ok: true, status: res.status, data: parsed }
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err instanceof Error ? err.message : 'Network error' }
  }
}

export function App() {
  const [view, setView] = createSignal<NavView>('home')
  const [agentName, setAgentName] = createSignal('Nyx')
  const [avatarLook, setAvatarLook] = createSignal<AvatarSpec | undefined>(undefined)
  const [avatarState, setAvatarState] = createSignal<RuntimeAvatarState>('idle')
  const [sessionId] = createSignal('solid-main')
  const [messages, setMessages] = createSignal<ChatMessage[]>([])
  const [chatInput, setChatInput] = createSignal('')
  const [sendingChat, setSendingChat] = createSignal(false)
  const [steerInputs, setSteerInputs] = createSignal<Record<string, string>>({})
  const [workers, setWorkers] = createSignal<WorkerCard[]>([])
  const [bots, setBots] = createSignal<SubBotCard[]>([])
  const [memoryNodes, setMemoryNodes] = createSignal<MemoryNode[]>([])
  const [memoryHistory, setMemoryHistory] = createSignal<MemoryCommit[]>([])
  const [newMemUri, setNewMemUri] = createSignal('nyx://owner/')
  const [newMemAbstract, setNewMemAbstract] = createSignal('')
  const [newMemDetail, setNewMemDetail] = createSignal('')
  const [adapters, setAdapters] = createSignal<ChannelAdapterInfo[]>([])
  const [presets, setPresets] = createSignal<AutonomyPresetInfo[]>([])
  const [activePreset, setActivePreset] = createSignal('ask-first')
  const [companion, setCompanion] = createSignal<CompanionSnapshot>({ state: 'idle' })
  const [statusNote, setStatusNote] = createSignal('')

  const refreshAll = async () => {
    const [nyxInfo, homeData, conv, w, f, m, c, p, comp] = await Promise.all([
      safeJson<{ avatar?: AvatarSpec; persona?: { agentName?: string } }>('/api/nyx'),
      safeJson<{ waiting?: number; chats?: { isBusy?: boolean }[] }>('/api/home'),
      safeJson<{ messages?: ChatMessage[]; openRuns?: unknown[] }>(`/api/conversation?sessionId=${encodeURIComponent(sessionId())}`),
      safeJson<{ workers: WorkerCard[] }>('/api/workers'),
      safeJson<{ bots: SubBotCard[] }>('/api/family/bots'),
      safeJson<{ nodes: MemoryNode[]; history?: MemoryCommit[] }>('/api/memory-tree'),
      safeJson<{ adapters: ChannelAdapterInfo[] }>('/api/channels/bus'),
      safeJson<{ active: string; presets: AutonomyPresetInfo[] }>('/api/autonomy/presets'),
      safeJson<{ companion: CompanionSnapshot | null }>('/api/companion/status'),
    ])
    if (nyxInfo.data?.persona?.agentName) setAgentName(nyxInfo.data.persona.agentName)
    if (nyxInfo.data?.avatar) setAvatarLook(nyxInfo.data.avatar)
    if (conv.data?.messages) setMessages(conv.data.messages)
    if (w.data?.workers) setWorkers(w.data.workers)
    if (f.data?.bots) setBots(f.data.bots)
    if (m.data?.nodes) setMemoryNodes(m.data.nodes)
    if (m.data?.history) setMemoryHistory(m.data.history)
    if (c.data?.adapters) setAdapters(c.data.adapters)
    if (p.data?.presets) {
      setPresets(p.data.presets)
      setActivePreset(p.data.active)
    }
    if (comp.data?.companion) setCompanion(comp.data.companion)

    const waiting = (homeData.data?.waiting ?? 0) > 0
    const runningWorkers = (w.data?.workers ?? []).some(item => item.status === 'running')
    const busyChat = (conv.data?.openRuns?.length ?? 0) > 0 || Boolean(homeData.data?.chats?.some(chat => chat.isBusy))
    setAvatarState(waiting ? 'attention' : runningWorkers ? 'working' : busyChat ? 'thinking' : 'idle')
  }

  // Initial load + live Server-Sent Events subscription to keep runtime state synchronized.
  createEffect(
    () => sessionId(),
    () => {
      void refreshAll()
      if (typeof EventSource === 'undefined') return
      const source = new EventSource('/api/events/stream')
      const onEvent = () => { void refreshAll() }
      for (const name of ['agent:run', 'agent:answer', 'sentinel:approval-requested', 'sentinel:approval-resolved', 'goals:changed']) {
        source.addEventListener(name, onEvent)
      }
      return () => { source.close() }
    },
  )

  const sendMessage = async (event: SubmitEvent) => {
    event.preventDefault()
    const text = chatInput().trim()
    if (!text || sendingChat()) return
    setSendingChat(true)
    setChatInput('')
    setAvatarState('thinking')
    try {
      const res = await safeJson<{ ok?: boolean; error?: string }>('/api/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionId(), text }),
      })
      if (!res.ok || res.data?.ok === false) {
        setChatInput(text)
        setStatusNote(res.error ?? res.data?.error ?? 'Message failed')
      }
      await refreshAll()
    } finally {
      setSendingChat(false)
    }
  }

  const sendSteer = async (workerId: string) => {
    const instruction = (steerInputs()[workerId] ?? '').trim()
    if (!instruction) return
    setSteerInputs(prev => ({ ...prev, [workerId]: '' }))
    const res = await safeJson<{ ok?: boolean; error?: string }>('/api/workers/steer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workerId, instruction }),
    })
    if (res.ok && res.data?.ok) {
      setStatusNote(`已发送纠偏指令至 ${workerId}`)
      await refreshAll()
    } else {
      setSteerInputs(prev => ({ ...prev, [workerId]: instruction }))
      setStatusNote(res.error ?? res.data?.error ?? '纠偏指令发送失败')
    }
  }

  const cancelWorker = async (workerId: string) => {
    const res = await safeJson<{ ok?: boolean; error?: string }>('/api/workers/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workerId }),
    })
    if (res.ok && res.data?.ok) {
      setStatusNote(`已取消任务 ${workerId}`)
      await refreshAll()
    } else {
      setStatusNote(res.error ?? res.data?.error ?? '取消任务失败')
    }
  }

  const retainMemory = async (event: SubmitEvent) => {
    event.preventDefault()
    const uri = newMemUri().trim()
    const l0Abstract = newMemAbstract().trim()
    if (!uri || !l0Abstract) return
    const res = await safeJson<{ ok?: boolean; error?: string }>('/api/memory-tree/retain', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        uri,
        scope: 'shared',
        l0Abstract,
        l1Overview: l0Abstract,
        l2Detail: newMemDetail().trim() || l0Abstract,
      }),
    })
    if (res.ok && res.data?.ok) {
      setNewMemAbstract('')
      setNewMemDetail('')
      setStatusNote(`已写入记忆节点 ${uri}`)
      await refreshAll()
    } else {
      setStatusNote(res.error ?? res.data?.error ?? '记忆写入失败')
    }
  }

  const rollbackMemory = async (hash: string) => {
    const res = await safeJson<{ ok?: boolean; error?: string }>('/api/memory-tree/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash }),
    })
    if (res.ok && res.data?.ok) {
      setStatusNote(`记忆树已回滚至 ${hash.slice(0, 7)}`)
      await refreshAll()
    } else {
      setStatusNote(res.error ?? res.data?.error ?? '记忆回滚失败')
    }
  }

  const triggerCompanionStop = async () => {
    const res = await safeJson<{ ok?: boolean; companion?: CompanionSnapshot; error?: string }>('/api/companion/stop', {
      method: 'POST',
    })
    if (res.ok && res.data?.companion) {
      setCompanion(res.data.companion)
      setStatusNote('本地伴侣已触发急停 (Esc x2)')
      await refreshAll()
    } else {
      setStatusNote(res.error ?? res.data?.error ?? '急停失败')
    }
  }

  const selectPreset = async (id: string) => {
    const previous = activePreset()
    setActivePreset(id)
    const res = await safeJson<{ ok?: boolean; error?: string }>('/api/autonomy/preset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    if (res.ok && res.data?.ok) {
      setStatusNote(`权限档位已切换为 ${id}`)
    } else {
      setActivePreset(previous)
      setStatusNote(res.error ?? res.data?.error ?? '切换权限档位失败')
    }
  }

  return (
    <div class="nyx-shell">
      <aside class="nyx-rail">
        <div class="nyx-brand-block">
          <LivingAvatar state={avatarState} look={avatarLook} size={84} />
          <div class="nyx-brand">
            <span class="nyx-dot" />
            <span class="nyx-title">{agentName().toUpperCase()} // OS</span>
          </div>
        </div>
        <nav class="nyx-nav">
          <For each={NAV_ITEMS}>
            {(item) => (
              <button
                type="button"
                class={view() === item.id ? 'nyx-nav-btn active' : 'nyx-nav-btn'}
                onClick={() => setView(item.id)}
              >
                <span class="nyx-code">{item.code}</span>
                <span>{item.label}</span>
              </button>
            )}
          </For>
        </nav>
        <a class="nyx-classic-link" href="/">返回经典视图</a>
      </aside>

      <main class="nyx-main">
        <Show when={statusNote() !== ''}>
          <div class="nyx-status-bar" role="status">{statusNote()}</div>
        </Show>

        <Show when={view() === 'home'}>
          <section class="nyx-panel nyx-chat-panel">
            <header class="nyx-strip-hdr">NON-BLOCKING CONVERSATION</header>
            <div class="nyx-chat-log">
              <Show
                when={messages().length > 0}
                fallback={<p class="nyx-muted">发送消息开始对话，后台 Workers 运行时主对话保持完全非阻塞。</p>}
              >
                <For each={messages()}>
                  {(msg) => (
                    <div class={`nyx-msg ${msg.role === 'user' ? 'mine' : 'hers'}`}>
                      <span class="nyx-msg-role">{msg.role === 'user' ? 'YOU' : agentName().toUpperCase()}</span>
                      <p>{msg.content}</p>
                    </div>
                  )}
                </For>
              </Show>
            </div>
            <form class="nyx-steer-row" onSubmit={(e) => void sendMessage(e)}>
              <input
                type="text"
                placeholder={`给 ${agentName()} 发消息...`}
                value={chatInput()}
                onInput={e => setChatInput(e.currentTarget.value)}
              />
              <button type="submit" disabled={sendingChat()}>
                {sendingChat() ? 'Sending...' : 'Send'}
              </button>
            </form>
          </section>

          <section class="nyx-workers-strip">
            <header class="nyx-strip-hdr">ACTIVE WORKERS // NON-BLOCKING</header>
            <Show
              when={workers().length > 0}
              fallback={<p class="nyx-muted">No active background workers. Main chat stays non-blocking.</p>}
            >
              <For each={workers()}>
                {(w) => (
                  <article class="nyx-worker-card">
                    <div class="nyx-worker-meta">
                      <strong>{w.botId}</strong>
                      <span class={`nyx-pill ${w.status}`}>{w.status}</span>
                    </div>
                    <p class="nyx-worker-goal">{w.goal}</p>
                    <div class="nyx-steer-row">
                      <input
                        type="text"
                        placeholder="中途纠偏指令 (Mid-run steering)..."
                        value={steerInputs()[w.workerId] ?? ''}
                        onInput={e => setSteerInputs(prev => ({ ...prev, [w.workerId]: e.currentTarget.value }))}
                      />
                      <button type="button" onClick={() => void sendSteer(w.workerId)}>
                        Steering
                      </button>
                      <button type="button" class="danger" onClick={() => void cancelWorker(w.workerId)}>
                        Cancel
                      </button>
                    </div>
                  </article>
                )}
              </For>
            </Show>
          </section>
        </Show>

        <Show when={view() === 'family'}>
          <section class="nyx-panel">
            <h2>家庭成员 // Family Shared-Home Sub-Bots</h2>
            <Show when={bots().length > 0} fallback={<p class="nyx-muted">暂无独立子 Bot，可在主应用中创建协作助手。</p>}>
              <For each={bots()}>
                {(b) => (
                  <div class="nyx-worker-card">
                    <strong>{b.name}</strong>
                    <p class="nyx-muted">{b.role} · id: {b.botId} · scope: {b.sharedHome?.memoryNamespace ?? 'shared'}</p>
                  </div>
                )}
              </For>
            </Show>
          </section>
        </Show>

        <Show when={view() === 'memory'}>
          <section class="nyx-panel">
            <h2>记忆树 // Git + Markdown L0/L1/L2</h2>
            <form class="nyx-stack" onSubmit={(e) => void retainMemory(e)}>
              <div class="nyx-steer-row">
                <input
                  type="text"
                  placeholder="nyx://owner/topic"
                  value={newMemUri()}
                  onInput={e => setNewMemUri(e.currentTarget.value)}
                />
                <input
                  type="text"
                  placeholder="L0 摘要..."
                  value={newMemAbstract()}
                  onInput={e => setNewMemAbstract(e.currentTarget.value)}
                />
                <button type="submit">Retain</button>
              </div>
              <input
                class="nyx-input"
                type="text"
                placeholder="L2 详情（可选）"
                value={newMemDetail()}
                onInput={e => setNewMemDetail(e.currentTarget.value)}
              />
            </form>
            <For each={memoryNodes()}>
              {(n) => (
                <div class="nyx-worker-card">
                  <strong>{n.uri}</strong>
                  <p class="nyx-muted">[{n.scope}] {n.l0Abstract}</p>
                </div>
              )}
            </For>
            <Show when={memoryHistory().length > 0}>
              <h3>快照历史</h3>
              <For each={memoryHistory()}>
                {(c) => (
                  <div class="nyx-worker-meta nyx-commit-row">
                    <span><code>{c.hash.slice(0, 7)}</code> {c.message}</span>
                    <button type="button" class="nyx-mini-btn" onClick={() => void rollbackMemory(c.hash)}>
                      Rollback
                    </button>
                  </div>
                )}
              </For>
            </Show>
          </section>
        </Show>

        <Show when={view() === 'connections'}>
          <section class="nyx-panel">
            <div class="nyx-worker-meta">
              <h2>3 层消息总线 &amp; 本地伴侣 ({companion().state})</h2>
              <button type="button" class="nyx-danger-btn" onClick={() => void triggerCompanionStop()}>
                急停 (Esc x2)
              </button>
            </div>
            <Show when={companion().lastYieldReason}>
              <p class="nyx-muted">{companion().lastYieldReason}</p>
            </Show>
            <For each={adapters()}>
              {(a) => (
                <div class="nyx-worker-card nyx-worker-meta">
                  <strong>{a.platform}</strong>
                  <span class="nyx-pill">{a.layer} · {a.configured ? 'ready' : 'idle'}</span>
                </div>
              )}
            </For>
          </section>
        </Show>

        <Show when={view() === 'settings'}>
          <section class="nyx-panel">
            <h2>4 档自主权限矩阵 (Sentinel)</h2>
            <div class="nyx-stack">
              <For each={presets()}>
                {(p) => (
                  <button
                    type="button"
                    class={activePreset() === p.id ? 'nyx-preset-btn active' : 'nyx-preset-btn'}
                    onClick={() => void selectPreset(p.id)}
                  >
                    <strong>{p.label}</strong>
                    <span>{p.summary}</span>
                    <Show when={p.warning}>
                      <em class="nyx-warning">{p.warning}</em>
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </section>
        </Show>
      </main>
    </div>
  )
}
