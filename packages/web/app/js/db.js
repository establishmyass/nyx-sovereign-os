/**
 * What the app keeps on this device: recent chats for reading offline, and messages that wait for a connection.
 * The page and the service worker both load this file.
 */
self.NyxDb = (() => {
  let opening
  const open = () => {
    opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('nyx', 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('cache')
        request.result.createObjectStore('outbox', { keyPath: 'clientKey' })
        request.result.createObjectStore('shared', { autoIncrement: true })
      }
      request.onsuccess = () => {
        // The sign-in page deletes everything. An open connection would hold that up.
        request.result.onversionchange = () => { request.result.close(); opening = undefined }
        resolve(request.result)
      }
      request.onerror = () => { opening = undefined; reject(request.error) }
    })
    return opening
  }
  const run = async (store, mode, work) => {
    const db = await open()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode)
      const request = work(transaction.objectStore(store))
      transaction.oncomplete = () => resolve(request?.result)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }

  return {
    getCache: key => run('cache', 'readonly', store => store.get(key)).catch(() => undefined),
    setCache: (key, value) => run('cache', 'readwrite', store => store.put(value, key)).catch(() => undefined),
    cacheKeys: () => run('cache', 'readonly', store => store.getAllKeys()).catch(() => []),
    dropCache: key => run('cache', 'readwrite', store => store.delete(key)).catch(() => undefined),

    // Both senders use this decision. Old drafts stay on the device until explicitly renewed.
    outbox: async () => {
      const list = await run('outbox', 'readonly', store => store.getAll()).catch(() => [])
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
    addToOutbox: message => run('outbox', 'readwrite', store => store.put(message)),
    dropFromOutbox: clientKey => run('outbox', 'readwrite', store => store.delete(clientKey)),

    addShared: item => run('shared', 'readwrite', store => store.add(item)),
    takeShared: async () => {
      const items = await run('shared', 'readonly', store => store.getAll()).catch(() => [])
      await run('shared', 'readwrite', store => store.clear()).catch(() => undefined)
      return items
    },

    /** Forget everything, for example when this device was removed. */
    wipe: async () => {
      for (const store of ['cache', 'outbox', 'shared']) await run(store, 'readwrite', target => target.clear()).catch(() => undefined)
    },
  }
})()
