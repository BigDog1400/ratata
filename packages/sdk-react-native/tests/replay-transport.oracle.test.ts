import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import {
  FakeClock,
  flushMicrotasks,
  getObs,
  makeTrackedRejectedPromise,
  makeValidRtrpBytes,
  SeededRng,
} from './test-helpers.js'
import {
  DEFAULT_MOBILE_REPLAY_MAX_QUEUED_BYTES,
  DEFAULT_MOBILE_REPLAY_MAX_QUEUED_CHUNKS,
  DEFAULT_MOBILE_REPLAY_REQUEST_TIMEOUT_MS,
  MobileReplayTransport,
  RTRP_CONTENT_TYPE,
  type MobileReplayChunkItem,
} from '../src/replay-transport.js'
import type { BinaryFetchLike, FetchResponseLike, RatataSdkError } from '../src/types.js'

interface TransportHistory {
  readonly responses: ReadonlyArray<'202' | '400' | '408' | '429' | '500' | 'network'>
  readonly startOffline: boolean
  readonly maxChunks: number
  readonly enqueueCount: number
  readonly duplicateEnqueue: boolean
}

const transportHistoryArb: fc.Arbitrary<TransportHistory> = fc.record({
  responses: fc.array(
    fc.constantFrom(
      '202' as const,
      '400' as const,
      '408' as const,
      '429' as const,
      '500' as const,
      'network' as const,
    ),
    { minLength: 1, maxLength: 5 },
  ),
  startOffline: fc.boolean(),
  maxChunks: fc.constantFrom(2, 5, DEFAULT_MOBILE_REPLAY_MAX_QUEUED_CHUNKS),
  enqueueCount: fc.constantFrom(1, 3),
  duplicateEnqueue: fc.boolean(),
})

function makeItem(seq: number): MobileReplayChunkItem {
  const bytes = makeValidRtrpBytes({ chunkSeq: seq })
  return {
    chunkId: `chunk_${seq}`,
    sessionId: '0195c000-0000-7000-8000-000000000001',
    windowId: '0195c000-0000-7000-8000-000000000002',
    chunkSeq: seq,
    bytes,
  }
}

