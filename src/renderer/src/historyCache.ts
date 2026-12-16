import type { Item } from './store'

// Separate from the synchronous sidebar preferences. Read only the selected
// transcript, and evict by save time without loading other conversations.
const LIMIT = 60
const STORE = 'threads'
let database: Promise<IDBDatabase> | undefined

function open() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('hermes-chan.history', 1)
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE)
      store.createIndex('saved', 'saved')
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function readHistory(scope: string, root: string): Promise<Item[]> {
  try {
    const db = await open()
    return await new Promise<Item[]>((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).get([scope, root])
      req.onsuccess = () => resolve(Array.isArray(req.result?.items) ? req.result.items : [])
      req.onerror = () => reject(req.error)
    })
  } catch {
    return []
  }
}

function snapshot(items: Item[]): Item[] {
  const result: Item[] = []
  for (const item of items) {
    if (item.kind === 'command' || (item.kind === 'note' && item.tone === 'error')) continue
    if (item.kind === 'assistant' && item.streaming) continue
    if (item.kind === 'user' && item.images?.length) {
      const { images, ...message } = item
      result.push({ ...message, text: message.text || (message.imagePaths?.length ? '' : 'Image attachment') })
    } else if (item.kind === 'tool') {
      const { name, label, emoji } = item.tool
      result.push({ ...item, tool: { name, label, emoji, done: true } })
    } else {
      result.push(item)
    }
  }
  return result
}

export async function saveHistory(scope: string, root: string, items: Item[]) {
  try {
    const db = await open()
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE)
    const rows = snapshot(items)
    if (rows.length) store.put({ saved: Date.now(), items: rows }, [scope, root])
    else store.delete([scope, root])
    const keys = store.index('saved').getAllKeys()
    keys.onsuccess = () => {
      for (const key of keys.result.slice(0, -LIMIT)) store.delete(key)
    }
  } catch { /* caching is optional */ }
}

export async function pruneHistory(scopes: Set<string>) {
  try {
    const db = await open()
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE)
    const keys = store.getAllKeys()
    keys.onsuccess = () => {
      for (const key of keys.result) {
        if (Array.isArray(key) && !scopes.has(String(key[0]))) store.delete(key)
      }
    }
  } catch { /* storage unavailable */ }
}
