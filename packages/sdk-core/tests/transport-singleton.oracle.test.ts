import fc from 'fast-check'
import { vi } from 'vitest'
import {
  differs,
  oracleProperty,
  pass,
  useOracleClock,
  type Observation,
} from '@tanstack/oracles'
import { createRatataClient, RatataClient } from '../src/client.js'
import { resolveClock } from '../src/clock.js'
import {
  capture,
  flush,
  getDefaultClient,
  getFeatureFlag,
  getFeatureFlagPayload,
  getReplayStatus,
  group,
  hasOptedOut,
  identify,
  init,
  isFeatureEnabled,
  isReplayActive,
  onFeatureFlags,
  optIn,
  optOut,
  ratata,
  register,
  registerOnce,
  reloadFeatureFlags,
  reset,
  resetDefaultClient,
  screen,
  setOnline,
  setPersonProperties,
  startReplay,
  stopReplay,
  unregister,
} from '../src/singleton.js'
import { createFetchTransport, normalizeHost } from '../src/transport.js'
import type {
  FetchInitLike,
  FetchResponseLike,
  GlobalRuntimeEnv,
} from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

function makeRng(): { nextFloat: () => number; fillBytes: (t: Uint8Array) => void } {
  let n = 1
  return {
    nextFloat: () => 0.5,
    fillBytes: (t: Uint8Array) => {
      for (let i = 0; i < t.length; i++) t[i] = (n++ * 37) & 0xff
    },
  }
}

interface TransportSingletonHistory {
  readonly trailingSlashes: number
  readonly batchStatus: 202 | 429 | 500
  readonly headersKind: 'forEach' | 'getOnly' | 'none'
  readonly timeoutMode: 'fast' | 'timeout-with-abort' | 'timeout-no-abort' | 'disabled'
  readonly malformedJson: boolean
  readonly missingFetch: boolean
  readonly keepalive: boolean | null
}

const transportHistoryArb: fc.Arbitrary<TransportSingletonHistory> = fc.record({
  trailingSlashes: fc.integer({ min: 0, max: 3 }),
  batchStatus: fc.constantFrom(202 as const, 429 as const, 500 as const),
  headersKind: fc.constantFrom('forEach' as const, 'getOnly' as const, 'none' as const),
  timeoutMode: fc.constantFrom(
    'fast' as const,
    'timeout-with-abort' as const,
    'timeout-no-abort' as const,
    'disabled' as const,
  ),
  malformedJson: fc.boolean(),
  missingFetch: fc.boolean(),
  keepalive: fc.constantFrom(null, true, false),
})

