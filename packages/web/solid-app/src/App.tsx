import { createSignal, For, onMount, Show } from 'solid-js'

type NavView = 'home' | 'family' | 'memory' | 'connections' | 'settings'

interface WorkerCard {
  readonly id: string
  readonly botId: string
  readonly goal: string
  readonly status: 'queued' | 'running' | 'paused_for_human' | 'completed' | 'failed' | 'cancelled'
  readonly steeringNotes?: readonly string[]
}

interface SubBotCard {
  readonly id: string
  readonly name: string
  readonly role: string
  readonly memoryScope: string
}

interface MemoryNode {
  readonly uri: string
  readonly scope: string
  readonly l0Abstract: string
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

const NAV_ITEMS: readonly { readonly id: NavView; readonly label: string; readonly code: string }[] = [
  { id: 'home', label: '对话 & 工作台', code: '01' },
  { id: 'family', label: '家庭成员', code: '02' },
  { id: 'memory', label: '记忆树 (Git)', code: '03' },
  { id: 'connections', label: '通道 & 电脑', code: '04' },
  { id: 'settings', label: '安全 & 设置', code: '05' },
]

export function App() {
  const [view, setView] = createSignal<NavView>('home')
  const [silentMotion, setSilentMotion] = createSignal(false)
  const [steerInput, setSteerInput] = createSignal('')
  const [workers, setWorkers] = createSignal<WorkerCard[]>([])
  const [bots, setBots] = createSignal<SubBotCard[]>([])
  const [memoryNodes, setMemoryNodes] = createSignal<MemoryNode[]>([])
  const [adapters, setAdapters] = createSignal<ChannelAdapterInfo[]>([])
  const [presets, setPresets] = createSignal<AutonomyPresetInfo[]>([])
  const [activePreset, setActivePreset] = createSignal('ask-first')
  const [companionState, setCompanionState] = createSignal<string>('idle')

  const refreshAll = async () => {
    const safeJson = async <T,>(url: string): Promise<T | null> => {
      try {
        const res = await fetch(url, { credentials: 'same-origin' })
        if (!res.ok) return null
        return (await res.json()) as T
      } catch {
        return null
      }
    }

    const [w, f, m, c, p, comp] = await Promise.all([
      safeJson<{ workers: WorkerCard[] }>('/api/workers'),
      safeJson<{ bots: SubBotCard[] }>('/api/family/bots'),
      safeJson<{ nodes: MemoryNode[] }>('/api/memory-tree'),
      safeJson<{ adapters: ChannelAdapterInfo[] }>('/api/channels/bus'),
      safeJson<{ active: string; presets: AutonomyPresetInfo[] }>('/api/autonomy/presets'),
      safeJson<{ companion: { state: string } | null }>('/api/companion/status'),
    ])
    if (w?.workers) setWorkers(w.workers)
    if (f?.bots) setBots(f.bots)
    if (m?.nodes) setMemoryNodes(m.nodes)
    if (c?.adapters) setAdapters(c.adapters)
    if (p?.presets) {
      setPresets(p.presets)
      setActivePreset(p.active)
    }
    if (comp?.companion?.state) setCompanionState(comp.companion.state)
  }

  onMount(() => {
    void refreshAll()
  })

  const sendSteer = async (workerId: string) => {
    const instruction = steerInput().trim()
    if (!instruction) return
    setSteerInput('')
    try {
      const res = await fetch('/api/workers/steer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workerId, instruction }),
      })
      if (res.ok) await refreshAll()
    } catch {
      // Offline preview fallback
    }
  }

  const selectPreset = async (id: string) => {
    setActivePreset(id)
    try {
      await fetch('/api/autonomy/preset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
    } catch {
      // Offline preview fallback
    }
  }

  return (
    <div class="nyx-shell" data-motion={silentMotion() ? 'silent' : 'kinetic'}>
      <aside class="nyx-rail">
        <div class="nyx-brand">
          <span class="nyx-dot" />
          <span class="nyx-title">NYX // OS</span>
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
        <button
          type="button"
          class="nyx-silent-toggle"
          onClick={() => setSilentMotion(v => !v)}
        >
          {silentMotion() ? '静默模式: ON' : '物理微动效: ON'}
        </button>
      </aside>

      <main class="nyx-main">
        <Show when={view() === 'home'}>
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
                        value={steerInput()}
                        onInput={e => setSteerInput(e.currentTarget.value)}
                      />
                      <button type="button" onClick={() => void sendSteer(w.id)}>
                        Steering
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
            <For each={bots()}>
              {(b) => (
                <div class="nyx-worker-card">
                  <strong>{b.name}</strong>
                  <p class="nyx-muted">{b.role} · scope: {b.memoryScope}</p>
                </div>
              )}
            </For>
          </section>
        </Show>

        <Show when={view() === 'memory'}>
          <section class="nyx-panel">
            <h2>记忆树 // Git + Markdown L0/L1/L2</h2>
            <For each={memoryNodes()}>
              {(n) => (
                <div class="nyx-worker-card">
                  <strong>{n.uri}</strong>
                  <p class="nyx-muted">[{n.scope}] {n.l0Abstract}</p>
                </div>
              )}
            </For>
          </section>
        </Show>

        <Show when={view() === 'connections'}>
          <section class="nyx-panel">
            <h2>3 层消息总线 &amp; 本地伴侣 ({companionState()})</h2>
            <For each={adapters()}>
              {(a) => (
                <div class="nyx-worker-card">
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
            <For each={presets()}>
              {(p) => (
                <button
                  type="button"
                  class={activePreset() === p.id ? 'nyx-nav-btn active' : 'nyx-nav-btn'}
                  onClick={() => void selectPreset(p.id)}
                >
                  <strong>{p.label}</strong>
                  <span>{p.summary}</span>
                </button>
              )}
            </For>
          </section>
        </Show>
      </main>
    </div>
  )
}
