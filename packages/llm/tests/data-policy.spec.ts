import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { describe, expect, it } from 'vitest'
import { inferenceAttempt, parseInferencePolicy, readInferencePolicy, saveInferencePolicy } from '../src/data-policy.ts'
import { NyxLlmService } from '../src/index.ts'

describe('model inference controls', () => {
  const p = { restricted:true, origins:['https://example.org'], noAttachments:true, noToolResults:false }
  it('adds source tags without weakening native checks or recording arbitrary connector labels', () => {
    const req = { route: 'provider/model', messages: [{ role: 'user' as const, content: 'inline text' }] }
    const address = 'https://example.org'
    const strict = { ...p, noToolResults: true }
    expect(inferenceAttempt(strict, address, { ...req, sourceKinds: ['tool'] })).toMatchObject({ blocked: true, kinds: ['text', 'tool'] })
    expect(inferenceAttempt(strict, address, { ...req, sourceKinds: [], messages: [{ role: 'tool', content: 'raw' }] }).blocked).toBe(true)
    expect(inferenceAttempt(strict, address, { ...req, systemPrompt: '[Attached Document: file]' }).blocked).toBe(true)
    const malformed = { kind: 'private-fixture' as 'image', mimeType: 'image/png', dataBase64: 'private-fixture' }
    expect(inferenceAttempt(strict, address, { ...req, messages: [{ role: 'user', content: '', attachments: [malformed] }] }))
      .toEqual({ blocked: true, kinds: ['document', 'text'], origin: address })
  })
  it.each(['retry', 'fallback'])('checks the current policy on every %s before any further network call', async path => {
    const kernel = new NyxKernel()
    const settings = new SettingsStore()
    kernel.provide('settings', settings)
    const primary = 'https://primary.example'
    const fallback = 'https://fallback.example'
    const sent: string[] = []
    try {
      const llm = await kernel.mount(new NyxLlmService())
      for (const [provider, origin] of [['xai', primary], ['deepseek', fallback]] as const) {
        llm.setDynamicEndpointResolver(provider, model => ({
          provider, model, baseUrl: origin + '/v1', apiKey: 'standin',
          fetchFn: async (input, init) => {
            sent.push(new URL(input instanceof Request ? input.url : String(input)).origin)
            expect(init?.body).not.toContain('sourceKinds')
            saveInferencePolicy(settings, { ...p, origins: [path === 'retry' ? fallback : primary] })
            return new Response('Unavailable', { status: 503, headers: { 'retry-after': '0' } })
          },
        }))
      }
      saveInferencePolicy(settings, { ...p, origins: [primary, fallback] })
      await expect(llm.complete({
        route: 'xai/grok-4.7', fallbackRoute: 'deepseek/deepseek-flash', maxRetries: path === 'retry' ? 1 : 0,
        messages: [{ role: 'user', content: 'inline text' }], sourceKinds: ['tool'], purpose: 'auxiliary',
      })).rejects.toMatchObject({ code: 'MODEL_PRIVACY_BLOCKED', beforeTransport: path === 'fallback' })
      expect(sent).toEqual([primary])
    } finally { await kernel.shutdown() }
  })
  it('stays locked across restarts after settings corruption and failed writes', () => {
    const home = mkdtempSync(join(tmpdir(), 'nyx-damaged-'))
    try {
      const path = join(home, 'choices.json')
      writeFileSync(path, '[]')
      const broken = new SettingsStore(path)
      expect(broken.wasBroken).toBe(true)
      broken.set('theme', 'light')
      const again = new SettingsStore(path)
      expect(readInferencePolicy(again)).toMatchObject({restricted:true,origins:[]})
      saveInferencePolicy(again, p)
      expect(readInferencePolicy(new SettingsStore(path))).toEqual(p)
      rmSync(path)
      mkdirSync(path)
      expect(() => saveInferencePolicy(again, {...p, restricted:false})).toThrow()
      expect(readInferencePolicy(again)).toEqual(p)
    } finally { rmSync(home, {recursive:true, force:true}) }
  })
  for (const address of ['https://user:password@example.org', 'http://host/a','https://x?q=q','ftp://a','http://*','http://a#x','https://host\\path']) {
    it('refuses unsafe origins '+address, () => {
      expect(()=>parseInferencePolicy({...p,origins:[address]})).toThrow()
    })
  }
  it('distinguishes hosts, schemes, ports and files without keeping private text', () => {
    const req = {route:'provider/model',messages:[{role:'user' as const,content:'sensitive'}]}
    const ok=inferenceAttempt(p,'https://example.org/v1?q=sensitive',req)
    expect(ok).toEqual({blocked:false,kinds:['text'],origin:p.origins[0]})
    for(const other of ['https://example.org.a.com','https://example.org:8443','http://example.org']) {
      expect(inferenceAttempt(p,other,req).blocked).toBe(true)
    }
    expect(inferenceAttempt(p,p.origins[0]!,{...req,messages:[{role:'user',content:'[Attached Document: sensitive]'}]}).blocked).toBe(true)
    expect(inferenceAttempt(p,p.origins[0]!,{...req,messages:[{role:'user',content:'',attachments:[{kind:'image',mimeType:'image/png',dataBase64:'secret'}]}]}).blocked).toBe(true)
  })
})
