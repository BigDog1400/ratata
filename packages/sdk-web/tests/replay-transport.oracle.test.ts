import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { FakeClock, SeededRng } from './test-helpers.js'
import { encodeEventsWithSplittingSync, type EncodedWebChunk } from '../src/replay/chunker.js'
import {
  computeReplayRetryDelayMs,
  DEFAULT_MAX_QUEUED_BYTES,
  DEFAULT_MAX_QUEUED_CHUNKS,
  DEFAULT_REPLAY_MAX_RETRY_AFTER_MS,
  DEFAULT_REPLAY_REQUEST_TIMEOUT_MS,
  parseReplayRetryAfterMs,
  ReplayIngestTransport,
  RTRP_CONTENT_TYPE,
} from '../src/replay/transport.js'
import type { AbortControllerCtor, AbortSignalLike, BinaryFetchLike, FetchResponseLike, RatataSdkError } from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

interface ReplayTransportHistory {
  readonly responses: ReadonlyArray<'200' | '299' | '400' | '408' | '429' | '500' | '599' | 'network'>
  readonly startOffline: boolean
  readonly maxChunks: number
  readonly enqueueCount: number
}

const replayTransportHistoryArb: fc.Arbitrary<ReplayTransportHistory> = fc.record({
  responses: fc.array(
    fc.constantFrom(
      '200' as const,
      '299' as const,
      '400' as const,
      '408' as const,
      '429' as const,
      '500' as const,
      '599' as const,
      'network' as const,
    ),
    { minLength: 1, maxLength: 5 },
  ),
  startOffline: fc.boolean(),
  maxChunks: fc.constantFrom(2, 5, 20),
  enqueueCount: fc.constantFrom(1, 3),
})

function makeChunk(seq: number): EncodedWebChunk {
  return encodeEventsWithSplittingSync(
    {
      sessionId: '0195c000-0000-7000-8000-000000000001',
      windowId: '0195c000-0000-7000-8000-000000000011',
      chunkSeq: seq,
      isFinal: false,
      viewportW: 1280,
      viewportH: 720,
      densityX100: 100,
      orientation: 'landscape_left',
    },
    [{ type: 3, timestamp: 1_700_000_000_000 + seq * 100, data: { seq } }],
  )[0]!
}

