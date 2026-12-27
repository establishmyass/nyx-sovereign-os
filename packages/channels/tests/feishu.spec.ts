import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FeishuConnection } from '../src/feishu-connection.ts'
import { decodeFrame, encodeFrame } from '../src/feishu-frames.ts'
import { FEISHU, startFeishuStandin } from './support/feishu-standin.ts'
import { bootChannels, type Booted } from './support/service.ts'
import { until } from './support/socket-standin.ts'

describe('the frames of Feishu', () => {
  it('are written as its own clients write them', () => {
    // The ping of the official client for service 1: SeqID, LogID, service, method, and one header.
    expect(encodeFrame({ seqId: 0n, logId: 0n, service: 1, method: 0, headers: { type: 'ping' } }).toString('hex')).toBe(`0800${'1000'}${'1801'}${'2000'}2a0c0a0474797065120470696e67`)
    const frame = { seqId: 18_446_744_073_709_551_615n, logId: 9_007_199_254_740_993n, service: 33_554_678, method: 1, headers: { type: 'event', sum: '1' }, payloadEncoding: 'none', payloadType: 'json', payload: Buffer.from('{"a":"飞书"}'), logIdNew: 'x'.repeat(300) }
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame)
  })

  it('are refused when they are broken, and may hold more than she knows', () => {
    expect(() => decodeFrame(Buffer.from('2a7f0a', 'hex'))).toThrow('broken')
    expect(() => decodeFrame(Buffer.from('ffffffffffffffffffffffff', 'hex'))).toThrow('broken')
    // Field 12, which nobody has yet.
    expect(decodeFrame(Buffer.concat([encodeFrame({ seqId: 1n, logId: 2n, service: 3, method: 1, headers: {} }), Buffer.from('62026f6b', 'hex')]))).toMatchObject({ seqId: 1n, method: 1 })
  })
})

