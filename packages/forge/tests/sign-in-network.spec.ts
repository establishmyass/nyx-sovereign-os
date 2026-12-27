import { describe, expect, it } from 'vitest'
import { PluginSignIns } from '../src/mcp-sign-in.ts'

describe('plugin sign-in requests', () => {
  const vault = { resolve: () => undefined, setSecret: () => {}, deleteSecret: () => false }
  const back = 'http://localhost:3080/return'
  const local = new URL('http://localhost:4040/mcp')

  it('keeps hosting services out of direct and discovered addresses even for local plugins', async () => {
    const reached: URL[] = []
    const metadata = 'https://169.254.169.254/'
    const signIns = new PluginSignIns({ vault, reach: async url => {
      reached.push(url)
      return Response.json({ authorization_servers: [metadata] })
    } })
    for (const url of [new URL(metadata), new URL('https://user@notes.example'), new URL('http://notes.example')]) {
      await expect(signIns.begin('notes', url, '', back, undefined)).rejects.toThrow('safe')
    }
    expect(reached).toHaveLength(0)
    await expect(signIns.begin('notes', local, '', back, undefined)).rejects.toThrow('safe')
    expect(reached.map(item => item.origin)).toEqual([local.origin])
  })

  it('does not give public authorization services permission to resolve to a LAN address', async () => {
    const calls: [string, boolean][] = []
    const signIns = new PluginSignIns({ vault, reach: async (url, _init, trusted) => {
      calls.push([url.origin, trusted])
      if (url.origin === local.origin) return Response.json({ authorization_servers: ['https://id.example'] })
      throw new Error('private network')
    } })
    await expect(signIns.begin('notes', local, '', back, undefined)).rejects.toThrow('own network')
    expect(calls).toEqual([[local.origin, true], ['https://id.example', false]])
  })
})
