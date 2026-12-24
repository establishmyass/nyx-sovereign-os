/**
 * Reading and answering JSON requests from the app.
 * @module @nyx-os/web/json-route
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { readBoundedBody, writeJson } from '@nyx-os/kernel'

export type JsonBody = Readonly<Record<string, unknown>>

/** A refusal whose message the app shows to the owner. */
export class RequestError extends Error {
  readonly status: number

  constructor(message: string, status: number = 400) {
    super(message)
    this.status = status
  }
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export async function readJson(req: IncomingMessage, maxBytes: number): Promise<JsonBody> {
  const raw = await readBoundedBody(req, maxBytes)
  if (raw === undefined) throw new RequestError('That is too large to send.', 413)
  try {
    const body: unknown = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'))
    return typeof body === 'object' && body !== null ? body as JsonBody : {}
  } catch {
    throw new RequestError('That request could not be read.')
  }
}

export async function sendJson(res: ServerResponse, work: () => object | Promise<object>): Promise<void> {
  try {
    writeJson(res, 200, { ok: true, ...await work() })
  } catch (error) {
    if (!(error instanceof RequestError)) throw error
    writeJson(res, error.status, { ok: false, error: error.message })
  }
}
