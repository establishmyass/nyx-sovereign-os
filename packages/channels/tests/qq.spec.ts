import { afterEach, describe, expect, it } from 'vitest'
import { OneBotConnection, oneBotAddress, readCqCode } from '../src/onebot.ts'
import { ONEBOT_TOKEN, startOneBotStandin } from './support/onebot-standin.ts'
import { bootChannels, type Booted } from './support/service.ts'
import { until } from './support/socket-standin.ts'

describe('QQ', () => {
  let qq: Awaited<ReturnType<typeof startOneBotStandin>>
  let her: Booted
  afterEach(async () => { await her.close(); await qq.close() })
  const text = (words: string): object[] => [{ type: 'text', data: { text: words } }]
  const sent = (): unknown[] => qq.calls.filter(({ action }) => action.startsWith('send_')).map(({ action, params }) => [action, params])

  it.each([[false], [true]])('keeps no token that the server refuses, also when it refuses late: %s', async (refusesLate) => {
    qq = await startOneBotStandin({ refusesLate })
    her = await bootChannels()
    await expect(her.channels.connectApp('qq', { server: qq.url, token: 'wrong', accounts: '10001' })).rejects.toThrow('The OneBot server didn\'t take this access token')
    expect(her.stateOf('qq')).toMatchObject({ connected: false })
    expect(her.vault.has('ONEBOT_ACCESS_TOKEN')).toBe(false)
  })

  it('says when nobody answers at the address', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels()
    await expect(her.channels.connectApp('qq', { server: 'ws://127.0.0.1:9', token: 'x', accounts: '10001' })).rejects.toThrow('No OneBot server answers at this address')
  })

  it('answers the owner alone, in a group only when it is called', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels({ answer: async () => 'See [CQ:at,qq=all] & go' })
    // As the owner may type it.
    expect(await her.channels.connectApp('qq', { server: qq.url.replace('ws:', 'http:'), token: ONEBOT_TOKEN, accounts: '10001' })).toBe('Luna')
    expect(qq.lines[0]?.request.headers.authorization).toBe(`Bearer ${ONEBOT_TOKEN}`)
    qq.write(666_666, text('hello'))
    qq.write(900, text('my own words'))
    qq.write(10_001, text('not for her'), 5000)
    qq.write(10_001, text('hello'))
    await until(() => sent().length === 1)
    qq.write(10_001, '[CQ:at,qq=900] what &#91;now&#93;?', 5000)
    await until(() => sent().length === 2)
    // Her words go out as words, so that nothing in them calls the whole group.
    const message = text('See [CQ:at,qq=all] & go')
    expect(sent()).toEqual([['send_private_msg', { user_id: 10_001, message }], ['send_group_msg', { group_id: 5000, message }]])
    expect(her.heard.map(msg => [msg.sessionId, msg.isPrivate, msg.text])).toEqual([['qq:10001', true, 'hello'], ['room:qq:5000', false, 'what [now]?']])
    expect(her.channels.listBlockedSenders().map(item => item.senderId)).toEqual(['666666'])
  })

  it('lives on after an event that makes no sense', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels()
    await her.channels.connectApp('qq', { server: qq.url, token: ONEBOT_TOKEN, accounts: '10001' })
    qq.write(666_666, [null] as never)
    qq.write(10_001, text('hello'))
    await until(() => sent().length === 1)
  })

  it('reads in the answer whether a message went out', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels()
    await her.channels.connectApp('qq', { server: qq.url, token: ONEBOT_TOKEN, accounts: '10001' })
    expect(await her.channels.send({ channel: 'qq', text: 'Good morning' })).toMatchObject({ ok: true })
    qq.answers.set('send_private_msg', { status: 'failed', retcode: 100, data: null, wording: 'not your friend' })
    expect(await her.channels.send({ channel: 'qq', text: 'hi', targetId: '20002' })).toMatchObject({ ok: false, error: 'QQ said no: not your friend' })
  })

  it('puts the pages behind her words below them, because QQ makes no links out of them', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels({ answer: async () => 'It rains [s1](https://a.example/x) and blows [s2](https://b.example/) all day [s1](https://a.example/x).' })
    await her.channels.connectApp('qq', { server: qq.url, token: ONEBOT_TOKEN, accounts: '10001' })
    qq.write(10_001, text('The weather?'))
    await until(() => sent().length === 1)
    expect(sent()).toEqual([['send_private_msg', { user_id: 10_001, message: text('It rains [s1] and blows [s2] all day [s1].\n\n[s1] https://a.example/x\n[s2] https://b.example/') }]])
  })

  it('gets pictures from the internet and voice through the server, and nothing from the owner\'s network', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels()
    const opened: string[] = []
    const heard: { kind: string, content: string }[] = []
    const line = new OneBotConnection({ address: qq.url, token: ONEBOT_TOKEN, openFile: async (url) => { opened.push(url); return new Response('picture') }, onMessage: (msg) => { for (const file of msg.files) void file.load().then((content) => { heard.push({ kind: file.kind, content: String(content) }) }) } })
    line.start()
    await line.untilReady(5000)
    qq.answers.set('get_record', { data: { file: '/tmp/a.mp3', base64: Buffer.from('sound').toString('base64') } })
    qq.write(10_001, [{ type: 'image', data: { file: 'a.jpg', url: 'https://gchat.qpic.cn/a' } }, { type: 'record', data: { file: 'a.amr' } }])
    await until(() => heard.length === 2)
    expect(heard).toEqual(expect.arrayContaining([{ kind: 'image', content: 'picture' }, { kind: 'audio', content: 'sound' }]))
    expect(opened).toEqual(['https://gchat.qpic.cn/a'])
    line.stop()

    await her.channels.connectApp('qq', { server: qq.url, token: ONEBOT_TOKEN, accounts: '10001' })
    qq.write(10_001, [{ type: 'image', data: { file: 'a.jpg', url: 'http://127.0.0.1:1/router' } }])
    await until(() => sent().length === 1)
    expect(JSON.stringify(sent()[0])).toContain('I can\'t read this kind of message')
  })

  it('comes back after the line broke', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels()
    const line = new OneBotConnection({ address: qq.url, token: ONEBOT_TOKEN, onMessage: () => undefined, firstRetryMs: 10 })
    line.start()
    await line.untilReady(5000)
    qq.cut()
    await until(() => qq.lines.length === 2 && line.state === 'ready')
    line.stop()
  })

  it('says at once that a message didn\'t go out when the line broke, and leaves the next line alone', async () => {
    qq = await startOneBotStandin()
    her = await bootChannels()
    const line = new OneBotConnection({ address: qq.url, token: ONEBOT_TOKEN, onMessage: () => undefined, firstRetryMs: 10 })
    qq.fallSilent(true)
    line.start()
    // The line stands, but the first question on it never gets an answer.
    await until(() => qq.calls.length === 1)
    const sending = line.sendText('10001', false, 'hello')
    await until(() => qq.calls.length === 2)
    qq.fallSilent(false)
    qq.cut()
    expect(await sending).toEqual({ ok: false, error: 'QQ said no: The connection was lost.' })
    await until(() => line.state === 'ready')
    expect(line['calls'].size).toBe(0)
    expect(qq.lines).toHaveLength(2)
    line.stop()
  })

  it('reads addresses and old messages as people and servers write them', () => {
    expect(oneBotAddress('192.168.1.5:3001')).toBe('ws://192.168.1.5:3001/')
    expect(oneBotAddress('https://bot.example/ws')).toBe('wss://bot.example/ws')
    expect(oneBotAddress('')).toBeUndefined()
    expect(readCqCode('a&amp;b[CQ:image,file=x.jpg,url=https://a.example/?q=1&amp;r=2]c')).toEqual([
      { type: 'text', data: { text: 'a&b' } }, { type: 'image', data: { file: 'x.jpg', url: 'https://a.example/?q=1&r=2' } }, { type: 'text', data: { text: 'c' } },
    ])
  })
})
