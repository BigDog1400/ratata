// @vitest-environment jsdom
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { decodeChunk } from '@ratata/replay-protocol'
import {
  createRrwebRecorderAdapter,
  createWebReplayController,
  isLiveMaskedInput,
  MAX_PERSISTED_REPLAY_SEQ_ENTRIES,
  readBrowserViewport,
  resolveSanitizePolicy,
  shouldMaskInputType,
  type ReplayChunkSeqStore,
  type RrwebRecordFn,
} from '../src/replay/index.js'
import { buildRrwebRecordOptions, type RrwebEventLike } from '../src/replay/masking.js'
import type {
  BinaryFetchLike,
  BrowserOrientation,
  BrowserRuntimeEnv,
  BrowserViewportSnapshot,
  RatataSdkError,
  ReplaySessionContext,
  StorageAdapter,
  SyncStorageLike,
} from '../src/types.js'
import { FakeClock, SeededRng } from './test-helpers.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

type OrientationInput =
  | 'portrait-primary'
  | 'landscape-primary'
  | 'landscape-secondary'
  | 'portrait-secondary'
  | 'unknown-type'
  | undefined

interface ReplayIndexHistory {
  readonly width: number | undefined
  readonly height: number | undefined
  readonly dpr: number | undefined
  readonly orientationType: OrientationInput
  readonly screenSource: 'env' | 'win' | 'none'
  readonly online: boolean
}

const replayIndexHistoryArb: fc.Arbitrary<ReplayIndexHistory> = fc.record({
  width: fc.constantFrom(undefined, -5, 0, 400, 800, 1280, 100.6, Number.NaN, Number.POSITIVE_INFINITY),
  height: fc.constantFrom(undefined, -3, 0, 400, 720, 800, 200.4, Number.NaN, Number.POSITIVE_INFINITY),
  dpr: fc.constantFrom(undefined, -2, 0, 0.001, 1, 2.5, Number.NaN, Number.POSITIVE_INFINITY),
  orientationType: fc.constantFrom<OrientationInput>(
    'portrait-primary',
    'landscape-primary',
    'landscape-secondary',
    'portrait-secondary',
    'unknown-type',
    undefined,
  ),
  screenSource: fc.constantFrom('env' as const, 'win' as const, 'none' as const),
  online: fc.boolean(),
})

function expectedViewportFromHistory(h: ReplayIndexHistory): BrowserViewportSnapshot {
  const w = typeof h.width === 'number' && Number.isFinite(h.width) ? h.width : 0
  const height = typeof h.height === 'number' && Number.isFinite(h.height) ? h.height : 0
  const dpr = typeof h.dpr === 'number' && Number.isFinite(h.dpr) && h.dpr > 0 ? h.dpr : 1
  const ot = h.screenSource === 'none' ? undefined : h.orientationType
  let orientation: BrowserOrientation
  if (ot === 'portrait-primary') orientation = 'portrait'
  else if (ot === 'landscape-primary') orientation = 'landscape_left'
  else if (ot === 'landscape-secondary') orientation = 'landscape_right'
  else if (ot === 'portrait-secondary') orientation = 'portrait_upside_down'
  else orientation = w > height ? 'landscape_left' : 'portrait'
  return {
    width: Math.max(0, Math.round(w)),
    height: Math.max(0, Math.round(height)),
    densityX100: Math.max(1, Math.round(dpr * 100)),
    orientation,
  }
}

async function withTestBody<T>(html: string, fn: () => Promise<T>): Promise<T> {
  document.body.innerHTML = html
  try {
    return await fn()
  } finally {
    document.body.innerHTML = ''
  }
}

const CTX1: ReplaySessionContext = {
  apiKey: 'rat_pk_idx_1',
  host: 'https://replay-idx.test',
  sessionId: '0195d000-0000-7000-8000-000000000001',
  windowId: '0195d000-0000-7000-8000-000000000011',
  distinctId: 'idx-user-1',
  identityEpoch: 0,
}

const CTX2: ReplaySessionContext = {
  ...CTX1,
  sessionId: '0195d000-0000-7000-8000-000000000002',
  windowId: '0195d000-0000-7000-8000-000000000012',
  distinctId: 'idx-user-2',
  identityEpoch: 1,
}

