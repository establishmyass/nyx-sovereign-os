/** Owner-only project jobs over the existing paired-computer link. No filesystem paths or commands cross it. */
import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { defineTool, openPrivateDatabase, type ToolRegistry, type AbilityRegistry, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { NyxAuthService } from '@nyx-os/auth'
import { readPolicy } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

interface Peers {
  developer(node: string, request: JsonBody): Promise<JsonBody>
}
type Project = { protocol?: number, assisted?: boolean, inspect?: boolean, reviews?: string[], node: string, machine: string, pairedAt: number, grant: string, name: string, base: string, until: number, model: string }
type ResultFile = { kind: 'apk' | 'patch', size: number, sha256: string }
const modules = ['server','core','web','desktop','android','go','tools','docs']
const stages = ['syntax','build','types','web','vitest','desktop-types','desktop-tests','go','android','recall']
type Check = { before?: string, after?: string, beforeCount?: number, afterCount?: number, beforeMs?: number, afterMs?: number }
type Mode = 'together' | 'auto' | 'inspect'
type Review = { draft:'passed'|'failed', failed:string[], outcome:'running'|'unchanged'|'revised' }
type Job = {
  mode?: Mode, draftAvailable?: boolean, review?: Review, carryFrom?: number, continued?: boolean,
  areas?: string[], checks?: Record<string,Check>, parent?: {id:string,revision:number,sha256:string},
  id: string, owner: string, key: string, fingerprint: string, project: Project,
  revision: number, prompt: string, status: string, note: string, updated: number,
  progress: number, files: ResultFile[], before: string, after: string, diff: string,
}
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
// Expose fixed diagnoses to the model. Keep editor output and local diagnostics in the owner UI.
function safeFailure(note: string): string {
  if (/^Unsupported path\. Review scope: [A-Za-z0-9_@./-]{1,128}$/.test(note)) return note
  if (note.startsWith('Protected project file.')) return 'Protected path. Choose an allowed source or docs path.'
  if (note.startsWith('Codex made no changes.')) return 'No patch. For a read-only report use inspect.'
  if (note.startsWith('Project checks failed.')) return 'Offline checks failed. Inspect the failing stages in Developer.'
  if (note.startsWith('Sign in to the Codex')) return 'Sign in to Codex on the paired computer.'
  if (note.startsWith('Codex failed.')) return 'Check access and quota on the paired computer.'
  if (note.startsWith('Only regular files')) return 'Only regular files are permitted.'
  return 'No verified patch. Check the worker status in Developer before retrying.'
}
const terminal = new Set(['done', 'report', 'failed', 'stopped', 'expired', 'unknown'])
const chunk = 512 * 1024
const reject = (why: string): never => { throw new RequestError(why, 409) }
const unavailable = 'Project unavailable. Check the computer, grant and pairing.'
const invalid = 'Task changed. Refresh before trying again.'
const uuid = (s: unknown) => typeof s === 'string' && /^[a-f0-9-]{36}$/.test(s)

function validation(result: JsonBody) {
  const areas = result.areas
  const checks: Record<string,Check> = {}
  if (result.checks && typeof result.checks === 'object') {
    for (const [name, raw] of Object.entries(result.checks)) {
      if (!stages.includes(name) || !raw || typeof raw !== 'object') continue
      const entry: Check = {}
      for (const k of ['before','after'] as const) {
        if (['running','passed','failed'].includes(raw[k])) entry[k] = raw[k]
      }
      for (const k of ['beforeCount','afterCount','beforeMs','afterMs'] as const) {
        if (Number.isSafeInteger(raw[k]) && raw[k] >= 0) entry[k] = raw[k]
      }
      checks[name] = entry
    }
  }
  return { areas: Array.isArray(areas) ? modules.filter(area => areas.includes(area)) : [], checks }
}

function verifiedReview(value: unknown): Review | undefined {
  if (!value || typeof value !== 'object') return
  const {draft,failed,outcome} = value as Review
  if (!['passed','failed'].includes(draft) || !['running','unchanged','revised'].includes(outcome) ||
      !Array.isArray(failed)) return
  const names = stages.filter(k=>failed.includes(k))
  if ((draft === 'passed') !== (names.length===0)) return
  return {draft,failed:names,outcome}
}

const downloadable = (job: Job) => job.status === 'done' && Date.now() - job.updated < 86400000

export function developerReceipt(job: Job) {
  const { id, revision, project, parent, updated } = job
  if (!downloadable(job) || !uuid(id) || !Number.isSafeInteger(revision) || !Number.isSafeInteger(updated) ||
      (parent && (!uuid(parent.id) || !Number.isSafeInteger(parent.revision) || !/^[a-f0-9]{64}$/.test(parent.sha256))) ||
      !/^[a-f0-9]{40,64}$/.test(project.base) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(project.model)) return
  let files: ResultFile[]
  try { files = readFiles(job.files, job) } catch { return }
  // Older peers could send free-form summaries instead of verification states.
  const outcome = (value: string) => value === 'passed' || value === 'failed' ? value : 'unknown'
  return {
    schemaVersion: 1, id, revision, base: project.base, model: project.model, effort: 'medium',
    ...(job.mode ? {mode:job.mode} : {}),
    ...(job.mode==='auto' ? {review:verifiedReview(job.review)} : {}),
    ...(job.carryFrom && typeof job.continued==='boolean' ? {continued:job.continued} : {}),
    ...validation(job), before: outcome(job.before), after: outcome(job.after), updated,
    ...(parent ? { parent: { id: parent.id, revision: parent.revision, sha256: parent.sha256 } } : {}),
    files,
  }
}

function readFiles(raw: unknown, job: Job): ResultFile[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) throw Error('Missing build files')
  const files: ResultFile[] = []
  for (const file of raw) {
    const { kind, size, sha256 } = file ?? {}
    if ((kind !== 'apk' && kind !== 'patch') || files.some(f => f.kind === kind) ||
        !Number.isSafeInteger(size) || size <= 0 || size > (kind === 'apk' ? 64 : 2) * 1024 * 1024 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('Invalid file manifest')
    files.push({ kind, size, sha256 })
  }
  if (job.mode==='auto') {
    const check = verifiedReview(job.review)
    if (!check || check.outcome==='running' || (check.outcome==='unchanged' && check.draft!=='passed') ||
        check.failed.some(name=>job.checks?.[name]?.after!=='passed')) throw Error('Missing independent review')
  }
  const full = job.project.protocol === 2
  if (full) {
    const areas = job.areas ?? []
    const required = new Set<string>()
    if (areas.some(a => ['server','core','web'].includes(a))) { required.add('build'); required.add('vitest') }
    if (areas.includes('desktop')) { required.add('desktop-types'); required.add('desktop-tests') }
    for (const area of ['android','go','web']) if (areas.includes(area)) required.add(area)
    if (areas.includes('docs') || areas.includes('tools')) required.add('syntax')
    if (!required.size || job.after !== 'passed' || !['passed','failed'].includes(job.before) ||
        [...required].some(id => !job.checks?.[id]) ||
        Object.values(job.checks ?? {}).some(c => c.after !== 'passed' || !['passed','failed'].includes(c.before ?? ''))) {
      throw Error('Missing verification results')
    }
  }
  const apk = !full || job.areas?.includes('android') === true
  if (!files.some(f => f.kind === 'patch') || files.some(f => f.kind === 'apk') !== apk) throw Error('Artifacts do not match the checked changes')
  return files
}

/** The coordinator owns the receipt. The computer owns the checkout, process and Codex login. */
export class DeveloperJobs {
  private readonly db
  private readonly active = new Set<string>()
  private readonly cancelling = new Set<string>()
  private closed = false
  private cleanAfter = 0
  constructor(path: string, private readonly peers: () => Peers, private readonly allowed: (job: Job) => boolean) {
    this.db = openPrivateDatabase(path)
    this.db.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, client TEXT UNIQUE, record TEXT NOT NULL, live INTEGER, updated INTEGER);
      CREATE TABLE IF NOT EXISTS files (id TEXT, revision INTEGER, kind TEXT, data BLOB, PRIMARY KEY(id,revision,kind));
      CREATE TABLE IF NOT EXISTS parts (id TEXT, revision INTEGER, kind TEXT, sha TEXT, pos INTEGER, data BLOB,
        PRIMARY KEY(id,revision,kind,pos))`)
  }
  close(): void { this.closed = true; this.db.close() }
  private save(j: Job): void {
    if (terminal.has(j.status) || j.status === 'stopping' || j.status === 'queued') {
      this.db.prepare('DELETE FROM parts WHERE id=?').run(j.id)
    }
    j.updated = Date.now()
    this.db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record,live=excluded.live,updated=excluded.updated')
      .run(j.id, j.key, JSON.stringify(j), terminal.has(j.status) ? 0 : 1, j.updated)
  }
  private load(id: string): Job | undefined {
    const row = this.db.prepare('SELECT record FROM jobs WHERE id=?').get(id)
    return row ? JSON.parse(String(row.record)) as Job : undefined
  }
  list(live = false): Job[] {
    return this.db.prepare('SELECT record FROM jobs ' + (live ? 'WHERE live=1' : '') + ' ORDER BY live DESC,updated DESC LIMIT 30').all()
      .map(row => JSON.parse(String(row.record)) as Job)
  }
  create(owner: string, key: string, prompt: string, project: Project, review = '', mode?: unknown): string {
    if (!key || key.length > 100 || !prompt || prompt.length > 12000) throw new RequestError('Invalid task.')
    if (mode!==undefined && (project.protocol!==2 || !project.assisted || (mode!=='auto' && mode!=='together' && !(mode==='inspect' && project.inspect && !review)))) {
      return reject('This worker does not support the selected workflow.')
    }
    const fingerprint = digest(JSON.stringify([owner, project.node, project.pairedAt, project.grant, project.base, prompt, ...(review ? [review] : []), ...(mode ? [mode] : [])]))
    const prior = this.db.prepare('SELECT record FROM jobs WHERE client=?').get(key)
    if (prior) {
      const job = JSON.parse(String(prior.record)) as Job
      return job.fingerprint === fingerprint ? job.id : reject(invalid)
    }
    if (this.list(true).some(j => j.project.node === project.node)) return reject('Another project task is still running on this computer.')
    if (this.list(true).length >= 3) return reject('Three project tasks are already running.')
    const job: Job = { id: randomUUID(), owner, key, fingerprint, project, prompt, revision: 1, ...(mode ? {mode} : {}),
      status: 'queued', updated: 0, progress: 0, note: '', files: [], before: '', after: '', diff: '' }
    if (review) {
      const source = this.load(review)
      if (source && source.status!=='done') return reject('No finished patch to continue. Read the failure in list and start a corrected job on the approved base.')
      const patch = source?.files.find(f => f.kind === 'patch')
      if (!source || source.status !== 'done' || !patch || project.protocol !== 2 || !project.reviews?.includes(review) ||
          source.project.node !== project.node || source.project.pairedAt !== project.pairedAt ||
          source.project.grant !== project.grant || source.project.base !== project.base ||
          !this.file(review,source.revision,'patch')) return reject('This review requires the original active project grant.')
      job.parent = { id: review, revision: source.revision, sha256: patch.sha256 }
    }
    if (!this.allowed(job) || Date.now() >= project.until) return reject(unavailable)
    this.save(job)
    return job.id
  }
  change(id: string, revision: unknown, action: unknown, prompt: string, mode?: unknown): void {
    const j = this.load(id)
    const recover = j?.status==='failed' && j.draftAvailable && action==='guide'
    if (!j || j.revision !== revision || (terminal.has(j.status) && !recover) || j.status === 'stopping' ||
        (j.mode==='inspect' && action!=='stop')) return reject(invalid)
    if (recover && this.list(true).some(live => live.project.node===j.project.node)) return reject(invalid)
    if (action === 'stop') j.status = 'stopping'
    else if ((action === 'replace' || (action==='guide' && j.project.assisted)) && prompt && this.allowed(j) && j.project.until > Date.now()) {
      if (mode!==undefined) {
        if (!j.project.assisted || (mode!=='auto' && mode!=='together')) return reject(invalid)
        j.mode = mode
      }
      const next = action==='guide' ? j.prompt+'\n\n'+prompt : prompt
      if (next.length > 12000) return reject('Instructions exceed 12000 characters.')
      if (action==='guide') j.carryFrom = j.revision
      else delete j.carryFrom
      delete j.review
      delete j.continued
      delete j.draftAvailable
      Object.assign(j, { revision: j.revision + 1, prompt:next, areas: [], checks: {}, status: 'queued', progress: 0, note: '', before: '', after: '', diff: '' })
    } else return reject(invalid)
    this.save(j)
  }
  file(id: string, rev: number, kind: string): Buffer | undefined {
    const j = this.load(id)
    if (!j || j.revision !== rev) return
    if (kind === 'receipt') {
      const receipt = developerReceipt(j)
      return receipt && Buffer.from(JSON.stringify(receipt, null, 2))
    }
    if (!downloadable(j)) return
    const expected = j.files.find(file => file.kind === kind)
    if (!expected) return
    const row = this.db.prepare('SELECT data FROM files WHERE id=? AND revision=? AND kind=?').get(id, rev, kind)
    if (!(row?.data instanceof Uint8Array)) return
    const bytes = Buffer.from(row.data)
    return bytes.length === expected.size && digest(bytes) === expected.sha256 ? bytes : undefined
  }
  async tick(): Promise<void> {
    if (this.closed) return
    if (Date.now() >= this.cleanAfter) {
      const cutoff = Date.now() - 86400000
      this.db.prepare('DELETE FROM files WHERE id IN (SELECT id FROM jobs WHERE live=0 AND updated<?)').run(cutoff)
      this.db.prepare('DELETE FROM jobs WHERE live=0 AND updated<?').run(cutoff)
      this.cleanAfter = Date.now() + 30000
    }
    await Promise.all(this.list(true).map(async job => {
      // Stopping must not queue behind an unanswered start, poll or chunk read.
      if (job.status==='stopping' || !this.allowed(job) || job.project.until<=Date.now()) {
        if (this.cancelling.has(job.id)) return
        this.cancelling.add(job.id)
        try { await this.drive(job) } finally { this.cancelling.delete(job.id) }
        return
      }
      if (this.active.has(job.id)) return
      this.active.add(job.id)
      try { await this.drive(job) } finally { this.active.delete(job.id) }
    }))
  }
  private async drive(j: Job): Promise<void> {
    const { node, grant, until } = j.project
    const payload = { grant, id: j.id, revision: j.revision }
    const ask = (request: JsonBody) => this.peers().developer(node, { ...payload, ...request })
    // Never commit an old response after an edit, a stop or the loss of a device.
    const current = () => {
      if (this.closed) return false
      const now = this.load(j.id)
      return now?.revision === j.revision && now.status !== 'stopping' && !terminal.has(now.status) && this.allowed(j) && Date.now() < until
    }
    if (j.status === 'stopping' || !this.allowed(j) || Date.now() >= until) {
      j.status = 'stopping'
      this.save(j)
      try {
        const result = await ask({ op: 'stop' })
        if (result.stopped === true) j.status = 'stopped'
        else if (result.state === 'unknown') j.status = 'unknown'
      } catch { /* Offline. Do not claim that the process stopped. */ }
      if (Date.now() >= until && j.status !== 'stopped') j.status = 'expired'
      if (!this.closed) this.save(j)
      return
    }
    const start = j.status === 'queued'
    // Persist intent before the send. Once dispatched only status requests can be retried.
    if (start) { j.status = 'sent'; this.save(j) }
    try {
      const result = await ask(start ? { op: 'start', prompt: j.prompt, ...(j.mode ? {mode:j.mode} : {}),
        ...(j.carryFrom ? {carryFrom:j.carryFrom} : {}), ...(j.parent ? {parent:j.parent} : {}) } : { op: 'poll' })
      if (!current()) return
      const state = text(result.state)
      if (state === 'report' && j.mode === 'inspect' && text(result.note).trim() && !result.files) {
        j.status='report'
        j.note=text(result.note).slice(0,1600)
        this.save(j)
        return
      }
      if (state==='report' || (j.mode==='inspect' && state==='done')) {
        j.status='failed'
        j.note='Unexpected worker response.'
        this.save(j)
        return
      }
      if (state==='failed' && j.project.assisted && j.mode!=='inspect' && result.draftAvailable===true) j.draftAvailable=true
      if (!['copying','checking','editing','building','reviewing','done','failed','stopped','unknown'].includes(state)) throw Error('Bad status')
      j.status = state === 'done' ? 'receiving' : state
      j.note = text(result.note).slice(0,1600)
      j.before = text(result.before).slice(0,80)
      j.after = text(result.after).slice(0,80)
      j.diff = text(result.diff).slice(0,4000)
      if (j.project.protocol === 2) Object.assign(j, validation(result))
      if (j.mode==='auto') {
        const review = verifiedReview(result.review)
        if (review) j.review = review
        else delete j.review
      }
      if (j.carryFrom && typeof result.continued==='boolean') j.continued = result.continued
      this.save(j)
      if (state !== 'done') return
      let files: ResultFile[]
      try { files = readFiles(result.files,j) } catch { j.status = 'failed'; j.note = 'Invalid file manifest'; this.save(j); return }
      const verified = new Map<string, Buffer>()
      j.progress = 0
      for (const file of files) {
        const pieces: Buffer[] = []
        for (let offset = 0; offset < file.size; offset += chunk) {
          const saved = this.db.prepare('SELECT data FROM parts WHERE id=? AND revision=? AND kind=? AND sha=? AND pos=?')
            .get(j.id,j.revision,file.kind,file.sha256,offset)
          let bytes: Buffer
          if (saved?.data instanceof Uint8Array) bytes = Buffer.from(saved.data)
          else {
            const part = await ask({ op: 'read', kind: file.kind, offset })
            if (!current()) return
            bytes = Buffer.from(text(part.data), 'base64')
            if (bytes.length > 0 && bytes.length <= chunk) {
              this.db.prepare('INSERT OR REPLACE INTO parts VALUES(?,?,?,?,?,?)').run(j.id,j.revision,file.kind,file.sha256,offset,bytes)
            }
          }
          if (bytes.length !== Math.min(chunk, file.size - offset)) { j.status = 'failed'; j.note = 'Incomplete download'; this.save(j); return }
          pieces.push(bytes)
          j.progress += bytes.length
          this.save(j)
        }
        const blob = Buffer.concat(pieces)
        if (digest(blob) !== file.sha256) { j.status = 'failed'; j.note = 'SHA-256 mismatch'; this.save(j); return }
        verified.set(file.kind, blob)
      }
      if (!current()) return
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const [kind, bytes] of verified) this.db.prepare('INSERT INTO files VALUES(?,?,?,?)').run(j.id,j.revision,kind,bytes)
        j.files = files
        j.status = 'done'
        this.save(j)
        this.db.exec('COMMIT')
      } catch (e) { this.db.exec('ROLLBACK'); throw e }
    } catch {
      if (current() && j.status !== 'offline') { j.status = 'offline'; j.files = []; this.save(j) }
    }
  }
}

export function registerDeveloper(kernel: NyxKernel, http: NyxHttpServer, path: string, build: string, disposers: Disposer[]) {
  const peers = () => kernel.require<Peers>('developerPeers')
  const nodes = () => kernel.require<NyxMeshService>('mesh').listNodes()
  const enabled = () => kernel.get<AbilityRegistry>('abilities')?.isOn('computer-use') === true &&
    kernel.get<AbilityRegistry>('abilities')?.isOn('coding-agents') === true &&
    !readPolicy(kernel.require<SettingsStore>('settings')).some(g => g.id === 'devices' && g.choice === 'deny')
  const signedIn = (id: string) => id && id !== 'setup' && kernel.require<NyxAuthService>('auth').isCurrent({ id, name: '' })
  const jobs = new DeveloperJobs(path, peers, j => enabled() && !!signedIn(j.owner) &&
    nodes().some(n => n.id === j.project.node && n.createdAt === j.project.pairedAt))
  let closing = false
  const tick = () => { if (!closing) void jobs.tick().catch(() => kernel.emit('developer:error', {})) }
  const timer = setInterval(tick, 2000)
  timer.unref()
  const owner = (req: IncomingMessage) => {
    const id = http.principalOf(req)?.id ?? ''
    if (!signedIn(id)) throw new RequestError('Sign in again.', 401)
    return id
  }
  async function projects(): Promise<Project[]> {
    if (!enabled()) return []
    const matches = await Promise.all(nodes().filter(n => n.platform === 'linux').map(async node => {
      try {
        const d = await peers().developer(node.id, { op: 'list' })
        if ((d.protocol !== 1 && d.protocol !== 2) || d.model !== 'gpt-6.3-astra' || !uuid(d.grant) || !/^[a-f0-9]{40,64}$/.test(text(d.base)) || !text(d.name) ||
            !Number.isSafeInteger(d.until) || Number(d.until) <= Date.now() || Number(d.until) > Date.now() + 3660000) return
        const reviews = Array.isArray(d.reviews) ? d.reviews.filter(uuid).slice(-4) as string[] : []
        return { protocol: Number(d.protocol), ...(d.protocol===2 && d.assisted===true ? {assisted:true, ...(d.inspect===true ? {inspect:true} : {})} : {}), reviews, node: node.id, machine: node.name, pairedAt: node.createdAt, grant: text(d.grant), base: text(d.base),
          name: text(d.name).slice(0,100), until: Number(d.until), model: text(d.model).slice(0,80) }
      } catch { return }
    }))
    return matches.filter(p => !!p)
  }
  disposers.push(
    () => { closing = true; clearInterval(timer); jobs.close() },
    ...['mesh:removed','auth:device-removed','computer:disabled','abilities:changed'].map(event => kernel.on(event, tick)),
    http.register({ kind:'exact', method:'GET', path:'/api/developer', auth:'required', handler: async (req,res,url) => {
      await sendJson(res, async () => {
        owner(req)
        const available = url.searchParams.has('projects') ? await projects() : undefined
        if (closing) return reject(unavailable)
        owner(req)
        return { build, enabled: enabled(), projects: available, jobs: jobs.list().map(({ owner: _owner, key: _key, fingerprint: _fp, ...shown }) => shown) }
      })
    }}),
    http.register({ kind:'exact', method:'POST', path:'/api/developer/change', auth:'required', handler: async (req,res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, 60000)
        owner(req)
        jobs.change(text(body.id),body.revision,body.action,text(body.prompt),body.mode)
        tick()
        return {}
      })
    }}),
    http.register({ kind:'exact', method:'GET', path:'/api/developer/download', auth:'required', handler: async (req,res,url) => {
      const kind = url.searchParams.get('kind') ?? ''
      const bytes = signedIn(http.principalOf(req)?.id ?? '') && jobs.file(url.searchParams.get('id') ?? '',Number(url.searchParams.get('revision')),kind)
      if (!bytes) { res.writeHead(404, { 'Cache-Control':'no-store' }); res.end(); return }
      const filename = kind === 'receipt' ? 'Nyx-Developer-receipt.json' : 'Nyx-Developer.' + kind
      res.writeHead(200, { 'Content-Type':kind === 'receipt' ? 'application/json' : 'application/octet-stream',
        'Content-Disposition':'attachment; filename="' + filename + '"',
        'Cache-Control':'no-store', 'Content-Length':bytes.length, 'X-Content-Type-Options':'nosniff' })
      res.end(bytes)
    }}),
  )
  // Only a live, authenticated main-chat turn can act on a project. Never put
  // the sign-in identity or the worker grant in model arguments or chat history.
  const owners = new Map<string, string>()
  function bindRun(id: string, principal: string, result: Promise<unknown>) {
    if (!signedIn(principal)) return
    owners.set(id, principal)
    const release = () => owners.delete(id)
    void result.then(release, release)
  }
  const tools = kernel.get<ToolRegistry>('tools')
  if (tools) disposers.push(tools.register(defineTool({
    name: 'project_task',
    description: 'Develop an authorized Linux project using its Codex subscription. List first for scope, grants and jobs. Start once with the goal. A verified patch is against the approved commit, never applied, committed or pushed. Inspect returns a read-only report in Developer if supported. Guide preserves the draft (also after failure when canGuide), replace discards it. Feedback continues a verified patch on the same grant. Stop cancels work. Check stopped status before claiming cancellation. Ask only about ambiguous targets or missing facts.',
    touches: ['devices', 'private-data'],
    // Looking up status and cancelling do not grant the worker any new work.
    groupOf: args => args.action === 'list' || args.action === 'stop' ? undefined : {group:'devices',site:'nyx-project'},
    parameters: {
      action: {type:'string', required:true, enum:['list','start','inspect','guide','replace','feedback','stop']},
      project: {type:'string', description:'Project reference from list when several are available.'},
      id: {type:'string', description:'Existing job from list, required for changes.'},
      revision: {type:'integer', description:'Current revision from list, required for changes.'},
      prompt: {type:'string', description:'Owner direction. Keep prior constraints on replacement unless superseded.'},
      reviewTogether: {type:'boolean', description:'Omit for automatic review. Set true only if the owner requests a checkpoint that applies to this draft.'},
    },
    execute: async (args, ctx) => {
      const run = ctx.runId ?? ''
      const actor = owners.get(run)
      if (!actor || !ctx.callId || ctx.sessionId !== 'app-main' || ctx.helperId || !ctx.actor.startsWith('web-app:') ||
          ctx.toolTarget || closing || !signedIn(actor)) return reject(unavailable)
      ctx.signal?.throwIfAborted()
      const action = text(args.action)
      const prompt = text(args.prompt).trim()
      const job = jobs.list().find(j => j.id === args.id)
      if (action !== 'list' && action !== 'start' && action !== 'inspect' && (!job || job.revision !== args.revision)) return reject(invalid)
      // A checkpoint applies to this draft. Never infer it from a previous patch or the wording of a message.
      const mode = args.reviewTogether === true ? 'together' : 'auto'
      if (job && (action === 'stop' || action === 'guide' || action === 'replace')) {
        jobs.change(job.id, args.revision, action, prompt, job.project.assisted ? mode : undefined)
        tick()
        return {id:job.id, status:action === 'stop' ? 'stopping' : 'queued'}
      }
      const available = await projects()
      ctx.signal?.throwIfAborted()
      if (closing || actor !== owners.get(run) || !signedIn(actor)) return reject(unavailable)
      const ref = (p: Project) => digest(JSON.stringify([p.node,p.pairedAt,p.base,p.grant])).slice(0,16)
      const choices = available.map(p => ({project:ref(p), name:p.name, computer:p.machine, commit:p.base.slice(0,9),
        canInspect:!!p.inspect, execution:'Codex • isolated snapshot • offline checks • one patch per job • no commits',
        scope:'packages/*/{src,tests}, packages/web/app, apps/desktop/{src,tests,assets,scripts}, apps/android/src, docs/*.md, tools/ and scripts/ for supported file types. Exclude dependencies, infrastructure, credentials and generated files.'}))
      if (action === 'list') return {projects:choices, jobs:jobs.list().slice(0,10).map(j => ({
        id:j.id, revision:j.revision, status:j.status, project:ref(j.project), goal:j.prompt.slice(0,180),
        failure:j.status==='failed' ? safeFailure(j.note) : undefined,
        canGuide:j.status==='failed' && !!j.draftAvailable && available.some(p=>ref(p)===ref(j.project)),
        reportReady:j.status==='report',
        patchReady:j.status==='done' && j.files.some(f=>f.kind==='patch'),
        canContinue:j.status==='done' && available.some(p=>ref(p)===ref(j.project) && p.reviews?.includes(j.id))
      }))}
      if (!prompt || (action !== 'start' && action !== 'inspect' && action !== 'feedback')) return reject(invalid)
      const target = action === 'feedback' && job ? ref(job.project) : args.project
      const project = !target && available.length === 1 ? available[0] : available.find(p=>ref(p)===target)
      if (!project) return {started:false, projects:choices, reason:choices.length ? 'Ask which project.' : 'No live project grant.'}
      const parent = action === 'feedback' ? text(args.id) : ''
      const id = jobs.create(actor, digest(JSON.stringify([ctx.runId,ctx.callId])), prompt, project, parent,
        action==='inspect' ? 'inspect' : project.assisted ? mode : undefined)
      tick()
      return {id, status:'queued'}
    },
  })))
  const start = async (body: JsonBody, req: IncomingMessage) => {
    const actor = owner(req)
    if (body.sessionId !== 'app-main' || typeof body.project !== 'object' || !body.project) return reject(unavailable)
    const pick = body.project as JsonBody
    const project = (await projects()).find(p => p.grant === pick.grant && p.node === pick.node && p.pairedAt === pick.pairedAt && p.base === pick.base)
    if (closing || !project || actor !== owner(req) || req.socket.destroyed) return reject(unavailable)
    if (body.review !== undefined && !uuid(body.review)) return reject(invalid)
    const taskId = jobs.create(actor,text(body.clientKey),text(body.text),project,text(body.review),body.mode)
    tick()
    return { taskId }
  }
  return Object.assign(start, { bindRun })
}