oracleProperty({
  id: 'mobile-replay-transport-raw-binary-dedup-ack-and-retry-bounds',
  owns: ['src/replay-transport.ts'],
  law: {
    statement:
      'MobileReplayTransport transmits strictly raw Uint8Array bytes to POST /api/v1/replay/ingest with Content-Type: application/vnd.ratata.rtrp+bin, X-Ratata-Api-Key, and Idempotency-Key; deduplicates queued chunkIds; acks chunks on 2xx and permanent non-408/429 4xx; backs off with Retry-After and pauses at retryMaxAttempts on 408/429/5xx/network; enforces FIFO chunk/byte caps; and handles offline pause + concurrent flush re-drain.',
    authority: 'docs/protocol.md §4.1, SCOPE.md §2, DEAD_ENDS.md #5',
    limits: 'Uses injected BinaryFetchLike, FakeClock, and SeededRng.',
  },
  histories: {
    arbitrary: transportHistoryArb,
    runs: 20,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'sent-2xx-acked',
      'permanent-4xx-acked-and-dropped',
      'transient-retry-succeeded',
      'offline-fifo-evicted',
      'retry-paused-max-attempts',
    ],
    constructed: [
      {
        name: 'retry-429-retry-after-then-500-then-202',
        enters: ['sent-2xx-acked', 'transient-retry-succeeded'],
        build: () => ({
          responses: ['429' as const, '500' as const, '202' as const],
          startOffline: false,
          maxChunks: 5,
          enqueueCount: 1,
          duplicateEnqueue: true,
        }),
      },
      {
        name: 'permanent-400-dropped-and-acked',
        enters: ['permanent-4xx-acked-and-dropped'],
        build: () => ({
          responses: ['400' as const],
          startOffline: false,
          maxChunks: 5,
          enqueueCount: 1,
          duplicateEnqueue: false,
        }),
      },
      {
        name: 'offline-fifo-evicts-then-online-drains',
        enters: ['sent-2xx-acked', 'offline-fifo-evicted'],
        build: () => ({
          responses: ['202' as const],
          startOffline: true,
          maxChunks: 2,
          enqueueCount: 3,
          duplicateEnqueue: true,
        }),
      },
      {
        name: 'transient-exhausts-max-attempts-pause',
        enters: ['retry-paused-max-attempts'],
        build: () => ({
          responses: ['500' as const, '408' as const, 'network' as const],
          startOffline: false,
          maxChunks: 5,
          enqueueCount: 1,
          duplicateEnqueue: false,
        }),
      },
    ],
  },
  model: (h) => {
    let respIdx = 0
    let acked = 0
    let failures = 0
    let paused = false
    let remaining = Math.min(h.enqueueCount, h.maxChunks)
    if (!h.startOffline && h.enqueueCount > h.maxChunks) {
      const firstTag = h.responses[0]!
      respIdx = 1
      if (firstTag === '202' || firstTag === '400') {
        acked += 1
      } else {
        failures = 1
      }
    }
    while (remaining > 0 && !paused) {
      const tag = h.responses[Math.min(respIdx, h.responses.length - 1)]!
      respIdx += 1
      if (tag === '202' || tag === '400') {
        acked += 1
        remaining -= 1
        failures = 0
      } else {
        failures += 1
        if (failures >= 3) paused = true
      }
    }
    return {
      allHeadersValid: true,
      oversizedRejected: true,
      disposedRejected: true,
      dupOk: true,
      paused,
      ackedCount: acked,
      edgesOk: true,
    }
  },
  driver: async (h, observe) => {
    try {
      const clock = new FakeClock(10_000)
      const rng = new SeededRng(42)
      const sent: Array<{
        url: string
        method: string
        contentType: string
        apiKey: string
        idem: string
        isUint8Array: boolean
        tag: string
      }> = []
      const acked: string[] = []
      const errors: RatataSdkError[] = []
      let respIdx = 0
      let transport!: MobileReplayTransport

      const fetchFn: BinaryFetchLike = async (url, init) => {
        if (sent.length >= 25) {
          transport.dispose()
          throw new Error('transport_loop_guard')
        }
        const tag = h.responses[Math.min(respIdx, h.responses.length - 1)]!
        respIdx += 1
        sent.push({
          url,
          method: init.method,
          contentType: init.headers['Content-Type'] ?? '',
          apiKey: init.headers['X-Ratata-Api-Key'] ?? '',
          idem: init.headers['Idempotency-Key'] ?? '',
          isUint8Array: init.body instanceof Uint8Array,
          tag,
        })
        if (tag === 'network') throw new Error('offline_net')
        const status = Number(tag)
        return {
          ok: status >= 200 && status <= 299,
          status,
          headers: {
            get: (name: string) => (tag === '429' && name.toLowerCase() === 'retry-after' ? '2' : null),
          },
          async json() {
            return {}
          },
        }
      }

      transport = new MobileReplayTransport({
        apiKey: 'rat_pk_rn',
        host: 'https://ingest.example.com///',
        fetchFn,
        clock,
        rng,
        maxQueuedChunks: h.maxChunks,
        maxQueuedBytes: DEFAULT_MOBILE_REPLAY_MAX_QUEUED_BYTES,
        retryBaseDelayMs: 500,
        retryMaxDelayMs: 5_000,
        retryMaxAttempts: 3,
        requestTimeoutMs: 5_000,
        online: !h.startOffline,
        onAckChunk: (id) => acked.push(id),
        onError: (e) => errors.push(e),
      })

      let dupRejected = false
      let enqueueBoolExact = true
      for (let i = 0; i < h.enqueueCount; i++) {
        const item = makeItem(i)
        if (transport.enqueue(item) !== true) enqueueBoolExact = false
        if (h.duplicateEnqueue && i === 0 && h.startOffline) {
          dupRejected = transport.enqueue(item) === false
        }
      }
      if (h.startOffline && h.enqueueCount > h.maxChunks) {
        observe('reach', 'offline-fifo-evicted')
      }
      if (h.startOffline) {
        transport.setOnline(true)
      }

      for (let step = 0; step < 6; step++) {
        await flushMicrotasks(10)
        clock.advance(5_000)
      }
      await flushMicrotasks(10)

      const saw400 = sent.some((s) => s.tag === '400')
      const lastTag = sent[sent.length - 1]?.tag
      const dropErr = errors.find((e) => e.message === 'replay_chunk_dropped')
      const pauseErr = errors.find((e) => e.message === 'replay_retry_paused')
      if (acked.length > 0 && saw400) {
        observe('reach', 'permanent-4xx-acked-and-dropped')
      } else if (acked.length > 0) {
        observe('reach', 'sent-2xx-acked')
        if (sent.length > acked.length) observe('reach', 'transient-retry-succeeded')
      }
      if (transport.isRetryPaused) observe('reach', 'retry-paused-max-attempts')

      const isRetryPaused = transport.isRetryPaused
      const errPayloadsExact =
        (!dropErr || (dropErr.code === 'replay_error' && dropErr.status === 400)) &&
        (!saw400 || dropErr !== undefined) &&
        (!isRetryPaused ||
          (pauseErr !== undefined &&
            pauseErr.code === 'replay_error' &&
            pauseErr.message === 'replay_retry_paused' &&
            (lastTag === 'network' ? pauseErr.status === undefined : pauseErr.status === Number(lastTag))))

      transport.setOnline(false)
      const oversizedErrBefore = errors.length
      const oversizedRejected =
        transport.enqueue({
          ...makeItem(999),
          bytes: new Uint8Array(DEFAULT_MOBILE_REPLAY_MAX_QUEUED_BYTES + 1),
        }) === false
      const overErr = errors[oversizedErrBefore]
      const oversizedReported =
        overErr?.code === 'replay_error' && overErr.message === 'replay_chunk_exceeds_queue_cap'
      transport.dispose()
      const disposedRejected = transport.enqueue(makeItem(1000)) === false

      // Edge checks: byte cap eviction + re-enqueue evicted/acked chunkId + exact baseDelayMs(600) + maxRetryAfterMs(1500) + backoff + retryPaused status=500 + timer clear
      const eClock = new FakeClock(1_000)
      const eSent: Array<{ url: string; key: string; hasSignal: boolean }> = []
      const eErrors: RatataSdkError[] = []
      const itemA = makeItem(10)
      const itemB = makeItem(11)
      let eRespMode: '500' | '429_ra' | '202' = '500'
      let eT!: MobileReplayTransport
      eT = new MobileReplayTransport({
        clock: eClock,
        rng: { nextFloat: () => 0 },
        maxQueuedChunks: 10,
        maxQueuedBytes: itemA.bytes.byteLength,
        retryBaseDelayMs: 600,
        retryMaxDelayMs: 900,
        maxRetryAfterMs: 1_500,
        retryJitterRatio: 0.5,
        retryMaxAttempts: 3,
        abortControllerCtor: null,
        requestTimeoutMs: -10,
        online: false,
        onError: (err) => eErrors.push(err),
        fetchFn: async (url, init) => {
          if (eSent.length >= 25) {
            eT.dispose()
            throw new Error('edge_loop_guard')
          }
          eSent.push({
            url,
            key: init.headers['X-Ratata-Api-Key'] ?? '',
            hasSignal: init.signal !== undefined,
          })
          if (eRespMode === '429_ra') {
            return {
              ok: false,
              status: 429,
              headers: { get: (n) => (n === 'retry-after' ? '5' : null) },
              async json() { return {} },
            }
          }
          if (eRespMode === '500') {
            return { ok: false, status: 500, async json() { return {} } }
          }
          return { ok: true, status: 202, async json() { return {} } }
        },
      })
      const enqA1 = eT.enqueue(itemA)
      const enqB = eT.enqueue(itemB)
      const byteCapEvicted = eT.queuedChunks === 1 && eT.queuedBytes === itemB.bytes.byteLength
      const reEnqEvicted = eT.enqueue(itemA) === true
      eT.setEndpoint('rat_pk_new', 'https://alt.test')
      eT.setOnline(true)
      await flushMicrotasks(8)
      // Attempt 1 returned 500 -> exp = min(900, 600*1) = 600, jitter 0.5 @ rng=0 -> 300ms!
      // (If baseDelayMs defaulted to 1000 -> min(900,1000)*0.5 = 450ms!)
      const callsAfter1 = eSent.length
      eClock.advance(299)
      await flushMicrotasks(6)
      const notBeforeAttempt1 = eSent.length === callsAfter1
      await eT.flush(false)
      const respectedBackoff = eSent.length === callsAfter1
      eClock.advance(1)
      await flushMicrotasks(8)
      // Attempt 2 returned 500 -> exp = min(900, 600*2) = 900, jitter 0.5 @ rng=0 -> 450ms!
      // (If maxDelayMs defaulted to 30000 -> 1200*0.5 = 600ms; if jitter defaulted to 0.25 -> 900*0.75 = 675ms!)
      const callsAfter2 = eSent.length
      eClock.advance(449)
      await flushMicrotasks(6)
      const notBeforeBackoff = eSent.length === callsAfter2
      eRespMode = '500'
      eClock.advance(1)
      await flushMicrotasks(8)
      // Attempt 3 returned 500 -> failures === 3 -> retryPaused === true with status === 500!
      const pausedAtMax =
        eT.isRetryPaused === true &&
        eErrors.some((e) => e.message === 'replay_retry_paused' && e.status === 500)
      const callsWhilePaused = eSent.length
      const item19 = makeItem(19)
      eT.enqueue(item19)
      await flushMicrotasks(6)
      const enqueueWhilePausedSilent = eSent.length === callsWhilePaused
      await eT.flush(false)
      const flushIgnoredWhilePaused = eSent.length === callsWhilePaused
      // Check Retry-After clamping (Retry-After: 5 clamped to maxRetryAfterMs: 1500ms)
      eRespMode = '429_ra'
      eT.setOnline(true)
      await flushMicrotasks(8)
      const callsAfter429 = eSent.length
      eClock.advance(1_499)
      await flushMicrotasks(6)
      const notBeforeRetryAfter = notBeforeAttempt1 && eSent.length === callsAfter429
      eRespMode = '202'
      eClock.advance(1)
      await flushMicrotasks(10)
      const reEnqAcked = eT.enqueue(item19) === true
      await flushMicrotasks(8)
      eRespMode = '500'
      eT.enqueue(makeItem(12))
      await flushMicrotasks(8)
      const timerScheduled = eClock.pendingTimers() === 1
      eT.setOnline(false)
      const offlineClearedTimer = eClock.pendingTimers() === 0
      eT.setOnline(true)
      await flushMicrotasks(8)
      eRespMode = '202'
      await eT.flush(true)
      const forceFlushClearedTimer = eClock.pendingTimers() === 0
      eRespMode = '500'
      eT.enqueue(makeItem(13))
      await flushMicrotasks(8)
      eT.dispose()
      const disposeClearedTimer = eClock.pendingTimers() === 0

      // Timeout option boundaries: 0 -> 0 timers & hasSignal=true; Infinity & non-number -> fallback to 15000ms timer that actually fires at 15000ms!
      const tClock = new FakeClock(0)
      const t0Box = { hasSignal: false }
      const t0 = new MobileReplayTransport({
        clock: tClock,
        rng: new SeededRng(1),
        requestTimeoutMs: 0,
        fetchFn: (_u, init) => {
          t0Box.hasSignal = init.signal !== undefined
          return new Promise<FetchResponseLike>(() => {})
        },
      })
      t0.enqueue(makeItem(21))
      await flushMicrotasks(4)
      const zeroTimeoutNoTimer = tClock.pendingTimers() === 0 && t0Box.hasSignal
      t0.dispose()

      const tInf = new MobileReplayTransport({
        clock: tClock,
        rng: new SeededRng(1),
        requestTimeoutMs: Number.POSITIVE_INFINITY,
        retryMaxAttempts: 1,
        abortControllerCtor: null,
        fetchFn: () => new Promise<FetchResponseLike>(() => {}),
      })
      tInf.enqueue(makeItem(22))
      await flushMicrotasks(4)
      tClock.advance(14_999)
      await flushMicrotasks(4)
      const infNotEarly = !tInf.isRetryPaused
      tClock.advance(1)
      await flushMicrotasks(4)
      const infTimeoutTimerSet = infNotEarly && Boolean(tInf.isRetryPaused)
      tInf.dispose()

      const tStr = new MobileReplayTransport({
        clock: tClock,
        rng: new SeededRng(1),
        requestTimeoutMs: '100' as unknown as number,
        retryMaxAttempts: 1,
        abortControllerCtor: null,
        fetchFn: () => new Promise<FetchResponseLike>(() => {}),
      })
      tStr.enqueue(makeItem(23))
      await flushMicrotasks(4)
      tClock.advance(14_999)
      await flushMicrotasks(4)
      const strNotEarly = !tStr.isRetryPaused
      tClock.advance(1)
      await flushMicrotasks(4)
      const strTimeoutTimerSet = strNotEarly && Boolean(tStr.isRetryPaused)
      tStr.dispose()

      // globalThis.AbortController undefined fallback (typeof globalAbort === 'function')
      const gMut = globalThis as unknown as Record<string, unknown>
      const prevAbort = gMut['AbortController']
      const gBox = { noGlobalAbortSignal: false }
      try {
        gMut['AbortController'] = undefined
        const gT = new MobileReplayTransport({
          clock: tClock,
          rng: new SeededRng(1),
          requestTimeoutMs: 0,
          fetchFn: async (_u, init) => {
            gBox.noGlobalAbortSignal = init.signal === undefined
            return { ok: true, status: 202, async json() { return {} } }
          },
        })
        gT.enqueue(makeItem(24))
        await flushMicrotasks(6)
        gT.dispose()
      } finally {
        gMut['AbortController'] = prevAbort
      }
      const noGlobalAbortSignal = gBox.noGlobalAbortSignal

      // In-flight head eviction (#dropHead guard: this.#queue[0] === chunk is false when head was evicted!)
      const evClock = new FakeClock(0)
      const evResolvers: Array<(r: FetchResponseLike) => void> = []
      const evAcked: string[] = []
      const evT = new MobileReplayTransport({
        clock: evClock,
        rng: new SeededRng(2),
        maxQueuedChunks: 1,
        requestTimeoutMs: 0,
        onAckChunk: (id) => evAcked.push(id),
        fetchFn: () => new Promise<FetchResponseLike>((res) => { evResolvers.push(res) }),
      })
      evT.enqueue(makeItem(30))
      evT.enqueue(makeItem(31)) // evicts chunk_30 while chunk_30 is in flight!
      await flushMicrotasks(4)
      evResolvers.shift()!({ ok: true, status: 202, async json() { return {} } })
      await flushMicrotasks(4)
      // chunk_31 must NOT have been dropped by #dropHead(chunk_30)!
      const evHeadGuardOk = evResolvers.length === 1 && evT.queuedChunks === 1
      evResolvers.shift()!({ ok: true, status: 202, async json() { return {} } })
      await flushMicrotasks(4)
      const evBothAcked = evAcked.length === 2 && evT.queuedChunks === 0 && evT.queuedBytes === 0
      evT.dispose()

      observe('result', {
        allHeadersValid: sent.every(
          (s) =>
            s.url === 'https://ingest.example.com/api/v1/replay/ingest' &&
            s.method === 'POST' &&
            s.contentType === RTRP_CONTENT_TYPE &&
            s.apiKey === 'rat_pk_rn' &&
            s.idem.startsWith('0195c000-0000-7000-8000-000000000001:0195c000-0000-7000-8000-000000000002:') &&
            s.isUint8Array,
        ),
        oversizedRejected: oversizedRejected && oversizedReported,
        disposedRejected,
        dupOk: enqueueBoolExact && (!(h.duplicateEnqueue && h.startOffline) || dupRejected),
        paused: isRetryPaused,
        ackedCount: acked.length,
        edgesOk:
          errPayloadsExact &&
          enqA1 === true &&
          enqB === true &&
          byteCapEvicted &&
          reEnqEvicted &&
          notBeforeRetryAfter &&
          respectedBackoff &&
          notBeforeBackoff &&
          pausedAtMax &&
          enqueueWhilePausedSilent &&
          flushIgnoredWhilePaused &&
          reEnqAcked &&
          timerScheduled &&
          offlineClearedTimer &&
          forceFlushClearedTimer &&
          disposeClearedTimer &&
          zeroTimeoutNoTimer &&
          infTimeoutTimerSet &&
          strTimeoutTimerSet &&
          noGlobalAbortSignal &&
          evHeadGuardOk &&
          evBothAcked &&
          eSent[0]?.url === 'https://alt.test/api/v1/replay/ingest' &&
          eSent[0]?.key === 'rat_pk_new' &&
          eSent[0]?.hasSignal === false &&
          DEFAULT_MOBILE_REPLAY_REQUEST_TIMEOUT_MS === 15_000,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'mobile replay transport wire and retry invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'mobile replay transport wire and retry invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects invalid Content-Type header',
      law: 'mobile replay transport wire and retry invariants',
      history: { constructed: 'retry-429-retry-after-then-500-then-202' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), allHeadersValid: false } }
            : o,
        ),
    },
  ],
})