oracleProperty({
  id: 'replay-index-viewport-adapter-and-strict-fetch-binding',
  owns: ['src/replay/index.ts'],
  law: {
    statement:
      'readBrowserViewport normalizes dimensions, DPR, and explicit/aspect-ratio orientations (including portrait-primary before w>h); createRrwebRecorderAdapter forwards all record options, emit callbacks, stop function, and takeFullSnapshot; createWebReplayController resolves browserEnv/env, clock/rng fallbacks, viewportProvider, and binds env.fetch/window.fetch/globalThis.fetch strictly to their WebIDL receiver without Illegal invocation.',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/replay/index.ts',
    limits: 'Verified with deterministic FakeClock/SeededRng, WebIDL-strict fetch receivers, and real JSDOM + @rrweb/record.',
  },
  histories: {
    arbitrary: replayIndexHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'viewport-orientation-explicit',
      'viewport-fallback-aspect',
      'adapter-options-and-snapshot',
      'strict-env-fetch-bound',
      'strict-window-fetch-bound',
      'strict-global-fetch-bound',
      'real-rrweb-controller-end-to-end',
    ],
    constructed: [
      {
        name: 'real-rrweb-controller-end-to-end',
        enters: [
          'viewport-orientation-explicit',
          'adapter-options-and-snapshot',
          'strict-env-fetch-bound',
          'strict-window-fetch-bound',
          'strict-global-fetch-bound',
          'real-rrweb-controller-end-to-end',
        ],
        build: () => ({
          width: 800,
          height: 400,
          dpr: 2.5,
          orientationType: 'portrait-primary' as const,
          screenSource: 'env' as const,
          online: true,
        }),
      },
      {
        name: 'viewport-aspect-ratio-fallback',
        enters: ['viewport-fallback-aspect', 'adapter-options-and-snapshot'],
        build: () => ({
          width: 1280,
          height: 720,
          dpr: 1,
          orientationType: undefined,
          screenSource: 'none' as const,
          online: false,
        }),
      },
    ],
  },
  model: (h) => ({
    viewport: expectedViewportFromHistory(h),
    adapterOk: true,
    strictFetchBindingOk: true,
    wiringAndFallbacksOk: true,
  }),
  driver: async (h, observe) => {
    try {
      // 1. Property-tested readBrowserViewport
      const screenObj = h.orientationType ? { orientation: { type: h.orientationType } } : { orientation: {} }
      const winObj: BrowserRuntimeEnv['window'] = {
        innerWidth: h.width,
        innerHeight: h.height,
        devicePixelRatio: h.dpr,
        screen: h.screenSource === 'win' ? screenObj : undefined,
        addEventListener: () => {},
        removeEventListener: () => {},
      }
      const envForVp: BrowserRuntimeEnv = {
        window: winObj,
        screen: h.screenSource === 'env' ? screenObj : undefined,
      }
      const viewport = readBrowserViewport(envForVp)
      if (
        h.screenSource !== 'none' &&
        (h.orientationType === 'portrait-primary' ||
          h.orientationType === 'landscape-primary' ||
          h.orientationType === 'landscape-secondary' ||
          h.orientationType === 'portrait-secondary')
      ) {
        observe('reach', 'viewport-orientation-explicit')
      } else {
        observe('reach', 'viewport-fallback-aspect')
      }

      // Verify readBrowserViewport edge cases: default arg (globalThis.window), env.screen over win.screen precedence, undefined env, w===h -> portrait, dpr=0.001 -> 1
      const g = globalThis as Record<string, unknown>
      const prevW = Object.getOwnPropertyDescriptor(window, 'innerWidth')
      const prevH = Object.getOwnPropertyDescriptor(window, 'innerHeight')
      const prevDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
      const prevScr = Object.getOwnPropertyDescriptor(window, 'screen')
      let defaultArgVpOk = false
      try {
        Object.defineProperty(window, 'innerWidth', { value: 640.4, configurable: true, writable: true })
        Object.defineProperty(window, 'innerHeight', { value: 480.6, configurable: true, writable: true })
        Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true, writable: true })
        Object.defineProperty(window, 'screen', {
          value: { orientation: { type: 'landscape-secondary' } },
          configurable: true,
          writable: true,
        })
        const defVp = readBrowserViewport()
        defaultArgVpOk =
          defVp.width === 640 &&
          defVp.height === 481 &&
          defVp.densityX100 === 200 &&
          defVp.orientation === 'landscape_right'
      } finally {
        if (prevW) Object.defineProperty(window, 'innerWidth', prevW)
        if (prevH) Object.defineProperty(window, 'innerHeight', prevH)
        if (prevDpr) Object.defineProperty(window, 'devicePixelRatio', prevDpr)
        if (prevScr) Object.defineProperty(window, 'screen', prevScr)
      }
      const precVp = readBrowserViewport({
        screen: { orientation: { type: 'portrait-secondary' } },
        window: {
          innerWidth: 900,
          innerHeight: 300,
          devicePixelRatio: 0.001,
          screen: { orientation: { type: 'landscape-primary' } },
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      })
      const eqVp = readBrowserViewport({
        window: {
          innerWidth: 500,
          innerHeight: 500,
          devicePixelRatio: 0,
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      })
      const emptyVp = readBrowserViewport({})
      const screenNoOriVp = readBrowserViewport({ screen: {} })
      const vpEdgesOk =
        defaultArgVpOk &&
        precVp.orientation === 'portrait_upside_down' &&
        precVp.densityX100 === 1 &&
        eqVp.orientation === 'portrait' &&
        eqVp.densityX100 === 100 &&
        emptyVp.width === 0 &&
        emptyVp.height === 0 &&
        emptyVp.densityX100 === 100 &&
        emptyVp.orientation === 'portrait' &&
        screenNoOriVp.orientation === 'portrait'

      // 2. createRrwebRecorderAdapter with injectable spy recordFn
      let capturedOpts: Record<string, unknown> | undefined
      const emittedPairs: Array<{ ev: RrwebEventLike; isCheckout: boolean | undefined }> = []
      const snapshotCalls: Array<boolean | undefined> = []
      const stopSentinel = () => {}
      const spyRecordBase = (opts: Record<string, unknown>) => {
        capturedOpts = opts
        const emit = opts['emit'] as ((e: RrwebEventLike, isCheckout?: boolean) => void) | undefined
        emit?.({ type: 4, timestamp: 100, data: { href: 'https://a.test', width: 10, height: 10 } }, true)
        emit?.({ type: 3, timestamp: 110, data: { source: 0, texts: [], attributes: [], removes: [], adds: [] } }, false)
        return stopSentinel
      }
      const spyRecord: RrwebRecordFn = Object.assign(spyRecordBase, {
        takeFullSnapshot(isCheckout?: boolean) {
          snapshotCalls.push(isCheckout)
        },
      })

      const adapter = createRrwebRecorderAdapter(spyRecord)
      const mirrorNodeSentinel = { tag: 'div' }
      const spyRecordWithMirror: RrwebRecordFn = Object.assign(
        (opts: Record<string, unknown>) => spyRecordBase(opts),
        {
          takeFullSnapshot(isCheckout?: boolean) {
            snapshotCalls.push(isCheckout)
          },
          mirror: {
            getNode: (id: number) => (id === 7 ? mirrorNodeSentinel : null),
          },
        },
      )
      const mirrorAdapter = createRrwebRecorderAdapter(spyRecordWithMirror)
      const builtOpts = buildRrwebRecordOptions(
        { blockSelector: '.extra-block', checkoutEveryNms: 42_000, checkoutEveryNth: 77 },
        (ev, isCheckout) => emittedPairs.push({ ev, isCheckout }),
        () => {},
      )
      const retStop = adapter.start(builtOpts)
      adapter.takeFullSnapshot(true)
      adapter.takeFullSnapshot(false)
      const barrelMaskPol = resolveSanitizePolicy({ maskAllInputs: false, maskInputOptions: { text: false } })
      const barrelExportsOk =
        typeof isLiveMaskedInput === 'function' &&
        typeof shouldMaskInputType === 'function' &&
        shouldMaskInputType('hidden', barrelMaskPol) === true &&
        shouldMaskInputType('text', barrelMaskPol) === false &&
        isLiveMaskedInput({ tagName: 'INPUT', isConnected: true, getAttribute: () => 'hidden' }, barrelMaskPol) ===
          true &&
        isLiveMaskedInput({ tagName: 'INPUT', isConnected: true, getAttribute: () => 'text' }, barrelMaskPol) === false
      const adapterOk =
        vpEdgesOk &&
        barrelExportsOk &&
        adapter.getNode?.(7) === undefined &&
        mirrorAdapter.getNode?.(7) === mirrorNodeSentinel &&
        mirrorAdapter.getNode?.(8) === null &&
        retStop === stopSentinel &&
        capturedOpts !== undefined &&
        capturedOpts['blockClass'] === 'ratata-block' &&
        capturedOpts['blockSelector'] === builtOpts.blockSelector &&
        capturedOpts['maskTextClass'] === 'ratata-mask' &&
        capturedOpts['maskTextSelector'] === builtOpts.maskTextSelector &&
        capturedOpts['maskAllInputs'] === true &&
        capturedOpts['slimDOMOptions'] === 'all' &&
        capturedOpts['recordCanvas'] === false &&
        capturedOpts['inlineImages'] === false &&
        capturedOpts['collectFonts'] === false &&
        capturedOpts['checkoutEveryNms'] === 42_000 &&
        capturedOpts['checkoutEveryNth'] === 77 &&
        capturedOpts['errorHandler'] === builtOpts.errorHandler &&
        emittedPairs.length === 2 &&
        emittedPairs[0]!.ev.type === 4 &&
        emittedPairs[0]!.isCheckout === true &&
        emittedPairs[1]!.ev.type === 3 &&
        emittedPairs[1]!.isCheckout === false &&
        snapshotCalls.length === 2 &&
        snapshotCalls[0] === true &&
        snapshotCalls[1] === false
      if (adapterOk) observe('reach', 'adapter-options-and-snapshot')

      // 3. Real JSDOM + real @rrweb/record + strict WebIDL receiver checks & fallback clock/rng/viewport/online/onError wiring
      // Run full real JSDOM suite on constructed history (keeps property runs fast while killing every mutant in src/replay/index.ts!)
      let strictFetchBindingOk = true
      let wiringAndFallbacksOk = true

      if (
        h.width === 800 &&
        h.height === 400 &&
        h.dpr === 2.5 &&
        h.orientationType === 'portrait-primary' &&
        h.screenSource === 'env' &&
        h.online
      ) {
        window.localStorage.clear()
        try {
        await withTestBody(
          '<div id="root"><input type="password" value="Secret123" /><p>Hello</p></div>',
          async () => {
            // 3a. Strict env.fetch receiver (this === strictEnv) + default viewportProvider + real @rrweb/record + takeFullSnapshot
            const envFrames: Uint8Array[] = []
            let envIllegal = 0
            const strictEnv: BrowserRuntimeEnv = {
              window: {
                innerWidth: 1024,
                innerHeight: 768,
                devicePixelRatio: 2,
                screen: { orientation: { type: 'landscape-primary' } },
                addEventListener: () => {},
                removeEventListener: () => {},
              },
              fetch: async function (this: unknown, _url, init) {
                if (this !== strictEnv) {
                  envIllegal++
                  throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
                }
                const body = (init as { readonly body?: unknown }).body
                if (body instanceof Uint8Array) envFrames.push(new Uint8Array(body))
                return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
              },
            }
            const cEnv = createWebReplayController({
              browserEnv: strictEnv,
              env: {
                window: {
                  innerWidth: 111,
                  innerHeight: 222,
                  devicePixelRatio: 1,
                  addEventListener: () => {},
                  removeEventListener: () => {},
                },
              },
              clock: new FakeClock(1_700_000_000_000),
              rng: new SeededRng(11),
            })
            cEnv.start(CTX1, { flushIntervalMs: 0 })
            cEnv.updateSessionContext?.(CTX2)
            await cEnv.shutdown()
            const envDec0 = envFrames.length >= 2 ? decodeChunk(envFrames[0]!) : null
            const envDec1 = envFrames.length >= 2 ? decodeChunk(envFrames[1]!) : null
            const envStrictOk =
              envIllegal === 0 &&
              envDec0 !== null &&
              envDec1 !== null &&
              envDec0.header.session_id === CTX1.sessionId &&
              envDec0.header.viewport_w === 1024 &&
              envDec0.header.viewport_h === 768 &&
              envDec0.header.density_x100 === 200 &&
              envDec0.header.orientation === 'landscape_left' &&
              envDec1.header.session_id === CTX2.sessionId &&
              envDec1.header.has_full_snapshot === true
            if (envStrictOk) {
              observe('reach', 'strict-env-fetch-bound')
              observe('reach', 'real-rrweb-controller-end-to-end')
            }

            // 3b. Plain env with env.window.fetch === env.fetch (this === strictWin) + deps.env fallback (browserEnv omitted)
            const winFrames: Uint8Array[] = []
            let winIllegal = 0
            const strictWinObj: Record<string, unknown> = {
              innerWidth: 375,
              innerHeight: 812,
              devicePixelRatio: 3,
              addEventListener: () => {},
              removeEventListener: () => {},
            }
            const strictWinFetch = async function (this: unknown, _url: string, init: { readonly body?: unknown }) {
              if (this !== strictWinObj) {
                winIllegal++
                throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
              }
              if (init.body instanceof Uint8Array) winFrames.push(new Uint8Array(init.body))
              return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
            }
            strictWinObj['fetch'] = strictWinFetch
            const cWin = createWebReplayController({
              env: {
                window: strictWinObj as unknown as BrowserRuntimeEnv['window'],
                fetch: strictWinFetch as unknown as BrowserRuntimeEnv['fetch'],
              },
              clock: new FakeClock(1_700_000_000_000),
              rng: new SeededRng(12),
            })
            cWin.start(CTX1, { flushIntervalMs: 0 })
            await cWin.shutdown()
            const winDec = winFrames.length >= 1 ? decodeChunk(winFrames[0]!) : null
            const winStrictOk =
              winIllegal === 0 &&
              winDec !== null &&
              winDec.header.viewport_w === 375 &&
              winDec.header.viewport_h === 812 &&
              winDec.header.density_x100 === 300
            if (winStrictOk) observe('reach', 'strict-window-fetch-bound')

            // 3c. Strict globalThis.fetch receiver: BOTH (i) env.fetch === globalThis.fetch AND (ii) env.fetch omitted -> fallback to globalThis.fetch + (iii) globalThis.fetch undefined -> clean onError
            const origGlobalFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
            let globalEnvSameOk = false
            let globalFallbackOk = false
            let missingFetchOk = false
            try {
              let globalCalls = 0
              let globalIllegal = 0
              const strictGlobalFetch = async function (this: unknown) {
                if (this !== globalThis) {
                  globalIllegal++
                  throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
                }
                globalCalls++
                return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
              }
              Object.defineProperty(globalThis, 'fetch', {
                value: strictGlobalFetch,
                configurable: true,
                writable: true,
              })
              // (i) env.fetch === globalThis.fetch (different object from globalThis, no window.fetch!)
              const cGlobSame = createWebReplayController({
                browserEnv: { fetch: strictGlobalFetch as unknown as BrowserRuntimeEnv['fetch'] },
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(13),
              })
              cGlobSame.start(CTX1, { flushIntervalMs: 0 })
              await cGlobSame.shutdown()
              globalEnvSameOk = globalIllegal === 0 && globalCalls === 1

              // (ii) env.fetch omitted AND (iib) both browserEnv/env omitted -> falls back to globalThis.fetch.bind(globalThis)
              const cGlobFb = createWebReplayController({
                browserEnv: {},
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(14),
              })
              cGlobFb.start(CTX1, { flushIntervalMs: 0 })
              await cGlobFb.shutdown()
              const cGlobUndefEnv = createWebReplayController({
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(14),
              })
              cGlobUndefEnv.start(CTX1, { flushIntervalMs: 0 })
              await cGlobUndefEnv.shutdown()
              globalFallbackOk = globalIllegal === 0 && globalCalls === 3
              if (globalEnvSameOk && globalFallbackOk) observe('reach', 'strict-global-fetch-bound')

              // (iii) deps.fetchFn, env.fetch, and globalThis.fetch all undefined -> no crash, pauses on retries
              Object.defineProperty(globalThis, 'fetch', {
                value: undefined,
                configurable: true,
                writable: true,
              })
              const nfClock = new FakeClock(1_700_000_000_000)
              const nfErrs: RatataSdkError[] = []
              const cNf = createWebReplayController({
                browserEnv: {},
                clock: nfClock,
                rng: new SeededRng(15),
                onError: (e) => nfErrs.push(e),
              })
              cNf.start(CTX1, { flushIntervalMs: 0 })
              await cNf.flush()
              for (let s = 0; s < 6; s++) {
                nfClock.advance(60_000)
                for (let t = 0; t < 6; t++) await Promise.resolve()
              }
              await cNf.shutdown()
              missingFetchOk = nfErrs.some((e) => e.code === 'replay_error' && e.message === 'replay_retry_paused')
            } finally {
              if (origGlobalFetchDesc) Object.defineProperty(globalThis, 'fetch', origGlobalFetchDesc)
              else delete g['fetch']
            }

            // 3d. deps.fetchFn precedence, deps.viewportProvider override, deps.online=false, deps.onError on both controller & transport
            let depsFetchCalls = 0
            let envFetchUnusedCalls = 0
            const depsFrames: Uint8Array[] = []
            const depsErrs: RatataSdkError[] = []
            const customFetch: BinaryFetchLike = async (_url, init) => {
              depsFetchCalls++
              if (init.body instanceof Uint8Array) depsFrames.push(new Uint8Array(init.body))
              return {
                status: depsFetchCalls === 1 ? 400 : 202,
                ok: depsFetchCalls !== 1,
                headers: { get: () => null },
                text: async () => '',
                json: async () => ({}),
              }
            }
            const cDeps = createWebReplayController({
              browserEnv: {
                fetch: async () => {
                  envFetchUnusedCalls++
                  return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
                },
              },
              fetchFn: customFetch,
              clock: new FakeClock(1_700_000_000_000),
              rng: new SeededRng(16),
              online: false,
              viewportProvider: () => ({
                width: 321,
                height: 654,
                densityX100: 175,
                orientation: 'portrait_upside_down',
              }),
              onError: (e) => depsErrs.push(e),
            })
            cDeps.start(CTX1, { flushIntervalMs: 0 })
            await cDeps.flush()
            const heldOfflineOk = depsFetchCalls === 0
            cDeps.setOnline(true)
            for (let t = 0; t < 20; t++) await Promise.resolve()
            // Synchronous snapshot on context rotation fills buffer deterministically before unload drop check
            cDeps.updateSessionContext?.(CTX2)
            cDeps.flushSyncForUnload({ isFinal: false, maxBytes: 10 })
            await cDeps.shutdown()
            const depsDec = depsFrames.length >= 1 ? decodeChunk(depsFrames[0]!) : null
            const depsPrecedenceOk =
              heldOfflineOk &&
              envFetchUnusedCalls === 0 &&
              depsFetchCalls >= 1 &&
              depsDec !== null &&
              depsDec.header.viewport_w === 321 &&
              depsDec.header.viewport_h === 654 &&
              depsDec.header.density_x100 === 175 &&
              depsDec.header.orientation === 'portrait_upside_down' &&
              depsErrs.some((e) => e.message === 'replay_chunk_dropped') &&
              depsErrs.some((e) => e.message === 'single_replay_event_too_large')

            // 3e. Fallback resolveClock(env) and resolveRng(env) when deps.clock & deps.rng are omitted!
            // Temporarily disable CompressionStream so periodic async drains settle purely via deterministic microtasks (zero libuv I/O latency).
            const origCsDesc = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream')
            let rng0Hit750 = false
            let rng1Hit1000 = false
            let depsClockRngOverrideOk = false
            try {
              Object.defineProperty(globalThis, 'CompressionStream', {
                value: undefined,
                configurable: true,
                writable: true,
              })
              const envClock = new FakeClock(1_700_000_000_000)
              const envClockDelays: number[] = []
              let envDateCalls = 0
              let envClearCalls = 0
              let envClockFetchCalls = 0
              const cFallbacks0 = createWebReplayController({
                browserEnv: {
                  Date: {
                    now: () => {
                      envDateCalls++
                      return envClock.now()
                    },
                  },
                  setTimeout: (fn, ms) => {
                    envClockDelays.push(ms)
                    return envClock.setTimeout(fn, ms)
                  },
                  clearTimeout: (handle) => {
                    envClearCalls++
                    envClock.clearTimeout(handle)
                  },
                  Math: { random: () => 0 },
                },
                fetchFn: async () => {
                  envClockFetchCalls++
                  return {
                    status: envClockFetchCalls === 1 ? 500 : 202,
                    ok: envClockFetchCalls !== 1,
                    headers: { get: () => null },
                    text: async () => '',
                    json: async () => ({}),
                  }
                },
              })
              cFallbacks0.start(CTX1, { flushIntervalMs: 4_000 })
              envClock.advance(4_000)
              for (let t = 0; t < 20; t++) await Promise.resolve()
              // Attempt 1 failed (500): base=1000, jitter=0.25, rng=0 -> exact 750ms backoff!
              rng0Hit750 =
                envDateCalls > 0 && envClockDelays.includes(4_000) && envClockDelays.includes(750)
              envClock.advance(750)
              for (let t = 0; t < 20; t++) await Promise.resolve()
              await cFallbacks0.shutdown()
              rng0Hit750 = rng0Hit750 && envClearCalls > 0

              const envClock1 = new FakeClock(1_700_000_000_000)
              const envClock1Delays: number[] = []
              let envClock1Calls = 0
              const cFallbacks1 = createWebReplayController({
                browserEnv: {
                  Date: { now: () => envClock1.now() },
                  setTimeout: (fn, ms) => {
                    envClock1Delays.push(ms)
                    return envClock1.setTimeout(fn, ms)
                  },
                  clearTimeout: (handle) => envClock1.clearTimeout(handle),
                  Math: { random: () => 1 },
                },
                fetchFn: async () => {
                  envClock1Calls++
                  return {
                    status: envClock1Calls === 1 ? 500 : 202,
                    ok: envClock1Calls !== 1,
                    headers: { get: () => null },
                    text: async () => '',
                    json: async () => ({}),
                  }
                },
              })
              cFallbacks1.start(CTX1, { flushIntervalMs: 4_000 })
              envClock1.advance(4_000)
              for (let t = 0; t < 20; t++) await Promise.resolve()
              // Attempt 1 failed (500): base=1000, jitter=0.25, rng=1 -> exact 1000ms backoff!
              rng1Hit1000 = envClock1Delays.includes(1_000) && !envClock1Delays.includes(750)
              await cFallbacks1.shutdown()

              // Partial env missing Date & Math falls back to global Date/Math; empty env missing setTimeout/clearTimeout is safe no-op; undefined env falls back to globalThis
              const partClock = new FakeClock(1_700_000_000_000)
              const partDelays: number[] = []
              const cPart = createWebReplayController({
                browserEnv: {
                  setTimeout: (fn, ms) => {
                    partDelays.push(ms)
                    return partClock.setTimeout(fn, ms)
                  },
                  clearTimeout: (handle) => partClock.clearTimeout(handle),
                },
                fetchFn: async () => ({
                  status: 500,
                  ok: false,
                  headers: { get: () => null },
                  text: async () => '',
                  json: async () => ({}),
                }),
              })
              cPart.start(CTX1, { flushIntervalMs: 2_500 })
              partClock.advance(2_500)
              for (let t = 0; t < 20; t++) await Promise.resolve()
              await cPart.shutdown()
              const partBackoffInBounds = partDelays.some((d) => d >= 750 && d <= 1_000)

              const cEmptyTimers = createWebReplayController({
                browserEnv: {},
                fetchFn: async () => ({
                  status: 202,
                  ok: true,
                  headers: { get: () => null },
                  text: async () => '',
                  json: async () => ({}),
                }),
              })
              cEmptyTimers.start(CTX1, { flushIntervalMs: 2_000 })
              await cEmptyTimers.shutdown()

              const cNoEnv = createWebReplayController({
                fetchFn: async () => ({
                  status: 202,
                  ok: true,
                  headers: { get: () => null },
                  text: async () => '',
                  json: async () => ({}),
                }),
              })
              cNoEnv.start(CTX1, { flushIntervalMs: 0 })
              await cNoEnv.shutdown()
              rng1Hit1000 = rng1Hit1000 && partBackoffInBounds

              // Verify explicit deps.rng overrides env.Math
              const ovClock = new FakeClock(1_700_000_000_000)
              const ovDelays: number[] = []
              let envTimeoutCalls = 0
              const cOverride = createWebReplayController({
                browserEnv: {
                  setTimeout: () => {
                    envTimeoutCalls++
                    return 1
                  },
                  Math: { random: () => 1 },
                },
                clock: {
                  now: () => ovClock.now(),
                  setTimeout: (fn, ms) => {
                    ovDelays.push(ms)
                    return ovClock.setTimeout(fn, ms)
                  },
                  clearTimeout: (handle) => ovClock.clearTimeout(handle),
                },
                rng: { nextFloat: () => 0, fillBytes: () => {} },
                fetchFn: async () => ({
                  status: 500,
                  ok: false,
                  headers: { get: () => null },
                  text: async () => '',
                  json: async () => ({}),
                }),
              })
              cOverride.start(CTX1, { flushIntervalMs: 3_000 })
              ovClock.advance(3_000)
              for (let t = 0; t < 20; t++) await Promise.resolve()
              await cOverride.shutdown()
              // CHAL1-W2-MED-04: custom blockSelector/maskTextSelector enforced via rrweb mirror LiveNodeMatcher in JSDOM
              const customSelFrames: Uint8Array[] = []
              let customSelOk = false
              const prevHtml = document.body.innerHTML
              try {
                document.body.innerHTML =
                  '<div id="pci" data-pci="secret-card"><span>4111-pci-body</span></div><div class="custom-pii"><p>ssn-custom-pii</p></div>'
                const cSel = createWebReplayController({
                  browserEnv: {
                    window: {
                      innerWidth: 800,
                      innerHeight: 600,
                      addEventListener: () => {},
                      removeEventListener: () => {},
                    },
                    document,
                  },
                  clock: new FakeClock(1_700_000_000_000),
                  rng: new SeededRng(3),
                  fetchFn: async (_url, init) => {
                    customSelFrames.push(new Uint8Array(init.body as Uint8Array))
                    return {
                      status: 202,
                      ok: true,
                      headers: { get: () => null },
                      text: async () => '',
                      json: async () => ({}),
                    }
                  },
                })
                cSel.start(CTX1, {
                  blockSelector: '[data-pci]',
                  maskTextSelector: '.custom-pii',
                  flushIntervalMs: 0,
                })
                await cSel.flush()
                await cSel.shutdown()
                const decodedLines = customSelFrames
                  .map((f) => {
                    const dec = decodeChunk(f)
                    return dec.payload.kind === 'web_rrweb_ndjson' ? dec.payload.data.join('\n') : ''
                  })
                  .join('\n')
                customSelOk =
                  customSelFrames.length > 0 &&
                  !decodedLines.includes('secret-card') &&
                  !decodedLines.includes('4111-pci-body') &&
                  !decodedLines.includes('ssn-custom-pii')
              } finally {
                document.body.innerHTML = prevHtml
              }

              // CHAL1-W2-HIGH-01: resolveReplayClock binds setTimeout/clearTimeout to strict env, env.window, and globalThis receivers
              let rcEnvSetThis: unknown
              const rcEnvClrHandles: unknown[] = []
              let rcEnvClrThis: unknown
              const rcStrictEnv: BrowserRuntimeEnv = {
                setTimeout(this: unknown) {
                  rcEnvSetThis = this
                  return 701
                },
                clearTimeout(this: unknown, h: unknown) {
                  rcEnvClrThis = this
                  if (h !== undefined) rcEnvClrHandles.push(h)
                },
              }
              const cRcEnv = createWebReplayController({
                browserEnv: rcStrictEnv,
                fetchFn: async () => ({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }),
              })
              cRcEnv.start(CTX1, { flushIntervalMs: 1_000 })
              await cRcEnv.shutdown()

              let rcWinSetThis: unknown
              const rcWinClrHandles: unknown[] = []
              let rcWinClrThis: unknown
              const rcStrictWin = {
                addEventListener: () => {},
                removeEventListener: () => {},
                setTimeout(this: unknown) {
                  rcWinSetThis = this
                  return 702
                },
                clearTimeout(this: unknown, h: unknown) {
                  rcWinClrThis = this
                  if (h !== undefined) rcWinClrHandles.push(h)
                },
              }
              const cRcWin = createWebReplayController({
                browserEnv: { window: rcStrictWin as unknown as BrowserRuntimeEnv['window'] },
                fetchFn: async () => ({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }),
              })
              cRcWin.start(CTX1, { flushIntervalMs: 1_000 })
              await cRcWin.shutdown()

              let rcGlobSetThis: unknown
              const rcGlobClrHandles: unknown[] = []
              let rcGlobClrThis: unknown
              const origSetT = globalThis.setTimeout
              const origClrT = globalThis.clearTimeout
              let rcGlobOk = false
              try {
                const fakeSetT = function (this: unknown) {
                  rcGlobSetThis = this
                  return 703
                }
                const fakeClrT = function (this: unknown, h: unknown) {
                  rcGlobClrThis = this
                  if (h !== undefined) rcGlobClrHandles.push(h)
                }
                ;(globalThis as { setTimeout?: unknown }).setTimeout = fakeSetT
                ;(globalThis as { clearTimeout?: unknown }).clearTimeout = fakeClrT
                const cRcGlob = createWebReplayController({
                  browserEnv: { setTimeout: fakeSetT, clearTimeout: fakeClrT },
                  fetchFn: async () => ({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }),
                })
                cRcGlob.start(CTX1, { flushIntervalMs: 1_000 })
                await cRcGlob.shutdown()
                rcGlobOk =
                  rcGlobSetThis === globalThis &&
                  rcGlobClrThis === globalThis &&
                  rcGlobClrHandles.includes(703)
              } finally {
                ;(globalThis as { setTimeout?: unknown }).setTimeout = origSetT
                ;(globalThis as { clearTimeout?: unknown }).clearTimeout = origClrT
              }
              const replayClockRecvOk =
                rcEnvSetThis === rcStrictEnv &&
                rcEnvClrThis === rcStrictEnv &&
                rcEnvClrHandles.includes(701) &&
                rcWinSetThis === rcStrictWin &&
                rcWinClrThis === rcStrictWin &&
                rcWinClrHandles.includes(702) &&
                rcGlobOk

              // W9-CHAL1-01: Bounded fail-safe ReplayChunkSeqStore (WeakMap memory isolation, key namespacing, storage vs ResilientStorageHandle, 16-entry LRU, corrupt/mixed JSON, hostile/partial/async-rejecting storage)
              const makeSyncStore = () => {
                const map = new Map<string, string>()
                let reads = 0
                let writes = 0
                const ls: SyncStorageLike = {
                  get length() {
                    return map.size
                  },
                  key: (i) => [...map.keys()][i] ?? null,
                  getItem: (k) => {
                    reads++
                    return map.get(k) ?? null
                  },
                  setItem: (k, v) => {
                    writes++
                    map.set(k, v)
                  },
                  removeItem: (k) => {
                    map.delete(k)
                  },
                }
                return {
                  ls,
                  map,
                  get reads() {
                    return reads
                  },
                  get writes() {
                    return writes
                  },
                }
              }
              const runOneSeq = async (
                deps: Parameters<typeof createWebReplayController>[0],
                ctx: ReplaySessionContext = CTX1,
              ): Promise<number> => {
                const frames: Uint8Array[] = []
                const ctrl = createWebReplayController({
                  ...deps,
                  clock: deps.clock ?? new FakeClock(1_700_000_000_000),
                  rng: deps.rng ?? new SeededRng(31),
                  fetchFn: async (_u, init) => {
                    if (init.body instanceof Uint8Array) frames.push(new Uint8Array(init.body))
                    return {
                      status: 202,
                      ok: true,
                      headers: { get: () => null },
                      text: async () => '',
                      json: async () => ({}),
                    }
                  },
                })
                ctrl.start(ctx, { flushIntervalMs: 0 })
                await ctrl.shutdown()
                return frames.length > 0 ? decodeChunk(frames[0]!).header.chunk_seq : -1
              }

              // Type export parity check
              const _typeCheckStore: ReplayChunkSeqStore | undefined = undefined
              const maxConstPinnedOk =
                MAX_PERSISTED_REPLAY_SEQ_ENTRIES === 16 && _typeCheckStore === undefined

              // (1) Same deps object with persistence: 'memory' advances 0 -> 1 via WeakMap with ZERO ls/storage reads or writes; fresh clone starts at 0!
              const memLs = makeSyncStore()
              const memCustom = makeSyncStore()
              const memFrames: Uint8Array[] = []
              const sharedMemDeps: Parameters<typeof createWebReplayController>[0] = {
                persistence: 'memory',
                browserEnv: { localStorage: memLs.ls },
                storage: memCustom.ls,
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(32),
                fetchFn: async (_u, init) => {
                  if (init.body instanceof Uint8Array) memFrames.push(new Uint8Array(init.body))
                  return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
                },
              }
              const mc1 = createWebReplayController(sharedMemDeps)
              mc1.start(CTX1, { flushIntervalMs: 0 })
              await mc1.shutdown()
              const mc2 = createWebReplayController(sharedMemDeps)
              mc2.start(CTX1, { flushIntervalMs: 0 })
              await mc2.shutdown()
              const mc3 = createWebReplayController({ ...sharedMemDeps })
              mc3.start(CTX1, { flushIntervalMs: 0 })
              await mc3.shutdown()
              const memWeakMapOk =
                memFrames.length === 3 &&
                decodeChunk(memFrames[0]!).header.chunk_seq === 0 &&
                decodeChunk(memFrames[1]!).header.chunk_seq === 1 &&
                decodeChunk(memFrames[2]!).header.chunk_seq === 0 &&
                memLs.reads === 0 &&
                memLs.writes === 0 &&
                memCustom.reads === 0 &&
                memCustom.writes === 0

              // (2) Key namespacing (custom storagePrefix + deps.apiKey, empty deps.apiKey fallback, omitted fallback) & resolveLocalStorage precedence
              const nsLs = makeSyncStore()
              const seqNs1 = await runOneSeq({
                apiKey: 'deps_k',
                storagePrefix: 'custom_p',
                browserEnv: { localStorage: nsLs.ls },
              })
              const seqNs2 = await runOneSeq({
                apiKey: '',
                browserEnv: { localStorage: nsLs.ls },
              })
              const seqNs3 = await runOneSeq({
                browserEnv: { localStorage: nsLs.ls },
              })
              // env.localStorage precedes env.window.localStorage; omitted env.localStorage falls back to env.window.localStorage; omitted env falls back to globalThis.localStorage
              const dirLs = makeSyncStore()
              const winLs = makeSyncStore()
              await runOneSeq({
                browserEnv: {
                  localStorage: dirLs.ls,
                  window: { localStorage: winLs.ls, addEventListener: () => {}, removeEventListener: () => {} },
                },
              })
              const winFallbackSeq = await runOneSeq({
                browserEnv: {
                  window: { localStorage: winLs.ls, addEventListener: () => {}, removeEventListener: () => {} },
                },
              })
              window.localStorage.clear()
              const globLsSeq0 = await runOneSeq({})
              const globLsSeq1 = await runOneSeq({})
              const globLsHasKey = window.localStorage.getItem('ratata:rat_pk_idx_1:replay_seq') !== null
              window.localStorage.clear()
              const keyNsAndLsPrecOk =
                seqNs1 === 0 &&
                nsLs.map.has('custom_p:deps_k:replay_seq') &&
                seqNs2 === 0 &&
                seqNs3 === 1 &&
                nsLs.map.has('ratata:rat_pk_idx_1:replay_seq') &&
                dirLs.writes === 1 &&
                winLs.writes === 1 &&
                winFallbackSeq === 0 &&
                globLsSeq0 === 0 &&
                globLsSeq1 === 1 &&
                globLsHasKey

              // (3) Custom deps.storage (no 'tier') isolates from ls; ResilientStorageHandle ('tier' in adapter) persists to BOTH & takes Math.max
              const custOnlyStorage = makeSyncStore()
              const custBlockedLs = makeSyncStore()
              const cSeq0 = await runOneSeq({
                storage: custOnlyStorage.ls,
                browserEnv: { localStorage: custBlockedLs.ls },
              })
              const cSeq1 = await runOneSeq({
                storage: custOnlyStorage.ls,
                browserEnv: { localStorage: custBlockedLs.ls },
              })
              const tierAdapterStore = makeSyncStore()
              const tierLsStore = makeSyncStore()
              const tierAdapter: StorageAdapter & { readonly tier: 'indexeddb' } = {
                tier: 'indexeddb',
                getItem: (k) => tierAdapterStore.ls.getItem(k),
                setItem: (k, v) => tierAdapterStore.ls.setItem(k, v),
                removeItem: (k) => tierAdapterStore.ls.removeItem(k),
              }
              const entry1 = `${CTX1.sessionId}:${CTX1.windowId}`
              const sk1 = `ratata:${CTX1.apiKey}:replay_seq`
              // storage(4) > ls(2) -> starts at 4, writes 5 to BOTH
              tierAdapterStore.map.set(sk1, JSON.stringify([[entry1, 4]]))
              tierLsStore.map.set(sk1, JSON.stringify([[entry1, 2]]))
              const tierSeqA = await runOneSeq({
                storage: tierAdapter,
                browserEnv: { localStorage: tierLsStore.ls },
              })
              // ls(7) > storage(5) -> starts at 7, writes 8 to BOTH
              tierLsStore.map.set(sk1, JSON.stringify([[entry1, 7]]))
              const tierSeqB = await runOneSeq({
                storage: tierAdapter,
                browserEnv: { localStorage: tierLsStore.ls },
              })
              const customVsTierOk =
                cSeq0 === 0 &&
                cSeq1 === 1 &&
                custBlockedLs.reads === 0 &&
                custBlockedLs.writes === 0 &&
                tierSeqA === 4 &&
                tierSeqB === 7 &&
                tierAdapterStore.map.get(sk1) === JSON.stringify([[entry1, 8]]) &&
                tierLsStore.map.get(sk1) === JSON.stringify([[entry1, 8]])

              // (4) Corrupt JSON, non-array, string, mixed invalid/valid entries, 16-entry LRU retention + refresh + eviction, and monotonic merge
              const parseLs = makeSyncStore()
              parseLs.map.set(sk1, '{bad')
              const badJsonSeq = await runOneSeq({ browserEnv: { localStorage: parseLs.ls } })
              parseLs.map.set(sk1, '{}')
              const objJsonSeq = await runOneSeq({ browserEnv: { localStorage: parseLs.ls } })
              parseLs.map.set(sk1, '"abc"')
              const strJsonSeq = await runOneSeq({ browserEnv: { localStorage: parseLs.ls } })

              const mkCtx = (n: number): ReplaySessionContext => ({
                ...CTX1,
                sessionId: `0195d000-0000-7000-8000-${String(n).padStart(12, '0')}`,
              })
              const kObj = `${mkCtx(101).sessionId}:${CTX1.windowId}`
              const kStrSeq = `${mkCtx(102).sessionId}:${CTX1.windowId}`
              const kZero = `${mkCtx(103).sessionId}:${CTX1.windowId}`
              const kNeg = `${mkCtx(104).sessionId}:${CTX1.windowId}`
              const kBig = `${mkCtx(105).sessionId}:${CTX1.windowId}`
              const kFrac = `${mkCtx(106).sessionId}:${CTX1.windowId}`
              const kDup = `${mkCtx(107).sessionId}:${CTX1.windowId}`
              const kClean = `${mkCtx(108).sessionId}:${CTX1.windowId}`
              parseLs.map.set(
                sk1,
                JSON.stringify([
                  123,
                  { '0': kObj, '1': 7 },
                  [42, 5],
                  [kStrSeq, '5'],
                  [kZero, 0],
                  [kNeg, -4],
                  [kBig, 5_000_000_000],
                  [kFrac, 4.9],
                  [kDup, 2],
                  [kDup, 7],
                  [kDup, 3],
                ]),
              )
              const mixedObjSeq = await runOneSeq({ browserEnv: { localStorage: parseLs.ls } }, mkCtx(101))
              const savedAfterMixed = JSON.parse(parseLs.map.get(sk1) ?? '[]') as Array<unknown[]>
              const noBogusSaved =
                !savedAfterMixed.some((e) => e[0] === 42) &&
                !savedAfterMixed.some((e) => e[0] === kStrSeq) &&
                !savedAfterMixed.some((e) => e[0] === kZero) &&
                !savedAfterMixed.some((e) => e[0] === kNeg)
              const mixedBigSeq = await runOneSeq({ browserEnv: { localStorage: parseLs.ls } }, mkCtx(105))
              const mixedFracSeq = await runOneSeq({ browserEnv: { localStorage: parseLs.ls } }, mkCtx(106))
              const mixedDupSeq = await runOneSeq({ browserEnv: { localStorage: parseLs.ls } }, mkCtx(107))

              // 16-entry LRU: seed 15 entries (1..15), add 16th -> all 16 retained; refresh #1 -> add 17th -> #2 evicted, #1 & #17 retained!
              const lruLs = makeSyncStore()
              const seed15 = Array.from({ length: 15 }, (_, idx) => [`${mkCtx(idx + 1).sessionId}:${CTX1.windowId}`, 1])
              lruLs.map.set(sk1, JSON.stringify(seed15))
              const lru16Seq = await runOneSeq({ browserEnv: { localStorage: lruLs.ls } }, mkCtx(16))
              const after16Entries = JSON.parse(lruLs.map.get(sk1) ?? '[]') as Array<[string, number]>
              // Refresh entry #1 (advances 1 -> 2 and moves #1 to MRU tail!)
              const lruRefresh1 = await runOneSeq({ browserEnv: { localStorage: lruLs.ls } }, mkCtx(1))
              // Add entry #17 -> evicts #2 (NOT #1!)
              const lru17Seq = await runOneSeq({ browserEnv: { localStorage: lruLs.ls } }, mkCtx(17))
              const after17Entries = JSON.parse(lruLs.map.get(sk1) ?? '[]') as Array<[string, number]>
              const k1 = `${mkCtx(1).sessionId}:${CTX1.windowId}`
              const k2 = `${mkCtx(2).sessionId}:${CTX1.windowId}`
              const k17 = `${mkCtx(17).sessionId}:${CTX1.windowId}`

              // Monotonic merge on write when concurrent writer already persisted higher seq (9) into ls
              const monoLs = makeSyncStore()
              const monoCtrl = createWebReplayController({
                browserEnv: { localStorage: monoLs.ls },
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(33),
                fetchFn: async () => ({ status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }),
              })
              monoCtrl.start(mkCtx(108), { flushIntervalMs: 0 }) // read 0 from empty monoLs
              monoLs.map.set(sk1, JSON.stringify([[kClean, 9]])) // simulate concurrent page persisting 9
              await monoCtrl.shutdown() // emits chunk 0 (nextSeq=1), persistSeqEntry MUST merge max(9, 1) = 9!
              const monoMergedEntries = JSON.parse(monoLs.map.get(sk1) ?? '[]') as Array<[string, number]>
              const parseAndLruOk =
                badJsonSeq === 0 &&
                objJsonSeq === 0 &&
                strJsonSeq === 0 &&
                mixedObjSeq === 0 &&
                noBogusSaved &&
                mixedBigSeq === 0xffff_ffff &&
                mixedFracSeq === 4 &&
                mixedDupSeq === 7 &&
                lru16Seq === 0 &&
                after16Entries.length === 16 &&
                after16Entries.some(([k]) => k === k1) &&
                lruRefresh1 === 1 &&
                lru17Seq === 0 &&
                after17Entries.length === 16 &&
                !after17Entries.some(([k]) => k === k2) &&
                after17Entries.some(([k, v]) => k === k1 && v === 2) &&
                after17Entries.some(([k, v]) => k === k17 && v === 1) &&
                monoMergedEntries.some(([k, v]) => k === kClean && v === 9)

              // (5) Hostile / partial / throwing / async-rejecting storage fail-safety (zero crashes, zero unhandled rejections!)
              const throwGetterEnv = {} as BrowserRuntimeEnv
              Object.defineProperty(throwGetterEnv, 'localStorage', {
                get() {
                  throw new Error('SecurityError')
                },
              })
              const throwGetterFrames: Uint8Array[] = []
              const throwGetterDeps: Parameters<typeof createWebReplayController>[0] = {
                browserEnv: throwGetterEnv,
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(34),
                fetchFn: async (_u, init) => {
                  if (init.body instanceof Uint8Array) throwGetterFrames.push(new Uint8Array(init.body))
                  return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
                },
              }
              const tg1 = createWebReplayController(throwGetterDeps)
              tg1.start(CTX1, { flushIntervalMs: 0 })
              await tg1.shutdown()
              const tg2 = createWebReplayController(throwGetterDeps)
              tg2.start(CTX1, { flushIntervalMs: 0 })
              await tg2.shutdown()

              // Partial ls missing setItem -> must NOT be used to read; partial ls missing getItem -> must NOT be written
              const partialNoSet = {
                getItem: () => JSON.stringify([[entry1, 5]]),
              } as unknown as SyncStorageLike
              const partialNoSetSeq = await runOneSeq({ browserEnv: { localStorage: partialNoSet } })
              let partialNoGetWrites = 0
              const partialNoGet = {
                setItem: () => {
                  partialNoGetWrites++
                },
              } as unknown as SyncStorageLike
              await runOneSeq({ browserEnv: { localStorage: partialNoGet } })

              // Throwing getItem & setItem (QuotaExceededError) -> fail-safe, in-memory WeakMap still advances 0 -> 1
              const quotaFrames: Uint8Array[] = []
              const quotaDeps: Parameters<typeof createWebReplayController>[0] = {
                browserEnv: {
                  localStorage: {
                    length: 0,
                    key: () => null,
                    getItem: () => {
                      throw new Error('read_boom')
                    },
                    setItem: () => {
                      throw new Error('QuotaExceededError')
                    },
                    removeItem: () => {},
                  },
                },
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(35),
                fetchFn: async (_u, init) => {
                  if (init.body instanceof Uint8Array) quotaFrames.push(new Uint8Array(init.body))
                  return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
                },
              }
              const q1 = createWebReplayController(quotaDeps)
              q1.start(CTX1, { flushIntervalMs: 0 })
              await q1.shutdown()
              const q2 = createWebReplayController(quotaDeps)
              q2.start(CTX1, { flushIntervalMs: 0 })
              await q2.shutdown()

              // Async-rejecting custom StorageAdapter -> rejection handler attached synchronously on BOTH getItem and setItem, WeakMap still advances 0 -> 1!
              let asyncGetRejectHandled = false
              let asyncSetRejectHandled = false
              const pendingAsyncCleanup: Array<() => void> = []
              const makeTrackedReject = <T>(onHandled: () => void): Promise<T> => {
                const p = Promise.reject<T>(new Error('async_storage_fail'))
                const origThen = p.then.bind(p)
                pendingAsyncCleanup.push(() => {
                  void origThen(undefined, () => {})
                })
                p.then = ((onF?: ((v: T) => unknown) | null, onR?: ((e: unknown) => unknown) | null) => {
                  if (typeof onR === 'function') onHandled()
                  return origThen(onF, onR)
                }) as typeof p.then
                return p
              }
              const asyncFrames: Uint8Array[] = []
              const asyncDeps: Parameters<typeof createWebReplayController>[0] = {
                storage: {
                  getItem: () =>
                    makeTrackedReject<string | null>(() => {
                      asyncGetRejectHandled = true
                    }),
                  setItem: () =>
                    makeTrackedReject<void>(() => {
                      asyncSetRejectHandled = true
                    }),
                  removeItem: () => {},
                },
                clock: new FakeClock(1_700_000_000_000),
                rng: new SeededRng(36),
                fetchFn: async (_u, init) => {
                  if (init.body instanceof Uint8Array) asyncFrames.push(new Uint8Array(init.body))
                  return { status: 202, ok: true, headers: { get: () => null }, text: async () => '', json: async () => ({}) }
                },
              }
              try {
                const as1 = createWebReplayController(asyncDeps)
                as1.start(CTX1, { flushIntervalMs: 0 })
                await as1.shutdown()
                const as2 = createWebReplayController(asyncDeps)
                as2.start(CTX1, { flushIntervalMs: 0 })
                await as2.shutdown()
              } finally {
                for (const fn of pendingAsyncCleanup) fn()
              }
              const hostileStorageOk =
                throwGetterFrames.length === 2 &&
                decodeChunk(throwGetterFrames[0]!).header.chunk_seq === 0 &&
                decodeChunk(throwGetterFrames[1]!).header.chunk_seq === 1 &&
                partialNoSetSeq === 0 &&
                partialNoGetWrites === 0 &&
                quotaFrames.length === 2 &&
                decodeChunk(quotaFrames[0]!).header.chunk_seq === 0 &&
                decodeChunk(quotaFrames[1]!).header.chunk_seq === 1 &&
                asyncGetRejectHandled &&
                asyncSetRejectHandled &&
                asyncFrames.length === 2 &&
                decodeChunk(asyncFrames[0]!).header.chunk_seq === 0 &&
                decodeChunk(asyncFrames[1]!).header.chunk_seq === 1

              const seqStoreOk =
                maxConstPinnedOk &&
                memWeakMapOk &&
                keyNsAndLsPrecOk &&
                customVsTierOk &&
                parseAndLruOk &&
                hostileStorageOk

              depsClockRngOverrideOk =
                envTimeoutCalls === 0 &&
                ovDelays.includes(3_000) &&
                ovDelays.includes(750) &&
                customSelOk &&
                replayClockRecvOk &&
                seqStoreOk
            } finally {
              if (origCsDesc) Object.defineProperty(globalThis, 'CompressionStream', origCsDesc)
              else delete g['CompressionStream']
            }

            strictFetchBindingOk =
              envStrictOk && winStrictOk && globalEnvSameOk && globalFallbackOk && missingFetchOk
            wiringAndFallbacksOk =
              depsPrecedenceOk && rng0Hit750 && rng1Hit1000 && depsClockRngOverrideOk
          },
        )
        } finally {
          window.localStorage.clear()
        }
      }

      observe('result', {
        viewport,
        adapterOk,
        strictFetchBindingOk,
        wiringAndFallbacksOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'replay index viewport, adapter & strict fetch binding', crash, undefined) ?? pass
    }
    return (
      differs(
        'result',
        'replay index viewport, adapter & strict fetch binding',
        getObs(trace, 'result'),
        expected,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: 'rejects unbound env.fetch Illegal invocation failure',
      law: 'replay index viewport, adapter & strict fetch binding',
      history: { constructed: 'real-rrweb-controller-end-to-end' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), strictFetchBindingOk: false } }
            : o,
        ),
    },
  ],
})
