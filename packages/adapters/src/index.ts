/**
 * What fills the slots of Nyx. A new service is a new file here, and one more line below.
 * @module @nyx-os/adapters
 */

import type { MailWay, PageReader, PaymentWay, SearchMaker, VoiceMaker } from '@nyx-os/slots'
import { imapWay } from './mail/index.ts'
import { brave } from './search/brave.ts'
import { duckduckgo } from './search/duckduckgo.ts'
import { exa } from './search/exa.ts'
import { firecrawl, firecrawlReader } from './search/firecrawl.ts'
import { searxng } from './search/searxng.ts'
import { keenable, keenableReader } from './search/keenable.ts'
import { tavily, tavilyReader } from './search/tavily.ts'
import { openaiVoice } from './voice/openai.ts'
import { wyoming } from './voice/wyoming.ts'

/** In the order in which they are asked, until the owner chooses another one. */
export const SEARCH_MAKERS: readonly SearchMaker[] = [keenable, searxng, brave, tavily, exa, firecrawl, duckduckgo]
export const PAGE_READERS: readonly PageReader[] = [keenableReader, firecrawlReader, tavilyReader]
export const MAIL_WAYS: readonly MailWay[] = [imapWay]
export { CODING_AGENTS, cliPlanCommand, legacyGemini } from './coding/agents.ts'
/** None yet, so she can't pay. The first one stands here once the owner has chosen it and it was tried with real money. */
export const PAYMENT_WAYS: readonly PaymentWay[] = []
export { ConnectedComputers } from './computer/connected.ts'
export { SERVER_DESKTOP, ServerDesktop, type DesktopFrame } from './computer/server-desktop.ts'
export { LIMITS as COMPUTER_LIMITS, PATH as COMPUTER_PATH, PROTOCOL as COMPUTER_PROTOCOL } from './computer/messages.ts'

export const VOICE_MAKERS: readonly VoiceMaker[] = [wyoming, openaiVoice]

export { openAcp, type AcpOptions } from './coding/acp.ts'
export { geminiVoice } from './voice/gemini.ts'
export { readEvents, writeEvent, type WyomingEvent } from './voice/wyoming.ts'
export { imapWay, decodeFolder } from './mail/index.ts'
export { readDuckDuckGo } from './search/duckduckgo.ts'

export { keenable, keenableReader } from './search/keenable.ts'
