import { describe, expect, it } from 'vitest'
import { fetchFile } from '../src/chat.ts'

describe('chat attachments', () => {
  const address = 'https://files.example/attachment'
  const hosts = ['files.example', '.cdn.example']
  const headers = { authorization: 'Bearer standin' }
  it('validates each hop and limits credentials to the original server', async () => {
    const steps: (string | null)[][] = []
    const file = await fetchFile(address, hosts, { headers, fetchFn: async (url, init) => {
      expect(init?.redirect).toBe('manual')
      steps.push([String(url), new Headers(init?.headers).get('authorization')])
      if (steps.length === 1) return new Response(null, { status: 302, headers: { location: '/second' } })
      if (steps.length === 2) return Response.redirect('https://a.cdn.example/file', 307)
      return new Response('file')
    } })
    expect(file.toString()).toBe('file')
    expect(steps).toEqual([[address, headers.authorization], ['https://files.example/second', headers.authorization], ['https://a.cdn.example/file', null]])
  })

  it('stops before an unlisted destination and bounds redirect chains', async () => {
    for (const target of ['https://other.example/file', 'http://files.example/file', 'https://files.example:8443/file', 'https://user@files.example/file', address]) {
      let attempts = 0
      await expect(fetchFile(address, hosts, { headers, fetchFn: async () => { attempts += 1; return Response.redirect(target) } })).rejects.toThrow()
      expect(attempts).toBe(target === address ? 5 : 1)
    }
  })
})
