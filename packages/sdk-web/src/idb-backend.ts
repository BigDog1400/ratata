import type { AsyncKeyValueBackend } from './types.js'

const rq = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((y, n) => {
    r.onsuccess = () => y(r.result)
    r.onerror = () => n(r.error)
  })

export function createIdbBackend(
  idb: IDBFactory,
  name: string,
  store = 'kv',
): AsyncKeyValueBackend {
  let db: IDBDatabase | undefined
  let gen = 0
  const st = () => db!.transaction(store, 'readwrite').objectStore(store)
  return {
    open() {
      const g = ++gen
      const r = idb.open(name, 1)
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames?.contains(store)) r.result.createObjectStore(store)
      }
      return new Promise<void>((y, n) => {
        r.onsuccess = () => {
          if (g !== gen) r.result.close()
          else db = r.result
          y()
        }
        r.onerror = () => n(r.error)
        r.onblocked = () => {
          ++gen
          n({ name: 'AbortError' })
        }
      })
    },
    async getAll() {
      const s = st()
      const [ks, vs] = await Promise.all([rq(s.getAllKeys()), rq(s.getAll())])
      return ks.map((k, i) => [k as string, vs[i] as string] as const)
    },
    async setItem(k, v) {
      await rq(st().put(v, k))
    },
    async removeItem(k) {
      await rq(st().delete(k))
    },
    close() {
      ++gen
      db?.close()
      db = undefined
    },
  }
}
