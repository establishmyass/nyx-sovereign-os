import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LocalWorkspace, assertSafeFilePath, buildSanitizedChildEnv, wrapSandboxedCommand } from '../src/index.ts'

describe('the walls around her workspace', () => {
  it('follows no link out of it, finds no keys, and hands none to a program', async () => {
    const base = mkdtempSync(join(tmpdir(), 'nyx-sandbox-'))
    const ws = join(base, 'ws')
    const outside = join(base, 'outside')
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    const secretFile = join(outside, 'secret.txt')
    writeFileSync(secretFile, 'top-secret')
    const linkPath = join(ws, 'escape-link')
    symlinkSync(secretFile, linkPath)
    // Dangling symlink pointing to non-existent file outside workspace
    const danglingLink = join(ws, 'dangling-escape')
    symlinkSync(join(outside, 'future-pwn.txt'), danglingLink)
    // Symlink loop
    symlinkSync(join(ws, 'loop-b'), join(ws, 'loop-a'))
    symlinkSync(join(ws, 'loop-a'), join(ws, 'loop-b'))
    // Legitimate file starting with ".."
    const dotDotFile = join(ws, '..notes.md')
    writeFileSync(dotDotFile, 'hello world')

    // Sensitive files in workspace must be skipped by fs_search
    writeFileSync(join(ws, '.master.key'), '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')
    writeFileSync(join(ws, '.old-keys'), 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210')

    try {
      expect(() => assertSafeFilePath(linkPath, ws, 'workspace')).toThrow(/confinement blocked/i)
      expect(() => assertSafeFilePath(danglingLink, ws, 'workspace')).toThrow(/confinement blocked/i)
      expect(() => assertSafeFilePath(join(ws, 'loop-a'), ws, 'workspace')).toThrow(/too many symlink hops/i)
      expect(assertSafeFilePath(dotDotFile, ws, 'workspace')).toContain('..notes.md')

      const jobs = new LocalWorkspace({ root: ws, confinementMode: 'workspace' })
      try {
        const searchRes = await jobs.run('fs_search', { query: '0123456789abcdef' }) as { hits: unknown[] }
        expect(searchRes.hits).toHaveLength(0)
        const searchOld = await jobs.run('fs_search', { query: 'fedcba9876543210' }) as { hits: unknown[] }
        expect(searchOld.hits).toHaveLength(0)
      } finally {
        await jobs.close()
      }

      const wrapped = wrapSandboxedCommand('bwrap', 'echo hi', ws, { unshareNet: true })
      expect(wrapped.args).toContain('--die-with-parent')
      expect(wrapped.args).toContain('--new-session')
      expect(wrapped.args).toContain('--unshare-net')
      expect(wrapped.args).toContain('--cap-drop')
      expect(wrapped.args).toContain('--ro-bind-try')
      expect(() => wrapSandboxedCommand('bwrap', 'echo hi', ws, { workingDir: outside })).toThrow(/must stay inside workspace root/i)

      const dockerWrapped = wrapSandboxedCommand('docker', 'echo hi', ws)
      expect(dockerWrapped.args).toContain('--cap-drop=ALL')
      expect(dockerWrapped.args).toContain('--security-opt=no-new-privileges:true')

      const cleanEnv = buildSanitizedChildEnv({
        PATH: '/usr/bin',
        NYX_BACKUP_PASSPHRASE: 'secret-passphrase',
        AWS_ACCESS_KEY_ID: 'AKIA12345',
        SSH_AUTH_SOCK: '/tmp/ssh.sock',
        SLACK_WEBHOOK_URL: 'https://hooks.slack.com/x',
      })
      expect(cleanEnv.PATH).toBe('/usr/bin')
      expect(cleanEnv.NYX_BACKUP_PASSPHRASE).toBeUndefined()
      expect(cleanEnv.AWS_ACCESS_KEY_ID).toBeUndefined()
      expect(cleanEnv.SSH_AUTH_SOCK).toBeUndefined()
      expect(cleanEnv.SLACK_WEBHOOK_URL).toBeUndefined()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
