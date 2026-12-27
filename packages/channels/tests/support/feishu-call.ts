import { createCipheriv, createHash, randomBytes } from 'node:crypto'

export const FEISHU_TEST_KEY = 'only-for-these-local-tests'

/** Local fixture for the Feishu event subscription protocol. */
export function feishuCall(payload: object, encrypted = false, time = Date.now()): RequestInit {
  const timestamp = String(Math.floor(time / 1000))
  const nonce = randomBytes(16).toString('hex')
  let body = JSON.stringify(payload)
  if (encrypted) {
    const iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(FEISHU_TEST_KEY).digest(), iv)
    body = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(body, 'utf8'), cipher.final()]).toString('base64') })
  }
  const signature = createHash('sha256').update(timestamp + nonce + FEISHU_TEST_KEY + body).digest('hex')
  return { method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce, 'x-lark-signature': signature,
  } }
}
