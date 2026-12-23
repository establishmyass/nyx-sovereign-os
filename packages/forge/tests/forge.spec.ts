import { afterEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { ForgeValidationError, NyxForgeService } from '../src/index.ts'

describe('@nyx-os/forge', () => {
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
  })

  it('rejects plaintext secrets, hot-mounts custom tools, resolves vault refs, and redacts outputs', async () => {
    kernel = new NyxKernel()
    const vault = new CredentialsVault({ homeDir: '/tmp/nyx-forge-test-none', env: { DEMO_API_KEY: 'nyx-super-secret-value-99' } })
    const tools = new ToolRegistry(kernel)
    kernel.provide('vault', vault)
    kernel.provide('tools', tools)

    const forge = await kernel.mount(new NyxForgeService({ dbPath: ':memory:' }))
    expect(tools.list().length).toBe(5)

    expect(() => forge.forgeTool({
      name: 'custom_bad_secret',
      description: 'should fail',
      kind: 'http-json',
      parameters: {},
      spec: {
        method: 'GET',
        url: 'https://example.com',
        headers: { Authorization: 'Bearer sk-1234567890abcdef1234567890abcdef' },
      },
    })).toThrow(ForgeValidationError)

    forge.forgeTool({
      name: 'custom_echo_secret',
      description: 'echo test',
      kind: 'shell-template',
      parameters: { label: { type: 'string', required: true } },
      spec: { command: 'printf "%s:%s" {{label}} {{secret:DEMO_API_KEY}}' },
    })
    expect(tools.get('custom_echo_secret')).toBeDefined()

    const out = await tools.invoke('custom_echo_secret', { label: 'ping' }, { sessionId: 's1', actor: 'agent' })
    expect(out.ok).toBe(true)
    expect(out.output).toContain('ping:')
    expect(out.output).not.toContain('nyx-super-secret-value-99')

    expect(forge.healthAudit().mountedTools).toBe(1)
    forge.toggleTool('custom_echo_secret', false)
    expect(tools.get('custom_echo_secret')).toBeUndefined()
    expect(forge.deleteTool('custom_echo_secret')).toBe(true)
  })
})
