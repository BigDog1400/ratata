import { formatIsoTimestamp, utf8ByteLength } from './clock.js'
import { isPlainObject } from './identity.js'
import {
  calcRetryDelay,
  classifyStatusCore,
  DEFAULT_MAX_RETRY_AFTER_MS,
  normalizeDelayMs,
} from './retry.js'
import type { SafeStorage } from './storage.js'
import type {
  Clock,
  FlushOptions,
  IngestBatch,
  IngestEvent,
  QueuedEventEntry,
  RatataSdkError,
  Rng,
  StorageAdapter,
  Transport,
  TransportBatchResult,
} from './types.js'

export interface OfflineQueueOptions {
  readonly apiKey: string
  readonly queueKey: string
  readonly persistToStorage: boolean
  readonly storage: SafeStorage
  readonly transport: Transport
  readonly clock: Clock
  readonly rng: Rng
  readonly maxBatchSize: number
  readonly maxBatchBytes: number
  readonly maxQueueEvents: number
  readonly maxQueueBytes: number
  readonly retryBaseDelayMs: number
  readonly retryMaxDelayMs: number
  readonly maxRetryAfterMs: number
  readonly retryMaxAttempts: number
  readonly retryJitterRatio: number
  readonly online: boolean
  readonly deferPersist?: boolean
  readonly onError?: (error: RatataSdkError) => void
}

export function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return value! >= 1 && Number.isFinite(value) ? Math.floor(value!) : fallback
}

function readRetryAfterHeader(headers?: Readonly<Record<string, string>>): string | undefined {
  if (!headers) return undefined
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === 'retry-after') return headers[k]
  }
  return undefined
}

export function parsePersistedQueue(raw: string | null): ReadonlyArray<IngestEvent> {
  try {
    const parsed: unknown = JSON.parse(raw!)
    return Array.isArray(parsed)
      ? parsed.filter(
          (v): v is IngestEvent =>
            isPlainObject(v) &&
            typeof v['uuid'] === 'string' &&
            typeof v['event'] === 'string' &&
            typeof v['distinct_id'] === 'string' &&
            typeof v['timestamp'] === 'string' &&
            Number.isFinite(v['seq']) &&
            isPlainObject(v['properties']),
        )
      : []
  } catch {
    return []
  }
}

export type QueueCoreTuple = readonly [
  () => number,
  (event: IngestEvent) => boolean,
  (persistedEvents: ReadonlyArray<IngestEvent>) => void,
  () => ReadonlyArray<QueuedEventEntry>,
  (entryIds: ReadonlyArray<number>) => number,
  (sender: (envelope: IngestBatch, byteSize: number) => boolean) => number,
  (options?: FlushOptions, unpause?: boolean) => Promise<void>,
  (online: boolean, autoFlush?: boolean) => void,
  () => void,
  () => number,
  () => boolean,
  () => boolean,
]

type EntryTuple = readonly [number, IngestEvent, number]

