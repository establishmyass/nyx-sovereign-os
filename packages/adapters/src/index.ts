/**
 * What fills the slots of Nyx. A new service is a new file here, and one more line below.
 * @module @nyx-os/adapters
 */

import type { MailWay, PageReader, SearchMaker } from '@nyx-os/slots'
import { imapWay } from './mail/index.ts'
import { brave } from './search/brave.ts'
import { duckduckgo } from './search/duckduckgo.ts'
import { exa } from './search/exa.ts'
import { firecrawl, firecrawlReader } from './search/firecrawl.ts'
import { searxng } from './search/searxng.ts'
import { tavily, tavilyReader } from './search/tavily.ts'

/** In the order in which they are asked, until the owner chooses another one. */
export const SEARCH_MAKERS: readonly SearchMaker[] = [searxng, brave, tavily, exa, firecrawl, duckduckgo]
export const PAGE_READERS: readonly PageReader[] = [firecrawlReader, tavilyReader]
export const MAIL_WAYS: readonly MailWay[] = [imapWay]

export { imapWay, decodeFolder } from './mail/index.ts'
export { readDuckDuckGo } from './search/duckduckgo.ts'
