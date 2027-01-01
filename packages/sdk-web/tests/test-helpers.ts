import type { Clock, Rng } from '@ratata/core'

interface TimerEntry {
  readonly id: number
  atMs: number
  readonly intervalMs?: number
  readonly fn: () => void
  cancelled: boolean
}

export class FakeClock implements Clock {
  #now: number
  #nextId = 1
  #timers: TimerEntry[] = []

  constructor(startMs = 0) {
    this.#now = startMs
  }

  now(): number {
    return this.#now
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.#nextId++
    this.#timers.push({ id, atMs: this.#now + Math.max(0, ms), fn, cancelled: false })
    return id
  }

  clearTimeout(handle: unknown): void {
    const t = this.#timers.find((x) => x.id === handle)
    if (t) t.cancelled = true
  }

  setInterval(fn: () => void, ms: number): unknown {
    const id = this.#nextId++
    const step = Math.max(1, ms)
    this.#timers.push({ id, atMs: this.#now + step, intervalMs: step, fn, cancelled: false })
    return id
  }

  clearInterval(handle: unknown): void {
    this.clearTimeout(handle)
  }

  advance(deltaMs: number): void {
    const target = this.#now + Math.max(0, deltaMs)
    let guard = 0
    while (guard++ < 1_000) {
      let next: TimerEntry | undefined
      for (const t of this.#timers) {
        if (!t.cancelled && t.atMs <= target && (!next || t.atMs < next.atMs)) next = t
      }
      if (!next) break
      this.#now = next.atMs
      if (next.intervalMs !== undefined) {
        next.atMs += next.intervalMs
      } else {
        next.cancelled = true
      }
      next.fn()
    }
    this.#now = target
    this.#timers = this.#timers.filter((t) => !t.cancelled)
  }

  pendingTimers(): number {
    return this.#timers.filter((t) => !t.cancelled).length
  }
}

export class SeededRng implements Rng {
  #state: number

  constructor(seed = 42) {
    this.#state = seed >>> 0 || 1
  }

  nextFloat(): number {
    let x = this.#state
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    this.#state = x >>> 0
    return this.#state / 0x1_0000_0000
  }

  fillBytes(target: Uint8Array): void {
    for (let i = 0; i < target.length; i++) target[i] = Math.floor(this.nextFloat() * 256)
  }
}

export function makeFakeIdbFactory(): IDBFactory {
  const dbs = new Map<string, Map<string, Map<string, string>>>()
  const fire = <T>(req: Record<string, unknown>, result: T): void => {
    queueMicrotask(() => {
      req['result'] = result
      ;(req['onsuccess'] as (() => void) | undefined)?.()
    })
  }
  return {
    open(name: string) {
      const req: Record<string, unknown> = {}
      queueMicrotask(() => {
        let stores = dbs.get(name)
        const isNew = !stores
        if (!stores) {
          stores = new Map()
          dbs.set(name, stores)
        }
        const db = {
          objectStoreNames: { contains: (s: string) => stores!.has(s) },
          createObjectStore(s: string) {
            stores!.set(s, new Map())
            return {}
          },
          transaction(s: string) {
            const kv = stores!.get(s)!
            return {
              objectStore: () => ({
                getAllKeys() {
                  const r: Record<string, unknown> = {}
                  fire(r, [...kv.keys()])
                  return r
                },
                getAll() {
                  const r: Record<string, unknown> = {}
                  fire(r, [...kv.values()])
                  return r
                },
                put(v: string, k: string) {
                  const r: Record<string, unknown> = {}
                  kv.set(k, v)
                  fire(r, k)
                  return r
                },
                delete(k: string) {
                  const r: Record<string, unknown> = {}
                  kv.delete(k)
                  fire(r, undefined)
                  return r
                },
              }),
            }
          },
          close() {},
        }
        req['result'] = db
        if (isNew) (req['onupgradeneeded'] as (() => void) | undefined)?.()
        ;(req['onsuccess'] as (() => void) | undefined)?.()
      })
      return req as unknown as IDBOpenDBRequest
    },
  } as unknown as IDBFactory
}