export function createQueueCore(
  apiKey: string,
  queueKey: string,
  persistToStorage: boolean,
  setItem: (k: string, v: string) => void,
  removeItem: (k: string) => void,
  transport: Transport,
  clock: Clock,
  rng: Rng,
  maxBatchSize: number,
  maxBatchBytes: number,
  maxQueueEvents: number,
  maxQueueBytes: number,
  retryBaseDelayMs: number,
  retryMaxDelayMs: number,
  maxRetryAfterMs: number,
  retryMaxAttempts: number,
  retryJitterRatio: number,
  online: boolean,
  deferPersist: boolean,
  onError?: (error: RatataSdkError) => void,
  eventStore?: StorageAdapter['eventStore'],
): QueueCoreTuple {
  let entries: EntryTuple[] = []
  let totalBytes = 0
  let nextId = 1
  let inFlight: Promise<void> | undefined
  let again = 0
  let failures = 0
  let retryPaused = false
  let nextRetryAt = 0
  let retrySpanMs = 0
  let retryAfterUntil = 0
  let retryAfterSpanMs = 0
  let timer: unknown
  let batchLimit = maxBatchSize
  let disposed = false
  let refreshBeforeFlush = false

  const err = (
    code: RatataSdkError['code'],
    message: string = code,
    status?: number,
  ): void => {
    onError?.(status !== undefined ? { code, message, status } : { code, message })
  }

  const persist = (): void => {
    if (disposed || !persistToStorage || deferPersist || eventStore) return
    if (!entries.length) removeItem(queueKey)
    else setItem(queueKey, JSON.stringify(entries.map((e) => e[1])))
  }

  const enforceBounds = (): void => {
    let evicted = 0
    while (entries.length > maxQueueEvents || totalBytes > maxQueueBytes) {
      const entry = entries.shift()!
      totalBytes -= entry[2]
      eventStore?.remove(entry[1].uuid)
      evicted++
    }
    if (evicted) err('queue_evicted', `evicted:${evicted}`)
  }

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clock.clearTimeout(timer)
      timer = undefined
    }
  }

  const selectBatch = (limit: number): ReadonlyArray<EntryTuple> => {
    const out: EntryTuple[] = []
    let bytes = 0
    for (const e of entries) {
      if (out.length && (out.length >= limit || bytes + e[2] > maxBatchBytes)) break
      out.push(e)
      bytes += e[2]
    }
    return out
  }

  const ackPendingEvents = (entryIds: ReadonlyArray<number>): number => {
    const idSet = new Set(entryIds)
    let removed = 0
    entries = entries.filter(([id, event, bytes]) => {
      if (!idSet.has(id)) return true
      totalBytes -= bytes
      removed++
      eventStore?.remove(event.uuid)
      return false
    })
    if (removed) persist()
    return removed
  }

  const hydrate = (persistedEvents: ReadonlyArray<IngestEvent>, beforeRead?: Set<string>): void => {
    const wasDeferred = deferPersist
    deferPersist = false
    if (!persistedEvents.length && !beforeRead) {
      if (wasDeferred && entries.length) persist()
      return
    }
    if (eventStore && wasDeferred) refreshBeforeFlush = true
    const seen = new Set<string>()
    const prev = entries
    const byUuid = eventStore ? new Map(prev.map((entry) => [entry[1].uuid, entry])) : undefined
    entries = []
    totalBytes = 0

    const add = (ev: IngestEvent, existing?: EntryTuple): void => {
      if (seen.has(ev.uuid)) return
      const b = existing ? existing[2] : utf8ByteLength(JSON.stringify(ev))
      if (b > maxQueueBytes) {
        eventStore?.remove(ev.uuid)
        return
      }
      seen.add(ev.uuid)
      entries.push(existing ?? [nextId++, ev, b])
      totalBytes += b
    }

    // Preserve captures and acknowledgements made while the shared store was being read.
    for (const ev of persistedEvents) {
      const existing = byUuid?.get(ev.uuid)
      if (beforeRead?.has(ev.uuid) && !existing) continue
      add(ev, existing)
    }
    for (const entry of prev) {
      if (!beforeRead?.has(entry[1].uuid)) add(entry[1], entry)
    }

    enforceBounds()
    persist()
  }

  const flush = (options?: FlushOptions, unpause?: boolean): Promise<void> => {
    const mode = options?.ignoreBackoff === true ? 2 : unpause ? 1 : 0
    if (inFlight) {
      again = Math.max(again, mode)
      return inFlight
    }
    let done!: () => void
    const run = new Promise<void>((resolve) => {
      done = resolve
    })
    inFlight = run
    const drain = async () => {
      try {
        let m = Math.max(mode, again)
        for (;;) {
          again = 0
          if (refreshBeforeFlush && eventStore && online && !disposed) {
            refreshBeforeFlush = false
            const beforeRead = new Set(entries.map((entry) => entry[1].uuid))
            const snapshot = await eventStore.refresh()
            if (snapshot && !disposed) hydrate(snapshot, beforeRead)
          }
          while (!disposed && online && entries.length) {
            if (retryPaused) {
              if (!m) break
              retryPaused = false
              failures = 0
            }
            const now = clock.now()
            retryAfterSpanMs = Math.max(0, Math.min(retryAfterUntil - now, retryAfterSpanMs))
            retryAfterUntil = now + retryAfterSpanMs
            const rem = Math.max(0, Math.min(nextRetryAt - now, retrySpanMs))
            nextRetryAt = now + rem
            retrySpanMs = rem
            if (m !== 2 && rem) {
              if (timer === undefined) {
                timer = clock.setTimeout(() => {
                  timer = undefined
                  retrySpanMs = retryAfterSpanMs = 0
                  void flush()
                }, rem)
              }
              break
            }
            clearTimer()

            const batch = selectBatch(batchLimit)
            let result: Partial<TransportBatchResult> = {}
            try {
              result = await transport.sendBatch({
                api_key: apiKey,
                sent_at: formatIsoTimestamp(clock.now()),
                batch: batch.map((e) => e[1]),
              })
            } catch {
              // network/transport throw maps to undefined status (retryable)
            }
            if (disposed) break

            const nowAfter = clock.now()
            retryAfterSpanMs = Math.max(0, Math.min(retryAfterUntil - nowAfter, retryAfterSpanMs))
            retryAfterUntil = nowAfter + retryAfterSpanMs
            const status = result.ok
              ? (result.status ?? 200)
              : result.status! < 200 || result.status! > 299
                ? result.status
                : undefined
            const res = classifyStatusCore(
              status,
              batch.length,
              readRetryAfterHeader(result.headers),
              nowAfter,
              maxRetryAfterMs,
            )

            if (!res[0] || res[0] === 3) {
              ackPendingEvents(batch.map((e) => e[0]))
              if (res[0]) err('permanent_drop', res[1], status!)
              else retryAfterSpanMs = 0
              failures = 0
              nextRetryAt = retryAfterUntil
              retrySpanMs = retryAfterSpanMs
              batchLimit = maxBatchSize
            } else if (res[0] === 1) {
              batchLimit = batch.length >> 1
            } else {
              failures++
              const retryAfterMs = Number.isFinite(result.retryAfterMs)
                ? Math.max(0, Math.min(result.retryAfterMs!, maxRetryAfterMs))
                : res[1]
              if (retryAfterMs !== undefined) {
                retryAfterUntil = nowAfter + retryAfterMs
                retryAfterSpanMs = retryAfterMs
              }
              if (failures >= retryMaxAttempts) {
                retryPaused = true
                nextRetryAt = retryAfterUntil
                retrySpanMs = retryAfterSpanMs
                err('retry_exhausted_paused', undefined, status)
                break
              }
              const waitMs = Math.max(
                calcRetryDelay(
                  failures,
                  retryBaseDelayMs,
                  retryMaxDelayMs,
                  retryJitterRatio,
                  rng.nextFloat(),
                  retryAfterMs,
                ),
                retryAfterSpanMs,
              )
              nextRetryAt = nowAfter + waitMs
              retrySpanMs = waitMs
              if (online) {
                timer = clock.setTimeout(() => {
                  timer = undefined
                  retrySpanMs = retryAfterSpanMs = 0
                  void flush()
                }, waitMs)
              }
              break
            }
          }
          if (!again || disposed) return
          m = again
        }
      } finally {
        inFlight = undefined
        done()
      }
    }

    if (refreshBeforeFlush && online && eventStore?.withLock) {
      void eventStore.withLock(drain).catch(() => {
        // A denied lock must not stall delivery. Retries keep the same UUID.
        if (inFlight === run) void drain()
      })
    } else {
      void drain()
    }
    return run
  }

  return [
    () => entries.length,
    (event) => {
      const bytes = utf8ByteLength(JSON.stringify(event))
      if (bytes > maxQueueBytes) {
        err('event_too_large')
        return false
      }
      entries.push([nextId++, event, bytes])
      if (!disposed) eventStore?.put(event)
      totalBytes += bytes
      enforceBounds()
      persist()
      return true
    },
    hydrate,
    () => entries.map(([entryId, event, byteSize]) => ({ entryId, event, byteSize })),
    ackPendingEvents,
    (sender) => {
      let sent = 0
      let limit = maxBatchSize
      while (entries.length) {
        const batch = selectBatch(limit)
        const env: IngestBatch = {
          api_key: apiKey,
          sent_at: formatIsoTimestamp(clock.now()),
          batch: batch.map((e) => e[1]),
        }
        try {
          if (sender(env, utf8ByteLength(JSON.stringify(env)))) {
            ackPendingEvents(batch.map((e) => e[0]))
            sent += batch.length
          } else if (batch.length > 1) {
            limit = batch.length >> 1
          } else {
            break
          }
        } catch {
          break
        }
      }
      return sent
    },
    flush,
    (nextOnline, auto = true) => {
      if (online === nextOnline && !(nextOnline && retryPaused)) return
      if (!online && nextOnline && auto && eventStore) refreshBeforeFlush = true
      online = nextOnline
      if (!nextOnline) {
        clearTimer()
        return
      }
      retryPaused = false
      failures = 0
      nextRetryAt = retryAfterUntil
      retrySpanMs = retryAfterSpanMs
      if (auto) void flush(undefined, true)
    },
    () => {
      disposed = true
      clearTimer()
    },
    () => totalBytes,
    () => retryPaused,
    () => online,
  ]
}

