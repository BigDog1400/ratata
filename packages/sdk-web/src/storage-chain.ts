import { resolveClock } from '@ratata/core'
import type {
  AsyncKeyValueBackend,
  Clock,
  StorageAdapter,
  StorageTier,
  SyncStorageLike,
} from './types.js'

export const DEFAULT_IDB_OPEN_TIMEOUT_MS = 2_000

const TIERS: readonly StorageTier[] = ['indexeddb', 'localstorage', 'memory']

const kv = <R>(
  b: { setItem(k: string, v: string): R; removeItem(k: string): R },
  k: string,
  v: string | null,
): R => (v === null ? b.removeItem(k) : b.setItem(k, v))

export interface ResilientStorageHandle extends StorageAdapter {
  readonly tier: StorageTier
  ready(): Promise<void>
  getItem(k: string): string | null
  setItem(k: string, v: string): void
  removeItem(k: string): void
  close(): void
}

export function createStorageChain(
  namespace: string,
  idb: AsyncKeyValueBackend | undefined | null,
  ls: SyncStorageLike | undefined | null,
  clock: Clock = resolveClock(),
  timeoutMs = DEFAULT_IDB_OPEN_TIMEOUT_MS,
): ResilientStorageHandle {
  const p = `${namespace}:`
  const fk = (k: string): string => (k.startsWith(p) ? k : p + k)
  const c = new Map<string, string | null>()
  let q: Map<string, string | null> | undefined = idb ? new Map() : undefined
  let t = 0
  let ld = 0
  let cl = 0

  const close = (done?: number): void => {
    if (done) cl = 1
    try {
      idb!.close()
    } catch {
      // ignore
    }
  }

  const fall = (): void => {
    if (t || cl) return
    close()
    t = 1
    try {
      kv(ls!, `${p}_`, '1')
      kv(ls!, `${p}_`, null)
      if (!ld) {
        for (let i = 0; i < ls!.length; i++) {
          const k = ls!.key(i)
          if (k && k.startsWith(p) && !q?.has(k)) {
            const v = ls!.getItem(k)
            if (v !== null) c.set(k, v)
          }
        }
      }
      if (idb) {
        for (const [k, v] of c) kv(ls!, k, v)
      }
    } catch {
      t = 2
    }
  }

  const write = (rawKey: string, v: string | null): void => {
    if (cl) return
    const k = fk(rawKey)
    c.set(k, v)
    if (!t) {
      if (q) q.set(k, v)
      else {
        try {
          void Promise.resolve(kv(idb!, k, v)).catch(fall)
        } catch {
          fall()
        }
      }
    } else if (t === 1) {
      try {
        kv(ls!, k, v)
      } catch {
        t = 2
      }
    }
  }

  const r = idb
    ? (async () => {
        let tm: unknown
        try {
          const openP = idb.open()
          await (timeoutMs > 0
            ? Promise.race([
                openP,
                new Promise<never>((_, rej) => {
                  tm = clock.setTimeout(rej, timeoutMs)
                }),
              ])
            : openP)
          if (cl) return
          const rows = await idb.getAll()
          if (cl) return
          for (const [k, v] of rows) {
            if (k.startsWith(p) && !q!.has(k)) c.set(k, v)
          }
          ld = 1
          for (const [k, v] of q!) {
            if (cl) return
            q!.delete(k)
            await kv(idb, k, v)
          }
        } catch {
          fall()
        } finally {
          clock.clearTimeout(tm)
          q = undefined
        }
      })()
    : (fall(), Promise.resolve())

  return {
    get tier() {
      return TIERS[t]!
    },
    ready: () => r,
    getItem: (k) => c.get(fk(k)) ?? null,
    setItem: write,
    removeItem: (k) => write(k, null),
    close: () => close(1),
  }
}
