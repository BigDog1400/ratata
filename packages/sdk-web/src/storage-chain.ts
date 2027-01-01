import { parsePersistedQueue, resolveClock } from '@ratata/core'
import type {
  AsyncKeyValueBackend,
  Clock,
  IngestEvent,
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
  locks?: Pick<LockManager, 'request'>,
): ResilientStorageHandle {
  const p = `${namespace}:`
  const fk = (k: string): string => (k.startsWith(p) ? k : p + k)
  const queueKey = `${p}queue`
  const eventPrefix = `${queueKey}:`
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

  const localRows = (prefix: string) => {
    const rows = new Map<string, string | null>()
    for (let i = 0; i < ls!.length; i++) {
      const key = ls!.key(i)
      if (key?.startsWith(prefix)) rows.set(key, ls!.getItem(key))
    }
    return rows
  }

  const fall = (): void => {
    if (t || cl) return
    close()
    t = 1
    try {
      kv(ls!, `${p}_`, '1')
      kv(ls!, `${p}_`, null)
      if (!ld) {
        for (const [k, v] of localRows(p)) {
          if (v !== null && !q?.has(k)) c.set(k, v)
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
    if (v === null && k.startsWith(eventPrefix)) c.delete(k)
    else c.set(k, v)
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

  const readEvents = (rows: Iterable<readonly [string, string | null]>) => {
    const events: IngestEvent[] = []
    for (const [key, value] of rows) {
      if (!key.startsWith(eventPrefix) || !value) continue
      const event = parsePersistedQueue(`[${value}]`)[0]
      if (event && eventPrefix + event.uuid === key) events.push(event)
    }
    // localStorage enumeration order is unspecified. SDK-generated UUIDv7s are monotonic.
    return events.sort((a, b) => a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0)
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
    eventStore: {
      load() {
        // 0.1.0 used one JSON array. Copy its original UUIDs before retiring the old key.
        const legacy = c.get(queueKey)
        if (legacy) {
          for (const event of parsePersistedQueue(legacy)) {
            const key = eventPrefix + event.uuid
            if (!c.has(key)) write(key, JSON.stringify(event))
          }
          if (t !== 2) write(queueKey, null)
        }
        return readEvents(c)
      },
      // The next tab must read the queue after the previous tab has acknowledged its batch.
      withLock: locks ? async (drain) => locks.request(queueKey, drain) : undefined,
      async refresh() {
        if (cl || t === 2) return
        try {
          return readEvents(t === 0 ? await idb!.getAll() : localRows(eventPrefix))
        } catch {
          // Retain the in-memory queue if the backing store is unavailable.
          return
        }
      },
      put: (event) => write(eventPrefix + event.uuid, JSON.stringify(event)),
      remove: (uuid) => write(eventPrefix + uuid, null),
    },
    ready: () => r,
    getItem: (k) => c.get(fk(k)) ?? null,
    setItem: write,
    removeItem: (k) => write(k, null),
    close: () => close(1),
  }
}
