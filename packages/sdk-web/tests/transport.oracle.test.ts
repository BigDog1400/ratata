import fc from 'fast-check'
import { vi } from 'vitest'
import { differs, oracleProperty, pass, useOracleClock, type Observation } from '@tanstack/oracles'
import { FakeClock } from './test-helpers.js'
import {
  BEACON_MAX_BYTES,
  createKeepaliveBudget,
  flushUnload,
  globalKeepaliveBudget,
  MAX_KEEPALIVE_BYTES,
  MIN_RTRP_FRAME_BYTES,
  SERVER_MAX_BODY_BYTES,
  wrapKeepaliveFetch,
} from '../src/transport.js'
import type { BinaryFetchLike, IngestEvent, QueuedEventEntry, UnloadReplaySource } from '../src/types.js'

const SPEC_MAX_KEEPALIVE = 52_428
const SPEC_BEACON_MAX = 65_536
const SPEC_SERVER_MAX = 4_194_304
const SPEC_MIN_RTRP = 77

function utf8Len(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

const PAD_CACHE = new Map<number, string>()
function padOf(n: number): string {
  let s = PAD_CACHE.get(n)
  if (s === undefined) {
    s = 'x'.repeat(n)
    PAD_CACHE.set(n, s)
  }
  return s
}

function makeEvent(id: number, padBytes: number): QueuedEventEntry {
  const ev: IngestEvent = {
    uuid: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    event: `ev_${id}`,
    distinct_id: 'u1',
    timestamp: '2026-01-01T00:00:00.000Z',
    seq: id,
    properties: padBytes > 0 ? { pad: padOf(padBytes) } : {},
  }
  return { entryId: id, event: ev, byteSize: padBytes + 140 }
}

interface TransportHistory {
  readonly eventSizes: ReadonlyArray<number>
  readonly includeOver4Mb: boolean
  readonly preReservedKeepalive: number
  readonly transportMode:
    | 'beacon-ok'
    | 'beacon-reject-2nd'
    | 'beacon-throw'
    | 'fetch-fallback'
    | 'fetch-reject'
    | 'fetch-throw'
    | 'no-transport'
  readonly hasReplay: boolean
  readonly replayFrameBytes: number
  readonly isFinal: boolean
}

const transportHistoryArb: fc.Arbitrary<TransportHistory> = fc.record({
  eventSizes: fc.array(fc.constantFrom(50, 200, 500, 1_000, 20_000, 28_000, 70_000), { minLength: 0, maxLength: 3 }),
  includeOver4Mb: fc.oneof(
    { weight: 12, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  preReservedKeepalive: fc.constantFrom(0, 10_000, 30_000, 50_000),
  transportMode: fc.constantFrom(
    'beacon-ok' as const,
    'beacon-reject-2nd' as const,
    'beacon-throw' as const,
    'fetch-fallback' as const,
    'fetch-reject' as const,
    'fetch-throw' as const,
    'no-transport' as const,
  ),
  hasReplay: fc.boolean(),
  replayFrameBytes: fc.constantFrom(SPEC_MIN_RTRP, 200, 256, 300),
  isFinal: fc.boolean(),
})

function computeExpectedReport(h: TransportHistory): {
  analytics: number
  events: number
  dropped: number
  kept: number
  replay: number
} {
  const allSizes = h.includeOver4Mb ? [...h.eventSizes, 4_200_000] : [...h.eventSizes]
  const entries = allSizes.map((sz, idx) => makeEvent(idx + 1, sz))
  const sentAt = '2023-11-14T22:13:20.000Z'

  const isBeacon =
    h.transportMode === 'beacon-ok' ||
    h.transportMode === 'beacon-reject-2nd' ||
    h.transportMode === 'beacon-throw'
  const cap = isBeacon ? SPEC_BEACON_MAX : SPEC_MAX_KEEPALIVE - 1
  let rem = Math.max(0, cap - h.preReservedKeepalive)
  let kaPending = h.preReservedKeepalive
  let beaconCalls = 0
  let analytics = 0
  let events = 0
  let dropped = 0
  let kept = 0
  let replay = 0
  let stopped = false

  const trySend = (len: number): boolean => {
    if (isBeacon) {
      beaconCalls++
      if (h.transportMode === 'beacon-throw') return false
      if (h.transportMode === 'beacon-reject-2nd' && beaconCalls === 2) return false
      return true
    }
    if (
      h.transportMode === 'fetch-fallback' ||
      h.transportMode === 'fetch-reject' ||
      h.transportMode === 'fetch-throw'
    ) {
      if (len <= 0 || kaPending + len >= SPEC_MAX_KEEPALIVE) return false
      if (h.transportMode === 'fetch-throw') return false
      kaPending += len
      return true
    }
    return false
  }

  const walk = (slice: QueuedEventEntry[]): void => {
    if (stopped || slice.length === 0) return
    const n = utf8Len(
      JSON.stringify({ api_key: 'pk_test', sent_at: sentAt, batch: slice.map((e) => e.event) }),
    )
    if (n <= rem) {
      if (!trySend(n)) {
        stopped = true
        return
      }
      rem -= n
      analytics++
      events += slice.length
    } else if (slice.length > 1) {
      const m = slice.length >> 1
      walk(slice.slice(0, m))
      walk(slice.slice(m))
    } else if (n > SPEC_SERVER_MAX) {
      dropped++
    } else if (n <= cap) {
      stopped = true
    } else {
      kept++
    }
  }
  walk(entries)

  if (!stopped && rem >= SPEC_MIN_RTRP && h.hasReplay) {
    if (h.replayFrameBytes <= rem && trySend(h.replayFrameBytes)) {
      replay++
    }
  }

  return { analytics, events, dropped, kept, replay }
}

oracleProperty({
  id: 'web-transport-keepalive-split-and-unload-priority',
  owns: ['src/transport.ts'],
  law: {
    statement:
      'createKeepaliveBudget enforces strict <52,428 B in-flight ceiling (including NaN-safe rejection) with idempotent release; wrapKeepaliveFetch binds fetch safely to window/globalThis/env, degrades keepalive above ceiling or when disabled, and releases in finally; flushUnload dynamically halves against live remaining budget (64 KiB beacon / <52,428 B fetch keepalive), never head-of-line stalls smaller trailing events behind 64 KiB..4 MiB events, drops >4 MiB singles with event_too_large, preserves existing host query strings while replacing api_key and stripping #fragments, prioritizes analytics before replay, and stops immediately on transport failure.',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/transport.ts',
    limits: 'Uses deterministic FakeClock and strict receiver-checking fetch/sendBeacon stubs.',
  },
  histories: {
    arbitrary: transportHistoryArb,
    runs: 12,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'keepalive-downgraded',
      'batch-split',
      'hol-oversized-head-trailing-sent',
      'dynamic-rem-split',
      'fetch-keepalive-52k-split',
      'oversized-kept',
      'oversized-dropped-4mb',
      'analytics-before-replay',
      'beacon-rejected-stops',
      'fetch-keepalive-fallback',
      'fetch-sync-throw-releases',
      'empty-queue-replay-only',
      'strict-fetch-receiver-bound',
      'host-query-preserved',
    ],
    constructed: [
      {
        name: 'hol-oversized-head-still-flushes-trailing-small-events-before-replay',
        enters: [
          'batch-split',
          'hol-oversized-head-trailing-sent',
          'oversized-kept',
          'analytics-before-replay',
          'strict-fetch-receiver-bound',
          'host-query-preserved',
        ],
        build: () => ({
          eventSizes: [70_000, 200, 200],
          includeOver4Mb: false,
          preReservedKeepalive: 0,
          transportMode: 'beacon-ok' as const,
          hasReplay: true,
          replayFrameBytes: 256,
          isFinal: true,
        }),
      },
      {
        name: 'dynamic-remaining-budget-splits-two-20k-events',
        enters: ['batch-split', 'dynamic-rem-split'],
        build: () => ({
          eventSizes: [20_000, 20_000],
          includeOver4Mb: false,
          preReservedKeepalive: 30_000,
          transportMode: 'beacon-ok' as const,
          hasReplay: true,
          replayFrameBytes: 200,
          isFinal: true,
        }),
      },
      {
        name: 'fetch-fallback-splits-two-28k-events-against-52k-cap',
        enters: ['batch-split', 'fetch-keepalive-52k-split', 'fetch-keepalive-fallback'],
        build: () => ({
          eventSizes: [28_000, 28_000],
          includeOver4Mb: false,
          preReservedKeepalive: 0,
          transportMode: 'fetch-fallback' as const,
          hasReplay: true,
          replayFrameBytes: 200,
          isFinal: true,
        }),
      },
      {
        name: 'beacon-rejects-second-chunk-no-replay-starve',
        enters: ['batch-split', 'oversized-kept', 'beacon-rejected-stops'],
        build: () => ({
          eventSizes: [20_000, 70_000, 20_000],
          includeOver4Mb: false,
          preReservedKeepalive: 0,
          transportMode: 'beacon-reject-2nd' as const,
          hasReplay: true,
          replayFrameBytes: 200,
          isFinal: false,
        }),
      },
      {
        name: 'fetch-fallback-with-replay',
        enters: ['fetch-keepalive-fallback', 'analytics-before-replay'],
        build: () => ({
          eventSizes: [1_000, 1_000],
          includeOver4Mb: false,
          preReservedKeepalive: 10_000,
          transportMode: 'fetch-fallback' as const,
          hasReplay: true,
          replayFrameBytes: 300,
          isFinal: true,
        }),
      },
      {
        name: 'oversized-single-kept-and-4mb-dropped',
        enters: ['batch-split', 'oversized-kept', 'oversized-dropped-4mb'],
        build: () => ({
          eventSizes: [70_000],
          includeOver4Mb: true,
          preReservedKeepalive: 0,
          transportMode: 'beacon-ok' as const,
          hasReplay: true,
          replayFrameBytes: SPEC_MIN_RTRP,
          isFinal: true,
        }),
      },
      {
        name: 'keepalive-downgraded-and-fetch-throw',
        enters: ['keepalive-downgraded', 'fetch-sync-throw-releases'],
        build: () => ({
          eventSizes: [500],
          includeOver4Mb: false,
          preReservedKeepalive: 50_000,
          transportMode: 'fetch-throw' as const,
          hasReplay: false,
          replayFrameBytes: SPEC_MIN_RTRP,
          isFinal: false,
        }),
      },
      {
        name: 'empty-queue-sends-replay-only',
        enters: ['empty-queue-replay-only'],
        build: () => ({
          eventSizes: [],
          includeOver4Mb: false,
          preReservedKeepalive: 0,
          transportMode: 'beacon-ok' as const,
          hasReplay: true,
          replayFrameBytes: SPEC_MIN_RTRP,
          isFinal: true,
        }),
      },
      {
        name: 'fetch-reject-releases-budget',
        enters: ['fetch-keepalive-fallback', 'analytics-before-replay'],
        build: () => ({
          eventSizes: [500],
          includeOver4Mb: false,
          preReservedKeepalive: 0,
          transportMode: 'fetch-reject' as const,
          hasReplay: true,
          replayFrameBytes: SPEC_MIN_RTRP,
          isFinal: true,
        }),
      },
    ],
  },
  model: (h) => ({
    maxKeepalive: SPEC_MAX_KEEPALIVE,
    beaconMax: SPEC_BEACON_MAX,
    serverMax: SPEC_SERVER_MAX,
    minRtrp: SPEC_MIN_RTRP,
    report: computeExpectedReport(h),
  }),
  driver: async (h, observe) => {
    try {
      // 1. createKeepaliveBudget + globalKeepaliveBudget + CHAL1-LOW-03a (NaN / non-positive limitBytes)
      const budget = createKeepaliveBudget()
      const gRel = globalKeepaliveBudget.tryReserve(10)
      const globalWorked = gRel !== null && globalKeepaliveBudget.pendingBytes >= 10
      gRel?.()
      const rBad0 = budget.tryReserve(0)
      const rBadNeg = budget.tryReserve(-5)
      const rBadFloat = budget.tryReserve(1.5)
      const rBadNaN = budget.tryReserve(Number.NaN)
      const rBadExact = budget.tryReserve(SPEC_MAX_KEEPALIVE)
      const rMaxOk = budget.tryReserve(SPEC_MAX_KEEPALIVE - 1)
      const pendingAtPeak = budget.pendingBytes
      const rOverflow = budget.tryReserve(1)
      rMaxOk?.()
      rMaxOk?.()
      const pendingAfterRelease = budget.pendingBytes
      const nanBudget = createKeepaliveBudget(Number.NaN)
      const zeroBudget = createKeepaliveBudget(0)
      const nanBudgetSafe =
        nanBudget.tryReserve(100_000) === null &&
        nanBudget.pendingBytes === 0 &&
        zeroBudget.tryReserve(1) === null

      // 2. wrapKeepaliveFetch + bindFetch receiver checks (BLOCKING-1 & CHAL1-LOW-03b)
      const noFetchWrapped = wrapKeepaliveFetch({})
      const nonFnFetchWrapped = wrapKeepaliveFetch({ fetch: 'not-a-fn' as never })

      // Case A: strict this === env
      let envReceiverOk = false
      const strictEnv = {
        async fetch(this: unknown, _u: string, init: { keepalive?: boolean }) {
          if (this !== strictEnv) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
          envReceiverOk = true
          return { status: 204, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      }
      const wrappedEnv = wrapKeepaliveFetch(strictEnv)!
      const envRes = await wrappedEnv('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: '{"a":1}' })

      // Case B (CHAL1-LOW-03b): plain browserEnv = { window: strictWin, fetch: strictWin.fetch }
      let winReceiverOk = false
      const strictWin = {
        addEventListener: () => {},
        removeEventListener: () => {},
        async fetch(this: unknown) {
          if (this !== strictWin) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
          winReceiverOk = true
          return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({}) }
        },
      }
      const wrappedWin = wrapKeepaliveFetch({ window: strictWin, fetch: strictWin.fetch } as never)!
      await wrappedWin('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: '{"b":1}' })

      // Case C: env = { fetch: globalThis.fetch } with strict this === globalThis
      let globalReceiverOk = false
      const origGlobalFetch = globalThis.fetch
      try {
        const strictGlobalFetch = async function (this: unknown) {
          if (this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
          globalReceiverOk = true
          return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({}) }
        }
        ;(globalThis as unknown as { fetch: unknown }).fetch = strictGlobalFetch
        const wrappedGlobal = wrapKeepaliveFetch({ fetch: globalThis.fetch as never })!
        await wrappedGlobal('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: '{"c":1}' })
      } finally {
        ;(globalThis as unknown as { fetch: unknown }).fetch = origGlobalFetch
      }
      if (envReceiverOk && winReceiverOk && globalReceiverOk) observe('reach', 'strict-fetch-receiver-bound')

      // Keepalive downgrade on UTF-8 byte limit + explicit init.keepalive + ka=false + rejection cleanup
      const kaBudget = createKeepaliveBudget(SPEC_MAX_KEEPALIVE)
      const preRel = h.preReservedKeepalive > 0 ? kaBudget.tryReserve(h.preReservedKeepalive) : null
      const kaFlags: boolean[] = []
      const kaWrapped = wrapKeepaliveFetch(
        {
          fetch: async (_u, init) => {
            kaFlags.push(Boolean(init.keepalive))
            if (init.body === 'reject_me') throw new Error('net_fail')
            return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({}) }
          },
        },
        kaBudget,
      )!
      const probeBody = JSON.stringify({ pad: padOf(5_000) })
      await kaWrapped('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: probeBody })
      await kaWrapped('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: '{}', keepalive: false })
      await kaWrapped('https://ingest.test/api/v1/flags/evaluate', { method: 'POST', headers: {}, body: '{}' })
      let kaRejCaught = false
      try {
        await kaWrapped('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: 'reject_me' })
      } catch {
        kaRejCaught = true
      }
      // Multi-byte UTF-8 body ('😀' = 4 bytes UTF-8, length=2 UTF-16) hits 52,428 B ceiling
      const emojiBody = '😀'.repeat(13_107) // 52,428 UTF-8 bytes (>= 52,428 ceiling -> keepalive=false!)
      preRel?.()
      await kaWrapped('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: emojiBody })

      const kaFalseFlags: boolean[] = []
      const kaFalseWrapped = wrapKeepaliveFetch(
        {
          fetch: async (_u, init) => {
            kaFalseFlags.push(Boolean(init.keepalive))
            return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({}) }
          },
        },
        createKeepaliveBudget(),
        false,
      )!
      await kaFalseWrapped('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: '{}' })
      await kaFalseWrapped('https://ingest.test/api/v1/batch', { method: 'POST', headers: {}, body: '{}', keepalive: true })

      const expectDowngraded = h.preReservedKeepalive + utf8Len(probeBody) >= SPEC_MAX_KEEPALIVE
      if (kaFlags[0] === false || kaFlags[4] === false) observe('reach', 'keepalive-downgraded')
      const kaChecksOk =
        noFetchWrapped === undefined &&
        nonFnFetchWrapped === undefined &&
        envRes.status === 204 &&
        envReceiverOk &&
        winReceiverOk &&
        globalReceiverOk &&
        kaFlags[0] === !expectDowngraded &&
        kaFlags[1] === false &&
        kaFlags[2] === false &&
        kaFlags[3] === (h.preReservedKeepalive + utf8Len('reject_me') < SPEC_MAX_KEEPALIVE) &&
        kaFlags[4] === false &&
        kaRejCaught &&
        kaBudget.pendingBytes === 0 &&
        kaFalseFlags[0] === false &&
        kaFalseFlags[1] === true

      // 3. Main flushUnload test over generated history
      const allSizes = h.includeOver4Mb ? [...h.eventSizes, 4_200_000] : [...h.eventSizes]
      const entries = allSizes.map((sz, idx) => makeEvent(idx + 1, sz))
      const queue = [...entries]
      const acked: number[] = []
      const errors: Array<{ code: string; message: string }> = []
      const calls: Array<{ url: string; kind: 'batch' | 'replay'; isTextPlain: boolean; methodOk: boolean; bodyNonEmpty: boolean }> = []
      const replayArgsSeen: Array<{ isFinal: boolean; maxBytes: number }> = []
      const unloadBudget = createKeepaliveBudget(SPEC_MAX_KEEPALIVE)
      const holdUnload = h.preReservedKeepalive > 0 ? unloadBudget.tryReserve(h.preReservedKeepalive) : null

      let beaconCalls = 0
      const isBeacon =
        h.transportMode === 'beacon-ok' ||
        h.transportMode === 'beacon-reject-2nd' ||
        h.transportMode === 'beacon-throw'

      const navObj: { sendBeacon?: (url: string, data: Blob | string | Uint8Array) => boolean } = {}
      if (isBeacon) {
        navObj.sendBeacon = function (this: unknown, url: string, data: Blob | string | Uint8Array): boolean {
          if (this !== navObj) throw new TypeError("Failed to execute 'sendBeacon' on 'Navigator': Illegal invocation")
          beaconCalls++
          if (h.transportMode === 'beacon-throw') throw new Error('beacon_failed')
          if (h.transportMode === 'beacon-reject-2nd' && beaconCalls === 2) return false
          const isTextPlain = data instanceof Blob && data.type === 'text/plain' && data.size > 0
          calls.push({
            url,
            kind: url.includes('/replay/ingest') ? 'replay' : 'batch',
            isTextPlain,
            methodOk: true,
            bodyNonEmpty: isTextPlain,
          })
          return true
        }
      }

      const unloadEnv: {
        navigator?: typeof navObj
        fetch?: BinaryFetchLike
      } = isBeacon ? { navigator: navObj } : {}

      if (h.transportMode === 'fetch-fallback' || h.transportMode === 'fetch-reject') {
        unloadEnv.fetch = async function (this: unknown, url, init) {
          if (this !== unloadEnv) {
            throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
          }
          const bodyNonEmpty =
            typeof init.body === 'string'
              ? init.body.includes('"api_key":"pk_test"') && init.body.includes('"sent_at":"2023-11-14T22:13:20.000Z"')
              : init.body instanceof Uint8Array && init.body.byteLength > 0
          calls.push({
            url,
            kind: url.includes('/replay/ingest') ? 'replay' : 'batch',
            isTextPlain: init.headers?.['Content-Type'] === 'text/plain' && init.keepalive === true,
            methodOk: init.method === 'POST',
            bodyNonEmpty,
          })
          if (h.transportMode === 'fetch-reject') throw new Error('fetch_rejected')
          return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
        }
      } else if (h.transportMode === 'fetch-throw') {
        unloadEnv.fetch = function (this: unknown) {
          if (this !== unloadEnv) throw new TypeError('Illegal invocation')
          throw new Error('sync_fetch_throw')
        }
      }

      const replaySource: UnloadReplaySource | undefined = h.hasReplay
        ? {
            flushSyncForUnload: (opts) => {
              replayArgsSeen.push(opts)
              return opts.maxBytes >= h.replayFrameBytes ? [new Uint8Array(h.replayFrameBytes)] : []
            },
          }
        : undefined

      const report = flushUnload(
        {
          apiKey: 'pk_test',
          host: 'https://ingest.test/',
          env: unloadEnv as never,
          budget: unloadBudget,
          clock: new FakeClock(1_700_000_000_000),
          onError: (e) => errors.push({ code: e.code, message: e.message }),
        },
        () => queue,
        (ids) => {
          const s = new Set(ids)
          acked.push(...ids)
          for (let i = queue.length - 1; i >= 0; i--) {
            if (s.has(queue[i]!.entryId)) queue.splice(i, 1)
          }
          return ids.length
        },
        replaySource,
        h.isFinal,
      )
      holdUnload?.()
      await Promise.resolve()
      await Promise.resolve()

      const unloadBudgetReleasedClean = unloadBudget.pendingBytes === 0
      if (
        entries.length > 1 &&
        (report.analytics > 1 ||
          (report.events > 0 && report.events < entries.length) ||
          report.kept > 0 ||
          report.dropped > 0)
      ) {
        observe('reach', 'batch-split')
      }
      if (
        h.eventSizes[0] === 70_000 &&
        h.eventSizes.length >= 2 &&
        report.kept >= 1 &&
        report.events >= 2
      ) {
        observe('reach', 'hol-oversized-head-trailing-sent')
      }
      if (h.preReservedKeepalive === 30_000 && h.eventSizes.length === 2 && report.events === 1 && report.replay === 0) {
        observe('reach', 'dynamic-rem-split')
      }
      if (
        h.transportMode === 'fetch-fallback' &&
        h.eventSizes[0] === 28_000 &&
        h.eventSizes[1] === 28_000 &&
        report.events === 1 &&
        report.replay === 0
      ) {
        observe('reach', 'fetch-keepalive-52k-split')
      }
      if (h.transportMode === 'fetch-throw' && unloadBudgetReleasedClean) {
        observe('reach', 'fetch-sync-throw-releases')
      }
      if (entries.length === 0 && report.replay > 0) observe('reach', 'empty-queue-replay-only')
      if (report.kept > 0) observe('reach', 'oversized-kept')
      if (report.dropped > 0) observe('reach', 'oversized-dropped-4mb')
      if (h.transportMode === 'beacon-reject-2nd' && beaconCalls >= 2) observe('reach', 'beacon-rejected-stops')
      if ((h.transportMode === 'fetch-fallback' || h.transportMode === 'fetch-reject') && calls.length > 0) {
        observe('reach', 'fetch-keepalive-fallback')
      }

      let seenReplay = false
      let analyticsBeforeReplay = true
      for (const c of calls) {
        if (c.kind === 'replay') seenReplay = true
        if (c.kind === 'batch' && seenReplay) analyticsBeforeReplay = false
      }
      if (seenReplay && calls.some((c) => c.kind === 'batch') && analyticsBeforeReplay) {
        observe('reach', 'analytics-before-replay')
      }
      const allUrlsClean = calls.every(
        (c) =>
          c.url.includes('https://ingest.test/api/v1/') &&
          c.url.includes('?api_key=pk_test') &&
          c.isTextPlain &&
          c.methodOk &&
          c.bodyNonEmpty,
      )

      // 4. Dedicated edge & boundary checks (CHAL1-MED-04 query/fragment, exact 4MiB/64KiB/77B/76B, lim<=1/NaN, lim>64KiB, env.sendBeacon, omitted host/clock, replay loop break)
      // 4a. CHAL1-MED-04: host with existing query string + duplicate api_key + empty & + #fragment + spaces in apiKey
      const qsUrls: string[] = []
      const qsBlobs: Blob[] = []
      const qsClockGuard = useOracleClock({ maxTimers: 10 })
      let qsReport!: ReturnType<typeof flushUnload>
      try {
        vi.setSystemTime(1_700_000_000_000)
        qsReport = flushUnload(
          {
            apiKey: 'pk dir',
            host: 'https://proxy.example.com/ingest/?env=prod&&api_key=stale&mode=1#section',
            env: {
              sendBeacon: (u, d) => {
                qsUrls.push(u)
                qsBlobs.push(d as Blob)
                return true
              },
            },
            budget: createKeepaliveBudget(),
          },
          () => [makeEvent(90, 20)],
          (ids) => ids.length,
          { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP)] },
          true,
        )
      } finally {
        qsClockGuard.release()
      }
      const qsBodyText = await qsBlobs[0]!.text()
      const qsSentAtMatch = qsBodyText.includes('"sent_at":"2023-11-14T22:13:20.000Z"')
      const hostQueryOk =
        qsReport.analytics === 1 &&
        qsReport.replay === 1 &&
        qsSentAtMatch &&
        qsUrls[0] === 'https://proxy.example.com/ingest/api/v1/batch?env=prod&mode=1&api_key=pk%20dir' &&
        qsUrls[1] === 'https://proxy.example.com/ingest/api/v1/replay/ingest?env=prod&mode=1&api_key=pk%20dir'
      if (hostQueryOk) observe('reach', 'host-query-preserved')

      // 4b. Default host ('http://localhost:8080'), empty queue does not call clock.now(), env.sendBeacon === nav.sendBeacon binds nav
      let nowCalledOnEmpty = false
      const defUrls: string[] = []
      const navSame: { sendBeacon?: (u: string, d: Blob | string | Uint8Array) => boolean } = {}
      navSame.sendBeacon = function (this: unknown, u: string): boolean {
        if (this !== navSame) throw new TypeError('Illegal invocation')
        defUrls.push(u)
        return true
      }
      const emptyRep = flushUnload(
        {
          apiKey: 'pk_def',
          env: { navigator: navSame, sendBeacon: navSame.sendBeacon },
          budget: createKeepaliveBudget(),
          clock: {
            now: () => {
              nowCalledOnEmpty = true
              return 1_700_000_000_000
            },
          },
        },
        () => [],
        () => 0,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP)] },
        false,
      )
      const defHostOk =
        !nowCalledOnEmpty &&
        emptyRep.analytics === 0 &&
        emptyRep.replay === 1 &&
        defUrls[0] === 'http://localhost:8080/api/v1/replay/ingest?api_key=pk_def'

      // 4c. Exact boundaries: rem === 77 sends 77 B replay, rem === 76 skips replay, n === rem sends, n === 4 MiB kept, replay > rem & replay send=false break
      const b77 = createKeepaliveBudget(SPEC_BEACON_MAX)
      const h77 = b77.tryReserve(SPEC_BEACON_MAX - SPEC_MIN_RTRP) // rem === 77
      let r77Calls = 0
      const rep77 = flushUnload(
        {
          apiKey: 'pk_77',
          host: 'https://ingest.test',
          env: {
            sendBeacon: () => {
              r77Calls++
              return r77Calls === 1
            },
          },
          budget: b77,
        },
        () => [],
        () => 0,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP), new Uint8Array(10)] },
        true,
      )
      h77?.()

      const b76 = createKeepaliveBudget(SPEC_BEACON_MAX)
      const h76 = b76.tryReserve(SPEC_BEACON_MAX - (SPEC_MIN_RTRP - 1)) // rem === 76
      let calledAt76 = false
      flushUnload(
        {
          apiKey: 'pk_76',
          host: 'https://ingest.test',
          env: { sendBeacon: () => true },
          budget: b76,
        },
        () => [],
        () => 0,
        {
          flushSyncForUnload: () => {
            calledAt76 = true
            return []
          },
        },
        true,
      )
      h76?.()

      // Replay loop stops on frame > rem AND on sendBeacon false
      let rbCalls = 0
      const repBreak = flushUnload(
        {
          apiKey: 'pk_rb',
          host: 'https://ingest.test',
          env: {
            sendBeacon: () => {
              rbCalls++
              return rbCalls === 1
            },
          },
          budget: createKeepaliveBudget(),
        },
        () => [],
        () => 0,
        { flushSyncForUnload: () => [new Uint8Array(100), new Uint8Array(100), new Uint8Array(100)] },
        false,
      )
      const repOver = flushUnload(
        {
          apiKey: 'pk_ro',
          host: 'https://ingest.test',
          env: { sendBeacon: () => true },
          budget: createKeepaliveBudget(),
        },
        () => [],
        () => 0,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_BEACON_MAX + 1)] },
        false,
      )

      // Exact n === rem sends; exact n === cap (> rem) sets stop=1; exact n === cap + 1 sets kept++ and allows replay!
      const smallEv = makeEvent(50, 10)
      const smallLen = utf8Len(
        JSON.stringify({ api_key: 'pk_b', sent_at: '2023-11-14T22:13:20.000Z', batch: [smallEv.event] }),
      )
      const exactRemB = createKeepaliveBudget(SPEC_BEACON_MAX)
      const exactRemH = exactRemB.tryReserve(SPEC_BEACON_MAX - smallLen)
      const exactRemRep = flushUnload(
        {
          apiKey: 'pk_b',
          host: 'https://ingest.test',
          env: { sendBeacon: () => true },
          budget: exactRemB,
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [smallEv],
        (ids) => ids.length,
        undefined,
        false,
      )
      exactRemH?.()

      // Exact cap (65,536 B) when rem < cap -> stop = 1 (replay blocked!) vs cap + 1 (65,537 B) -> kept = 1 (replay allowed!)
      const capProbeLen = utf8Len(
        JSON.stringify({ api_key: 'pk_c', sent_at: '2023-11-14T22:13:20.000Z', batch: [makeEvent(52, 1).event] }),
      )
      const exactCapEv = makeEvent(52, 1 + (SPEC_BEACON_MAX - capProbeLen))
      const overCapEv = makeEvent(53, 1 + (SPEC_BEACON_MAX + 1 - capProbeLen))
      const bCap = createKeepaliveBudget(SPEC_BEACON_MAX)
      const hCap = bCap.tryReserve(200) // rem = 65,336 < 65,536
      const exactCapRep = flushUnload(
        {
          apiKey: 'pk_c',
          host: 'https://ingest.test',
          env: { sendBeacon: () => true },
          budget: bCap,
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [exactCapEv],
        (ids) => ids.length,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP)] },
        true,
      )
      const overCapRep = flushUnload(
        {
          apiKey: 'pk_c',
          host: 'https://ingest.test',
          env: { sendBeacon: () => true },
          budget: bCap,
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [overCapEv],
        (ids) => ids.length,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP)] },
        true,
      )
      hCap?.()

      // Fetch fallback budget limit edges: lim > 65_536 caps at 65_536; lim <= 1 / NaN sets cap = 0; pending > cap clamps rem = 0
      const bigFetchB = createKeepaliveBudget(100_000)
      let bigFetchSentLen = 0
      const bigFetchRep = flushUnload(
        {
          apiKey: 'pk_c',
          host: 'https://ingest.test',
          env: {
            fetch: async (_u, init) => {
              bigFetchSentLen = utf8Len(init.body)
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          budget: bigFetchB,
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [exactCapEv, overCapEv],
        (ids) => ids.length,
        undefined,
        false,
      )
      // Fetch fallback exact limitBytes (52,428 B) single event: exceeds cap (52,427) -> kept=1, replay=1 (kills M58 lim-1 -> lim+1!)
      const exactKaEv = makeEvent(54, 1 + (SPEC_MAX_KEEPALIVE - capProbeLen))
      const exactKaFetchB = createKeepaliveBudget(SPEC_MAX_KEEPALIVE)
      const exactKaFetchRep = flushUnload(
        {
          apiKey: 'pk_c',
          host: 'https://ingest.test',
          env: {
            fetch: async () => ({ status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }),
          },
          budget: exactKaFetchB,
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [exactKaEv],
        (ids) => ids.length,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP)] },
        true,
      )
      await Promise.resolve()

      const lim1Rep = flushUnload(
        {
          apiKey: 'pk_l1',
          host: 'https://ingest.test',
          env: { fetch: async () => ({ status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }) },
          budget: createKeepaliveBudget(1),
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [smallEv],
        (ids) => ids.length,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP)] },
        true,
      )
      const overPendB = createKeepaliveBudget(100_000)
      const overPendH = overPendB.tryReserve(70_000) // pendingBytes > 65_536 -> rem = Math.max(0, 65536 - 70000) = 0
      const overPendRep = flushUnload(
        {
          apiKey: 'pk_op',
          host: 'https://ingest.test',
          env: { sendBeacon: () => true },
          budget: overPendB,
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [smallEv],
        (ids) => ids.length,
        undefined,
        false,
      )
      overPendH?.()

      // Exact 4 MiB single byteLength === 4,194,304 is KEPT (only > 4,194,304 is dropped)
      let exact4MbOk = true
      if (h.includeOver4Mb) {
        const probeLen = utf8Len(
          JSON.stringify({ api_key: 'pk_4', sent_at: '2023-11-14T22:13:20.000Z', batch: [makeEvent(51, 1).event] }),
        )
        const exact4MbEv = makeEvent(51, 1 + (SPEC_SERVER_MAX - probeLen))
        const exact4MbActualLen = utf8Len(
          JSON.stringify({ api_key: 'pk_4', sent_at: '2023-11-14T22:13:20.000Z', batch: [exact4MbEv.event] }),
        )
        const exact4MbRep = flushUnload(
          {
            apiKey: 'pk_4',
            host: 'https://ingest.test',
            env: { sendBeacon: () => true },
            budget: createKeepaliveBudget(),
            clock: new FakeClock(1_700_000_000_000),
          },
          () => [exact4MbEv],
          (ids) => ids.length,
          undefined,
          false,
        )
        exact4MbOk =
          exact4MbActualLen === SPEC_SERVER_MAX && exact4MbRep.kept === 1 && exact4MbRep.dropped === 0
      }

      // Wave 3 regressions: strict window.fetch receiver, query-string /batch?env=prod keepalive, #fragment unload host, non-finite budget cap
      let strictWinFetchThis: unknown
      let qsKeepaliveSeen: boolean | undefined
      const w3StrictWin: { fetch?: BinaryFetchLike } = {}
      w3StrictWin.fetch = async function (this: unknown, _url, init) {
        strictWinFetchThis = this
        qsKeepaliveSeen = init.keepalive
        return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
      }
      const wrappedWinFetch = wrapKeepaliveFetch(
        { window: w3StrictWin } as never,
        createKeepaliveBudget(),
        true,
      )
      await wrappedWinFetch?.('https://proxy.example.com/api/v1/batch?env=prod', {
        method: 'POST',
        headers: {},
        body: '{}',
      })
      const fragBeaconUrls: string[] = []
      flushUnload(
        {
          apiKey: 'pk_frag',
          host: 'https://proxy.example.com/ingest/?env=prod&api_key=old#section',
          env: {
            sendBeacon: (url) => {
              fragBeaconUrls.push(url)
              return true
            },
          },
          budget: createKeepaliveBudget(),
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [makeEvent(91, 50)],
        (ids) => ids.length,
        undefined,
        false,
      )
      const infBudget = createKeepaliveBudget(Number.POSITIVE_INFINITY)
      const infUnloadRep = flushUnload(
        {
          apiKey: 'pk_inf',
          host: 'https://ingest.test',
          env: {
            fetch: async () => ({ status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }),
          },
          budget: { limitBytes: Number.POSITIVE_INFINITY, pendingBytes: 0, tryReserve: () => () => {} },
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [makeEvent(92, 50)],
        (ids) => ids.length,
        undefined,
        false,
      )
      // Offline unload must leave both queues intact even if the browser would accept a beacon.
      let offNoBeaconFetches = 0
      let offNoBeaconAcks = 0
      let offNoBeaconReplayCalls = 0
      const offNoBeaconRep = flushUnload(
        {
          apiKey: 'pk_off_nb',
          host: 'https://ingest.test',
          online: false,
          env: {
            fetch: async () => {
              offNoBeaconFetches++
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          budget: createKeepaliveBudget(),
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [makeEvent(93, 50)],
        (ids) => {
          offNoBeaconAcks += ids.length
          return ids.length
        },
        {
          flushSyncForUnload: () => {
            offNoBeaconReplayCalls++
            return [new Uint8Array(SPEC_MIN_RTRP)]
          },
        },
        true,
      )
      const offNoBeaconEmptyQRep = flushUnload(
        {
          apiKey: 'pk_off_nb_empty',
          host: 'https://ingest.test',
          online: false,
          env: {
            fetch: async () => {
              offNoBeaconFetches++
              return { status: 202, ok: true, headers: { get: () => null }, json: async () => ({}) }
            },
          },
          budget: createKeepaliveBudget(),
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [],
        () => 0,
        {
          flushSyncForUnload: () => {
            offNoBeaconReplayCalls++
            return [new Uint8Array(SPEC_MIN_RTRP)]
          },
        },
        false,
      )
      let offlineBeaconCalls = 0
      const offWithBeaconRep = flushUnload(
        {
          apiKey: 'pk_off_b',
          host: 'https://ingest.test',
          online: false,
          env: { sendBeacon: () => { offlineBeaconCalls++; return true } },
          budget: createKeepaliveBudget(),
          clock: new FakeClock(1_700_000_000_000),
        },
        () => [makeEvent(94, 50)],
        (ids) => ids.length,
        { flushSyncForUnload: () => [new Uint8Array(SPEC_MIN_RTRP)] },
        true,
      )

      const wave3TransportOk =
        strictWinFetchThis === w3StrictWin &&
        qsKeepaliveSeen === true &&
        fragBeaconUrls[0] === 'https://proxy.example.com/ingest/api/v1/batch?env=prod&api_key=pk_frag' &&
        infBudget.limitBytes === 0 &&
        infBudget.tryReserve(1) === null &&
        infUnloadRep.analytics === 0 &&
        infUnloadRep.kept === 1 &&
        offNoBeaconFetches === 0 &&
        offNoBeaconAcks === 0 &&
        offNoBeaconReplayCalls === 0 &&
        offNoBeaconRep.analytics === 0 &&
        offNoBeaconRep.events === 0 &&
        offNoBeaconRep.replay === 0 &&
        offNoBeaconEmptyQRep.replay === 0 &&
        offlineBeaconCalls === 0 &&
        offWithBeaconRep.analytics === 0 &&
        offWithBeaconRep.events === 0 &&
        offWithBeaconRep.replay === 0

      const edgesOk =
        hostQueryOk &&
        defHostOk &&
        rep77.replay === 1 &&
        !calledAt76 &&
        repBreak.replay === 1 &&
        rbCalls === 2 &&
        repOver.replay === 0 &&
        exactRemRep.analytics === 1 &&
        exactRemRep.events === 1 &&
        exactCapRep.analytics === 0 &&
        exactCapRep.kept === 0 &&
        exactCapRep.replay === 0 &&
        overCapRep.kept === 1 &&
        overCapRep.replay === 1 &&
        bigFetchRep.analytics === 1 &&
        bigFetchRep.kept === 1 &&
        bigFetchSentLen === SPEC_BEACON_MAX &&
        exactKaFetchRep.analytics === 0 &&
        exactKaFetchRep.kept === 1 &&
        exactKaFetchRep.replay === 1 &&
        lim1Rep.analytics === 0 &&
        lim1Rep.kept === 1 &&
        lim1Rep.replay === 0 &&
        overPendRep.analytics === 0 &&
        exact4MbOk &&
        wave3TransportOk &&
        acked.length === report.events + report.dropped &&
        errors.length === report.dropped &&
        errors.every((e) => e.code === 'event_too_large' && e.message === 'event_too_large') &&
        replayArgsSeen.every((a) => a.isFinal === h.isFinal && a.maxBytes >= SPEC_MIN_RTRP)

      observe('result', {
        budgetOk:
          globalWorked &&
          budget.limitBytes === SPEC_MAX_KEEPALIVE &&
          rBad0 === null &&
          rBadNeg === null &&
          rBadFloat === null &&
          rBadNaN === null &&
          rBadExact === null &&
          rMaxOk !== null &&
          pendingAtPeak === SPEC_MAX_KEEPALIVE - 1 &&
          rOverflow === null &&
          pendingAfterRelease === 0 &&
          nanBudgetSafe &&
          kaChecksOk &&
          unloadBudgetReleasedClean,
        analyticsBeforeReplay,
        allUrlsClean,
        edgesOk,
        summary: {
          maxKeepalive: MAX_KEEPALIVE_BYTES,
          beaconMax: BEACON_MAX_BYTES,
          serverMax: SERVER_MAX_BODY_BYTES,
          minRtrp: MIN_RTRP_FRAME_BYTES,
          report,
        },
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'transport caps and unload report', crash, undefined) ?? pass
    const actual = getObs(trace, 'result') as
      | {
          budgetOk: boolean
          analyticsBeforeReplay: boolean
          allUrlsClean: boolean
          edgesOk: boolean
          summary: unknown
        }
      | undefined
    if (!actual) return differs('result', 'transport result present', actual, expected) ?? pass
    if (!actual.budgetOk) return differs('budgetOk', 'keepalive budget & receiver invariants', actual.budgetOk, true) ?? pass
    if (!actual.analyticsBeforeReplay) {
      return differs('analyticsBeforeReplay', 'analytics before replay priority', actual.analyticsBeforeReplay, true) ?? pass
    }
    if (!actual.allUrlsClean) return differs('allUrlsClean', 'CORS-simple text/plain & api_key query', actual.allUrlsClean, true) ?? pass
    if (!actual.edgesOk) return differs('edgesOk', 'flushUnload exact boundaries & query preservation', actual.edgesOk, true) ?? pass
    return differs('summary', 'transport caps and unload report', actual.summary, expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects replay sent before analytics',
      law: 'analytics before replay priority',
      history: { constructed: 'hol-oversized-head-still-flushes-trailing-small-events-before-replay' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), analyticsBeforeReplay: false } }
            : o,
        ),
    },
  ],
})
