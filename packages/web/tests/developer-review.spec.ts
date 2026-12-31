import { describe, expect, it } from 'vitest'
import { patchReview } from '../app/js/developer-review.js'

const project = { protocol: 2, node: 'pc', pairedAt: 1, grant: 'original', base: 'commit', until: 100, reviews: ['job'] }
const job = { id: 'job', project, status: 'done', files: [{ kind: 'patch' }] }

describe('Developer patch feedback on task cards', () => {
  it('only annotates completed patches', () => {
    for (const status of ['editing', 'failed', 'stopped', 'expired']) {
      expect(patchReview({ ...job, status }, [project], true, 50, false)).toBeNull()
    }
    expect(patchReview({ ...job, files: [{ kind: 'apk' }] }, [project], true, 50, false)).toBeNull()
  })

  it('uses the live cache, even when the job snapshot disagrees', () => {
    const old = { ...job, project: { ...project, reviews: [] } }
    expect(patchReview(old, [project], true, 50, false)).toMatchObject({ available: true, hint: expect.stringContaining('last 4') })
    expect(patchReview(old, [project], true, 50, true)?.hint).toContain('最近 4 份')
    for (const reviews of [undefined, [], ['other']]) {
      const live = [{ ...project, reviews }]
      expect(patchReview(job, live, true, 50, false)).toMatchObject({ available: false, hint: expect.stringContaining('last 4') })
      expect(patchReview(job, live, true, 50, true)?.hint).toContain('重新授权无法恢复旧缓存')
    }
  })

  it('checks expiry even if the project list has not changed', () => {
    expect(patchReview(job, [project], true, 99, false)?.available).toBe(true)
    expect(patchReview(job, [project], true, 100, false)?.hint).toContain('expired')
    expect(patchReview(job, [], true, 101, true)?.hint).toContain('原授权已过期')
  })

  it('never transfers feedback to another grant, pairing or commit with the same review ID', () => {
    for (const change of [{ grant: 'new' }, { pairedAt: 2 }, { base: 'new' }]) {
      const live = [{ ...project, ...change }]
      const en = patchReview(job, live, true, 50, false)
      expect(en?.available).toBe(false)
      expect(en?.hint).toContain('cannot restore the old cache')
      expect(en?.hint).toContain('new task')
      expect(patchReview(job, live, true, 50, true)?.hint).toContain('新任务')
    }
  })

  it('waits for discovery and distinguishes an unverified grant from an expired one', () => {
    expect(patchReview(job, undefined, true, 50, false)).toMatchObject({ available: false, hint: expect.stringContaining('Checking') })
    expect(patchReview(job, [{ ...project, until: 50 }], true, 50, true)?.hint).toContain('原授权已过期')
    const missing = patchReview(job, [], true, 50, false)
    expect(missing?.available).toBe(false)
    expect(missing?.hint).toContain('cannot restore the old cache')
    expect(missing?.hint).toContain('download and review')
    expect(missing?.hint).not.toContain('expired')
    expect(patchReview(job, [project], true, 51, false)?.available).toBe(true)
  })

  it('offers recovery without diagnosing an unreachable computer as cache loss', () => {
    const other = [{ ...project, node: 'other' }]
    expect(patchReview(job, other, true, 50, false)?.hint).toContain('online')
    expect(patchReview(job, [], true, 50, true)?.hint).toContain('然后刷新')
    expect(patchReview(job, [project], false, 50, false)?.hint).toContain('Settings')
    expect(patchReview(job, [{ ...project, protocol: 1 }], true, 50, true)?.hint).toContain('旧版执行端')
  })
})