describe('Feishu without an address on the internet', () => {
  let feishu: Awaited<ReturnType<typeof startFeishuStandin>>
  let her: Booted
  beforeEach(async () => { feishu = await startFeishuStandin() })
  afterEach(async () => { await her.close(); await feishu.close() })
  const connected = async (): Promise<void> => {
    her = await bootChannels({ fetchFn: feishu.fetchFn, env: { ...FEISHU, FEISHU_ALLOWED_USER_IDS: 'ou_me' }, isPublic: false })
    await until(() => feishu.lines.length === 1 && feishu.frames.length === 1)
  }

  it('hears, acknowledges and answers', async () => {
    await connected()
    expect(feishu.frames[0]).toMatchObject({ method: 0, service: 33_554_678, headers: { type: 'ping' } })
    feishu.write('ou_me', 'text', { text: '@_user_1 你好' })
    // Her answer and the acknowledgement take different ways, so either may come first.
    await until(() => feishu.said.length === 1 && feishu.acknowledged().length === 1)
    expect(feishu.said).toEqual([{ to: 'oc_ou_me', kind: 'chat_id', text: 'I heard: 你好' }])
    expect(her.heard[0]).toMatchObject({ sessionId: 'feishu:oc_ou_me', isPrivate: true })
    const [ack] = feishu.acknowledged()
    expect(ack).toMatchObject({ seqId: 18_446_744_073_709_551_610n, logId: 7_293_847_239_847_239_847n, headers: { type: 'event', trace_id: 'x', biz_rt: '0' } })
    expect(JSON.parse(String(ack?.payload))).toEqual({ code: 200 })
  })

  it('says a word to several messages that were passed on together, which come without their text', async () => {
    await connected()
    feishu.write('ou_me', 'merge_forward', { content: 'Merged and Forwarded Message' })
    await until(() => feishu.said.length === 1)
    expect(feishu.said[0]?.text).toContain('I can\'t read this kind of message')
  })

  it('puts a long event together, and ignores one that comes twice', async () => {
    await connected()
    const id = feishu.write('ou_me', 'text', { text: 'x'.repeat(5000) }, { pieces: 3 })
    feishu.write('ou_me', 'text', { text: 'x'.repeat(5000) }, { pieces: 3, id })
    await until(() => feishu.acknowledged().length === 2)
    await her.channels.whenIdle()
    expect(her.heard.map(msg => msg.text.length)).toEqual([5000])
  })

  it('gets pictures, voice, files and formatted text, and says when it can\'t read something', async () => {
    await connected()
    feishu.files.set('img_1:image', Buffer.from('picture')).set('f_1:file', Buffer.from('sound')).set('f_2:file', Buffer.from('paper'))
    feishu.write('ou_me', 'image', { image_key: 'img_1' })
    await until(() => her.heard.length === 1)
    feishu.write('ou_me', 'audio', { file_key: 'f_1', duration: 2000 })
    await until(() => her.heard.length === 2)
    feishu.write('ou_me', 'file', { file_key: 'f_2', file_name: 'plan.pdf' })
    await until(() => her.heard.length === 3)
    feishu.write('ou_me', 'post', { title: 'Plan', content: [[{ tag: 'text', text: 'See ' }, { tag: 'a', text: 'this', href: 'https://a.example' }], [{ tag: 'img', image_key: 'img_1' }]] })
    await until(() => her.heard.length === 4)
    expect(her.heard.map(({ media }) => media.map(({ kind, filename, dataBase64 }) => [kind, filename, Buffer.from(dataBase64, 'base64').toString()]))).toEqual([
      [['image', undefined, 'picture']], [['audio', undefined, 'sound']], [['document', 'plan.pdf', 'paper']], [['image', undefined, 'picture']],
    ])
    expect(her.heard[3]?.text).toBe('Plan\nSee this (https://a.example)')
    feishu.write('ou_me', 'sticker', { file_key: 'gone' })
    await until(() => feishu.said.some(({ text }) => text.startsWith('I can\'t read this kind of message')))
  })

  it('answers nobody before the owner allowed them, and lets the owner allow who wrote', async () => {
    her = await bootChannels({ fetchFn: feishu.fetchFn, isPublic: false })
    await expect(her.channels.connectApp('feishu', { appId: FEISHU.FEISHU_APP_ID, secret: 'wrong', server: 'feishu' })).rejects.toThrow('app secret invalid')
    expect(her.stateOf('feishu')).toMatchObject({ connected: false })
    await her.channels.connectApp('feishu', { appId: FEISHU.FEISHU_APP_ID, secret: FEISHU.FEISHU_APP_SECRET, server: 'lark', accounts: '' })
    expect(her.stateOf('feishu')).toMatchObject({ connected: true, allowedCount: 0, hasHeard: false })
    // A change keeps what stays empty, also which of the two servers it is.
    await her.channels.connectApp('feishu', { appId: '', secret: '', server: '' })
    expect(her.settings.get('chatApps')).toMatchObject({ FEISHU_API_URL: 'https://open.larksuite.com' })
    feishu.write('ou_me', 'text', { text: 'it is me' })
    await until(() => her.channels.listBlockedSenders().length === 1)
    expect(feishu.said).toEqual([])
    await her.channels.allowAccount('feishu', 'ou_me')
    expect(her.channels.listBlockedSenders()).toEqual([])
    feishu.write('ou_me', 'text', { text: 'now?' })
    await until(() => feishu.said.length === 1)
    expect(her.stateOf('feishu')).toMatchObject({ allowedCount: 1, hasHeard: true })
  })

  it('comes back after the line broke, and stops when Feishu refuses the app', async () => {
    her = await bootChannels()
    const way = { api: 'https://open.feishu.cn', appId: FEISHU.FEISHU_APP_ID, appSecret: FEISHU.FEISHU_APP_SECRET, fetchFn: feishu.fetchFn }
    const good = new FeishuConnection(way, () => undefined, 10)
    good.start()
    await good.untilReady(5000)
    feishu.cut()
    await until(() => feishu.lines.length === 2 && good.state === 'ready')
    good.stop()
    const bad = new FeishuConnection({ ...way, appSecret: 'old' }, () => undefined, 10)
    bad.start()
    await expect(bad.untilReady(5000)).rejects.toThrow('Feishu doesn\'t know this App ID with this secret')
    expect(bad.state).toBe('refused')
  })
})
