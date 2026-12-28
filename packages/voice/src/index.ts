/**
 * @nyx-os/voice — Speech services for transcription and playback.
 *
 * One rule stands above the choice: where the owner named a server of their own, only that one is asked. When it is
 * unavailable, the call fails without sending the recording to another provider.
 * @module @nyx-os/voice
 */

import { BaseNyxService, Slot, type CredentialsVault, type Disposer } from '@nyx-os/kernel'
import { isSpeechEndpoint, VOICE_SLOT, type Recording, type SpeechStream, type VoiceMaker, type VoiceWay } from '@nyx-os/slots'

/** Where the owner's own servers stand in the vault. The names are older than this package. */
export const OWN_SERVER = { hear: 'SOVEREIGN_PC_STT_URL', speak: 'SOVEREIGN_TTS_URL' } as const
export const SPEECH_MODEL = { hear: 'SOVEREIGN_STT_MODEL', speak: 'SOVEREIGN_TTS_MODEL' } as const
export const SPEECH_VOICE = 'NYX_TTS_VOICE'
export const SPEECH_KEY = { hear: 'NYX_STT_API_KEY', speak: 'NYX_TTS_API_KEY' } as const
type Sense = keyof typeof OWN_SERVER
type Playback = { readonly voice?: string, readonly signal?: AbortSignal }
/** Google's key goes by two names. */
const ALSO: Readonly<Record<string, string>> = { GEMINI_API_KEY: 'GOOGLE_API_KEY' }
const TO_ANSWER_MS = 60_000

const NOBODY: Readonly<Record<Sense, string>> = { hear: 'Nothing is set up that turns speech into text.', speak: 'Nothing is set up that makes a voice.' }

/** Apply the same transport policy to credentials from the vault and the server environment. */
export function acceptsSpeechKey(address: string, token: string): boolean {
  if (!isSpeechEndpoint(address) || !/^[!-~]{1,4096}$/.test(token)) return false
  const { protocol, hostname } = new URL(address)
  return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname))
}

export class NyxVoiceService extends BaseNyxService {
  private readonly slot = new Slot<VoiceMaker>({ id: VOICE_SLOT, secret: name => this.setting(name) })

  constructor() { super('voice') }

  connect(maker: VoiceMaker): Disposer { return this.slot.fill(maker) }

  private setting(name: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    const found = vault?.resolve(name)?.trim() || vault?.resolve(ALSO[name] ?? name)?.trim()
    return found === '' ? undefined : found
  }

  /** The one that does this now, with the address of the owner's own server if there is one. */
  private maker(sense: Sense): { readonly maker: VoiceMaker, readonly address: string } | undefined {
    const address = this.setting(OWN_SERVER[sense]) ?? ''
    const maker = address === ''
      ? this.slot.ready.find(item => item[sense] !== undefined && item.needs !== undefined)
      : this.slot.makers.find(item => item[sense] !== undefined && item.takes?.(address) === true)
    return maker === undefined ? undefined : { maker, address }
  }

  /** Whether somebody knows how to talk to what stands at this address. */
  knows(address: string): boolean { return this.slot.makers.some(({ takes }) => takes?.(address) === true) }
  /** Whether the owner named a server of their own for this. Then nobody else gets anything, also when it doesn't work. */
  isOwn(sense: Sense): boolean { return this.setting(OWN_SERVER[sense]) !== undefined }
  /** With a server of their own that is always yes, so that they hear what is wrong with it, and no browser steps in. */
  canHear(): boolean { return this.isOwn('hear') || this.maker('hear') !== undefined }
  canSpeak(): boolean { return this.isOwn('speak') || this.maker('speak') !== undefined }

  /** Why nobody does this. */
  private nobody(sense: Sense): Error { return new Error(this.isOwn(sense) ? 'Nobody here knows how to talk to the address of your own speech server. It begins with http:// or https://, or with tcp:// and a port for Wyoming.' : NOBODY[sense]) }

  /** What is said in a recording that came with a message. `mayGoOn` when the recording itself may go to the model, too. */
  async take(recording: Recording): Promise<{ readonly words: string, readonly why: string, readonly mayGoOn: boolean }> {
    const mayGoOn = !this.isOwn('hear')
    try { return { words: await this.hear(recording), why: '', mayGoOn } } catch (error) { return { words: '', why: error instanceof Error ? error.message : String(error), mayGoOn } }
  }

  /** The transcription and synthesis keys are independent. Changing either URL cannot forward an old credential. */
  private keyFor(sense: Sense, address: string): string {
    const name = SPEECH_KEY[sense]
    const binding = name + '_URL'
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    if (!vault || address === '' || this.setting(binding) !== address) return ''
    // An incomplete vault update must never combine a server-managed token with a different binding.
    const [secret, link] = vault.listSecretStatus([name, binding])
    if (!secret?.configured || secret.source !== link?.source) return ''
    const token = this.setting(name) ?? ''
    return acceptsSpeechKey(address, token) ? token : ''
  }

  hasKey(sense: Sense): boolean { return this.keyFor(sense, this.setting(OWN_SERVER[sense]) ?? '') !== '' }

  private way(sense: Sense, address: string, maker: VoiceMaker, signal: AbortSignal | undefined): VoiceWay {
    const limit = AbortSignal.timeout(TO_ANSWER_MS)
    const key = address === '' ? this.slot.keyOf(maker) : this.keyFor(sense, address)
    if (address === '' && maker.id === 'openai' && !acceptsSpeechKey(this.setting('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1', key)) {
      throw new Error('A speech service key needs HTTPS or a loopback address.')
    }
    return { address, key, setting: name => this.setting(name), signal: signal === undefined ? limit : AbortSignal.any([signal, limit]) }
  }

  async hear(recording: Recording, { language, signal }: { readonly language?: string, readonly signal?: AbortSignal } = {}): Promise<string> {
    const found = this.maker('hear')
    if (found?.maker.hear === undefined) throw this.nobody('hear')
    return found.maker.hear(recording, language === undefined || language === '' ? {} : { language }, this.way('hear', found.address, found.maker, signal))
  }

  async speakStream(words: string, { voice = this.setting(SPEECH_VOICE), signal }: Playback = {}): Promise<SpeechStream> {
    const found = this.maker('speak')
    if (found?.maker.speak === undefined) throw this.nobody('speak')
    const result = await found.maker.speak(words, voice === undefined ? {} : { voice }, this.way('speak', found.address, found.maker, signal))
    if ('chunks' in result) return result
    return { mimeType: result.mimeType, chunks: (async function* () { yield result.bytes })() }
  }

  /** Older clients expect one recording. */
  async speak(words: string, options: Playback = {}): Promise<Recording> {
    const { mimeType, chunks } = await this.speakStream(words, options)
    const parts: Uint8Array[] = []
    for await (const chunk of chunks) parts.push(chunk)
    return { bytes: Buffer.concat(parts), mimeType }
  }
}
