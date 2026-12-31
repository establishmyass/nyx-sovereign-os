/** A grant is tied to this process, this directory identity and one private app conversation. */
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { helperOfChat, type NyxToolCallContext } from '@nyx-os/kernel'
import { isPathOutsideWorkspace } from './rules.ts'

interface Grant { workspaceId: string, expiresAt: number, sessionId: string }
export type ScopeTarget = { root: string, workspaceId: string }

export function targetOf(root: string | undefined): ScopeTarget | undefined {
  if (!root) return
  try {
    const path = realpathSync(root)
    const file = statSync(path, {bigint:true})
    if (file.isDirectory()) return {root:path, workspaceId:createHash('sha256')
      .update(JSON.stringify([path, String(file.dev), String(file.ino), String(file.birthtimeNs)])).digest('hex')}
  } catch { /* The workspace is no longer mounted. */ }
}

export class WorkScopes {
  private readonly grants = new Map<string, Grant>()
  constructor(private readonly target: () => ScopeTarget | undefined,
    private readonly record: (session: string, decision: string, reason: string) => void) {}

  describe(): {target?: ScopeTarget, grants: Grant[]} {
    const target = this.target()
    for (const grant of this.grants.values()) {
      if (grant.expiresAt <= Date.now() || grant.workspaceId !== target?.workspaceId) this.end(grant.sessionId,'expired-or-replaced')
    }
    return { ...(target ? {target} : {}), grants:[...this.grants.values()].map(g=>({...g})) }
  }

  grant(sessionId: string, workspaceId: string, hours: number): boolean {
    if (sessionId !== 'app-main' && (!/^app-with-[a-zA-Z0-9_-]{1,160}--main$/.test(sessionId) || !helperOfChat(sessionId))) return false
    if (![1,8].includes(hours) || this.target()?.workspaceId !== workspaceId || !workspaceId) return false
    const expiresAt = Date.now() + hours * 3600000
    this.record(sessionId, 'scope-granted', workspaceId+' until '+expiresAt)
    this.grants.set(sessionId, {sessionId,workspaceId,expiresAt})
    return true
  }

  end(sessionId: string, reason = 'revoked'): void {
    if (this.grants.delete(sessionId)) this.record(sessionId, 'scope-ended', reason)
  }
  clear(): void { for (const id of this.grants.keys()) this.end(id,'policy-changed') }

  active(id?: string): boolean {
    return !!id && this.grants.has(id) && this.describe().grants.some(g=>g.sessionId===id)
  }

  matches(ctx: NyxToolCallContext): boolean {
    return !ctx.toolTarget && this.active(ctx.workSession) &&
      (ctx.delegated === true || (ctx.workSession === ctx.sessionId && (ctx.actor==='owner' || ctx.actor.startsWith('web-app:'))))
  }
}

export function isLocalEdit(name: string, path: unknown, root?: string): boolean {
  return (name === 'fs_write' || name === 'fs_edit') && typeof path === 'string' && !!path.trim() &&
    path === path.trim() && !isPathOutsideWorkspace(path,root)
}
