import { chmodSync, rmSync } from 'node:fs'
import { serveOffline } from './offline-server.ts'

const socket = '/run/nyx-offline/offline.sock'
if (process.getuid?.() !== 10003) throw new Error('Start the offline worker as the workspace user.')
rmSync(socket, { force: true })
serveOffline('/workspace').listen(socket, () => { chmodSync(socket, 0o660) })
