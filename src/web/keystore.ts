/**
 * ブラウザに置く、PC ごとの暗号化の鍵。
 * 取り出せない鍵（WebCrypto の non-extractable な CryptoKey）のまま IndexedDB に置く（合言葉そのものは置かない）。
 * キーは「PC の ID と、ソルト」。PC で合言葉を変えるとソルトも変わるので、古い鍵は使われなくなる
 */

export interface KeyStore {
  get(id: string): Promise<CryptoKey | undefined>
  set(id: string, key: CryptoKey): Promise<void>
  clear(): Promise<void>
}

const DB = 'nagaya'
const STORE = 'keys'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function run<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode)
        const req = f(tx.objectStore(STORE))
        tx.oncomplete = () => {
          db.close()
          resolve(req.result)
        }
        tx.onerror = () => {
          db.close()
          reject(tx.error)
        }
      }),
  )
}

/** IndexedDB に置く（使えないブラウザでは、開いているあいだだけ覚える） */
export function browserKeyStore(): KeyStore {
  const memory = new Map<string, CryptoKey>()
  return {
    get: async (id) => {
      if (memory.has(id)) return memory.get(id)
      try {
        const k = (await run('readonly', (s) => s.get(id))) as CryptoKey | undefined
        if (k) memory.set(id, k)
        return k
      } catch {
        return undefined
      }
    },
    set: async (id, key) => {
      memory.set(id, key)
      try {
        await run('readwrite', (s) => s.put(key, id))
      } catch {
        // 置けなければ、開いているあいだだけ使う
      }
    },
    clear: async () => {
      memory.clear()
      try {
        await run('readwrite', (s) => s.clear())
      } catch {
        // 消せなくてもよい
      }
    },
  }
}

/** テスト用: 覚えておくだけ */
export function memoryKeyStore(): KeyStore {
  const m = new Map<string, CryptoKey>()
  return {
    get: async (id) => m.get(id),
    set: async (id, key) => void m.set(id, key),
    clear: async () => m.clear(),
  }
}
