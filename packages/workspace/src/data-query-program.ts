/**
 * Answers one question in SQL and ends. A question can go on without end, and nothing but the end of its process stops
 * SQLite then. So it has one of its own, and whoever asked goes on with everything else.
 * @module @nyx-os/workspace/data-query-program
 */

import { queryData } from './data-query.ts'

const chunks: Buffer[] = []
for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk)
let said: object
try {
  said = { result: queryData(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) }
} catch (error) {
  said = { error: error instanceof Error ? error.message : String(error) }
}
process.stdout.write(JSON.stringify(said))
