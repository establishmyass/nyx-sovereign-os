import { afterEach, describe, expect, it } from 'vitest'
import { DISCORD_TOKEN, startDiscordStandin } from './support/discord-standin.ts'
import { bootChannels, type Booted } from './support/service.ts'
import { until } from './support/socket-standin.ts'

describe('Discord', () => {
  let discord: Awaited<ReturnType<typeof startDiscordStandin>>
  let her: Booted
  const ENV = { DISCORD_BOT_TOKEN: DISCORD_TOKEN, DISCORD_ALLOWED_USER_IDS: '111' }
  afterEach(async () => { await her.close(); await discord.close() })

  it('is connected only once Discord let her in, and answers the owner alone', async () => {
    discord = await startDiscordStandin()
    her = await bootChannels({ fetchFn: discord.fetchFn })
    await expect(her.channels.connectApp('discord', { token: 'not-a-token', accounts: '111' })).rejects.toThrow('Discord doesn\'t know this token')
    expect(her.stateOf('discord')).toMatchObject({ connected: false, allowedCount: 0 })

    expect(await her.channels.connectApp('discord', { token: DISCORD_TOKEN, accounts: '111' })).toBe('luna')
    expect(her.stateOf('discord')).toMatchObject({ connected: true, accounts: ['111'] })
    expect(her.stateOf('discord')).not.toHaveProperty('problem')
    discord.write('666', 'let me in')
    discord.write('666', '<@900> let me in', { room: 'r1' })
    discord.write('111', 'nobody is called here', { room: 'r1' })
    discord.write('111', 'joined', { type: 7 })
    discord.write('111', 'hello')
    discord.write('111', '<@900> hello all', { room: 'r1' })
    await until(() => discord.said.length === 2)
    expect(discord.said).toEqual(expect.arrayContaining([{ channel: 'dm-111', text: 'I heard: hello' }, { channel: 'r1', text: 'I heard: hello all' }]))
    expect(her.heard.map(({ sessionId, isPrivate }) => [sessionId, isPrivate])).toEqual([['discord:dm-111', true], ['room:discord:r1', false]])
    expect(her.channels.listBlockedSenders()).toMatchObject([{ channel: 'discord', senderId: '666', senderName: 'name-666' }])

    // What goes to the owner finds their chat by itself.
    expect(await her.channels.send({ channel: 'discord', text: 'Good morning' })).toMatchObject({ ok: true })
    expect(discord.said.at(-1)).toEqual({ channel: 'dm-111', text: 'Good morning' })
  })

  it('says what is missing when Discord closes the line, keeps nothing, and doesn\'t knock again', async () => {
    discord = await startDiscordStandin({ intentIsOn: false })
    her = await bootChannels({ fetchFn: discord.fetchFn })
    await expect(her.channels.connectApp('discord', { token: DISCORD_TOKEN, accounts: '111' })).rejects.toThrow('Turn on "Message Content Intent"')
    expect(her.vault.has('DISCORD_BOT_TOKEN')).toBe(false)
    expect(discord.signIns).toEqual(['identify'])
  })

  it('stops for good at a token that no longer counts, with the reason for the owner', async () => {
    discord = await startDiscordStandin({ intentIsOn: false })
    her = await bootChannels({ fetchFn: discord.fetchFn, env: ENV })
    await until(() => her.stateOf('discord')?.problem?.includes('Message Content Intent'))
    await new Promise<void>((resolve) => { setTimeout(resolve, 100) })
    expect(discord.signIns).toHaveLength(1)
    expect(her.channels['discord']?.state).toBe('refused')
  })

  it('sees pictures and hears voice messages, also without a word beside them', async () => {
    discord = await startDiscordStandin()
    her = await bootChannels({ fetchFn: discord.fetchFn, env: ENV })
    await until(() => discord.signIns.length === 1)
    discord.pictures.set('/a/cat.png', Buffer.from('a cat'))
    discord.write('111', '', { attachments: [{ url: 'https://cdn.discordapp.com/a/cat.png?ex=1', filename: 'cat.png', content_type: 'image/png' }] })
    await until(() => her.heard.length === 1)
    expect(her.heard[0]?.media).toEqual([{ kind: 'image', mimeType: 'image/png', filename: 'cat.png', dataBase64: Buffer.from('a cat').toString('base64') }])

    // Her token never goes to an address that somebody made up, and she says so instead of nothing.
    discord.write('111', '', { attachments: [{ url: 'https://evil.example/cat.png', filename: 'cat.png', content_type: 'image/png' }] })
    await until(() => discord.said.length === 2)
    expect(discord.said.at(-1)?.text).toContain('I can\'t read this kind of message')
    expect(her.heard).toHaveLength(1)
  })

  it('comes back after the line broke, with the session from before', async () => {
    discord = await startDiscordStandin()
    const { DiscordGateway } = await import('../src/discord-gateway.ts')
    her = await bootChannels()
    const seen: string[] = []
    const gateway = new DiscordGateway({ token: DISCORD_TOKEN, fetchFn: discord.fetchFn, onMessage: (msg) => { seen.push(msg.text) }, firstRetryMs: 10 })
    gateway.start()
    await gateway.untilReady(5000)
    discord.cut()
    await until(() => discord.signIns.length === 2 && gateway.state === 'ready')
    expect(discord.signIns).toEqual(['identify', 'resume s1'])
    discord.write('111', 'still there?')
    await until(() => seen.length === 1)
    // This code means that the session is over, so she signs in anew.
    discord.cut(4009)
    await until(() => discord.signIns.length === 3)
    expect(discord.signIns.at(-1)).toBe('identify')
    gateway.stop()
  })

  it('finds its session again when the address of it is gone', async () => {
    discord = await startDiscordStandin()
    discord.sendSessionsTo('ws://127.0.0.1:9')
    const { DiscordGateway } = await import('../src/discord-gateway.ts')
    her = await bootChannels()
    const gateway = new DiscordGateway({ token: DISCORD_TOKEN, fetchFn: discord.fetchFn, onMessage: () => undefined, firstRetryMs: 10 })
    gateway.start()
    await gateway.untilReady(5000)
    discord.cut()
    await until(() => discord.signIns.length === 2 && gateway.state === 'ready')
    expect(discord.signIns).toEqual(['identify', 'resume s1'])
    gateway.stop()
  })

  it('notices when the other end is gone without a word', async () => {
    discord = await startDiscordStandin()
    discord.beatEvery(40)
    const { DiscordGateway } = await import('../src/discord-gateway.ts')
    her = await bootChannels()
    const gateway = new DiscordGateway({ token: DISCORD_TOKEN, fetchFn: discord.fetchFn, onMessage: () => undefined, firstRetryMs: 10 })
    gateway.start()
    await gateway.untilReady(5000)
    // While it answers, the line stays.
    await new Promise<void>((resolve) => { setTimeout(resolve, 200) })
    expect(discord.signIns).toHaveLength(1)
    discord.fallSilent(true)
    await until(() => gateway.state === 'connecting')
    discord.fallSilent(false)
    await until(() => gateway.state === 'ready')
    expect(discord.signIns.at(-1)).toBe('resume s1')
    gateway.stop()
  })
})