oracleProperty({
  id: 'replay-ingest-transport-headers-retry-and-fifo-bounds',
  owns: ['src/replay/transport.ts'],
  law: {
    statement:
      'ReplayIngestTransport sends POST /api/v1/replay/ingest with exact Content-Type: application/vnd.ratata.rtrp+bin, X-Ratata-Api-Key, Idempotency-Key, and binary body; classifies 200-299 success, 408/429/500-599/network retryable, and other statuses permanent drop; honors Retry-After and bounded exponential backoff up to maxAttempts; enforces FIFO chunk and byte caps; auto-flushes on enqueue/online/timer; deduplicates concurrent flushes; and guards mid-flight offline/dispose/eviction.',
    authority: 'docs/protocol.md §4.1 & PROJECT.md Feature #14',
    limits: 'Uses injected BinaryFetchLike, FakeClock, and SeededRng.',
  },
  histories: {
    arbitrary: replayTransportHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'sent-2xx-ok',
      'permanent-4xx-dropped',
      'transient-retry-succeeded',
      'offline-queued-then-drained',
      'fifo-evicted-oldest',
      'retry-paused-at-max-attempts',
    ],
    constructed: [
      {
        name: 'retry-429-then-500-then-200',
        enters: ['transient-retry-succeeded'],
        build: () => ({
          responses: ['429' as const, '500' as const, '200' as const],
          startOffline: false,
          maxChunks: 5,
          enqueueCount: 1,
        }),
      },
      {
        name: 'permanent-400-dropped-immediately',
        enters: ['permanent-4xx-dropped'],
        build: () => ({
          responses: ['400' as const],
          startOffline: false,
          maxChunks: 5,
          enqueueCount: 1,
        }),
      },
      {
        name: 'offline-fifo-evicts-then-drains-online',
        enters: ['sent-2xx-ok', 'offline-queued-then-drained', 'fifo-evicted-oldest'],
        build: () => ({
          responses: ['299' as const],
          startOffline: true,
          maxChunks: 2,
          enqueueCount: 3,
        }),
      },
      {
        name: 'all-transient-hits-max-attempts-pause',
        enters: ['retry-paused-at-max-attempts'],
        build: () => ({
          responses: ['408' as const, '599' as const, 'network' as const],
          startOffline: false,
          maxChunks: 5,
          enqueueCount: 1,
        }),
      },
    ],
  },
  model: () => ({
    allHeadersExact: true,
    retryHelpersValid: true,
    edgeContractsOk: true,
    queueBounded: true,
  }),
  driver: async (h, observe) => {
    try {
      const clock = new FakeClock(1_700_000_000_000)
      const rng = new SeededRng(42)
      const errors: RatataSdkError[] = []
      const requests: Array<{
        url: string
        method: string
        ct?: string
        apiKey?: string
        idem?: string
        bodyValid: boolean
      }> = []
      let respIdx = 0

      let transport!: ReplayIngestTransport
      const fetchFn: BinaryFetchLike = async (url, init) => {
        if (requests.length >= 25) {
          transport.dispose()
          throw new Error('transport_loop_guard')
        }
        requests.push({
          url,
          method: init.method,
          ct: init.headers?.['Content-Type'],
          apiKey: init.headers?.['X-Ratata-Api-Key'],
          idem: init.headers?.['Idempotency-Key'],
          bodyValid: init.body instanceof Uint8Array && init.body.byteLength > 0,
        })
        const r = h.responses[Math.min(respIdx++, h.responses.length - 1)]!
        if (r === 'network') throw new Error('offline')
        const status = Number(r)
        return {
          status,
          ok: status >= 200 && status < 300,
          headers: { get: (name) => (name.toLowerCase() === 'retry-after' && status === 429 ? '1' : null) },
          text: async () => '',
          json: async () => ({}),
        }
      }

      transport = new ReplayIngestTransport({
        apiKey: 'rat_pk_replay',
        host: 'https://ingest.test///',
        fetchFn,
        clock,
        rng,
        maxQueuedChunks: h.maxChunks,
        retryMaxAttempts: 3,
        requestTimeoutMs: 0,
        online: !h.startOffline,
        onError: (e) => errors.push(e),
      })

      let maxObservedQueue = 0
      let enqueueAcceptedAll = true
      for (let i = 0; i < h.enqueueCount; i++) {
        const ok = transport.enqueue(makeChunk(i))
        if (!ok) enqueueAcceptedAll = false
        if (transport.queuedChunks > maxObservedQueue) maxObservedQueue = transport.queuedChunks
      }
      if (h.startOffline && h.enqueueCount > h.maxChunks && transport.queuedChunks === h.maxChunks) {
        observe('reach', 'fifo-evicted-oldest')
      }

      if (h.startOffline) {
        transport.setOnline(true)
        // Wait for auto-flush from setOnline(true) WITHOUT manually calling flush()!
        for (let k = 0; k < 6; k++) await Promise.resolve()
        if (requests.length > 0) observe('reach', 'offline-queued-then-drained')
      } else {
        await transport.flush()
        for (let step = 0; step < 4 && transport.queuedChunks > 0 && !transport.isRetryPaused; step++) {
          clock.advance(60_000)
          for (let k = 0; k < 6; k++) await Promise.resolve()
        }
      }

      if (transport.isRetryPaused) {
        const pauseErr = errors.find((e) => e.message === 'replay_retry_paused')
        if (pauseErr && pauseErr.code === 'replay_error') observe('reach', 'retry-paused-at-max-attempts')
      }

      const allHeadersExact = requests.every(
        (r) =>
          r.url === 'https://ingest.test/api/v1/replay/ingest' &&
          r.method === 'POST' &&
          r.ct === 'application/vnd.ratata.rtrp+bin' &&
          r.apiKey === 'rat_pk_replay' &&
          r.bodyValid &&
          typeof r.idem === 'string' &&
          r.idem.startsWith('0195c000-0000-7000-8000-000000000001:0195c000-0000-7000-8000-000000000011:'),
      )
      if ((h.responses[0] === '200' || h.responses[0] === '299') && requests.length > 0 && transport.queuedChunks === 0) {
        observe('reach', 'sent-2xx-ok')
      }
      if (h.responses[0] === '400') {
        const dropErr = errors.find((e) => e.message === 'replay_chunk_dropped' && e.status === 400)
        if (dropErr && dropErr.code === 'replay_error' && transport.queuedChunks === 0) {
          observe('reach', 'permanent-4xx-dropped')
        }
      }
      if (
        requests.length >= 2 &&
        transport.queuedChunks === 0 &&
        (h.responses.includes('200') || h.responses.includes('299'))
      ) {
        observe('reach', 'transient-retry-succeeded')
      }
      transport.dispose()

      // --- Exhaustive helper boundary tests ---
      const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0)
      const futureDate = new Date(nowMs + 10_000).toUTCString()
      const pastDate = new Date(nowMs - 5_000).toUTCString()
      const farFutureDate = new Date(nowMs + 999_000).toUTCString()

      const retryHelpersValid =
        RTRP_CONTENT_TYPE === 'application/vnd.ratata.rtrp+bin' &&
        DEFAULT_MAX_QUEUED_CHUNKS === 20 &&
        DEFAULT_MAX_QUEUED_BYTES === 2_097_152 &&
        DEFAULT_REPLAY_MAX_RETRY_AFTER_MS === 300_000 &&
        DEFAULT_REPLAY_REQUEST_TIMEOUT_MS === 15_000 &&
        parseReplayRetryAfterMs(null, nowMs) === undefined &&
        parseReplayRetryAfterMs(undefined, nowMs) === undefined &&
        parseReplayRetryAfterMs('   ', nowMs) === undefined &&
        parseReplayRetryAfterMs('0', nowMs) === 0 &&
        parseReplayRetryAfterMs('5', nowMs, 0) === 0 &&
        parseReplayRetryAfterMs('5', nowMs, 300_000) === 5_000 &&
        parseReplayRetryAfterMs('9999', nowMs, 300_000) === 300_000 &&
        parseReplayRetryAfterMs(futureDate, nowMs, 300_000) === 10_000 &&
        parseReplayRetryAfterMs(pastDate, nowMs, 300_000) === 0 &&
        parseReplayRetryAfterMs(farFutureDate, nowMs, 5_000) === 5_000 &&
        parseReplayRetryAfterMs(futureDate, Number.NaN, 300_000) === undefined &&
        parseReplayRetryAfterMs('not-a-date', nowMs) === undefined &&
        parseReplayRetryAfterMs('5', nowMs, -1) === 5_000 &&
        computeReplayRetryDelayMs(1, 1_000, 30_000, 0.25, 0.5, 123.9) === 123 &&
        computeReplayRetryDelayMs(1, 1_000, 30_000, 0.25, 0.5, -10) === 0 &&
        computeReplayRetryDelayMs(1, 1_000, 30_000, 0.25, 0.5, Number.NaN) === 875 &&
        computeReplayRetryDelayMs(1, 0, 5_000, 0, 0.5, undefined) === 0 &&
        computeReplayRetryDelayMs(1, 1_000, 0, 0, 0.5, undefined) === 0 &&
        computeReplayRetryDelayMs(1, Number.NaN, 5_000, 0, 0.5, undefined) === 1_000 &&
        computeReplayRetryDelayMs(1, -10, -10, Number.NaN, 0.5, undefined) === 875 &&
        computeReplayRetryDelayMs(2, 1_000, 30_000, 0.25, 0, undefined) === 1_500 &&
        computeReplayRetryDelayMs(2, 1_000, 30_000, 0.25, 1, undefined) === 2_000 &&
        computeReplayRetryDelayMs(10, 1_000, 5_000, 0, 0.5, undefined) === 5_000

      // --- Exhaustive transport edge contracts ---
      const c1 = makeChunk(1)
      const c2 = makeChunk(2)

      // Edge A: status boundaries (199 drop, 200 ok, 299 ok, 300 drop, 408 retry, 429 retry w/ Retry-After, 499 drop, 500 retry, 599 retry, 600 drop) + response with undefined headers
      const statusChecks: boolean[] = []
      for (const [st, expected] of [
        [199, 'drop'],
        [200, 'ok'],
        [299, 'ok'],
        [300, 'drop'],
        [408, 'retry'],
        [429, 'retry'],
        [499, 'drop'],
        [500, 'retry'],
        [599, 'retry'],
        [600, 'drop'],
      ] as const) {
        const sErrors: RatataSdkError[] = []
        const sClock = new FakeClock(1_000)
        let sCalls = 0
        let sT!: ReplayIngestTransport
        sT = new ReplayIngestTransport({
          apiKey: 'ks',
          host: 'https://s.test',
          clock: sClock,
          rng: new SeededRng(1),
          retryMaxAttempts: 1,
          onError: (e) => sErrors.push(e),
          fetchFn: async () => {
            if (++sCalls > 5) {
              sT.dispose()
              return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
            }
            return {
              status: st,
              ok: st >= 200 && st <= 299,
              headers: st === 200 ? undefined : { get: () => null },
              text: async () => '',
              json: async () => ({}),
            } as unknown as FetchResponseLike
          },
        })
        sT.enqueue(c1)
        for (let k = 0; k < 4; k++) await Promise.resolve()
        if (expected === 'ok') statusChecks.push(sT.queuedChunks === 0 && sErrors.length === 0)
        else if (expected === 'drop') {
          statusChecks.push(
            sT.queuedChunks === 0 &&
              sErrors.length === 1 &&
              sErrors[0]!.code === 'replay_error' &&
              sErrors[0]!.message === 'replay_chunk_dropped' &&
              sErrors[0]!.status === st,
          )
        } else {
          statusChecks.push(
            sT.queuedChunks === 1 &&
              sT.isRetryPaused &&
              sErrors.length === 1 &&
              sErrors[0]!.code === 'replay_error' &&
              sErrors[0]!.message === 'replay_retry_paused' &&
              sErrors[0]!.status === st,
          )
        }
        sT.dispose()
      }
      const allStatusBoundariesOk = statusChecks.every(Boolean)

      // Edge B: Retry-After header actually governs backoff timing AND default retry options (base=1000, max=30000, maxRetryAfter=300000, jitter=0.25) AND custom retry options
      const raClock = new FakeClock(10_000)
      let raCalls = 0
      let raT!: ReplayIngestTransport
      raT = new ReplayIngestTransport({
        apiKey: 'kra',
        host: 'https://ra.test',
        clock: raClock,
        rng: { nextFloat: () => 0.5, fillBytes: () => {} },
        fetchFn: async () => {
          raCalls++
          if (raCalls > 8) {
            raT.dispose()
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          if (raCalls === 1) {
            return {
              status: 429,
              ok: false,
              headers: { get: (n) => (n.toLowerCase() === 'retry-after' ? '4' : null) },
              text: async () => '',
              json: async () => ({}),
            }
          }
          if (raCalls === 2) {
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      // Enqueue auto-flushes WITHOUT explicit flush()!
      raT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const raAfter1 = raCalls === 1
      // At +3_999ms wait > 0 -> must NOT send yet!
      raClock.advance(3_999)
      await raT.flush()
      const raStillWaiting = raCalls === 1
      // At +4_000ms exact -> timer fires and sends attempt 2 (gets 500 -> default base=1000, attempt 2 exp=2000, jitter 0.25 at 0.5 -> 1750ms)!
      raClock.advance(1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const raFiredAt4s = raCalls === 2
      // Verify default baseDelay=1000/jitter=0.25 produced delay 1750ms (not yet at 1749ms, fires at 1750ms!)
      raClock.advance(1_749)
      await raT.flush()
      const defaultBackoffHeld = raCalls === 2
      raClock.advance(1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const defaultBackoffFired = raCalls === 3 && raT.queuedChunks === 0
      raT.dispose()

      // Verify custom retryBaseDelayMs, retryMaxDelayMs, maxRetryAfterMs, retryJitterRatio are respected (kills ?? -> &&)
      const custClock = new FakeClock(0)
      let custCalls = 0
      let custT!: ReplayIngestTransport
      custT = new ReplayIngestTransport({
        apiKey: 'kc',
        host: 'https://c.test',
        clock: custClock,
        rng: { nextFloat: () => 0, fillBytes: () => {} },
        retryBaseDelayMs: 500,
        retryMaxDelayMs: 600,
        maxRetryAfterMs: 1_200,
        retryJitterRatio: 0.5,
        fetchFn: async () => {
          custCalls++
          if (custCalls > 10) {
            custT.dispose()
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          if (custCalls === 1) {
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          if (custCalls === 2) {
            return { status: 429, ok: false, headers: { get: () => '99' }, text: async () => '', json: async () => ({}) }
          }
          if (custCalls === 3) {
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      custT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      // Attempt 1 (500): base=500, jitter=0.5, rng=0 -> exact 250ms (distinguishes BOTH base=500 vs 1000 AND jitter=0.5 vs 0.25!)
      custClock.advance(249)
      await custT.flush()
      const custBaseHeld = custCalls === 1
      custClock.advance(1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const custBaseFired = custCalls === 2
      // Attempt 2 (429 '99'): capped to custom maxRetryAfterMs = 1_200
      custClock.advance(1_200)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const custRaCapOk = custCalls === 3
      // Attempt 3 (500): exp=500*4=2000 capped to custom maxDelay=600, jitter=0.5, rng=0 -> exact 300ms!
      custClock.advance(299)
      await custT.flush()
      const custMaxHeld = custCalls === 3
      custClock.advance(1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const custMaxFired = custCalls === 4 && custT.queuedChunks === 0
      custT.dispose()

      // Edge C: Exact 1-chunk maxQueuedBytes (size === maxBytes accepted and NOT evicted!), offline flush() no-op, oversized chunk error, setEndpoint, setOnline(true) auto-drain
      const edgeErrors: RatataSdkError[] = []
      const edgeUrls: string[] = []
      const exact1T = new ReplayIngestTransport({
        apiKey: 'k_ex1',
        host: 'https://ex1.test',
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        maxQueuedChunks: 5,
        maxQueuedBytes: c1.bytes.byteLength,
        online: false,
        fetchFn: async (url) => {
          edgeUrls.push(url)
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
        onError: (e) => edgeErrors.push(e),
      })
      const exact1Accepted = exact1T.enqueue(c1) === true && exact1T.queuedChunks === 1 && exact1T.queuedBytes === c1.bytes.byteLength
      // Offline flush() MUST NOT fetch (kills !disposed && online && queue.length > 0 -> ||)!
      const offlineFlushP = exact1T.flush()
      const flushReturnsPromise = offlineFlushP instanceof Promise
      await offlineFlushP
      const offlineFlushNoFetch = edgeUrls.length === 0
      exact1T.dispose()

      let defT!: ReplayIngestTransport
      defT = new ReplayIngestTransport({
        apiKey: 'k_init',
        host: 'https://old.test/',
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        maxQueuedChunks: 2,
        maxQueuedBytes: Math.max(c1.bytes.byteLength, c2.bytes.byteLength) * 2,
        online: false,
        fetchFn: async (url) => {
          edgeUrls.push(url)
          if (edgeUrls.length > 8) {
            defT.dispose()
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
        onError: (e) => edgeErrors.push(e),
      })
      defT.setEndpoint('k_new', 'https://new.test///')
      const tooBig: EncodedWebChunk = { ...c1, bytes: new Uint8Array(c1.bytes.byteLength * 3) }
      const rejectedTooBig = defT.enqueue(tooBig) === false
      defT.enqueue(c1)
      defT.enqueue(c2)
      const exactCapKeptBoth = defT.queuedChunks === 2 && defT.queuedBytes === c1.bytes.byteLength + c2.bytes.byteLength
      defT.setOnline(true)
      for (let k = 0; k < 6; k++) await Promise.resolve()
      const setOnlineDrained = defT.queuedChunks === 0 && edgeUrls.length === 2 && edgeUrls[0] === 'https://new.test/api/v1/replay/ingest'
      defT.setOnline(true)
      const emptyOnlineNoFetch = edgeUrls.length === 2
      defT.dispose()
      const disposedRejects = defT.enqueue(c1) === false

      // Edge D: FIFO eviction while head chunk is IN-FLIGHT (#dropHead must NOT drop the new head c2!) + retryPaused guard + flush(true) unpauses & clears timer + setOnline(false) clears timer & preserves retryPaused
      let relEvict: (() => void) | undefined
      let evCalls = 0
      const evClock = new FakeClock(1_000)
      let evT!: ReplayIngestTransport
      evT = new ReplayIngestTransport({
        apiKey: 'ke',
        host: 'https://e.test',
        clock: evClock,
        rng: new SeededRng(1),
        maxQueuedChunks: 1,
        fetchFn: async () => {
          if (++evCalls > 8) evT.dispose()
          if (!relEvict) {
            await new Promise<void>((r) => {
              relEvict = r
            })
            return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      evT.enqueue(c1)
      const inFlightP1 = evT.flush()
      const inFlightP2 = evT.flush()
      const dedupSamePromise = inFlightP1 === inFlightP2
      evT.enqueue(c2)
      relEvict!()
      await inFlightP1
      const dropHeadKeptNewHead = evT.queuedChunks === 1 && evClock.pendingTimers() === 1
      // setOnline(false) MUST clear pending timer AND return early without unpausing!
      evT.setOnline(false)
      const setOnlineFalseClearedTimer = evClock.pendingTimers() === 0
      evT.dispose()

      // Pause at maxAttempts=1 -> flush() (false) MUST stay paused without fetching; setOnline(false) MUST NOT unpause; flush(true) MUST unpause & drain!
      let pCalls = 0
      const pClock = new FakeClock(1_000)
      let pT!: ReplayIngestTransport
      pT = new ReplayIngestTransport({
        apiKey: 'kp',
        host: 'https://p.test',
        clock: pClock,
        rng: new SeededRng(1),
        retryMaxAttempts: 1,
        fetchFn: async () => {
          pCalls++
          if (pCalls > 6) pT.dispose()
          return pCalls === 1 || pCalls > 6
            ? { status: 503, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
            : { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      pT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const pausedAt1 = pT.isRetryPaused && pCalls === 1
      await pT.flush() // ignoreBackoff=false -> MUST return early without fetching (kills L186 retryPaused -> false!)
      const flushFalseStayedPaused = pCalls === 1 && pT.isRetryPaused
      pT.setOnline(false)
      const offlineKeptPaused = pT.isRetryPaused // kills L169 !online -> false (which would clear retryPaused!)
      pT.setOnline(true)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const onlineUnpaused = !pT.isRetryPaused && pT.queuedChunks === 0 && pCalls === 2
      // Now test flush(true) specifically unpausing retryPaused AND clearing timer
      pCalls = 0
      pT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const pausedAgain = pT.isRetryPaused
      await pT.flush(true) // kills L155 this.#retryPaused = false -> true!
      const flushTrueUnpaused = pausedAgain && !pT.isRetryPaused && pT.queuedChunks === 0
      pT.dispose()

      let relUnpause: (() => void) | undefined
      const flClock = new FakeClock(1_000)
      let flCount = 0
      let flSignalSeen: AbortSignalLike | undefined
      let flT!: ReplayIngestTransport
      flT = new ReplayIngestTransport({
        apiKey: 'kfl',
        host: 'https://fl.test',
        clock: flClock,
        rng: new SeededRng(1),
        retryBaseDelayMs: 5_000,
        retryJitterRatio: 0,
        requestTimeoutMs: 0,
        fetchFn: async (_url, init) => {
          flSignalSeen = init.signal
          flCount++
          if (flCount > 6) flT.dispose()
          if (flCount === 1 || flCount > 6) {
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          if (flCount === 2) {
            await new Promise<void>((r) => {
              relUnpause = r
            })
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      flT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const timerBeforeFlushTrue = flClock.pendingTimers() === 1
      const fpTrue = flT.flush(true)
      const timerClearedByFlushTrue = flClock.pendingTimers() === 0 && flSignalSeen !== undefined
      relUnpause?.()
      await fpTrue
      flT.dispose()

      // Mid-flight setOnline(false) -> failing response must NOT schedule retry timer
      let relOff: (() => void) | undefined
      let offCalls = 0
      const offClock = new FakeClock(1_000)
      let offT!: ReplayIngestTransport
      offT = new ReplayIngestTransport({
        apiKey: 'ko',
        host: 'https://o.test',
        clock: offClock,
        rng: new SeededRng(1),
        fetchFn: async () => {
          if (++offCalls === 1) {
            await new Promise<void>((r) => {
              relOff = r
            })
          }
          if (offCalls > 5) offT.dispose()
          return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      offT.enqueue(c1)
      const offP = offT.flush()
      offT.setOnline(false)
      relOff?.()
      await offP
      const offlineMidFlightNoTimer = offClock.pendingTimers() === 0
      offT.dispose()

      // Edge E: mid-flight dispose aborts active AbortController once & clears reqTimer + completed request does not abort on dispose
      let dispAbortCount = 0
      const makeTrackingAbortCtor = (onAbort: () => void): AbortControllerCtor =>
        class {
          readonly signal: { aborted: boolean } = { aborted: false }
          abort(): void {
            this.signal.aborted = true
            onAbort()
          }
        }
      let relDisp: (() => void) | undefined
      let dispCalls = 0
      const dispClock = new FakeClock(1_000)
      let dispT!: ReplayIngestTransport
      dispT = new ReplayIngestTransport({
        apiKey: 'kd',
        host: 'https://d.test',
        clock: dispClock,
        rng: new SeededRng(1),
        abortControllerCtor: makeTrackingAbortCtor(() => {
          dispAbortCount++
        }),
        fetchFn: async () => {
          if (++dispCalls === 1) {
            await new Promise<void>((r) => {
              relDisp = r
            })
          }
          if (dispCalls > 5) dispT.dispose()
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      dispT.enqueue(c1)
      const dp = dispT.flush()
      dispT.dispose()
      dispT.dispose()
      const midFlightDisposeAbortedOnce = dispAbortCount === 1 && dispClock.pendingTimers() === 0
      relDisp?.()
      await dp
      const midFlightDisposeOk = dispT.queuedChunks === 1 && midFlightDisposeAbortedOnce

      // W3-4: requestTimeoutMs: 0 STILL creates AbortController & attaches init.signal (with 0 timeout timers) so dispose() aborts in-flight fetch!
      let zeroToAborts = 0
      let zeroToSawSignal = false
      let zeroToSig: AbortSignalLike | undefined
      let relZeroTo: (() => void) | undefined
      let zeroToCalls = 0
      const zeroToClock = new FakeClock(1_000)
      let zeroToT!: ReplayIngestTransport
      zeroToT = new ReplayIngestTransport({
        apiKey: 'kz0',
        host: 'https://z0.test',
        clock: zeroToClock,
        rng: new SeededRng(1),
        requestTimeoutMs: 0,
        abortControllerCtor: makeTrackingAbortCtor(() => {
          zeroToAborts++
        }),
        fetchFn: async (_url, init) => {
          if (init.signal) {
            zeroToSawSignal = true
            zeroToSig = init.signal
          }
          if (++zeroToCalls === 1) {
            await new Promise<void>((r) => {
              relZeroTo = r
            })
          }
          if (zeroToCalls > 5) zeroToT.dispose()
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      zeroToT.enqueue(c1)
      const zeroToP = zeroToT.flush()
      const zeroToNoTimer = zeroToClock.pendingTimers() === 0
      zeroToT.dispose()
      relZeroTo?.()
      await zeroToP
      const disposeAbortsZeroTimeoutOk =
        zeroToSawSignal && zeroToNoTimer && zeroToAborts === 1 && zeroToSig?.aborted === true

      let doneAbortCount = 0
      let doneCalls = 0
      let doneT!: ReplayIngestTransport
      doneT = new ReplayIngestTransport({
        apiKey: 'kdone',
        host: 'https://done.test',
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        abortControllerCtor: makeTrackingAbortCtor(() => {
          doneAbortCount++
        }),
        fetchFn: async () => {
          if (++doneCalls > 5) {
            doneT.dispose()
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      doneT.enqueue(c1)
      await doneT.flush()
      doneT.dispose()
      const completedNoAbortOnDispose = doneAbortCount === 0 && doneCalls === 1

      // Default globalThis.AbortController (when abortControllerCtor omitted) MUST attach init.signal (kills typeof AbortController === 'function' -> !==!)
      let defAbortSigSeen = false
      let defAbortCalls = 0
      let defAbortT!: ReplayIngestTransport
      defAbortT = new ReplayIngestTransport({
        apiKey: 'kdefa',
        host: 'https://defa.test',
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        fetchFn: async (_url, init) => {
          defAbortSigSeen = init.signal !== undefined
          if (++defAbortCalls > 5) {
            defAbortT.dispose()
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      defAbortT.enqueue(c1)
      await defAbortT.flush()
      defAbortT.dispose()
      const defaultAbortSignalAttached = defAbortSigSeen && defAbortCalls === 1

      // Missing fetchFn must NOT schedule requestTimeoutMs AND must NOT construct AbortController (kills !fetchFn -> false!)
      const nfClock = new FakeClock(1_000)
      const nfDelays: number[] = []
      let nfAbortConstructed = 0
      const nfSpyClock = {
        now: () => nfClock.now(),
        setTimeout: (fn: () => void, ms: number) => {
          nfDelays.push(ms)
          return nfClock.setTimeout(fn, ms)
        },
        clearTimeout: (handle: unknown) => nfClock.clearTimeout(handle),
      }
      const nfAbortCtor: AbortControllerCtor = class {
        readonly signal: AbortSignalLike = { aborted: false }
        constructor() {
          nfAbortConstructed++
        }
        abort(): void {}
      }
      const nfT = new ReplayIngestTransport({
        apiKey: 'knf',
        host: 'https://nf.test',
        clock: nfSpyClock,
        rng: new SeededRng(1),
        requestTimeoutMs: 5_000,
        abortControllerCtor: nfAbortCtor,
      })
      nfT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const nfOk = nfClock.pendingTimers() === 1 && !nfDelays.includes(5_000) && nfAbortConstructed === 0
      nfT.dispose()
      const nfDisposedOk = nfClock.pendingTimers() === 0

      // Edge F: buildReplayIngestUrl query-string & optional apiKey/host + detached fetchFn receiver check
      const qsReqs: Array<{ url: string; key: string; thisRef: unknown }> = []
      let qsT!: ReplayIngestTransport
      const qsFetch: BinaryFetchLike = async function (this: unknown, url, init) {
        if (qsReqs.length > 8) {
          qsT.dispose()
          return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        }
        qsReqs.push({ url, key: init.headers['X-Ratata-Api-Key'] ?? '', thisRef: this })
        return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
      }
      qsT = new ReplayIngestTransport({ clock: new FakeClock(1_000), rng: new SeededRng(1), fetchFn: qsFetch })
      qsT.enqueue(c1)
      await qsT.flush()
      qsT.setEndpoint('k_qs', 'https://proxy.example.com/ingest/?env=prod#frag')
      qsT.enqueue(c1)
      await qsT.flush()
      qsT.setEndpoint('k_q0', '?env=prod#frag2')
      qsT.enqueue(c1)
      await qsT.flush()
      qsT.dispose()
      const qsAndDetachedOk =
        qsReqs.length === 3 &&
        qsReqs[0]!.url === '/api/v1/replay/ingest' &&
        qsReqs[0]!.key === '' &&
        qsReqs[0]!.thisRef !== qsT &&
        qsReqs[1]!.url === 'https://proxy.example.com/ingest/api/v1/replay/ingest?env=prod' &&
        qsReqs[1]!.key === 'k_qs' &&
        qsReqs[2]!.url === '/api/v1/replay/ingest?env=prod' &&
        qsReqs[2]!.key === 'k_q0'

      // Edge G: Request timeout boundaries (default 15_000, negative/Inf fallback, floor, abortControllerCtor: null, missing globalThis.AbortController)
      const toClock = new FakeClock(1_000)
      let toAborts = 0
      let toCalls = 0
      let toSawSignal = false
      let toT!: ReplayIngestTransport
      toT = new ReplayIngestTransport({
        apiKey: 'kto',
        host: 'https://to.test',
        clock: toClock,
        rng: { nextFloat: () => 0, fillBytes: () => {} },
        retryBaseDelayMs: 2_000,
        retryJitterRatio: 0,
        abortControllerCtor: makeTrackingAbortCtor(() => {
          toAborts++
        }),
        fetchFn: (_url, init) => {
          toCalls++
          if (init.signal) toSawSignal = true
          if (toCalls > 8) toT.dispose()
          if (toCalls === 1) return new Promise<FetchResponseLike>(() => {})
          return Promise.resolve({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) })
        },
      })
      toT.enqueue(c1)
      toClock.advance(14_999)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const toNotYet = toAborts === 0 && toCalls === 1 && toT.queuedChunks === 1
      toClock.advance(1)
      for (let k = 0; k < 6; k++) await Promise.resolve()
      const toFiredAt15s = toAborts === 1 && toSawSignal && toT.queuedChunks === 1
      toClock.advance(2_000)
      for (let k = 0; k < 6; k++) await Promise.resolve()
      const toRetriedOk = toCalls === 2 && toT.queuedChunks === 0
      toT.dispose()

      const toNegClock = new FakeClock(0)
      let toNegTimedOut = false
      const toNegT = new ReplayIngestTransport({
        clock: toNegClock,
        rng: new SeededRng(1),
        requestTimeoutMs: -1,
        abortControllerCtor: null,
        fetchFn: (_url, init) => {
          if (init.signal !== undefined) throw new Error('unexpected_signal')
          return new Promise<FetchResponseLike>(() => {})
        },
      })
      toNegT.enqueue(c1)
      toNegClock.advance(14_999)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const negNotYet = toNegClock.pendingTimers() === 1
      toNegClock.advance(1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      toNegTimedOut = toNegClock.pendingTimers() === 1 && toNegClock.now() === 15_000
      toNegT.dispose()

      const toFloorClock = new FakeClock(0)
      let floorSig: AbortSignalLike | undefined
      const origAbort = globalThis.AbortController
      let noGlobalAbortOk = false
      try {
        ;(globalThis as { AbortController?: unknown }).AbortController = undefined
        const toFloorT = new ReplayIngestTransport({
          clock: toFloorClock,
          rng: new SeededRng(1),
          requestTimeoutMs: 123.9,
          retryMaxAttempts: 1,
          fetchFn: (_url, init) => {
            floorSig = init.signal
            return new Promise<FetchResponseLike>(() => {})
          },
        })
        toFloorT.enqueue(c1)
        toFloorClock.advance(122)
        for (let k = 0; k < 4; k++) await Promise.resolve()
        const floorHeld = !toFloorT.isRetryPaused
        toFloorClock.advance(1)
        for (let k = 0; k < 4; k++) await Promise.resolve()
        noGlobalAbortOk = floorHeld && toFloorT.isRetryPaused && floorSig === undefined
        toFloorT.dispose()
      } finally {
        ;(globalThis as { AbortController?: unknown }).AbortController = origAbort
      }
      const toInfClock = new FakeClock(0)
      const toInfT = new ReplayIngestTransport({
        clock: toInfClock,
        rng: new SeededRng(1),
        requestTimeoutMs: Number.POSITIVE_INFINITY,
        retryMaxAttempts: 1,
        fetchFn: () => new Promise<FetchResponseLike>(() => {}),
      })
      toInfT.enqueue(c1)
      toInfClock.advance(14_999)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const infHeld = !toInfT.isRetryPaused
      toInfClock.advance(1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const infTimedOut = infHeld && toInfT.isRetryPaused
      toInfT.dispose()
      const timeoutEdgesOk = toNotYet && toFiredAt15s && toRetriedOk && negNotYet && toNegTimedOut && noGlobalAbortOk && infTimedOut

      // Edge H: Overlapping flush(true) (#forceRetry), setOnline(true) while already online, and #forceRetry reset on 2xx / 4xx / offline
      const frClock = new FakeClock(1_000)
      let frCalls = 0
      let relFr1: (() => void) | undefined
      let frT!: ReplayIngestTransport
      frT = new ReplayIngestTransport({
        apiKey: 'kfr',
        host: 'https://fr.test',
        clock: frClock,
        rng: new SeededRng(1),
        requestTimeoutMs: 0,
        fetchFn: async () => {
          frCalls++
          if (frCalls === 1) {
            await new Promise<void>((r) => {
              relFr1 = r
            })
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          if (frCalls > 5) {
            frT.dispose()
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          }
          return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      frT.enqueue(c1)
      const frFlushP = frT.flush(true)
      relFr1?.()
      await frFlushP
      const overlapFlushTrueRetried = frCalls === 2 && frT.queuedChunks === 0 && frClock.pendingTimers() === 0
      frT.dispose()

      // Overlapping flush(true) resets #failures to 0 on retryMaxAttempts=2
      const frFailClock = new FakeClock(1_000)
      let frFailCalls = 0
      let relFrFail2: (() => void) | undefined
      let frFailT!: ReplayIngestTransport
      frFailT = new ReplayIngestTransport({
        clock: frFailClock,
        rng: { nextFloat: () => 0, fillBytes: () => {} },
        retryBaseDelayMs: 1_000,
        retryJitterRatio: 0,
        retryMaxAttempts: 2,
        requestTimeoutMs: 0,
        fetchFn: async () => {
          frFailCalls++
          if (frFailCalls === 2) {
            await new Promise<void>((r) => {
              relFrFail2 = r
            })
          }
          if (frFailCalls > 8) frFailT.dispose()
          return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      frFailT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      frFailClock.advance(1_000)
      const frFailP = frFailT.flush(true)
      relFrFail2?.()
      await frFailP
      const overlapFlushTrueResetFailures = frFailCalls === 3 && !frFailT.isRetryPaused
      frFailT.dispose()

      // Overlapping flush(true) resets #forceRetry on 202 (and 400) so next chunk's 500 does NOT hot-retry
      const makeForceResetCheck = async (firstStatus: number): Promise<boolean> => {
        const ck = new FakeClock(1_000)
        let calls = 0
        let rel1: (() => void) | undefined
        let t!: ReplayIngestTransport
        t = new ReplayIngestTransport({
          clock: ck,
          rng: new SeededRng(1),
          requestTimeoutMs: 0,
          fetchFn: async () => {
            calls++
            if (calls === 1) {
              await new Promise<void>((r) => {
                rel1 = r
              })
              return { status: firstStatus, ok: firstStatus === 202, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
            }
            if (calls > 8) t.dispose()
            return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
          },
        })
        t.enqueue(c1)
        t.enqueue(c2)
        const p = t.flush(true)
        rel1?.()
        await p
        const ok = calls === 2 && t.queuedChunks === 1 && ck.pendingTimers() === 1
        t.dispose()
        return ok
      }
      const forceResetOn2xx = await makeForceResetCheck(202)
      const forceResetOn4xx = await makeForceResetCheck(400)

      // Overlapping flush(true) + setOnline(false) clears #forceRetry so 500 counts as failure (pauses at maxAttempts=1)
      let relOffFr: (() => void) | undefined
      let offFrCalls = 0
      let offFrT!: ReplayIngestTransport
      offFrT = new ReplayIngestTransport({
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        retryMaxAttempts: 1,
        requestTimeoutMs: 0,
        fetchFn: async () => {
          if (++offFrCalls === 1) {
            await new Promise<void>((r) => {
              relOffFr = r
            })
          }
          if (offFrCalls > 5) offFrT.dispose()
          return { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      offFrT.enqueue(c1)
      const offFrP = offFrT.flush(true)
      offFrT.setOnline(false)
      relOffFr?.()
      await offFrP
      const offlineClearedForceRetry = offFrT.isRetryPaused
      offFrT.dispose()

      // setOnline(true) while ALREADY online clears pending retry timer and immediately retries
      const onlClock = new FakeClock(1_000)
      let onlCalls = 0
      let onlT!: ReplayIngestTransport
      onlT = new ReplayIngestTransport({
        clock: onlClock,
        rng: new SeededRng(1),
        retryBaseDelayMs: 10_000,
        requestTimeoutMs: 0,
        fetchFn: async () => {
          onlCalls++
          if (onlCalls > 6) onlT.dispose()
          return onlCalls === 1 || onlCalls > 6
            ? { status: 500, ok: false, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
            : { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
        },
      })
      onlT.enqueue(c1)
      for (let k = 0; k < 4; k++) await Promise.resolve()
      const onlHadTimer = onlClock.pendingTimers() === 1
      onlT.setOnline(true)
      for (let k = 0; k < 6; k++) await Promise.resolve()
      const setOnlineClearedTimerWhenAlreadyOnline =
        onlHadTimer && onlCalls === 2 && onlT.queuedChunks === 0 && onlClock.pendingTimers() === 0
      onlT.dispose()

      // Edge I (W9-CHAL2-01): Deterministic #drain() exit-microtask races (ZERO real timers!)
      const makeResp = (status: number): FetchResponseLike => ({
        status,
        ok: status >= 200 && status <= 299,
        headers: { get: () => null },
        json: async () => ({}),
      })

      // I1: Exit-microtask enqueue(c2) ONLY (no explicit flush()) -> c2 drains before p resolves!
      let i1Calls = 0
      let relI1!: (r: FetchResponseLike) => void
      let i1Done = false
      let i1T!: ReplayIngestTransport
      i1T = new ReplayIngestTransport({
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        requestTimeoutMs: 0,
        fetchFn: () => {
          i1Calls++
          if (i1Calls > 6) {
            i1T.dispose()
            return Promise.resolve(makeResp(500))
          }
          if (i1Calls === 1) {
            return new Promise<FetchResponseLike>((r) => {
              relI1 = r
            })
          }
          return Promise.resolve(makeResp(202))
        },
      })
      i1T.enqueue(c1)
      const i1P = i1T.flush()
      void i1P.then(() => {
        i1Done = true
      })
      relI1(makeResp(202))
      await Promise.resolve()
      await Promise.resolve()
      const i1WindowHit = i1T.queuedChunks === 0 && !i1Done
      i1T.enqueue(c2)
      await i1P
      const i1Ok = i1WindowHit && i1Calls === 2 && i1T.queuedChunks === 0
      i1T.dispose()

      // I2: Exit-microtask enqueue(c2) + flush(true) -> p2 === p && c2 drains before p2 resolves!
      let i2Calls = 0
      let relI2!: (r: FetchResponseLike) => void
      let i2Done = false
      let i2T!: ReplayIngestTransport
      i2T = new ReplayIngestTransport({
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        requestTimeoutMs: 0,
        fetchFn: () => {
          i2Calls++
          if (i2Calls > 6) {
            i2T.dispose()
            return Promise.resolve(makeResp(500))
          }
          if (i2Calls === 1) {
            return new Promise<FetchResponseLike>((r) => {
              relI2 = r
            })
          }
          return Promise.resolve(makeResp(202))
        },
      })
      i2T.enqueue(c1)
      const i2P = i2T.flush()
      void i2P.then(() => {
        i2Done = true
      })
      relI2(makeResp(202))
      await Promise.resolve()
      await Promise.resolve()
      const i2WindowHit = i2T.queuedChunks === 0 && !i2Done
      i2T.enqueue(c2)
      const i2P2 = i2T.flush(true)
      await i2P2
      // I7: Post-resolution fresh flush returns a new Promise (pNext !== p) and drains cleanly!
      i2T.enqueue(c2)
      const i2NextP = i2T.flush()
      await i2NextP
      const i2AndI7Ok =
        i2WindowHit &&
        i2P2 === i2P &&
        i2NextP !== i2P &&
        i2Calls === 3 &&
        i2T.queuedChunks === 0
      i2T.dispose()

      // I3: Exit-microtask setOnline(true) after 500 + Attempt 2 ALSO 500 -> immediate Attempt 2 AND Attempt 2 backs off (does NOT hot-retry Attempt 3!)
      const i3Clock = new FakeClock(1_000)
      let i3Calls = 0
      let relI3!: (r: FetchResponseLike) => void
      let i3Done = false
      let i3T!: ReplayIngestTransport
      i3T = new ReplayIngestTransport({
        clock: i3Clock,
        rng: { nextFloat: () => 0, fillBytes: () => {} },
        retryBaseDelayMs: 1_000,
        retryJitterRatio: 0,
        requestTimeoutMs: 0,
        fetchFn: () => {
          i3Calls++
          if (i3Calls > 6) {
            i3T.dispose()
            return Promise.resolve(makeResp(500))
          }
          if (i3Calls === 1) {
            return new Promise<FetchResponseLike>((r) => {
              relI3 = r
            })
          }
          if (i3Calls === 2) return Promise.resolve(makeResp(500))
          return Promise.resolve(makeResp(202))
        },
      })
      i3T.enqueue(c1)
      const i3P = i3T.flush()
      void i3P.then(() => {
        i3Done = true
      })
      relI3(makeResp(500))
      await Promise.resolve()
      await Promise.resolve()
      const i3WindowHit = i3Clock.pendingTimers() === 1 && !i3Done
      i3T.setOnline(true)
      await i3P
      const i3After2 = i3Calls === 2 && i3Clock.pendingTimers() === 1 && i3T.queuedChunks === 1
      i3Clock.advance(1_000)
      for (let k = 0; k < 6; k++) await Promise.resolve()
      const i3Ok = i3WindowHit && i3After2 && i3Calls === 3 && i3T.queuedChunks === 0
      i3T.dispose()

      // I4: Mid-flight flush(false) does NOT hot-retry HTTP 500!
      const i4Clock = new FakeClock(1_000)
      let i4Calls = 0
      let relI4!: (r: FetchResponseLike) => void
      let i4T!: ReplayIngestTransport
      i4T = new ReplayIngestTransport({
        clock: i4Clock,
        rng: { nextFloat: () => 0, fillBytes: () => {} },
        retryBaseDelayMs: 1_000,
        retryJitterRatio: 0,
        requestTimeoutMs: 0,
        fetchFn: () => {
          i4Calls++
          if (i4Calls > 6) {
            i4T.dispose()
            return Promise.resolve(makeResp(500))
          }
          if (i4Calls === 1) {
            return new Promise<FetchResponseLike>((r) => {
              relI4 = r
            })
          }
          return Promise.resolve(makeResp(202))
        },
      })
      i4T.enqueue(c1)
      const i4P1 = i4T.flush()
      const i4P2 = i4T.flush(false)
      relI4(makeResp(500))
      await i4P2
      const i4Ok = i4P1 === i4P2 && i4Calls === 1 && i4Clock.pendingTimers() === 1
      i4T.dispose()

      // I5: Mid-flight enqueue(c2) + retryBaseDelayMs: 0, retryJitterRatio: 0 + c1 returns 500 -> backs off via timer, does NOT hot-retry!
      const i5Clock = new FakeClock(1_000)
      let i5Calls = 0
      let relI5!: (r: FetchResponseLike) => void
      let i5T!: ReplayIngestTransport
      i5T = new ReplayIngestTransport({
        clock: i5Clock,
        rng: { nextFloat: () => 0, fillBytes: () => {} },
        retryBaseDelayMs: 0,
        retryJitterRatio: 0,
        requestTimeoutMs: 0,
        fetchFn: () => {
          i5Calls++
          if (i5Calls > 6) {
            i5T.dispose()
            return Promise.resolve(makeResp(500))
          }
          if (i5Calls === 1) {
            return new Promise<FetchResponseLike>((r) => {
              relI5 = r
            })
          }
          return Promise.resolve(makeResp(202))
        },
      })
      i5T.enqueue(c1)
      const i5P = i5T.flush()
      i5T.enqueue(c2)
      relI5(makeResp(500))
      await i5P
      const i5Ok = i5Calls === 1 && i5Clock.pendingTimers() === 1
      i5T.dispose()

      // I6: Re-entrant flush(true) inside onError('replay_retry_paused') (retryMaxAttempts: 1) unpauses and drains immediately!
      let i6Calls = 0
      let i6T!: ReplayIngestTransport
      i6T = new ReplayIngestTransport({
        clock: new FakeClock(1_000),
        rng: new SeededRng(1),
        retryMaxAttempts: 1,
        requestTimeoutMs: 0,
        onError: (e) => {
          if (e.message === 'replay_retry_paused') void i6T.flush(true)
        },
        fetchFn: () => {
          i6Calls++
          if (i6Calls > 6) {
            i6T.dispose()
            return Promise.resolve(makeResp(500))
          }
          return Promise.resolve(makeResp(i6Calls === 1 ? 500 : 202))
        },
      })
      i6T.enqueue(c1)
      await i6T.flush()
      const i6Ok = i6Calls === 2 && !i6T.isRetryPaused && i6T.queuedChunks === 0
      i6T.dispose()

      const w10FlushRaceOk = i1Ok && i2AndI7Ok && i3Ok && i4Ok && i5Ok && i6Ok

      const failedEdges = Object.entries({
        enqueueAcceptedAll,
        allStatusBoundariesOk,
        raAfter1,
        raStillWaiting,
        raFiredAt4s,
        defaultBackoffHeld,
        defaultBackoffFired,
        custBaseHeld,
        custBaseFired,
        custRaCapOk,
        custMaxHeld,
        custMaxFired,
        exact1Accepted,
        flushReturnsPromise,
        offlineFlushNoFetch,
        rejectedTooBig,
        exceedsCapErr: edgeErrors.some(
          (e) => e.code === 'replay_error' && e.message === 'replay_chunk_exceeds_queue_cap',
        ),
        exactCapKeptBoth,
        setOnlineDrained,
        emptyOnlineNoFetch,
        disposedRejects,
        dedupSamePromise,
        dropHeadKeptNewHead,
        setOnlineFalseClearedTimer,
        pausedAt1,
        flushFalseStayedPaused,
        offlineKeptPaused,
        onlineUnpaused,
        flushTrueUnpaused,
        timerBeforeFlushTrue,
        timerClearedByFlushTrue,
        offlineMidFlightNoTimer,
        midFlightDisposeOk,
        disposeAbortsZeroTimeoutOk,
        completedNoAbortOnDispose,
        defaultAbortSignalAttached,
        nfOk,
        nfDisposedOk,
        qsAndDetachedOk,
        timeoutEdgesOk,
        overlapFlushTrueRetried,
        overlapFlushTrueResetFailures,
        forceResetOn2xx,
        forceResetOn4xx,
        offlineClearedForceRetry,
        setOnlineClearedTimerWhenAlreadyOnline,
        w10FlushRaceOk,
      })
        .filter(([, ok]) => !ok)
        .map(([name]) => name)
      const edgeContractsOk: boolean | string[] = failedEdges.length === 0 ? true : failedEdges

      observe('result', {
        allHeadersExact,
        retryHelpersValid,
        edgeContractsOk,
        queueBounded: maxObservedQueue <= h.maxChunks,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'replay ingest transport invariants', crash, undefined) ?? pass
    return differs('result', 'replay ingest transport invariants', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects wrong Content-Type header on replay ingest',
      law: 'replay ingest transport invariants',
      history: { constructed: 'retry-429-then-500-then-200' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), allHeadersExact: false } }
            : o,
        ),
    },
  ],
})
