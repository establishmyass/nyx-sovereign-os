import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LocalWorkspace, assertSafeFilePath, buildSanitizedChildEnv } from '../src/index.ts'

describe('her files and the settings of this computer', () => {
  it('follows no link out of a folder, finds no keys, and hands none to a program', async () => {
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
      expect(() => assertSafeFilePath(linkPath, ws, { isConfined: true })).toThrow(/confinement blocked/i)
      expect(() => assertSafeFilePath(danglingLink, ws, { isConfined: true })).toThrow(/confinement blocked/i)
      expect(() => assertSafeFilePath(join(ws, 'loop-a'), ws, { isConfined: true })).toThrow(/too many symlink hops/i)
      expect(assertSafeFilePath(dotDotFile, ws, { isConfined: true })).toContain('..notes.md')

      const jobs = new LocalWorkspace({ root: ws, hidden: [outside] })
      try {
        symlinkSync(outside, join(ws, 'another-folder'))
        await expect(jobs.makeFolder('../outside/new')).rejects.toThrow()
        await expect(jobs.makeFolder('another-folder/new')).rejects.toThrow()
        expect(() => assertSafeFilePath(join(ws, '.master.salt'), ws, { isConfined: true })).toThrow()
        const searchRes = await jobs.run('fs_search', { query: '0123456789abcdef' }) as { hits: unknown[] }
        expect(searchRes.hits).toHaveLength(0)
        const searchOld = await jobs.run('fs_search', { query: 'fedcba9876543210' }) as { hits: unknown[] }
        expect(searchOld.hits).toHaveLength(0)
        // Where Nyx keeps her memory and keys, no tool gets, also not through a link.
        for (const path of [secretFile, 'escape-link', outside, 'dangling-escape']) await expect(jobs.run('fs_read', { path }), path).rejects.toThrow('No tool opens that')
        await expect(jobs.run('fs_write', { path: 'dangling-escape', content: 'x' })).rejects.toThrow('No tool opens that')
        await expect(jobs.run('git_ops', { op: 'status', cwd: outside })).rejects.toThrow('No tool opens that')
        expect((await jobs.run('fs_search', { query: 'top-secret' }) as { hits: unknown[] }).hits).toEqual([])
      } finally {
        await jobs.close()
      }

      // Her workspace may lie in the very folder that is hidden.
      expect(assertSafeFilePath(join(ws, 'a.txt'), ws, { hidden: [base] })).toContain('a.txt')
      expect(() => assertSafeFilePath(secretFile, ws, { hidden: [base] })).toThrow('No tool opens that')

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
