/**
 * What the app keeps on this device: recent chats for reading offline, and messages that wait for a connection.
 * The page and the service worker both load this file.
 */
self.NyxDb = (() => {
  const opening = new Map()
  let locked = false
  const open = (name = 'nyx') => {
    if (!opening.has(name)) opening.set(name, new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1)
      request.onupgradeneeded = () => {
        if (name === 'nyx-pending') {
          request.result.createObjectStore('sealed', { keyPath: 'clientKey' })
          return
        }
        request.result.createObjectStore('cache')
        request.result.createObjectStore('outbox', { keyPath: 'clientKey' })
        request.result.createObjectStore('shared', { autoIncrement: true })
      }
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); opening.delete(name) }
        resolve(request.result)
      }
      request.onerror = () => { opening.delete(name); reject(request.error) }
    }))
    return opening.get(name)
  }
  const run = async (store, mode, work) => {
    if (locked) throw new Error('This device is signed out.')
    const db = await open(store === 'sealed' ? 'nyx-pending' : 'nyx')
    if (locked) throw new Error('This device is signed out.')
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode)
      const request = work(transaction.objectStore(store))
      transaction.oncomplete = () => resolve(request?.result)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }

  // The login page deletes the ordinary database, including the non-exportable
  // key. Only ciphertext survives expiry. Only a signed-in page can unlock it.
  const exclusive = (name, work) => navigator.locks ? navigator.locks.request(name, work) : work()
  const keySlot = 'pending-message-key'
  const active = () => run('cache', 'readonly', store => store.get(keySlot))
  const prepareOutbox = () => exclusive('nyx-draft-key', async () => {
    const existing = await active()
    if (existing || typeof document === 'undefined') return existing
    // A restored server may no longer have the key for a previous installation.
    // Try each distinct envelope once. Never overwrite an inaccessible draft.
    const rows = await run('sealed', 'readonly', store => store.getAll())
    const envelopes = new Set(rows.map(row => row.wrapped).filter(value => typeof value === 'string' && value))
    let response
    for (const wrapped of [...envelopes, undefined]) {
      response = await fetch('/api/auth/outbox-key', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wrapped }),
        signal: AbortSignal.timeout(8000),
      })
      if (response.status !== 409) break
    }
    if (!response?.ok) throw new Error('Sign in to unlock pending messages.')
    const data = await response.json()
    const raw = Uint8Array.from(atob(data.key), ch => ch.charCodeAt(0))
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
    const next = { key, wrapped: data.wrapped, epoch: crypto.randomUUID() }
    // Concurrent first loads on browsers without Web Locks must use the same key.
    try { await run('cache', 'readwrite', store => store.add(next, keySlot)) }
    catch (error) { if (!(error instanceof DOMException) || error.name !== 'ConstraintError') throw error }
    return active()
  })
  const encoder = new TextEncoder()
  const params = (clientKey, iv) => ({ name: 'AES-GCM', iv, additionalData: encoder.encode(clientKey) })
  const save = async (message, onlyIfPresent = false) => {
    const { key, wrapped, epoch } = await active() ?? await prepareOutbox()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const text = encoder.encode(JSON.stringify({ epoch, message }))
    const data = await crypto.subtle.encrypt(params(message.clientKey, iv), key, text)
    await run('sealed', 'readwrite', store => {
      const row = { clientKey: message.clientKey, wrapped, iv, data }
      if (!onlyIfPresent) return store.put(row)
      const found = store.getKey(message.clientKey)
      found.onsuccess = () => { if (found.result !== undefined) store.put(row) }
      return found
    })
  }
  const readPending = async (onUnavailable) => {
    const rows = await run('sealed', 'readonly', store => store.getAll())
    if (!rows.length) return []
    const current = await active() ?? await prepareOutbox()
    if (!current) return []
    const messages = await Promise.all(rows.map(async ({ clientKey, wrapped, iv, data }) => {
      if (current.wrapped !== wrapped) return undefined
      try {
        const plain = await crypto.subtle.decrypt(params(clientKey, iv), current.key, data)
        const { message, epoch } = JSON.parse(new TextDecoder().decode(plain))
        return epoch === current.epoch ? message : { ...message, problem: 'Sign-in changed. Check this message before sending.' }
      } catch { return undefined }
    }))
    if (messages.includes(undefined)) onUnavailable()
    return messages.filter(Boolean)
  }

  const api = {
    prepareOutbox,
    // The service worker and every tab use the same admission check, lock and receipt rules.
    // Lock just one attempt. A network outage must not hold the lock during retry backoff.
    sendNext: () => exclusive('nyx-outbox', async () => {
      const message = (await api.outbox()).find(item => item.problem === undefined)
      if (!message || locked) return 'empty'
      const response = await fetch(message.background ? '/api/tasks' : '/api/messages', {
        method: 'POST', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(message),
      })
      if (response.status === 401) return 'signed-out'
      if (response.status === 408 || response.status === 429 || response.status >= 500) return 'retry'
      const receipt = await response.json().catch(() => null)
      const id = message.background ? receipt?.goalId : receipt?.runId
      if (response.ok && receipt?.ok === true && typeof id === 'string' && id.length > 0) {
        await api.dropFromOutbox(message.clientKey)
      } else {
        const detail = receipt?.message ?? receipt?.error
        const problem = typeof detail === 'string' && detail ? detail : 'No delivery receipt. Check before retrying.'
        const refused = { ...message, problem }
        // A concurrent removal wins over a late refusal, including for legacy queues.
        await run('outbox', 'readwrite', store => {
          const found = store.getKey(message.clientKey)
          found.onsuccess = () => { if (found.result !== undefined) store.put(refused) }
          return found
        })
        await save(refused, true)
      }
      return 'more'
    }),
    getCache: key => run('cache', 'readonly', store => store.get(key)).catch(() => undefined),
    setCache: (key, value) => run('cache', 'readwrite', store => store.put(value, key)).catch(() => undefined),
    cacheKeys: () => run('cache', 'readonly', store => store.getAllKeys()).catch(() => []),
    dropCache: key => run('cache', 'readwrite', store => store.delete(key)).catch(() => undefined),
    // Rewrite legacy API responses in one transaction. Do not touch paired device keys.
    cleanCache: project => run('cache', 'readwrite', store => {
      const scan = store.openCursor(IDBKeyRange.bound('/api/', '/api/\uffff'))
      scan.onsuccess = () => {
        const row = scan.result
        if (!row) return
        let value
        try { value = project(row.key, row.value) } catch { /* Discard unreadable old responses. */ }
        if (value === undefined) row.delete()
        else if (value !== row.value) row.update(value)
        row.continue()
      }
    }),

    // Both senders use this decision. Old drafts stay on the device until explicitly renewed.
    outbox: async (onUnavailable = () => {}) => {
      const legacy = await run('outbox', 'readonly', store => store.getAll()).catch(() => [])
      /** @type {any[]} */
      const list = await readPending(onUnavailable).catch(() => { onUnavailable(); return [] })
      const keys = new Set(list.map(item => item.clientKey))
      for (const old of legacy) if (!keys.has(old.clientKey)) list.push(old)
      const now = Date.now()
      const blocked = new Set()
      return list.sort((a, b) => a.createdAt - b.createdAt).map(message => {
        const age = now - (message.confirmedAt ?? message.createdAt)
        if (message.problem || !Number.isFinite(age) || age > 15 * 60_000 || age < -60_000) {
          blocked.add(message.sessionId)
          return message.problem ? message : { ...message, problem: 'This message has been waiting. Check it before sending.' }
        }
        return blocked.has(message.sessionId) ? { ...message, problem: 'Check the earlier message first.' } : message
      })
    },
    addToOutbox: save,
    dropFromOutbox: async clientKey => {
      await run('outbox', 'readwrite', store => store.delete(clientKey))
      await run('sealed', 'readwrite', store => store.delete(clientKey))
    },

    addShared: item => run('shared', 'readwrite', store => store.add(item)),
    takeShared: async () => {
      const items = await run('shared', 'readonly', store => store.getAll()).catch(() => [])
      await run('shared', 'readwrite', store => store.clear()).catch(() => undefined)
      return items
    },

    // Only this document is locked. A new sign-in and the worker each have their own instance.
    lock: async () => { locked = true },
    /** Explicit sign-out also destroys pending ciphertext. Expiry only locks it. */
    wipe: async (discard = false) => {
      if (discard) {
        const pending = await open('nyx-pending')
        await new Promise((resolve, reject) => {
          const tx = pending.transaction('sealed', 'readwrite')
          tx.objectStore('sealed').clear()
          tx.oncomplete = () => resolve(undefined)
          tx.onabort = () => reject(tx.error)
        })
      }
      const db = await open()
      await new Promise((resolve, reject) => {
        const stores = ['cache', 'outbox', 'shared']
        const transaction = db.transaction(stores, 'readwrite')
        transaction.oncomplete = () => resolve(undefined)
        transaction.onabort = () => reject(transaction.error)
        for (const store of stores) transaction.objectStore(store).clear()
      })
    },
  }
  return api
})()