oracleProperty({
  id: 'mobile-replay-transport-concurrent-flush-redrain-and-request-timeout',
  owns: ['src/replay-transport.ts'],
  law: {
    statement:
      'Concurrent flush() calls share one in-flight loop, re-drain items enqueued mid-flight before settling, honor ignoreBackoff forceRetry once per fail without leaking across 2xx/4xx/offline, and abort hanging requests when requestTimeoutMs elapses.',
    authority: 'DEAD_ENDS.md #5 & SCOPE.md §2',
    limits: 'Uses deferred BinaryFetchLike and FakeClock.',
  },
  histories: {
    arbitrary: fc.record({
      forceRetryOnFirstFail: fc.boolean(),
      triggerTimeout: fc.boolean(),
      noFetch: fc.boolean(),
    }),
    runs: 15,
    fixedSeeds: [42, 909],
    bases: 1,
    states: ['concurrent-redrain-complete', 'request-timed-out', 'no-fetch-safe'],
    constructed: [
      {
        name: 'midflight-enqueue-and-force-retry',
        enters: ['concurrent-redrain-complete'],
        build: () => ({ forceRetryOnFirstFail: true, triggerTimeout: false, noFetch: false }),
      },
      {
        name: 'hanging-request-aborted-on-timeout',
        enters: ['request-timed-out'],
        build: () => ({ forceRetryOnFirstFail: false, triggerTimeout: true, noFetch: false }),
      },
      {
        name: 'missing-fetch-retries-safely',
        enters: ['no-fetch-safe'],
        build: () => ({ forceRetryOnFirstFail: false, triggerTimeout: false, noFetch: true }),
      },
    ],
  },
  model: (h) => ({
    ackedCount: h.noFetch ? 0 : h.triggerTimeout ? 0 : 2,
    aborted: !h.noFetch && h.triggerTimeout,
    midFlightGuardsOk: true,
  }),
  driver: async (h, observe) => {
    try {
      const clock = new FakeClock(20_000)
      const rng = new SeededRng(7)
      const acked: string[] = []
      const abortBox = { aborted: false, ctorCalls: 0 }
      let calls = 0
      const pendingResolvers: Array<(r: FetchResponseLike) => void> = []
      let transport!: MobileReplayTransport

      class FakeAbortController {
        signal = { aborted: false }
        constructor() {
          abortBox.ctorCalls += 1
        }
        abort(): void {
          this.signal.aborted = true
          abortBox.aborted = true
        }
      }

      const fetchFn: BinaryFetchLike | undefined = h.noFetch
        ? undefined
        : (_url, _init) => {
            if (++calls >= 20) {
              transport.dispose()
              return Promise.reject(new Error('concurrent_loop_guard'))
            }
            return new Promise<FetchResponseLike>((resolve) => {
              pendingResolvers.push(resolve)
            })
          }

      transport = new MobileReplayTransport({
        apiKey: 'rat_pk_c',
        host: 'http://localhost:8080',
        fetchFn,
        clock,
        rng,
        retryMaxAttempts: 2,
        requestTimeoutMs: h.triggerTimeout ? 1_000 : 0,
        abortControllerCtor: FakeAbortController,
        online: true,
        onAckChunk: (id) => acked.push(id),
      })

      transport.enqueue(makeItem(0))
      const p1 = transport.flush()
      if (!h.noFetch) await flushMicrotasks(4)

      let noFetchSkippedAbort = true
      if (h.noFetch) {
        await p1
        noFetchSkippedAbort = abortBox.ctorCalls === 0
        observe('reach', 'no-fetch-safe')
      } else if (h.triggerTimeout) {
        clock.advance(1_000)
        await p1
        if (abortBox.aborted) observe('reach', 'request-timed-out')
      } else {
        transport.enqueue(makeItem(1))
        const p2 = transport.flush(h.forceRetryOnFirstFail)
        const samePromise = p1 === p2
        if (h.forceRetryOnFirstFail) {
          pendingResolvers.shift()!({ ok: false, status: 500, async json() { return {} } })
          await flushMicrotasks(6)
          pendingResolvers.shift()!({ ok: true, status: 202, async json() { return {} } })
        } else {
          pendingResolvers.shift()!({ ok: true, status: 202, async json() { return {} } })
        }
        await flushMicrotasks(6)
        pendingResolvers.shift()!({ ok: true, status: 202, async json() { return {} } })
        await p1
        if (acked.length === 2 && samePromise) observe('reach', 'concurrent-redrain-complete')
      }

      transport.dispose()

      // 1) Explicit #again re-drain loop test: after #drain exits while-loop (empty queue) and before #inFlight clears, enqueue item61 on the microtask so for(;;) MUST run iteration 2!
      const aClock = new FakeClock(1_000)
      const aSent: string[] = []
      let aRes0!: (r: FetchResponseLike) => void
      let aT!: MobileReplayTransport
      aT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: aClock,
        rng: new SeededRng(1),
        requestTimeoutMs: 0,
        online: true,
        fetchFn: (_u, init) => {
          aSent.push(init.headers['Idempotency-Key'] ?? '')
          if (aSent.length === 1) {
            return new Promise<FetchResponseLike>((res) => { aRes0 = res })
          }
          return Promise.resolve({ ok: true, status: 202, async json() { return {} } })
        },
      })
      aT.enqueue(makeItem(60))
      const aFlushP = aT.flush()
      aRes0({ ok: true, status: 202, async json() { return {} } })
      // Microtask 1: #sendOne resolves; Microtask 2: #drain finishes while-loop and returns;
      // Enqueue item61 right after #drain exits while #inFlight is still running!
      await Promise.resolve()
      await Promise.resolve()
      aT.enqueue(makeItem(61))
      await aFlushP
      const againRedrainOk = aSent.length === 2 && aT.queuedChunks === 0
      aT.dispose()

      // 2) #forceRetry reset on 2xx, 4xx, retry + #again cleared on failure
      const makeForceCheck = async (firstStatus: 202 | 400 | 500): Promise<boolean> => {
        const fClock = new FakeClock(1_000)
        const fRes: Array<(r: FetchResponseLike) => void> = []
        let fCalls = 0
        const fT = new MobileReplayTransport({
          apiKey: 'k',
          host: 'http://localhost:8080',
          clock: fClock,
          rng: new SeededRng(2),
          retryMaxAttempts: 5,
          requestTimeoutMs: 0,
          fetchFn: () => {
            fCalls += 1
            return new Promise<FetchResponseLike>((res) => { fRes.push(res) })
          },
        })
        fT.enqueue(makeItem(70))
        if (firstStatus !== 500) fT.enqueue(makeItem(71))
        await flushMicrotasks(4)
        void fT.flush(true)
        fRes.shift()!({ ok: firstStatus === 202, status: firstStatus, async json() { return {} } })
        await flushMicrotasks(6)
        fRes.shift()!({ ok: false, status: 500, async json() { return {} } })
        await flushMicrotasks(6)
        const ok = fCalls === 2 && fClock.pendingTimers() === 1
        fT.dispose()
        return ok
      }
      const forceReset2xx = await makeForceCheck(202)
      const forceReset4xx = await makeForceCheck(400)
      const forceReset500 = await makeForceCheck(500)

      // 3) Mid-flight dispose aborts active request + clears reqTimer; mid-flight setOnline(false) clears #forceRetry and skips scheduling retry timer on 500!
      const mClock = new FakeClock(5_000)
      let mResolve!: (r: FetchResponseLike) => void
      let mAcked = 0
      const mAbortBox = { aborted: false }
      class MAbort {
        signal = { aborted: false }
        abort(): void {
          this.signal.aborted = true
          mAbortBox.aborted = true
        }
      }
      const mT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(3),
        requestTimeoutMs: 5_000,
        abortControllerCtor: MAbort,
        fetchFn: () => new Promise<FetchResponseLike>((res) => { mResolve = res }),
        onAckChunk: () => { mAcked += 1 },
      })
      mT.enqueue(makeItem(50))
      await flushMicrotasks(4)
      const hadReqTimer = mClock.pendingTimers() === 1
      mT.dispose()
      const disposeClearedReqAndAborted = mAbortBox.aborted && mClock.pendingTimers() === 0
      mResolve({ ok: true, status: 202, async json() { return {} } })
      await flushMicrotasks(4)

      let oResolve!: (r: FetchResponseLike) => void
      let oCalls = 0
      const oT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(4),
        retryMaxAttempts: 1,
        requestTimeoutMs: 0,
        fetchFn: () => {
          oCalls += 1
          return new Promise<FetchResponseLike>((res) => { oResolve = res })
        },
      })
      oT.enqueue(makeItem(51))
      await flushMicrotasks(4)
      void oT.flush(true)
      oT.setOnline(false)
      oResolve({ ok: false, status: 500, async json() { return {} } })
      await flushMicrotasks(6)
      const offlineClearedForceRetry = oT.isRetryPaused === true && mClock.pendingTimers() === 0 && oCalls === 1
      oT.dispose()

      // Mid-flight setOnline(false) with retryMaxAttempts: 3 reaches line 272 (`if (this.#online) this.#scheduleRetry`) with #online=false!
      let o2Resolve!: (r: FetchResponseLike) => void
      const o2T = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(6),
        retryMaxAttempts: 3,
        requestTimeoutMs: 0,
        fetchFn: () => new Promise<FetchResponseLike>((res) => { o2Resolve = res }),
      })
      o2T.enqueue(makeItem(52))
      await flushMicrotasks(4)
      o2T.setOnline(false)
      o2Resolve({ ok: false, status: 500, async json() { return {} } })
      await flushMicrotasks(6)
      const offlineSkippedRetryTimer = !o2T.isRetryPaused && mClock.pendingTimers() === 0
      o2T.dispose()

      // 4) #drain while(!disposed && online && queue.length > 0): offline flush must invoke fetchFn 0 times!
      let offCalls = 0
      const offT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(5),
        online: false,
        fetchFn: async () => {
          offCalls += 1
          return { ok: true, status: 202, async json() { return {} } }
        },
      })
      offT.enqueue(makeItem(80))
      await offT.flush(false)
      const offlineFlushNoSend = offCalls === 0 && offT.queuedChunks === 1
      offT.dispose()

      // 5) Request timeout with abortControllerCtor=null (kills controller?.abort() optional-chain mutant)
      const nT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(8),
        requestTimeoutMs: 500,
        abortControllerCtor: null,
        retryMaxAttempts: 1,
        fetchFn: () => new Promise<FetchResponseLike>(() => {}),
      })
      nT.enqueue(makeItem(81))
      await flushMicrotasks(4)
      mClock.advance(500)
      await flushMicrotasks(4)
      const nullAbortTimeoutPaused = nT.isRetryPaused === true
      nT.dispose()

      // 6) Zero-delay failure clears #again so concurrent enqueue does NOT synchronously retry before timer fires!
      let zCalls = 0
      let zRes!: (r: FetchResponseLike) => void
      const zT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(9),
        retryBaseDelayMs: 0,
        retryMaxDelayMs: 0,
        retryMaxAttempts: 5,
        requestTimeoutMs: 0,
        fetchFn: () => {
          zCalls += 1
          if (zCalls >= 10) {
            zT.dispose()
            return Promise.reject(new Error('z_loop'))
          }
          return new Promise<FetchResponseLike>((res) => { zRes = res })
        },
      })
      zT.enqueue(makeItem(82))
      await flushMicrotasks(4)
      zT.enqueue(makeItem(83)) // sets #again = true mid-flight!
      zRes({ ok: false, status: 500, async json() { return {} } })
      await flushMicrotasks(6)
      // #again MUST have been cleared on failure, so zCalls is STILL 1 until timer advances!
      const zeroDelayClearedAgain = zCalls === 1
      zT.dispose()

      // 7) Re-entrant flush() called synchronously inside fetchFn sees #inFlight already set (single in-flight loop) and #inFlight clears synchronously before promise settles!
      let reEntrantCalls = 0
      let reEntrantInnerP: Promise<void> | undefined
      let reEntrantT!: MobileReplayTransport
      reEntrantT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(10),
        requestTimeoutMs: 0,
        online: false,
        fetchFn: () => {
          reEntrantCalls += 1
          if (reEntrantCalls === 1) {
            reEntrantInnerP = reEntrantT.flush()
          }
          return Promise.resolve({ ok: true, status: 202, async json() { return {} } })
        },
      })
      reEntrantT.enqueue(makeItem(84))
      reEntrantT.setOnline(true)
      const reEntrantOuterP = reEntrantT.flush()
      await reEntrantOuterP
      reEntrantT.enqueue(makeItem(85))
      const afterSettleP = reEntrantT.flush()
      const freshPromiseAfterSettle = afterSettleP !== reEntrantOuterP
      await afterSettleP
      const reEntrantSafe =
        reEntrantInnerP !== undefined &&
        reEntrantInnerP === reEntrantOuterP &&
        reEntrantCalls === 2 &&
        freshPromiseAfterSettle &&
        reEntrantT.queuedChunks === 0
      reEntrantT.dispose()

      // 8) F4: Hostile sync-throwing onAckChunk & onError callbacks MUST NOT abort drain loop or escape!
      const hostileSent: string[] = []
      const hT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(11),
        requestTimeoutMs: 0,
        retryMaxAttempts: 1,
        fetchFn: async (_u, init) => {
          const idemp = init.headers['Idempotency-Key'] ?? ''
          hostileSent.push(idemp)
          if (hostileSent.length === 1) return { ok: true, status: 202, async json() { return {} } }
          if (hostileSent.length === 2) return { ok: false, status: 400, async json() { return {} } }
          return { ok: false, status: 500, async json() { return {} } }
        },
        onAckChunk: () => {
          throw new Error('ack_cb_boom')
        },
        onError: () => {
          throw new Error('err_cb_boom')
        },
      })
      const oversizedRejected = hT.enqueue({ ...makeItem(90), bytes: new Uint8Array(5_000_000) }) === false
      hT.enqueue(makeItem(91))
      hT.enqueue(makeItem(92))
      hT.enqueue(makeItem(93))
      await hT.flush()
      const hostileCallbacksSafe =
        oversizedRejected &&
        hostileSent.length === 3 &&
        hT.isRetryPaused === true &&
        hT.queuedChunks === 1
      hT.dispose()

      // 9) F4: #scheduleRetry clears any prior un-fired retry timer before scheduling a replacement!
      let fakeNow = 0
      const clearedRetryIds: number[] = []
      let nextTid = 1
      const jumpClock = {
        now: () => fakeNow,
        setTimeout: (_fn: () => void, _ms: number) => nextTid++,
        clearTimeout: (id: unknown) => {
          if (typeof id === 'number') clearedRetryIds.push(id)
        },
      }
      const rT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: jumpClock,
        rng: new SeededRng(12),
        retryBaseDelayMs: 1_000,
        retryMaxDelayMs: 10_000,
        retryJitterRatio: 0,
        retryMaxAttempts: 5,
        requestTimeoutMs: 0,
        fetchFn: async () => ({ ok: false, status: 503, async json() { return {} } }),
      })
      rT.enqueue(makeItem(94))
      await rT.flush()
      // Timer id 1 is pending for t=1000. Jump clock past nextRetryAt without firing timer 1, then flush(false) fails again!
      fakeNow = 5_000
      await rT.flush(false)
      const scheduleRetryClearedPrior = clearedRetryIds.includes(1)
      rT.dispose()

      // 10) G5: Async-rejecting onAckChunk & onError callbacks MUST attach .catch() (0 unhandledRejection)!
      const trackedAcks: Array<ReturnType<typeof makeTrackedRejectedPromise>> = []
      const trackedErrs: Array<ReturnType<typeof makeTrackedRejectedPromise>> = []
      let asyncCbCalls = 0
      const aCbT = new MobileReplayTransport({
        apiKey: 'k',
        host: 'http://localhost:8080',
        clock: mClock,
        rng: new SeededRng(13),
        requestTimeoutMs: 0,
        retryMaxAttempts: 1,
        fetchFn: async () => {
          asyncCbCalls += 1
          if (asyncCbCalls === 1) return { ok: true, status: 202, async json() { return {} } }
          return { ok: false, status: 400, async json() { return {} } }
        },
        onAckChunk: (() => {
          const p = makeTrackedRejectedPromise('async_ack_boom')
          trackedAcks.push(p)
          return p.promise
        }) as unknown as (id: string) => void,
        onError: (() => {
          const p = makeTrackedRejectedPromise('async_err_boom')
          trackedErrs.push(p)
          return p.promise
        }) as unknown as (err: RatataSdkError) => void,
      })
      aCbT.enqueue(makeItem(95))
      aCbT.enqueue(makeItem(96))
      await aCbT.flush()
      const asyncCallbacksHandled =
        trackedAcks.length === 2 &&
        trackedErrs.length === 1 &&
        trackedAcks.every((p) => p.isHandled()) &&
        trackedErrs.every((p) => p.isHandled())
      for (const p of [...trackedAcks, ...trackedErrs]) {
        if (!p.isHandled()) p.suppress()
      }
      aCbT.dispose()

      observe('result', {
        ackedCount: acked.length,
        aborted: abortBox.aborted,
        midFlightGuardsOk:
          noFetchSkippedAbort &&
          againRedrainOk &&
          forceReset2xx &&
          forceReset4xx &&
          forceReset500 &&
          hadReqTimer &&
          disposeClearedReqAndAborted &&
          mAcked === 0 &&
          offlineClearedForceRetry &&
          offlineSkippedRetryTimer &&
          offlineFlushNoSend &&
          nullAbortTimeoutPaused &&
          zeroDelayClearedAgain &&
          reEntrantSafe &&
          hostileCallbacksSafe &&
          scheduleRetryClearedPrior &&
          asyncCallbacksHandled,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'concurrent flush and timeout invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'concurrent flush and timeout invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects missed mid-flight chunk during concurrent flush',
      law: 'concurrent flush and timeout invariants',
      history: { constructed: 'midflight-enqueue-and-force-retry' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), ackedCount: 1 } }
            : o,
        ),
    },
  ],
})