export class OfflineEventQueue {
  #c: QueueCoreTuple

  constructor(opts: OfflineQueueOptions) {
    this.#c = createQueueCore(
      opts.apiKey,
      opts.queueKey,
      opts.persistToStorage,
      (k, v) => opts.storage.setItem(k, v),
      (k) => opts.storage.removeItem(k),
      opts.transport,
      opts.clock,
      opts.rng,
      normalizePositiveInt(opts.maxBatchSize, 1),
      normalizePositiveInt(opts.maxBatchBytes, 1),
      normalizePositiveInt(opts.maxQueueEvents, 1),
      normalizePositiveInt(opts.maxQueueBytes, 1),
      opts.retryBaseDelayMs,
      opts.retryMaxDelayMs,
      normalizeDelayMs(opts.maxRetryAfterMs, DEFAULT_MAX_RETRY_AFTER_MS),
      normalizePositiveInt(opts.retryMaxAttempts, 1),
      opts.retryJitterRatio,
      opts.online,
      opts.deferPersist === true,
      opts.onError,
    )
  }

  get size(): number {
    return this.#c[0]()
  }

  get byteSize(): number {
    return this.#c[9]()
  }

  get isRetryPaused(): boolean {
    return this.#c[10]()
  }

  get isOnline(): boolean {
    return this.#c[11]()
  }

  enqueue(event: IngestEvent): boolean {
    return this.#c[1](event)
  }

  mergeHydratedEvents(persistedEvents: ReadonlyArray<IngestEvent>): void {
    this.#c[2](persistedEvents)
  }

  peekPendingEvents(): ReadonlyArray<QueuedEventEntry> {
    return this.#c[3]()
  }

  ackPendingEvents(entryIds: ReadonlyArray<number>): number {
    return this.#c[4](entryIds)
  }

  flushSync(sender: (envelope: IngestBatch, byteSize: number) => boolean): number {
    return this.#c[5](sender)
  }

  flush(options?: FlushOptions, unpause?: boolean): Promise<void> {
    return this.#c[6](options, unpause)
  }

  setOnline(online: boolean): void {
    this.#c[7](online)
  }

  dispose(): void {
    this.#c[8]()
  }
}