oracleProperty({
  id: 'fetch-transport-and-singleton',
  owns: ['src/transport.ts', 'src/singleton.ts'],
  law: {
    statement:
      'createFetchTransport normalizes host slashes, binds fetch receiver to env inside try/catch, sends JSON with X-Ratata-Api-Key and optional keepalive, extracts lowercased __proto__-safe headers, enforces AbortController/fallback timeouts without leaking timers, and handles missing fetch or malformed JSON; top-level singleton exports lazily delegate all 15+ methods cleanly.',
    authority: 'docs/protocol.md §1–§3 & Explorer 2 §2.3',
    limits: 'Uses virtualized useOracleClock and strict receiver-checking FetchLike.',
  },
  histories: {
    arbitrary: transportHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'host-normalized',
      'headers-foreach',
      'headers-get-only',
      'timeout-aborted',
      'malformed-json',
      'missing-fetch',
      'singleton-delegated',
    ],
    constructed: [
      {
        name: 'batch-202-foreach-headers-and-singleton',
        enters: ['host-normalized', 'headers-foreach', 'singleton-delegated'],
        build: () => ({
          trailingSlashes: 2,
          batchStatus: 202,
          headersKind: 'forEach',
          timeoutMode: 'fast',
          malformedJson: false,
          missingFetch: false,
          keepalive: true,
        }),
      },
      {
        name: 'batch-429-get-only-headers',
        enters: ['headers-get-only'],
        build: () => ({
          trailingSlashes: 0,
          batchStatus: 429,
          headersKind: 'getOnly',
          timeoutMode: 'disabled',
          malformedJson: false,
          missingFetch: false,
          keepalive: false,
        }),
      },
      {
        name: 'timeout-with-abort-controller',
        enters: ['timeout-aborted'],
        build: () => ({
          trailingSlashes: 1,
          batchStatus: 202,
          headersKind: 'none',
          timeoutMode: 'timeout-with-abort',
          malformedJson: false,
          missingFetch: false,
          keepalive: null,
        }),
      },
      {
        name: 'malformed-json-and-missing-fetch',
        enters: ['malformed-json', 'missing-fetch'],
        build: () => ({
          trailingSlashes: 0,
          batchStatus: 202,
          headersKind: 'none',
          timeoutMode: 'fast',
          malformedJson: true,
          missingFetch: true,
          keepalive: null,
        }),
      },
    ],
  },
  model: (h) => {
    const timedOut =
      !h.missingFetch &&
      (h.timeoutMode === 'timeout-with-abort' || h.timeoutMode === 'timeout-no-abort')
    const expectBatchOk = !h.missingFetch && !timedOut && h.batchStatus === 202 && !h.malformedJson
    const expectFlagsOk = !h.missingFetch && !timedOut && !h.malformedJson
    return {
      normalizedHost: 'https://api.ratata.dev',
      batchOk: expectBatchOk,
      batchStatus: h.missingFetch || timedOut ? null : h.batchStatus,
      batchHasStatusKey: !h.missingFetch && !timedOut,
      batchHasHeadersKey: !h.missingFetch && !timedOut,
      batchHasBody: expectBatchOk,
      batchHasErrorKey: h.missingFetch || timedOut || (h.batchStatus === 202 && h.malformedJson),
      batchHasError: h.missingFetch || timedOut || (h.batchStatus === 202 && h.malformedJson),
      retryHeaderExtracted:
        !h.missingFetch && !timedOut && h.headersKind !== 'none' ? '15' : null,
      customHeaderExtracted:
        !h.missingFetch && !timedOut && h.headersKind === 'forEach' ? 'custom_val' : null,
      headersEmptyWhenNone: !h.missingFetch && !timedOut && h.headersKind === 'none',
      abortedOnTimeout: !h.missingFetch && h.timeoutMode === 'timeout-with-abort',
      requestWireOk: true,
      timerClearsExpected: !h.missingFetch && h.timeoutMode === 'fast' ? 2 : 0,
      flagsOk: expectFlagsOk,
      flagsHasStatusKey: !h.missingFetch && !timedOut,
      flagsStatus: h.missingFetch || timedOut ? null : 200,
      flagsHasBody: expectFlagsOk,
      flagsHasErrorKey: h.missingFetch || timedOut || h.malformedJson,
      flagsHasError: h.missingFetch || timedOut || h.malformedJson,
      edgeTransportCasesOk: true,
      singletonAllDelegated: true,
    }
  },
  driver: async (h, observe) => {
    const clockGuard = useOracleClock({ maxTimers: 200 })
    try {
      vi.setSystemTime(1_700_000_000_000)
      const baseClock = resolveClock()
      let clearTimeoutCalls = 0
      const clock = {
        now: () => baseClock.now(),
        setTimeout: (fn: () => void, ms: number) => baseClock.setTimeout(fn, ms),
        clearTimeout: (handle: unknown) => {
          clearTimeoutCalls += 1
          baseClock.clearTimeout(handle)
        },
      }
      const rawHost = `https://api.ratata.dev${'/'.repeat(h.trailingSlashes)}`
      const norm = normalizeHost(rawHost)
      if (h.trailingSlashes > 0) observe('reach', 'host-normalized')

      let aborted = false
      const capturedCalls: Array<{ url: string; init: FetchInitLike }> = []

      const makeHeaders = () => {
        if (h.headersKind === 'forEach') {
          return {
            get: (k: string) => (k.toLowerCase() === 'retry-after' ? '15' : null),
            forEach: (cb: (v: string, k: string) => void) => {
              cb('15', 'Retry-After')
              cb('custom_val', 'X-Custom')
            },
          }
        }
        if (h.headersKind === 'getOnly') {
          return {
            get: (k: string) => (k.toLowerCase() === 'retry-after' ? '15' : null),
          }
        }
        return undefined
      }
      if (h.headersKind === 'forEach') observe('reach', 'headers-foreach')
      if (h.headersKind === 'getOnly') observe('reach', 'headers-get-only')

      const env: GlobalRuntimeEnv = {
        ...(h.missingFetch
          ? {}
          : {
              fetch(this: unknown, url: string, initObj: FetchInitLike): Promise<FetchResponseLike> {
                if (this !== env) {
                  throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
                }
                capturedCalls.push({ url, init: initObj })
                if (
                  h.timeoutMode === 'timeout-with-abort' ||
                  h.timeoutMode === 'timeout-no-abort'
                ) {
                  return new Promise<FetchResponseLike>(() => {})
                }
                const isFlags = url.endsWith('/api/v1/flags/evaluate')
                const status = isFlags ? 200 : h.batchStatus
                return Promise.resolve<FetchResponseLike>({
                  ok: status >= 200 && status <= 299,
                  status,
                  headers: makeHeaders(),
                  json: async () => {
                    if (h.malformedJson) throw new SyntaxError('bad json')
                    return isFlags
                      ? {
                          flags: { f1: true },
                          payloads: {},
                          errors_while_computing_flags: false,
                          request_id: 'r1',
                        }
                      : { accepted: 1, deduplicated: 0, warnings: [] }
                  },
                })
              },
            }),
        ...(h.timeoutMode === 'timeout-with-abort'
          ? {
              AbortController: class {
                signal = { aborted: false }
                abort(): void {
                  this.signal.aborted = true
                  aborted = true
                }
              },
            }
          : {}),
      }
      if (h.missingFetch) observe('reach', 'missing-fetch')
      if (h.malformedJson) observe('reach', 'malformed-json')
      if (h.timeoutMode === 'timeout-with-abort' && !h.missingFetch) {
        observe('reach', 'timeout-aborted')
      }

      const transport = createFetchTransport({
        host: rawHost,
        timeoutMs: h.timeoutMode === 'disabled' ? 0 : 1_000,
        clock,
        env,
      })

      const raceSettled = async <T>(p: Promise<T>): Promise<T> => {
        let settled = false
        const wrapped = p.then(
          (v) => {
            settled = true
            return v
          },
          (e) => {
            settled = true
            throw e
          },
        )
        for (let i = 0; i < 8 && !settled; i++) await Promise.resolve()
        if (!settled) throw new Error('transport-promise-hung')
        return wrapped
      }

      const batchPayload = { api_key: 'pk_t', sent_at: '2026-12-21T00:00:00.000Z', batch: [] }
      const batchPromise = transport.sendBatch(
        batchPayload,
        h.keepalive !== null ? { keepalive: h.keepalive } : undefined,
      )
      if (!h.missingFetch && (h.timeoutMode === 'timeout-with-abort' || h.timeoutMode === 'timeout-no-abort')) {
        await vi.advanceTimersByTimeAsync(1_100)
      }
      const batchRes = await raceSettled(batchPromise)

      const flagsPayload = {
        api_key: 'pk_t',
        distinct_id: 'u1',
        groups: {},
        person_properties: {},
        group_properties: {},
      }
      const flagsPromise = transport.evaluateFlags(flagsPayload)
      if (!h.missingFetch && (h.timeoutMode === 'timeout-with-abort' || h.timeoutMode === 'timeout-no-abort')) {
        await vi.advanceTimersByTimeAsync(1_100)
      }
      const flagsRes = await raceSettled(flagsPromise)

      const timerClearsExpected = clearTimeoutCalls

      let requestWireOk = true
      if (!h.missingFetch) {
        const c0 = capturedCalls[0]
        const c1 = capturedCalls[1]
        requestWireOk =
          c0 !== undefined &&
          c1 !== undefined &&
          c0.url === 'https://api.ratata.dev/api/v1/batch' &&
          c1.url === 'https://api.ratata.dev/api/v1/flags/evaluate' &&
          c0.init.method === 'POST' &&
          c0.init.headers['Content-Type'] === 'application/json' &&
          c0.init.headers['X-Ratata-Api-Key'] === 'pk_t' &&
          c0.init.body === JSON.stringify(batchPayload) &&
          c1.init.body === JSON.stringify(flagsPayload) &&
          (c0.init.signal !== undefined) === (h.timeoutMode === 'timeout-with-abort') &&
          Object.hasOwn(c0.init, 'keepalive') === (h.keepalive !== null) &&
          (h.keepalive === null || c0.init.keepalive === h.keepalive)
      }

      const badShapes: unknown[] = [
        null,
        { flags: 'bad', payloads: {}, errors_while_computing_flags: false, request_id: 'r' },
        { flags: {}, payloads: 'bad', errors_while_computing_flags: false, request_id: 'r' },
        { flags: {}, payloads: {}, errors_while_computing_flags: 'no', request_id: 'r' },
        { flags: {}, payloads: {}, errors_while_computing_flags: false, request_id: 123 },
      ]
      let allBadShapesRejected = true
      for (const shape of badShapes) {
        const t = createFetchTransport({
          host: rawHost,
          timeoutMs: 0,
          clock: baseClock,
          env: {
            fetch: async () => ({
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => shape,
            }),
          },
        })
        const r = await t.evaluateFlags(flagsPayload)
        if (r.ok || r.status !== 200 || Object.hasOwn(r, 'error')) allBadShapesRejected = false
      }
      const arrBatchTransport = createFetchTransport({
        host: rawHost,
        timeoutMs: 0,
        clock: baseClock,
        env: {
          fetch: async () => ({
            ok: true,
            status: 202,
            headers: { get: () => null },
            json: async () => [1, 2, 3],
          }),
        },
      })
      const arrBatchRes = await arrBatchTransport.sendBatch(batchPayload)
      let timerScheduledOnZero = false
      const zeroTimeoutTransport = createFetchTransport({
        host: rawHost,
        timeoutMs: 0,
        clock: {
          now: () => baseClock.now(),
          setTimeout: () => {
            timerScheduledOnZero = true
            return 1
          },
          clearTimeout: () => {},
        },
        env: {
          fetch: async () => ({
            ok: true,
            status: 202,
            headers: {
              get: () => null,
              forEach: (cb: (v: string, k: string) => void) => {
                cb('p_val', '__proto__')
              },
            },
            json: async () => ({ accepted: 0, deduplicated: 0, warnings: [] }),
          }),
        },
      })
      const zeroRes = await zeroTimeoutTransport.sendBatch(batchPayload)
      const protoHeaderOk =
        zeroRes.headers !== undefined &&
        Object.getPrototypeOf(zeroRes.headers) === Object.prototype &&
        Object.hasOwn(zeroRes.headers, '__proto__') &&
        zeroRes.headers['__proto__'] === 'p_val'

      // Synchronous-throwing fetch contained inside try/catch with 0 timers scheduled/cleared
      const syncErr = new TypeError('sync-fetch-boom')
      let syncTimersSet = 0
      let syncTimersCleared = 0
      const syncThrowTransport = createFetchTransport({
        host: rawHost,
        timeoutMs: 1_000,
        clock: {
          now: () => baseClock.now(),
          setTimeout: () => {
            syncTimersSet += 1
            return 1
          },
          clearTimeout: () => {
            syncTimersCleared += 1
          },
        },
        env: {
          fetch: () => {
            throw syncErr
          },
        },
      })
      const syncThrowBatch = await syncThrowTransport.sendBatch(batchPayload)
      const syncThrowFlags = await syncThrowTransport.evaluateFlags(flagsPayload)
      const syncThrowContainedOk =
        !syncThrowBatch.ok &&
        syncThrowBatch.error === syncErr &&
        !syncThrowFlags.ok &&
        syncThrowFlags.error === syncErr &&
        syncTimersSet === 0 &&
        syncTimersCleared === 0

      // Non-finite timeoutMs disables timer cleanly (0 setTimeout calls); >32-bit finite caps to 2_147_483_647
      let infTimersSet = 0
      const infTimeoutTransport = createFetchTransport({
        host: rawHost,
        timeoutMs: Number.POSITIVE_INFINITY,
        clock: {
          now: () => baseClock.now(),
          setTimeout: () => {
            infTimersSet += 1
            return 1
          },
          clearTimeout: () => {},
        },
        env: {
          fetch: async () => ({
            ok: true,
            status: 202,
            headers: { get: () => null },
            json: async () => ({ accepted: 1, deduplicated: 0, warnings: [] }),
          }),
        },
      })
      const infTimeoutRes = await infTimeoutTransport.sendBatch(batchPayload)
      let cappedTimeoutSeen = -1
      const cappedTimeoutTransport = createFetchTransport({
        host: rawHost,
        timeoutMs: 5_000_000_000,
        clock: {
          now: () => baseClock.now(),
          setTimeout: (fn, ms) => {
            cappedTimeoutSeen = ms
            return baseClock.setTimeout(fn, ms)
          },
          clearTimeout: (hnd) => baseClock.clearTimeout(hnd),
        },
        env: {
          fetch: async () => ({
            ok: true,
            status: 202,
            headers: { get: () => null },
            json: async () => ({ accepted: 1, deduplicated: 0, warnings: [] }),
          }),
        },
      })
      const cappedTimeoutRes = await cappedTimeoutTransport.sendBatch(batchPayload)

      // HTTP 204 No Content resolves { ok: true, status: 204, headers } for sendBatch without calling response.json()
      let jsonCalledOn204 = false
      const noContentTransport = createFetchTransport({
        host: rawHost,
        timeoutMs: 0,
        clock: baseClock,
        env: {
          fetch: async () => ({
            ok: true,
            status: 204,
            headers: { get: () => null },
            json: async () => {
              jsonCalledOn204 = true
              throw new SyntaxError('empty body')
            },
          }),
        },
      })
      const noContentBatch = await noContentTransport.sendBatch(batchPayload)
      const noContentFlags = await noContentTransport.evaluateFlags(flagsPayload)
      const noContent204Ok =
        !jsonCalledOn204 &&
        noContentBatch.ok &&
        noContentBatch.status === 204 &&
        noContentBatch.headers !== undefined &&
        !noContentFlags.ok &&
        noContentFlags.status === 204

      // W2-4: host with query string & #fragment splices /api/v1/* before ?query and strips #fragment
      const qUrls: string[] = []
      const qTransport = createFetchTransport({
        host: 'https://proxy.example.com/ingest/?env=prod#frag',
        timeoutMs: 0,
        clock: baseClock,
        env: {
          fetch: async (url) => {
            qUrls.push(url)
            return {
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => ({
                accepted: 1,
                deduplicated: 0,
                warnings: [],
                flags: {},
                payloads: {},
                errors_while_computing_flags: false,
                request_id: 'rq1',
              }),
            }
          },
        },
      })
      const qBatchRes = await qTransport.sendBatch(batchPayload)
      const qFlagsRes = await qTransport.evaluateFlags(flagsPayload)
      const queryFragmentHostOk =
        qBatchRes.ok &&
        qFlagsRes.ok &&
        qUrls[0] === 'https://proxy.example.com/ingest/api/v1/batch?env=prod' &&
        qUrls[1] === 'https://proxy.example.com/ingest/api/v1/flags/evaluate?env=prod'

      // CHAL1-W2-HIGH-01: resolveClock binds setTimeout/clearTimeout to strict env, env.window, and globalThis receivers
      let envSetThis: unknown
      let envClrThis: unknown
      const strictEnv: GlobalRuntimeEnv = {
        setTimeout(this: unknown) {
          envSetThis = this
          return 11
        },
        clearTimeout(this: unknown) {
          envClrThis = this
        },
      }
      const cEnv = resolveClock(strictEnv)
      const hEnv = cEnv.setTimeout(() => {}, 10)
      cEnv.clearTimeout(hEnv)

      let winSetThis: unknown
      let winClrThis: unknown
      const strictWin: GlobalRuntimeEnv = {
        setTimeout(this: unknown) {
          winSetThis = this
          return 22
        },
        clearTimeout(this: unknown) {
          winClrThis = this
        },
      }
      const envWithWin = { window: strictWin } as unknown as GlobalRuntimeEnv
      const cWin = resolveClock(envWithWin)
      const hWin = cWin.setTimeout(() => {}, 10)
      cWin.clearTimeout(hWin)

      const gEnv = globalThis as GlobalRuntimeEnv
      const origSet = gEnv.setTimeout
      const origClr = gEnv.clearTimeout
      let gSetThis: unknown
      let gClrThis: unknown
      let globalRecvOk = false
      try {
        const fakeGlobalSet = function (this: unknown) {
          gSetThis = this
          return 33
        }
        const fakeGlobalClr = function (this: unknown) {
          gClrThis = this
        }
        ;(globalThis as { setTimeout?: unknown }).setTimeout = fakeGlobalSet
        ;(globalThis as { clearTimeout?: unknown }).clearTimeout = fakeGlobalClr
        const cGlob = resolveClock({ setTimeout: fakeGlobalSet, clearTimeout: fakeGlobalClr })
        const hGlob = cGlob.setTimeout(() => {}, 10)
        cGlob.clearTimeout(hGlob)
        globalRecvOk = hGlob === 33 && gSetThis === globalThis && gClrThis === globalThis
      } finally {
        ;(globalThis as { setTimeout?: unknown }).setTimeout = origSet
        ;(globalThis as { clearTimeout?: unknown }).clearTimeout = origClr
      }
      const resolveClockRecvOk =
        hEnv === 11 &&
        envSetThis === strictEnv &&
        envClrThis === strictEnv &&
        hWin === 22 &&
        winSetThis === strictWin &&
        winClrThis === strictWin &&
        globalRecvOk

      const edgeTransportCasesOk =
        allBadShapesRejected &&
        arrBatchRes.ok &&
        arrBatchRes.body === undefined &&
        Object.keys(arrBatchRes.headers ?? {}).length === 0 &&
        zeroRes.ok &&
        !timerScheduledOnZero &&
        protoHeaderOk &&
        syncThrowContainedOk &&
        infTimeoutRes.ok &&
        infTimersSet === 0 &&
        cappedTimeoutRes.ok &&
        cappedTimeoutSeen === 2_147_483_647 &&
        noContent204Ok &&
        queryFragmentHostOk &&
        resolveClockRecvOk

      await resetDefaultClient()
      let singletonBatches = 0
      let singletonReplayRunning = false
      let singletonStartCalls = 0
      let singletonStopCalls = 0
      const defClient = init('pk_singleton', {
        persistence: 'memory',
        flushIntervalMs: 0,
        preloadFeatureFlags: false,
        clock: baseClock,
        rng: makeRng(),
        replayController: {
          start: async () => {
            singletonStartCalls += 1
            singletonReplayRunning = true
          },
          stop: async () => {
            singletonStopCalls += 1
            singletonReplayRunning = false
          },
          isActive: () => singletonReplayRunning,
          getStatus: () => ({
            state: singletonReplayRunning ? 'active' : 'stopped',
            active: singletonReplayRunning,
          }),
          flushBeforeIdentityReset: () => {},
        },
        transport: {
          sendBatch: async () => {
            singletonBatches += 1
            return { ok: true, status: 202 }
          },
          evaluateFlags: async () => ({
            ok: true,
            status: 200,
            body: {
              flags: { s_flag: 'v1' },
              payloads: { s_flag: { ok: true } },
              errors_while_computing_flags: false,
              request_id: 'sr1',
            },
          }),
        },
      })
      const sameDefault = getDefaultClient() === defClient
      const sEv = capture('s_ev')
      const sScr = screen('Home')
      identify('s_user', { a: 1 })
      const afterIdentify = defClient.getDistinctId() === 's_user'
      const qBeforeSet = defClient.getQueueSize()
      setPersonProperties({ b: 2 })
      const afterSetProps = defClient.getQueueSize() === qBeforeSet + 1
      group('org', 'o1', { seats: 3 })
      const afterGroup = defClient.getGroups()['org'] === 'o1'
      register({ sup: 1 })
      registerOnce({ sup2: 2 })
      const evWithSup2 = capture('check_sup_before_unreg')
      unregister('sup2')
      const evAfterUnreg = capture('check_sup_after_unreg')
      const registerChainOk =
        evWithSup2?.properties['sup'] === 1 &&
        evWithSup2?.properties['sup2'] === 2 &&
        evAfterUnreg?.properties['sup'] === 1 &&
        evAfterUnreg?.properties['sup2'] === undefined

      let sListenerFired = false
      const unsub = onFeatureFlags(() => {
        sListenerFired = true
      })
      const reloadPromise = reloadFeatureFlags()
      const reloadResp = await reloadPromise
      const sFlag = getFeatureFlag('s_flag')
      const sPayload = getFeatureFlagPayload('s_flag')
      const sEnabled = isFeatureEnabled('s_flag')
      unsub()

      const startP = startReplay()
      await startP
      const activeAfterStart = isReplayActive() === true
      const statusAfterStart = getReplayStatus().state === 'active'
      const stopP = stopReplay()
      await stopP
      const activeAfterStop = isReplayActive() === false

      setOnline(false)
      await flush()
      const offlineBlockedFlush = singletonBatches === 0
      setOnline(true)
      const flushP = flush()
      await flushP
      const onlineFlushed = singletonBatches > 0

      const optInitiallyFalse = hasOptedOut() === false
      optOut()
      const optBecameTrue = hasOptedOut() === true && capture('blocked_singleton_ev') === undefined
      optIn()
      const optBackToFalse = hasOptedOut() === false

      const resetP = reset({ reloadFlags: false })
      await resetP
      const resetRotated = defClient.getDistinctId() !== 's_user'

      await resetDefaultClient()
      const prevShutdownOk = !defClient.isInitialized() && getDefaultClient() !== defClient
      await resetDefaultClient()

      const ratataPropsOk =
        ratata.init === init &&
        ratata.capture === capture &&
        ratata.screen === screen &&
        ratata.identify === identify &&
        ratata.setPersonProperties === setPersonProperties &&
        ratata.group === group &&
        ratata.register === register &&
        ratata.registerOnce === registerOnce &&
        ratata.unregister === unregister &&
        ratata.reset === reset &&
        ratata.flush === flush &&
        ratata.getFeatureFlag === getFeatureFlag &&
        ratata.getFeatureFlagPayload === getFeatureFlagPayload &&
        ratata.isFeatureEnabled === isFeatureEnabled &&
        ratata.onFeatureFlags === onFeatureFlags &&
        ratata.reloadFeatureFlags === reloadFeatureFlags &&
        ratata.startReplay === startReplay &&
        ratata.stopReplay === stopReplay &&
        ratata.isReplayActive === isReplayActive &&
        ratata.getReplayStatus === getReplayStatus &&
        ratata.setOnline === setOnline &&
        ratata.optOut === optOut &&
        ratata.optIn === optIn &&
        ratata.hasOptedOut === hasOptedOut &&
        ratata.RatataClient === RatataClient &&
        ratata.createRatataClient === createRatataClient

      const singletonAllDelegated =
        sameDefault &&
        sEv?.event === 's_ev' &&
        sScr?.event === '$screen' &&
        afterIdentify &&
        afterSetProps &&
        afterGroup &&
        registerChainOk &&
        sListenerFired &&
        reloadPromise instanceof Promise &&
        reloadResp?.request_id === 'sr1' &&
        sFlag === 'v1' &&
        JSON.stringify(sPayload) === JSON.stringify({ ok: true }) &&
        sEnabled === true &&
        startP instanceof Promise &&
        stopP instanceof Promise &&
        singletonStartCalls === 1 &&
        singletonStopCalls === 1 &&
        activeAfterStart &&
        statusAfterStart &&
        activeAfterStop &&
        offlineBlockedFlush &&
        flushP instanceof Promise &&
        onlineFlushed &&
        optInitiallyFalse &&
        optBecameTrue &&
        optBackToFalse &&
        resetP instanceof Promise &&
        resetRotated &&
        prevShutdownOk &&
        ratataPropsOk
      observe('reach', 'singleton-delegated')

      observe('result', {
        normalizedHost: norm,
        batchOk: batchRes.ok,
        batchStatus: batchRes.status ?? null,
        batchHasStatusKey: Object.hasOwn(batchRes, 'status'),
        batchHasHeadersKey: Object.hasOwn(batchRes, 'headers'),
        batchHasBody: batchRes.body?.accepted === 1,
        batchHasErrorKey: Object.hasOwn(batchRes, 'error'),
        batchHasError:
          Object.hasOwn(batchRes, 'error') &&
          batchRes.error instanceof Error &&
          (!h.missingFetch || batchRes.error.message === 'fetch unavailable'),
        retryHeaderExtracted: batchRes.headers?.['retry-after'] ?? null,
        customHeaderExtracted: batchRes.headers?.['x-custom'] ?? null,
        headersEmptyWhenNone:
          batchRes.headers !== undefined && Object.keys(batchRes.headers).length === 0,
        abortedOnTimeout: aborted,
        requestWireOk,
        timerClearsExpected,
        flagsOk: flagsRes.ok,
        flagsHasStatusKey: Object.hasOwn(flagsRes, 'status'),
        flagsStatus: flagsRes.status ?? null,
        flagsHasBody: flagsRes.body?.request_id === 'r1',
        flagsHasErrorKey: Object.hasOwn(flagsRes, 'error'),
        flagsHasError:
          Object.hasOwn(flagsRes, 'error') &&
          flagsRes.error instanceof Error &&
          (!h.missingFetch || flagsRes.error.message === 'fetch unavailable'),
        edgeTransportCasesOk,
        singletonAllDelegated,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    } finally {
      try {
        await resetDefaultClient()
      } catch {
        // ignore mutant cleanup failure
      }
      clockGuard.release()
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'fetch transport and singleton', crash, undefined) ?? pass
    }
    return differs('result', 'fetch transport and singleton', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects broken host normalization',
      law: 'fetch transport and singleton',
      history: { constructed: 'batch-202-foreach-headers-and-singleton' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  normalizedHost: 'https://api.ratata.dev//',
                },
              }
            : o,
        ),
    },
  ],
})
