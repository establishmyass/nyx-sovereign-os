/**
 * @nyx-os/voice — Her ears and her voice. Who does the work is a maker in a slot.
 *
 * One rule stands above the choice: where the owner named a server of their own, only that one is asked. When it is
 * away, she says so, and no recording goes to anybody else instead.
 * @module @nyx-os/voice
 */

import { BaseNyxService, Slot, type CredentialsVault, type Disposer } from '@nyx-os/kernel'
import { VOICE_SLOT, type Recording, type VoiceMaker, type VoiceWay } from '@nyx-os/slots'

/** Where the owner's own servers stand in the vault. The names are older than this package. */
export const OWN_SERVER = { hear: 'SOVEREIGN_PC_STT_URL', speak: 'SOVEREIGN_TTS_URL' } as const
type Sense = keyof typeof OWN_SERVER
/** Google's key goes by two names. */
const ALSO: Readonly<Record<string, string>> = { GEMINI_API_KEY: 'GOOGLE_API_KEY' }
const TO_ANSWER_MS = 60_000

const NOBODY: Readonly<Record<Sense, string>> = { hear: 'Nothing is set up that turns speech into text.', speak: 'Nothing is set up that makes a voice.' }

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

  private way(address: string, maker: VoiceMaker, signal: AbortSignal | undefined): VoiceWay {
    const limit = AbortSignal.timeout(TO_ANSWER_MS)
    return { address, key: address === '' ? this.slot.keyOf(maker) : '', setting: name => this.setting(name), signal: signal === undefined ? limit : AbortSignal.any([signal, limit]) }
  }

  async hear(recording: Recording, { language, signal }: { readonly language?: string, readonly signal?: AbortSignal } = {}): Promise<string> {
    const found = this.maker('hear')
    if (found?.maker.hear === undefined) throw this.nobody('hear')
    return found.maker.hear(recording, language === undefined || language === '' ? {} : { language }, this.way(found.address, found.maker, signal))
  }

  async speak(words: string, { voice, signal }: { readonly voice?: string, readonly signal?: AbortSignal } = {}): Promise<Recording> {
    const found = this.maker('speak')
    if (found?.maker.speak === undefined) throw this.nobody('speak')
    return found.maker.speak(words, voice === undefined ? {} : { voice }, this.way(found.address, found.maker, signal))
  }
}
