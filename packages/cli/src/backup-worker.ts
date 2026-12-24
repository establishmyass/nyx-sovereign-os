/** Writes a backup beside the server, so that she goes on answering meanwhile. */

import { parentPort, workerData } from 'node:worker_threads'
import { exportSovereignBackup } from './backup.ts'

parentPort?.postMessage(await exportSovereignBackup(workerData as Parameters<typeof exportSovereignBackup>[0]).then(
  result => ({ result }),
  (error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }),
))
