import {
  formatIsoTimestamp,
  normalizeHost,
  utf8ByteLength,
  type Clock,
  type FetchInitLike,
  type FetchLike,
  type GlobalRuntimeEnv,
  type QueuedEventEntry,
  type RatataSdkError,
} from '@ratata/core'
import type {
  BinaryFetchLike,
  BrowserRuntimeEnv,
  KeepaliveBudgetLike,
  UnloadFlushReport,
  UnloadReplaySource,
} from './types.js'

export const MAX_KEEPALIVE_BYTES = 52_428
export const BEACON_MAX_BYTES = 65_536
export const SERVER_MAX_BODY_BYTES = 4_194_304
export const MIN_RTRP_FRAME_BYTES = 77

const bindFetch = <F extends (...args: never[]) => unknown>(
  env: GlobalRuntimeEnv,
): F | undefined => {
  const w = (env as BrowserRuntimeEnv).window as { fetch?: unknown } | undefined
  const fn = (env.fetch ?? w?.fetch) as F | undefined
  if (typeof fn !== 'function') return undefined
  return fn.bind(
    w?.fetch === (fn as unknown)
      ? w
      : (fn as unknown) === (globalThis as { fetch?: unknown }).fetch
        ? globalThis
        : env,
  ) as F
}

export function createKeepaliveBudget(limitBytes = MAX_KEEPALIVE_BYTES): KeepaliveBudgetLike {
  const lim = Number.isFinite(limitBytes) ? Math.max(0, limitBytes) : 0
  let p = 0
  return {
    limitBytes: lim,
    get pendingBytes() {
      return p
    },
    tryReserve(b: number): (() => void) | null {
      if (!Number.isSafeInteger(b) || b <= 0 || p + b >= lim) return null
      p += b
      return () => {
        p -= b
        b = 0
      }
    },
  }
}

export const globalKeepaliveBudget = /* @__PURE__ */ createKeepaliveBudget()

export const wrapKeepaliveFetch = (
  env: GlobalRuntimeEnv,
  budget: KeepaliveBudgetLike = globalKeepaliveBudget,
  ka = true,
): FetchLike | undefined => {
  const f = bindFetch<FetchLike>(env)
  return f
    ? async (url: string, init: FetchInitLike) => {
        const rel =
          (init.keepalive ?? (ka && url.split('?')[0]!.endsWith('/batch'))) &&
          budget.tryReserve(utf8ByteLength(init.body))
        try {
          return await f(url, { ...init, keepalive: !!rel })
        } finally {
          if (rel) rel()
        }
      }
    : undefined
}

export interface UnloadClientContext {
  readonly apiKey: string
  readonly host?: string
  readonly env: BrowserRuntimeEnv
  readonly budget: KeepaliveBudgetLike
  readonly clock?: Pick<Clock, 'now'>
  readonly online?: boolean
  readonly onError?: (e: RatataSdkError) => void
}

export function flushUnload(
  c: UnloadClientContext,
  peek: () => ReadonlyArray<QueuedEventEntry>,
  ack: (ids: ReadonlyArray<number>) => number,
  replay: UnloadReplaySource | undefined,
  isFinal: boolean,
): UnloadFlushReport {
  // A browser can accept a beacon while offline without ever delivering it.
  if (c.online === false) return { analytics: 0, events: 0, dropped: 0, kept: 0, replay: 0 }

  const [rawBase, rawQ = ''] = (c.host ?? 'http://localhost:8080').split('#')[0]!.split(/\?(.*)/s)
  const base = normalizeHost(rawBase!)
  const qs = `?${[
    ...rawQ.split('&').filter((x) => x && !x.startsWith('api_key=')),
    `api_key=${encodeURIComponent(c.apiKey)}`,
  ].join('&')}`
  const { env, budget } = c
  const nb = env.navigator?.sendBeacon
  const rawB = env.sendBeacon ?? nb
  const beacon = rawB && (rawB === nb ? rawB.bind(env.navigator) : rawB)
  const fetchFn = bindFetch<BinaryFetchLike>(env)
  const cap = beacon
    ? BEACON_MAX_BYTES
    : Number.isFinite(budget.limitBytes)
      ? Math.min(BEACON_MAX_BYTES, budget.limitBytes - 1)
      : 0
  let rem = Math.max(0, cap - budget.pendingBytes)
  let analytics = 0
  let events = 0
  let dropped = 0
  let kept = 0
  let replayCount = 0
  let stop = false

  const send = (path: string, data: string | Uint8Array, len: number): boolean | void => {
    const url = `${base}${path}${qs}`
    if (beacon) {
      try {
        return !!beacon(url, new Blob([data as BlobPart], { type: 'text/plain' }))
      } catch {
        return
      }
    }
    const rel = fetchFn && budget.tryReserve(len)
    if (!rel) return
    try {
      void fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: data,
        keepalive: true,
      }).then(rel, rel)
      return true
    } catch {
      rel()
      return
    }
  }

  const pending = [...peek()]
  if (pending.length) {
    const sentAt = formatIsoTimestamp((c.clock ?? Date).now())
    const go = (slice: ReadonlyArray<QueuedEventEntry>): void => {
      if (stop) return
      const payload = JSON.stringify({
        api_key: c.apiKey,
        sent_at: sentAt,
        batch: slice.map((e) => e.event),
      })
      const n = utf8ByteLength(payload)
      if (n <= rem) {
        if (!send('/api/v1/batch', payload, n)) {
          stop = true
          return
        }
        rem -= n
        analytics++
        events += ack(slice.map((e) => e.entryId))
      } else if (slice.length > 1) {
        const m = slice.length >> 1
        go(slice.slice(0, m))
        go(slice.slice(m))
      } else if (n > SERVER_MAX_BODY_BYTES) {
        ack([slice[0]!.entryId])
        c.onError?.({ code: 'event_too_large', message: 'event_too_large' })
        dropped++
      } else if (n <= cap) {
        stop = true
      } else {
        kept++
      }
    }
    go(pending)
  }

  if (!stop && rem >= MIN_RTRP_FRAME_BYTES && replay) {
    for (const f of replay.flushSyncForUnload({ isFinal, maxBytes: rem })) {
      const n = f.byteLength
      if (n > rem || !send('/api/v1/replay/ingest', f, n)) break
      rem -= n
      replayCount++
    }
  }
  return { analytics, events, dropped, kept, replay: replayCount }
}
